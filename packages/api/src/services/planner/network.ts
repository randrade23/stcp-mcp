import { haversineMeters } from "../../lib/geo.js";
import { cmp } from "../../lib/text.js";
import { serviceDayStart } from "../../lib/time.js";
import { uncertainFrom } from "../notices.js";
import { DAY_SECONDS, type FeedForDate, type Stop, type Trip } from "../feed/index.js";

/** The routing network of one query date: everything in it is indexed in a fixed order, so searches are deterministic. */

export interface RTrip {
  id: string;
  line: string;
  headsign: string;
  serviceDate: string;
  /** Epoch seconds at each position of the route. */
  arr: number[];
  dep: number[];
  /** The first position a service notice makes uncertain; the number of positions if none. */
  uncertainFrom: number;
}

export interface Route {
  stops: number[];
  /** FIFO: no trip overtakes another, so the earliest catchable trip can be found by binary search. */
  trips: RTrip[];
}

export interface Walk {
  to: number;
  seconds: number;
  metres: number;
}

export interface Network {
  stops: Stop[];
  stopIndex: Map<string, number>;
  routes: Route[];
  /** stop -> [route, position] */
  stopRoutes: [number, number][][];
  footpaths: Walk[][];
  /** Stops the feed's transfers.txt names as places to change. */
  transferPoints: Set<number>;
}

export interface WalkModel {
  walkSpeedMps: number;
  /** Straight-line distance x this = walking distance. */
  detourFactor: number;
  /** A change may walk to another stop up to this far (straight line). */
  transferRadiusM: number;
}

export const walkMetres = (straightM: number, m: WalkModel) => Math.round(straightM * m.detourFactor);
export const walkSeconds = (straightM: number, m: WalkModel) => Math.round((straightM * m.detourFactor) / m.walkSpeedMps);

/** The feeds behind one query date D: D-1 (trips running past midnight), D, and D+1 (the next morning). */
export interface NetworkFeeds {
  previous: FeedForDate | null;
  current: FeedForDate;
  next: FeedForDate | null;
}

export function buildNetwork({ previous, current, next }: NetworkFeeds, model: WalkModel): Network {
  const days = [previous, current, next].filter((d) => d !== null);
  const byId = new Map<string, Stop>();
  // The query date's feed last, so its names and coordinates win.
  for (const d of [...days.filter((d) => d !== current), current]) for (const s of d.timetable.stops) byId.set(s.id, s);
  const stops = [...byId.values()].sort((a, b) => cmp(a.id, b.id));
  const stopIndex = new Map(stops.map((s, i) => [s.id, i]));

  // Trips grouped by exact stop sequence.
  const groups = new Map<string, { stops: number[]; trips: RTrip[] }>();
  for (const day of days) {
    const start = serviceDayStart(day.date) / 1000;
    for (const trip of day.timetable.tripsOn(day.date)) {
      // Of the day before, only what is still running after midnight.
      if (trip.stopIds.length < 2 || (day === previous && trip.arrivals.at(-1)! < DAY_SECONDS)) continue;
      add(groups, stopIndex, trip, day.date, start);
    }
  }
  const routes: Route[] = [];
  for (const key of [...groups.keys()].sort(cmp)) {
    const g = groups.get(key)!;
    for (const trips of splitFifo(g.trips)) routes.push({ stops: g.stops, trips });
  }

  const stopRoutes: [number, number][][] = stops.map(() => []);
  routes.forEach((r, ri) => r.stops.forEach((s, pos) => stopRoutes[s]!.push([ri, pos])));

  const footpaths = stops.map((a, i) => {
    const out: Walk[] = [];
    stops.forEach((b, j) => {
      if (i === j) return;
      const d = haversineMeters(a.lat, a.lon, b.lat, b.lon);
      if (d <= model.transferRadiusM) out.push({ to: j, seconds: walkSeconds(d, model), metres: walkMetres(d, model) });
    });
    return out;
  });

  const transferPoints = new Set<number>();
  for (const t of current.timetable.transfers) {
    // Type 3 means no transfer is possible.
    const s = t.type === 3 ? undefined : stopIndex.get(t.fromStopId);
    if (s !== undefined && t.fromStopId === t.toStopId) transferPoints.add(s);
  }
  return { stops, stopIndex, routes, stopRoutes, footpaths, transferPoints };
}

function add(
  groups: Map<string, { stops: number[]; trips: RTrip[] }>,
  stopIndex: Map<string, number>,
  trip: Trip,
  serviceDate: string,
  start: number,
): void {
  const key = trip.stopIds.join(">");
  let g = groups.get(key);
  if (!g) groups.set(key, (g = { stops: trip.stopIds.map((s) => stopIndex.get(s)!), trips: [] }));
  g.trips.push({
    id: trip.id,
    line: trip.lineId,
    headsign: trip.headsign,
    serviceDate,
    arr: Array.from(trip.arrivals, (s) => start + s),
    dep: Array.from(trip.departures, (s) => start + s),
    uncertainFrom: uncertainFrom(trip, serviceDate),
  });
}

/** Orders the trips of one stop sequence and splits them so that no trip of a group overtakes another. */
function splitFifo(trips: RTrip[]): RTrip[][] {
  const sorted = [...trips].sort((a, b) => a.dep[0]! - b.dep[0]! || cmp(a.id, b.id) || cmp(a.serviceDate, b.serviceDate));
  const subs: RTrip[][] = [];
  for (const r of sorted) {
    const fits = subs.find((sub) => {
      const last = sub[sub.length - 1]!;
      return r.dep.every((x, i) => x >= last.dep[i]! && r.arr[i]! >= last.arr[i]!);
    });
    if (fits) fits.push(r);
    else subs.push([r]);
  }
  return subs;
}
