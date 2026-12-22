import { UpstreamError } from "../../lib/errors.js";
import { cmp } from "../../lib/text.js";
import { type CalendarException, type CalendarRow, ServiceCalendar } from "./calendar.js";
import { csvRecords } from "./csv.js";
import { fareKey, Timetable } from "./timetable.js";
import type { Fare, IsoDate, Line, Pattern, Stop, Transfer, Trip } from "./types.js";
import { decodeText, MAX_UNZIPPED_BYTES, unzipBytes, unzipBytesAsync } from "./zip.js";

const FILES = new Set(
  ["stops", "routes", "trips", "stop_times", "calendar", "calendar_dates", "fare_attributes", "fare_rules", "transfers", "feed_info"].map(
    (n) => `${n}.txt`,
  ),
);

/** Beyond this share of unusable trips the feed is treated as broken rather than trimmed. */
const MAX_BAD_TRIPS = 0.01;

const broken = (what: string) => new UpstreamError(`The GTFS feed cannot be used: ${what}.`);

/** V8 keeps a whole file alive behind a substring of it; this copies the few strings we keep. */
const own = (s: string) => Buffer.from(s).toString();

type Files = Map<string, Uint8Array>;

interface Table {
  rows: Iterable<string[]>;
  /** Column index, -1 if absent. */
  col: (name: string) => number;
}

function header(columns: string[] | undefined, name: string, required: string[]): (c: string) => number {
  const names = columns?.map((h) => h.trim()) ?? [];
  for (const c of required) if (!names.includes(c)) throw broken(`${name}.txt has no "${c}" column`);
  return (c) => names.indexOf(c);
}

/** Reads a file's header and checks the columns we depend on. Undefined if an optional file is absent. */
function table(files: Files, name: string, required: string[]): Table | undefined {
  const bytes = files.get(`${name}.txt`);
  if (bytes === undefined) return undefined;
  const records = csvRecords(decodeText(bytes));
  return { rows: records, col: header(records.next().value as string[] | undefined, name, required) };
}

function mustTable(files: Files, name: string, required: string[]): Table {
  const t = table(files, name, required);
  if (!t) throw broken(`${name}.txt is missing`);
  return t;
}

/** A big file in pieces of whole lines, so that it is never one string. */
function* textChunks(bytes: Uint8Array, size = 512 * 1024): Generator<string> {
  for (let from = 0; from < bytes.length; ) {
    let end = Math.min(from + size, bytes.length);
    let quotes = 0;
    for (let i = from; i < end; i++) if (bytes[i] === 34) quotes++;
    // On to the end of the line, or past a quoted newline.
    while (end < bytes.length && (bytes[end - 1] !== 10 || quotes % 2)) if (bytes[end++] === 34) quotes++;
    yield decodeText(bytes.subarray(from, end));
    from = end;
  }
}

/** The first line of every file read, for the daily schema check. */
function columnsOf(files: Files): Record<string, string> {
  return Object.fromEntries(
    [...files].map(([name, bytes]) => {
      const end = bytes.indexOf(10);
      return [name, decodeText(bytes.subarray(0, end < 0 ? bytes.length : end)).replace(/^\uFEFF/, "").trim()];
    }),
  );
}

const field = (row: string[], i: number) => (i < 0 ? "" : (row[i] ?? "").trim());

/** "6:01:00" / "25:41:00" -> seconds; null if malformed. */
export function parseGtfsTime(s: string): number | null {
  const m = /^(\d{1,2}):([0-5]\d):([0-5]\d)$/.exec(s);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
}

/** "20261231" -> "2026-12-31"; null if not a date. */
function parseGtfsDate(s: string): IsoDate | null {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}`;
  const ms = Date.parse(`${iso}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().startsWith(iso) ? iso : null;
}

const wellFormed = (e: unknown) => (e instanceof UpstreamError ? e : broken("a file is not well-formed"));

/** Parses and indexes one GTFS zip. Throws UpstreamError on anything that would make answers wrong. */
export function parseFeed(zip: Uint8Array, maxUnzippedBytes = MAX_UNZIPPED_BYTES): Timetable {
  const steps = build(unzipBytes(zip, FILES, maxUnzippedBytes));
  try {
    for (;;) {
      const step = steps.next();
      if (step.done) return step.value;
    }
  } catch (e) {
    throw wellFormed(e);
  }
}

