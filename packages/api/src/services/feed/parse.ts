import { UpstreamError } from "../../lib/errors.js";
import { cmp } from "../../lib/text.js";
import { type CalendarException, type CalendarRow, ServiceCalendar } from "./calendar.js";
import { csvRecords } from "./csv.js";
import { fareKey, Timetable } from "./timetable.js";
import type { Fare, IsoDate, Line, Pattern, Stop, Transfer, Trip } from "./types.js";
import { MAX_UNZIPPED_BYTES, unzipText } from "./zip.js";

const FILES = new Set(
  ["stops", "routes", "trips", "stop_times", "calendar", "calendar_dates", "fare_attributes", "fare_rules", "shapes", "transfers", "feed_info"].map(
    (n) => `${n}.txt`,
  ),
);

/** Beyond this share of unusable trips the feed is treated as broken rather than trimmed. */
const MAX_BAD_TRIPS = 0.01;

const broken = (what: string) => new UpstreamError(`The GTFS feed cannot be used: ${what}.`);

/** V8 keeps a whole file alive behind a substring of it; this copies the few strings we keep. */
const own = (s: string) => Buffer.from(s).toString();

interface Table {
  rows: Iterable<string[]>;
  /** Column index, -1 if absent. */
  col: (name: string) => number;
}

/** Reads a file's header and checks the columns we depend on. Undefined if an optional file is absent. */
function table(files: Map<string, string>, name: string, required: string[]): Table | undefined {
  const text = files.get(`${name}.txt`);
  if (text === undefined) return undefined;
  const records = csvRecords(text);
  const header = (records.next().value as string[] | undefined)?.map((h) => h.trim()) ?? [];
  for (const c of required) if (!header.includes(c)) throw broken(`${name}.txt has no "${c}" column`);
  return { rows: records, col: (c) => header.indexOf(c) };
}

