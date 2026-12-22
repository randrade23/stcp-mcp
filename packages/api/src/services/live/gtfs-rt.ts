/**
 * A reader for the few fields of a GTFS-realtime `FeedMessage` we use (vehicle positions), instead of a protobuf library.
 * Field numbers are those of gtfs-realtime.proto. Unknown fields are skipped; anything malformed throws `RangeError`.
 */

const MAX_MESSAGE_BYTES = 256 * 1024;
const MAX_STRING_BYTES = 256;
const MAX_ENTITIES = 2000;

export interface RawVehicle {
  tripId?: string;
  startTime?: string;
  startDate?: string;
  routeId?: string;
  directionId?: number;
  lat?: number;
  lon?: number;
  bearing?: number;
  /** m/s */
  speed?: number;
  stopSequence?: number;
  /** VehicleStopStatus: 0 incoming at, 1 stopped at, 2 in transit to. */
  status?: number;
  /** POSIX seconds. */
  timestamp?: number;
  stopId?: string;
  vehicleId?: string;
  vehicleLabel?: string;
}

/** One field: a varint comes as a number, length-delimited and fixed-width ones as their bytes. */
type Visit = (field: number, wire: number, value: number, bytes: Uint8Array) => void;

const NONE = new Uint8Array(0);

function walk(buf: Uint8Array, visit: Visit): void {
  let at = 0;
  const varint = (): number => {
    let out = 0;
    // 10 bytes hold 64 bits. Values beyond 2^53 lose precision, which no field we read can have.
    for (let i = 0, scale = 1; i < 10; i++, scale *= 128) {
      const b = buf[at++];
      if (b === undefined) break;
      out += (b & 0x7f) * scale;
      if (b < 0x80) return out;
    }
    throw new RangeError("bad varint");
  };
  const take = (n: number): Uint8Array => {
    if (n > buf.length - at) throw new RangeError("truncated");
    return buf.subarray(at, (at += n));
  };
  while (at < buf.length) {
    const key = varint();
    const field = Math.floor(key / 8);
    const wire = key % 8;
    if (field === 0) throw new RangeError("bad field");
    if (wire === 0) visit(field, wire, varint(), NONE);
    else if (wire === 1) visit(field, wire, 0, take(8));
    else if (wire === 2) visit(field, wire, 0, take(varint()));
    else if (wire === 5) visit(field, wire, 0, take(4));
    else throw new RangeError("bad wire type");
  }
}

const utf8 = new TextDecoder();
const text = (b: Uint8Array) => utf8.decode(b.subarray(0, MAX_STRING_BYTES));
const float = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, 4).getFloat32(0, true);

function trip(buf: Uint8Array, out: RawVehicle): void {
  walk(buf, (f, w, v, b) => {
    if (w === 2) {
      if (f === 1) out.tripId = text(b);
      else if (f === 2) out.startTime = text(b);
      else if (f === 3) out.startDate = text(b);
      else if (f === 5) out.routeId = text(b);
    } else if (w === 0 && f === 6) out.directionId = v;
  });
}

function position(buf: Uint8Array, out: RawVehicle): void {
  walk(buf, (f, w, _v, b) => {
    if (w !== 5) return;
    if (f === 1) out.lat = float(b);
    else if (f === 2) out.lon = float(b);
    else if (f === 3) out.bearing = float(b);
    else if (f === 5) out.speed = float(b);
  });
}

function descriptor(buf: Uint8Array, out: RawVehicle): void {
  walk(buf, (f, w, _v, b) => {
    if (w !== 2) return;
    if (f === 1) out.vehicleId = text(b);
    else if (f === 2) out.vehicleLabel = text(b);
  });
}

function vehiclePosition(buf: Uint8Array): RawVehicle {
  const out: RawVehicle = {};
  walk(buf, (f, w, v, b) => {
    if (w === 2) {
      if (f === 1) trip(b, out);
      else if (f === 2) position(b, out);
      else if (f === 7) out.stopId = text(b);
      else if (f === 8) descriptor(b, out);
    } else if (w === 0) {
      if (f === 3) out.stopSequence = v;
      else if (f === 4) out.status = v;
      else if (f === 5) out.timestamp = v;
    }
  });
  return out;
}

/** The vehicle positions of one FeedMessage (entities marked deleted are left out). */
export function decodeVehiclePositions(payload: Uint8Array): RawVehicle[] {
  if (payload.length > MAX_MESSAGE_BYTES) throw new RangeError("message too large");
  const out: RawVehicle[] = [];
  walk(payload, (f, w, _v, entity) => {
    if (f !== 2 || w !== 2 || out.length >= MAX_ENTITIES) return;
    let deleted = false;
    let found: Uint8Array | undefined;
    walk(entity, (ef, ew, ev, b) => {
      if (ef === 2 && ew === 0) deleted = ev !== 0;
      else if (ef === 4 && ew === 2) found = b;
    });
    if (found && !deleted) out.push(vehiclePosition(found));
  });
  return out;
}