/** As `parseFeed`, giving the event loop a turn between pieces: what a running server uses. */
export async function parseFeedAsync(zip: Uint8Array, maxUnzippedBytes = MAX_UNZIPPED_BYTES): Promise<Timetable> {
  const steps = build(await unzipBytesAsync(zip, FILES, maxUnzippedBytes));
  try {
    for (;;) {
      const step = steps.next();
      if (step.done) return step.value;
      await new Promise((resolve) => setImmediate(resolve));
    }
  } catch (e) {
    throw wellFormed(e);
  }
}

/** Yields between pieces of work, so that the caller can pause there. */
function* build(files: Files): Generator<void, Timetable> {
  const warnings: string[] = [];
  const columns = columnsOf(files);
  const { stops, stopOf } = readStops(files);
  const { lines, lineOfRoute } = readLines(files);
  const stopIds = [...stops.keys()];
  const times = yield* readStopTimes(files, new Map(stopIds.map((id, i) => [id, i])), stopOf);
  files.delete("stop_times.txt");
  const { patterns, serviceLines } = yield* readTrips(files, times, stopIds, lineOfRoute, stops, warnings);
  yield;

  const calendar = new ServiceCalendar(readCalendar(files), readExceptions(files), serviceLines);
  const info = readFeedInfo(files);
  let range = calendar.range();
  if (!range) throw broken("no service with trips has any date in calendar.txt or calendar_dates.txt");
  const from = info.start && info.start > range.from ? info.start : range.from;
  const until = info.end && info.end < range.until ? info.end : range.until;
  if (from <= until) range = { from, until };
  else warnings.push("feed_info.txt dates do not overlap the calendar; the calendar's are used");

  const undefinedServices = calendar.undefinedServices();
  if (undefinedServices.length) warnings.push(`calendar_dates.txt names services that do not exist, ignored: ${undefinedServices.join(", ")}`);
  const never = calendar.neverRunServices();
  if (never.length) warnings.push(`services with trips but no calendar, never run: ${never.join(", ")}`);

  const fares = readFares(files, warnings);
  const transfers = readTransfers(files, stopOf);
  yield;
  return new Timetable({
    stops: [...stops.values()],
    lines,
    patterns,
    fares,
    transfers,
    columns,
    calendar,
    validFrom: range.from,
    validUntil: range.until,
    version: info.version,
    warnings,
  });
}

function readStops(files: Files): { stops: Map<string, Stop>; stopOf: Map<string, string> } {
  const t = mustTable(files, "stops", ["stop_id", "stop_name", "stop_lat", "stop_lon"]);
  const [id, name, lat, lon, zone, type, parent] = ["stop_id", "stop_name", "stop_lat", "stop_lon", "zone_id", "location_type", "parent_stop"].map(t.col) as number[];
  const stops = new Map<string, Stop>();
  const children: [string, string][] = [];
  for (const row of t.rows) {
    const stopId = own(field(row, id!));
    const kind = field(row, type!) || "0";
    if (!stopId || (kind !== "0" && kind !== "1")) continue; // entrances and other nodes
    const up = field(row, parent!);
    if (up && kind === "0") {
      children.push([stopId, own(up)]);
      continue;
    }
    const s = { id: stopId, name: own(field(row, name!)), lat: Number(field(row, lat!)), lon: Number(field(row, lon!)), zone: own(field(row, zone!)) || null };
    if (!s.name || !field(row, lat!) || !field(row, lon!) || !Number.isFinite(s.lat) || !Number.isFinite(s.lon)) throw broken("a stop has no name or coordinates");
    stops.set(stopId, s);
  }
  if (!stops.size) throw broken("stops.txt has no stops");
  const stopOf = new Map<string, string>([...stops.keys()].map((k) => [k, k]));
  for (const [child, up] of children) if (stops.has(up)) stopOf.set(child, up);
  return { stops, stopOf };
}

function readLines(files: Files): { lines: Line[]; lineOfRoute: Map<string, string> } {
  const t = mustTable(files, "routes", ["route_id", "route_short_name"]);
  const [id, short, color, text, long] = ["route_id", "route_short_name", "route_color", "route_text_color", "route_long_name"].map(t.col) as number[];
  const byId = new Map<string, { id: string; routeIds: string[]; color: string | null; textColor: string | null; longName: string | null }>();
  const lineOfRoute = new Map<string, string>();
  const hex = (s: string) => (/^[0-9a-f]{6}$/i.test(s) ? `#${s.toUpperCase()}` : null);
  for (const row of t.rows) {
    const routeId = own(field(row, id!));
    if (!routeId) continue;
    const lineId = own(field(row, short!)) || routeId;
    lineOfRoute.set(routeId, lineId);
    let line = byId.get(lineId);
    if (!line) byId.set(lineId, (line = { id: lineId, routeIds: [], color: hex(field(row, color!)), textColor: hex(field(row, text!)), longName: own(field(row, long!)) || null }));
    line.routeIds.push(routeId);
  }
  for (const l of byId.values()) l.routeIds.sort(cmp);
  return { lines: [...byId.values()], lineOfRoute };
}

