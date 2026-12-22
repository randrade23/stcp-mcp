/**
 * Just enough MQTT 3.1.1 to subscribe: CONNECT, SUBSCRIBE at QoS 0, PINGREQ, and reading CONNACK, SUBACK and PUBLISH.
 * Written here rather than taken from a client library: it is all we need, and every size is bounded.
 */

/** A vehicle position is about 300 bytes; anything this big is not one. */
export const MAX_PACKET_BYTES = 16 * 1024;

export const PACKET = { connack: 2, publish: 3, suback: 9, pingresp: 13 } as const;

const utf8 = new TextEncoder();

function packet(header: number, ...parts: Uint8Array[]): Uint8Array {
  let length = parts.reduce((n, p) => n + p.length, 0);
  const head = [header];
  do {
    const b = length % 128;
    length = Math.floor(length / 128);
    head.push(length > 0 ? b | 0x80 : b);
  } while (length > 0);
  return Buffer.concat([Uint8Array.from(head), ...parts]);
}

const string = (s: string): Uint8Array => {
  const b = utf8.encode(s);
  return Buffer.concat([Uint8Array.from([b.length >> 8, b.length & 0xff]), b]);
};

/** Clean session, no will, no credentials. */
export const connectPacket = (clientId: string, keepAliveSeconds: number) =>
  packet(0x10, string("MQTT"), Uint8Array.from([4, 2, keepAliveSeconds >> 8, keepAliveSeconds & 0xff]), string(clientId));
export const subscribePacket = (topic: string) => packet(0x82, Uint8Array.from([0, 1]), string(topic), Uint8Array.from([0]));
export const pingPacket = () => packet(0xc0);
export const disconnectPacket = () => packet(0xe0);

export interface Packet {
  type: number;
  flags: number;
  body: Uint8Array;
}

/** Cuts a byte stream (frames may split or join packets) into packets. Oversized ones are skipped and counted. */
export class PacketReader {
  private buf: Uint8Array = new Uint8Array(0);
  private skip = 0;
  oversized = 0;

  /** Throws `RangeError` when the stream can no longer be followed: the connection must be dropped. */
  push(chunk: Uint8Array): Packet[] {
    const data = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: Packet[] = [];
    let at = 0;
    for (;;) {
      if (this.skip) {
        const n = Math.min(this.skip, data.length - at);
        this.skip -= n;
        at += n;
        if (this.skip) break;
      }
      let length = 0;
      let used = 1;
      let complete = false;
      for (let scale = 1; used <= 4; scale *= 128) {
        const b = data[at + used];
        if (b === undefined) break;
        used++;
        length += (b & 0x7f) * scale;
        if (b < 0x80) {
          complete = true;
          break;
        }
      }
      if (!complete) {
        if (used > 4) throw new RangeError("bad packet length");
        break;
      }
      if (length > MAX_PACKET_BYTES) {
        this.oversized++;
        this.skip = used + length;
        continue;
      }
      if (data.length - at < used + length) break;
      out.push({ type: data[at]! >> 4, flags: data[at]! & 0x0f, body: data.subarray(at + used, at + used + length) });
      at += used + length;
    }
    this.buf = data.slice(at);
    return out;
  }
}

/** The payload of a PUBLISH body. */
export function publishPayload(p: Packet): Uint8Array {
  if (p.body.length < 2) throw new RangeError("short publish");
  const topic = (p.body[0]! << 8) | p.body[1]!;
  const start = 2 + topic + ((p.flags & 0x06) === 0 ? 0 : 2);
  if (start > p.body.length) throw new RangeError("short publish");
  return p.body.subarray(start);
}