function mustTable(files: Map<string, string>, name: string, required: string[]): Table {
  const t = table(files, name, required);
  if (!t) throw broken(`${name}.txt is missing`);
  return t;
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

/** Parses and indexes one GTFS zip. Throws UpstreamError on anything that would make answers wrong. */
export function parseFeed(zip: Uint8Array, maxUnzippedBytes = MAX_UNZIPPED_BYTES): Timetable {
  const files = unzipText(zip, FILES, maxUnzippedBytes);
  try {
    return build(files);
  } catch (e) {
    if (e instanceof UpstreamError) throw e;
    throw broken("a file is not well-formed");
  }
}

function build(files: Map<string, string>): Timetable {
  const warnings: string[] = [];
  const { stops, stopOf } = readStops(files);
  const { lines, lineOfRoute } = readLines(files);
  const times = readStopTimes(files, stopOf);
  const { patterns, serviceLines } = readTrips(files, times, lineOfRoute, stops, warnings);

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
  const overrides = calendar.holidayOverrides(range.from, range.until);
  for (const serviceId of [...new Set(overrides.map((o) => o.serviceId))].sort()) {
    const dates = overrides.filter((o) => o.serviceId === serviceId).map((o) => o.date);
    warnings.push(
      `service ${serviceId} (line ${[...serviceLines.get(serviceId)!].sort().join(", ")}) is ignored on ${dates.join(", ")}: ` +
        "the feed runs the Sunday timetable on these weekdays but does not remove it, and it never runs on Sundays",
    );
  }

  return new Timetable({
    stops: [...stops.values()],
    lines,
    patterns,
    fares: readFares(files, warnings),
    transfers: readTransfers(files, stopOf),
    shapes: readShapes(files),
    calendar,
    validFrom: range.from,
    validUntil: range.until,
    version: info.version,
    warnings,
  });
}

function readStops(files: Map<string, string>): { stops: Map<string, Stop>; stopOf: Map<string, string> } {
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

function readLines(files: Map<string, string>): { lines: Line[]; lineOfRoute: Map<string, string> } {
  const t = mustTable(files, "routes", ["route_id", "route_short_name"]);
  const [id, short, color, text] = ["route_id", "route_short_name", "route_color", "route_text_color"].map(t.col) as number[];
  const byId = new Map<string, { id: string; routeIds: string[]; color: string | null; textColor: string | null }>();
  const lineOfRoute = new Map<string, string>();
  const hex = (s: string) => (/^[0-9a-f]{6}$/i.test(s) ? `#${s.toUpperCase()}` : null);
  for (const row of t.rows) {
    const routeId = own(field(row, id!));
    if (!routeId) continue;
    const lineId = own(field(row, short!)) || routeId;
    lineOfRoute.set(routeId, lineId);
    let line = byId.get(lineId);
    if (!line) byId.set(lineId, (line = { id: lineId, routeIds: [], color: hex(field(row, color!)), textColor: hex(field(row, text!)) }));
    line.routeIds.push(routeId);
  }
  for (const l of byId.values()) l.routeIds.sort(cmp);
  return { lines: [...byId.values()], lineOfRoute };
}

interface Stops {
  seq: number[];
  stop: string[];
  arr: number[];
  dep: number[];
  bad: boolean;
}

function readStopTimes(files: Map<string, string>, stopOf: Map<string, string>): Map<string, Stops> {
  const t = mustTable(files, "stop_times", ["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"]);
  const [trip, arr, dep, stop, seq] = ["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"].map(t.col) as number[];
  const out = new Map<string, Stops>();
  for (const row of t.rows) {
    const tripId = field(row, trip!);
    let s = out.get(tripId);
    if (!s) out.set(own(tripId), (s = { seq: [], stop: [], arr: [], dep: [], bad: false }));
    const a = parseGtfsTime(field(row, arr!) || field(row, dep!));
    const d = parseGtfsTime(field(row, dep!) || field(row, arr!));
    const stopId = stopOf.get(field(row, stop!));
    const n = Number(field(row, seq!) || NaN);
    if (a === null || d === null || stopId === undefined || !Number.isInteger(n)) {
      s.bad = true;
      continue;
    }
    s.seq.push(n);
    s.stop.push(stopId);
    s.arr.push(a);
    s.dep.push(d);
  }
  return out;
}

function readTrips(
  files: Map<string, string>,
  times: Map<string, Stops>,
  lineOfRoute: Map<string, string>,
  stops: Map<string, Stop>,
  warnings: string[],
): { patterns: Pattern[]; serviceLines: Map<string, Set<string>> } {
  const t = mustTable(files, "trips", ["trip_id", "route_id", "service_id"]);
  const [id, route, service, headsign, direction, shape, wheel] = ["trip_id", "route_id", "service_id", "trip_headsign", "direction_id", "shape_id", "wheelchair_accessible"].map(
    t.col,
  ) as number[];
  const strings = new Map<string, string>();
  const intern = (s: string) => strings.get(s) ?? (strings.set((s = own(s)), s), s);
  const groups = new Map<string, { lineId: string; direction: 0 | 1; stopIds: string[]; trips: Trip[] }>();
  const serviceLines = new Map<string, Set<string>>();
  const seen = new Set<string>();
  let total = 0;
  let bad = 0;

  for (const row of t.rows) {
    total++;
    const tripId = field(row, id!);
    const routeId = field(row, route!);
    const serviceId = field(row, service!);
    const lineId = lineOfRoute.get(routeId);
    const st = times.get(tripId);
    if (!tripId || !serviceId || lineId === undefined || seen.has(tripId) || !st || st.bad || st.seq.length < 2) {
      bad++;
      continue;
    }
    seen.add(tripId);
    const order = st.seq.map((_, i) => i).sort((a, b) => st.seq[a]! - st.seq[b]!);
    const stopIds = order.map((i) => st.stop[i]!);
    const arrivals = Int32Array.from(order, (i) => st.arr[i]!);
    const departures = Int32Array.from(order, (i) => st.dep[i]!);
    if (departures.some((d, i) => d < arrivals[i]! || (i > 0 && arrivals[i]! < departures[i - 1]!))) {
      bad++;
      continue;
    }
    const dir = field(row, direction!) === "1" ? 1 : 0;
    const key = `${lineId}\n${dir}\n${stopIds.join(",")}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { lineId, direction: dir, stopIds, trips: [] }));
    const w = field(row, wheel!);
    g.trips.push({
      id: own(tripId),
      lineId,
      routeId: intern(routeId),
      patternId: "",
      direction: dir,
      serviceId: intern(serviceId),
      headsign: intern(field(row, headsign!)) || stops.get(stopIds.at(-1)!)!.name,
      shapeId: intern(field(row, shape!)) || null,
      wheelchairAccessible: w === "1" ? true : w === "2" ? false : null,
      stopIds: g.stopIds,
      arrivals,
      // arrival equals departure almost everywhere: share the array then.
      departures: departures.every((d, i) => d === arrivals[i]) ? arrivals : departures,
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

function readCalendar(files: Map<string, string>): CalendarRow[] {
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

function readExceptions(files: Map<string, string>): CalendarException[] {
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

function readFeedInfo(files: Map<string, string>): { start: IsoDate | null; end: IsoDate | null; version: string | null } {
  const t = table(files, "feed_info", []);
  const row = t && [...t.rows][0];
  if (!t || !row) return { start: null, end: null, version: null };
  return {
    start: parseGtfsDate(field(row, t.col("feed_start_date"))),
    end: parseGtfsDate(field(row, t.col("feed_end_date"))),
    version: own(field(row, t.col("feed_version"))) || null,
  };
}

function readFares(files: Map<string, string>, warnings: string[]): Map<string, Fare[]> {
  const out = new Map<string, Fare[]>();
  const attrs = table(files, "fare_attributes", ["fare_id", "price", "currency_type"]);
  const rules = table(files, "fare_rules", ["fare_id"]);
  if (!attrs || !rules) {
    warnings.push("the feed has no fare tables");
    return out;
  }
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

function readTransfers(files: Map<string, string>, stopOf: Map<string, string>): Transfer[] {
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

function readShapes(files: Map<string, string>): Map<string, [number, number][]> {
  const t = table(files, "shapes", ["shape_id", "shape_pt_lat", "shape_pt_lon", "shape_pt_sequence"]);
  const points = new Map<string, [number, number, number][]>();
  if (t) {
    const [id, lat, lon, seq] = ["shape_id", "shape_pt_lat", "shape_pt_lon", "shape_pt_sequence"].map(t.col) as number[];
    for (const row of t.rows) {
      const key = field(row, id!);
      let list = points.get(key);
      if (!list) points.set(own(key), (list = []));
      list.push([Number(field(row, seq!)), Number(field(row, lat!)), Number(field(row, lon!))]);
    }
  }
  return new Map([...points].map(([k, v]) => [k, v.sort((a, b) => a[0] - b[0]).map(([, y, x]) => [y, x] as [number, number])]));
}