/** An Int32 column that grows. */
class Column {
  data = new Int32Array(1 << 16);
  length = 0;
  push(v: number): void {
    if (this.length === this.data.length) {
      const next = new Int32Array(this.length * 2);
      next.set(this.data);
      this.data = next;
    }
    this.data[this.length++] = v;
  }
}

/** stop_times.txt as columns: the rows of trip n are `order[start[n]..start[n + 1]]`, in file order. */
interface StopTimes {
  trips: Map<string, number>;
  bad: Set<number>;
  start: Int32Array;
  order: Int32Array;
  seq: Int32Array;
  stop: Int32Array;
  arr: Int32Array;
  dep: Int32Array;
  /** shape_dist_traveled in tenths of a metre; -1 if absent. */
  dist: Int32Array;
}

function* readStopTimes(files: Files, stopIndex: Map<string, number>, stopOf: Map<string, string>): Generator<void, StopTimes> {
  const bytes = files.get("stop_times.txt");
  if (!bytes) throw broken("stop_times.txt is missing");
  const trips = new Map<string, number>();
  const bad = new Set<number>();
  const [of, seq, stop, arr, dep, dist] = [new Column(), new Column(), new Column(), new Column(), new Column(), new Column()];
  let cols: number[] | undefined;
  // Rows of a trip are usually together: remember the last one.
  let lastId: string | undefined;
  let last = 0;
  for (const chunk of textChunks(bytes)) {
    for (const row of csvRecords(chunk)) {
      if (!cols) {
        const col = header(row, "stop_times", ["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"]);
        cols = ["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence", "shape_dist_traveled"].map(col);
        continue;
      }
      const tripId = field(row, cols[0]!);
      if (tripId !== lastId) {
        let n = trips.get(tripId);
        if (n === undefined) trips.set(own(tripId), (n = trips.size));
        lastId = tripId;
        last = n;
      }
      const a = parseGtfsTime(field(row, cols[1]!) || field(row, cols[2]!));
      const d = parseGtfsTime(field(row, cols[2]!) || field(row, cols[1]!));
      const s = stopIndex.get(stopOf.get(field(row, cols[3]!)) ?? "");
      const n = Number(field(row, cols[4]!) || NaN);
      if (a === null || d === null || s === undefined || !Number.isInteger(n)) {
        bad.add(last);
        continue;
      }
      const m = field(row, cols[5]!);
      of.push(last);
      seq.push(n);
      stop.push(s);
      arr.push(a);
      dep.push(d);
      dist.push(m && Number.isFinite(Number(m)) ? Math.round(Number(m) * 10) : -1);
    }
    yield;
  }
  if (!cols) throw broken("stop_times.txt is empty");
  // A counting sort by trip.
  const start = new Int32Array(trips.size + 1);
  for (let i = 0; i < of.length; i++) start[of.data[i]! + 1]!++;
  for (let i = 1; i < start.length; i++) start[i]! += start[i - 1]!;
  const next = start.slice();
  const order = new Int32Array(of.length);
  for (let i = 0; i < of.length; i++) order[next[of.data[i]!]!++] = i;
  return { trips, bad, start, order, seq: seq.data, stop: stop.data, arr: arr.data, dep: dep.data, dist: dist.data };
}

function* readTrips(
  files: Files,
  times: StopTimes,
  allStops: string[],
  lineOfRoute: Map<string, string>,
  stops: Map<string, Stop>,
  warnings: string[],
): Generator<void, { patterns: Pattern[]; serviceLines: Map<string, Set<string>> }> {
  const t = mustTable(files, "trips", ["trip_id", "route_id", "service_id"]);
  const [id, route, service, headsign, direction, shape, wheel] = ["trip_id", "route_id", "service_id", "trip_headsign", "direction_id", "shape_id", "wheelchair_accessible"].map(
    t.col,
  ) as number[];
  const strings = new Map<string, string>();
  const intern = (s: string) => strings.get(s) ?? (strings.set((s = own(s)), s), s);
  type Group = { lineId: string; direction: 0 | 1; stopIds: string[]; sequences: number[]; distances: (number | null)[]; trips: Trip[] };
  const groups = new Map<string, Group>();
  const serviceLines = new Map<string, Set<string>>();
  const seen = new Set<string>();
  // Every trip's times are a view into one array.
  const pool = new Int32Array(times.order.length);
  let used = 0;
  let total = 0;
  let bad = 0;

  for (const row of t.rows) {
    if (++total % 2000 === 0) yield;
    const tripId = field(row, id!);
    const routeId = field(row, route!);
    const serviceId = field(row, service!);
    const lineId = lineOfRoute.get(routeId);
    const n = times.trips.get(tripId);
    const from = n === undefined ? 0 : times.start[n]!;
    const length = n === undefined ? 0 : times.start[n + 1]! - from;
    if (!tripId || !serviceId || lineId === undefined || seen.has(tripId) || n === undefined || times.bad.has(n) || length < 2) {
      bad++;
      continue;
    }
    seen.add(tripId);
    const rows = times.order.subarray(from, from + length);
    for (let i = 1; i < length; i++) {
      if (times.seq[rows[i]!]! < times.seq[rows[i - 1]!]!) {
        rows.sort((a, b) => times.seq[a]! - times.seq[b]!);
        break;
      }
    }
    const arrivals = pool.subarray(used, used + length);
    let dwells = false;
    let backwards = false;
    for (let i = 0; i < length; i++) {
      const r = rows[i]!;
      arrivals[i] = times.arr[r]!;
      if (times.dep[r] !== times.arr[r]) dwells = true;
      if (times.dep[r]! < times.arr[r]! || (i > 0 && times.arr[r]! < times.dep[rows[i - 1]!]!)) backwards = true;
    }
    if (backwards) {
      bad++;
      continue;
    }
    used += length;
    // Arrival equals departure almost everywhere: share the array then.
    const departures = dwells ? Int32Array.from(rows, (r) => times.dep[r]!) : arrivals;
    const dir = field(row, direction!) === "1" ? 1 : 0;
    let key = `${lineId}\n${dir}\n`;
    for (const r of rows) key += `${times.stop[r]},`;
    let g = groups.get(key);
    if (!g) {
      const sequences = Array.from(rows, (r) => times.seq[r]!);
      const distances = Array.from(rows, (r) => (times.dist[r]! < 0 ? null : times.dist[r]! / 10));
      groups.set(key, (g = { lineId, direction: dir, stopIds: Array.from(rows, (r) => allStops[times.stop[r]!]!), sequences, distances, trips: [] }));
    }
    const w = field(row, wheel!);
    g.trips.push({
      id: own(tripId),
      lineId,
      routeId: intern(routeId),
      patternId: "",
      direction: dir,
      serviceId: intern(serviceId),
      headsign: intern(field(row, headsign!)) || stops.get(g.stopIds.at(-1)!)!.name,
      shapeId: intern(field(row, shape!)) || null,
      wheelchairAccessible: w === "1" ? true : w === "2" ? false : null,
      stopIds: g.stopIds,
      arrivals,
      departures,
    });
    let l = serviceLines.get(serviceId);
    if (!l) serviceLines.set(intern(serviceId), (l = new Set()));
    l.add(lineId);
  }

  if (!seen.size) throw broken("no usable trips");
  if (bad > total * MAX_BAD_TRIPS) throw broken(`${bad} of ${total} trips are unusable (unknown stop or route, bad times or duplicates)`);
  if (bad) warnings.push(`${bad} unusable trips dropped (unknown stop or route, bad times or duplicates)`);

  const numbers = new Map<string, number>();
  const patterns = [...groups.values()]
    .sort((a, b) => cmp(a.lineId, b.lineId) || a.direction - b.direction || b.stopIds.length - a.stopIds.length || cmp(a.stopIds.join(), b.stopIds.join()))
    .map((g) => {
      const prefix = `${g.lineId}:${g.direction}`;
      const n = (numbers.get(prefix) ?? 0) + 1;
      numbers.set(prefix, n);
      const patternId = `${prefix}:${n}`;
      for (const trip of g.trips) (trip as { patternId: string }).patternId = patternId;
      g.trips.sort((a, b) => a.departures[0]! - b.departures[0]! || cmp(a.id, b.id));
      return { id: patternId, ...g };
    });
  return { patterns, serviceLines };
}

function readCalendar(files: Files): CalendarRow[] {
  const days = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
  if (!files.has("calendar.txt") && !files.has("calendar_dates.txt")) throw broken("both calendar.txt and calendar_dates.txt are missing");
  const t = table(files, "calendar", ["service_id", ...days, "start_date", "end_date"]);
  if (!t) return [];
  const [id, start, end] = ["service_id", "start_date", "end_date"].map(t.col) as number[];
  const cols = days.map(t.col);
  const out: CalendarRow[] = [];
  for (const row of t.rows) {
    const s = parseGtfsDate(field(row, start!));
    const e = parseGtfsDate(field(row, end!));
    if (!field(row, id!) || !s || !e) throw broken("calendar.txt has a row without a service or valid dates");
    out.push({ serviceId: own(field(row, id!)), days: cols.map((c) => field(row, c) === "1"), start: s, end: e });
  }
  return out;
}

function readExceptions(files: Files): CalendarException[] {
  const t = table(files, "calendar_dates", ["service_id", "date", "exception_type"]);
  if (!t) return [];
  const [id, date, type] = ["service_id", "date", "exception_type"].map(t.col) as number[];
  const out: CalendarException[] = [];
  for (const row of t.rows) {
    const d = parseGtfsDate(field(row, date!));
    const kind = field(row, type!);
    if (!field(row, id!) || !d || (kind !== "1" && kind !== "2")) throw broken("calendar_dates.txt has an invalid row");
    out.push({ serviceId: own(field(row, id!)), date: d, added: kind === "1" });
  }
  return out;
}

function readFeedInfo(files: Files): { start: IsoDate | null; end: IsoDate | null; version: string | null } {
  const t = table(files, "feed_info", []);
  const row = t && [...t.rows][0];
  if (!t || !row) return { start: null, end: null, version: null };
  return {
    start: parseGtfsDate(field(row, t.col("feed_start_date"))),
    end: parseGtfsDate(field(row, t.col("feed_end_date"))),
    version: own(field(row, t.col("feed_version"))) || null,
  };
}

function readFares(files: Files, warnings: string[]): Map<string, Fare[]> {
  const out = new Map<string, Fare[]>();
  const attrs = table(files, "fare_attributes", ["fare_id", "price", "currency_type"]);
  const rules = table(files, "fare_rules", ["fare_id"]);
  if (!attrs || !rules) return out; // STCP publishes no fares
  const fares = new Map<string, Fare>();
  const [id, price, currency] = ["fare_id", "price", "currency_type"].map(attrs.col) as number[];
  for (const row of attrs.rows) {
    const p = Number(field(row, price!) || NaN);
    if (!field(row, id!) || !Number.isFinite(p)) throw broken("fare_attributes.txt has an invalid row");
    fares.set(field(row, id!), { id: own(field(row, id!)), price: p, currency: own(field(row, currency!)) });
  }
  const [fare, origin, destination] = ["fare_id", "origin_id", "destination_id"].map(rules.col) as number[];
  let skipped = 0;
  for (const row of rules.rows) {
    const f = fares.get(field(row, fare!));
    const from = field(row, origin!);
    const to = field(row, destination!);
    if (!f || !from || !to) {
      skipped++;
      continue;
    }
    const key = fareKey(from, to);
    const list = out.get(key) ?? [];
    if (!list.includes(f)) list.push(f);
    out.set(own(key), list);
  }
  for (const list of out.values()) list.sort((a, b) => a.price - b.price || cmp(a.id, b.id));
  if (skipped) warnings.push(`${skipped} fare rules are not zone-to-zone and are ignored`);
  return out;
}

function readTransfers(files: Files, stopOf: Map<string, string>): Transfer[] {
  const t = table(files, "transfers", ["from_stop_id", "to_stop_id"]);
  if (!t) return [];
  const [from, to, type, min] = ["from_stop_id", "to_stop_id", "transfer_type", "min_transfer_time"].map(t.col) as number[];
  const out: Transfer[] = [];
  for (const row of t.rows) {
    const a = stopOf.get(field(row, from!));
    const b = stopOf.get(field(row, to!));
    if (a === undefined || b === undefined) continue;
    const m = field(row, min!);
    out.push({ fromStopId: a, toStopId: b, type: Number(field(row, type!) || 0), minSeconds: m ? Number(m) : null });
  }
  return out;
}
