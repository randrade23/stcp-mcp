import { haversineMeters } from "../../lib/geo.js";
import { cmp } from "../../lib/text.js";
import { serviceDayStart } from "../../lib/time.js";
import { DAY_SECONDS, type FeedForDate, type Stop, type Trip } from "../feed/index.js";
import { uncertainFrom } from "../notices.js";

/** The routing network of one query date: everything in it is indexed in a fixed order, so searches are deterministic. */

export interface RTrip {
  id: string;
  line: string;
  headsign: string;
  serviceDate: string;
  /**
   * The time at position p is `base + arr[p]`, in epoch seconds. A published trip shares the feed's own arrays
   * (base = the start of its service day), so a network costs little more than its indexes.
   */
  base: number;
  arr: ArrayLike<number>;
  dep: ArrayLike<number>;
  /** The first position a service notice makes uncertain; the number of positions if none. */
  uncertainFrom: number;
  /** Set on a trip carrying live times: its timetable times, and the first position with an estimate. */
  live?: { planned: RTrip; from: number };
}

export const arrAt = (t: RTrip, p: number) => t.base + t.arr[p]!;
export const depAt = (t: RTrip, p: number) => t.base + t.dep[p]!;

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
}

export interface WalkModel {
  walkSpeedMps: number;
  /** Straight-line distance x this = walking distance. */
  detourFactor: number;
  /** A change may walk to another stop up to this far (straight line). */
  transferRadiusM: number;
  /** Stops this close stand at the same spot: no walking between them. */
  sameSpotM: number;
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

  // Trips grouped by exact stop sequence. Trips of a pattern share their stop array, so each is spelled out once.
  const keys = new Map<readonly string[], string>();
  const groups = new Map<string, { stops: number[]; trips: RTrip[] }>();
  for (const day of days) {
    const base = serviceDayStart(day.date) / 1000;
    for (const trip of day.timetable.tripsOn(day.date)) {
      // Of the day before, only what is still running after midnight.
      if (trip.stopIds.length < 2 || (day === previous && trip.arrivals.at(-1)! < DAY_SECONDS)) continue;
      let key = keys.get(trip.stopIds);
      if (key === undefined) keys.set(trip.stopIds, (key = trip.stopIds.join(">")));
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { stops: trip.stopIds.map((s) => stopIndex.get(s)!), trips: [] }));
      g.trips.push(rtrip(trip, day.date, base));
    }
  }
  const routes: Route[] = [];
  for (const key of [...groups.keys()].sort(cmp)) {
    const g = groups.get(key)!;
    for (const trips of splitFifo(g.trips)) routes.push({ stops: g.stops, trips });
  }

  const stopRoutes: [number, number][][] = stops.map(() => []);
  routes.forEach((r, ri) => r.stops.forEach((s, pos) => stopRoutes[s]!.push([ri, pos])));

  return { stops, stopIndex, routes, stopRoutes, footpaths: footpaths(stops, model) };
}

const rtrip = (trip: Trip, serviceDate: string, base: number): RTrip => ({
  id: trip.id,
  line: trip.lineId,
  headsign: trip.headsign,
  serviceDate,
  base,
  arr: trip.arrivals,
  dep: trip.departures,
  uncertainFrom: uncertainFrom(trip, serviceDate),
});

/** Walking links between stops within the transfer radius, found through a grid of cells wider than it. */
function footpaths(stops: readonly Stop[], model: WalkModel): Walk[][] {
  // Degrees of latitude and longitude that are at least the radius anywhere in mainland Portugal.
  const dLat = model.transferRadiusM / 110_000;
  const dLon = model.transferRadiusM / 80_000;
  const grid = new Map<string, number[]>();
  const cell = stops.map((s) => [Math.floor(s.lat / dLat), Math.floor(s.lon / dLon)] as const);
  cell.forEach(([y, x], i) => {
    const k = `${y}:${x}`;
    const g = grid.get(k);
    if (g) g.push(i);
    else grid.set(k, [i]);
  });
  return stops.map((a, i) => {
    const out: Walk[] = [];
    const [y, x] = cell[i]!;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (const j of grid.get(`${y + dy}:${x + dx}`) ?? []) {
          const b = stops[j]!;
          if (i === j) continue;
          const d = haversineMeters(a.lat, a.lon, b.lat, b.lon);
          if (d <= model.sameSpotM) out.push({ to: j, seconds: 0, metres: 0 });
          else if (d <= model.transferRadiusM) out.push({ to: j, seconds: walkSeconds(d, model), metres: walkMetres(d, model) });
        }
      }
    }
    return out.sort((p, q) => p.to - q.to);
  });
}

/** Orders the trips of one stop sequence and splits them so that no trip of a group overtakes another. */
export function splitFifo(trips: RTrip[]): RTrip[][] {
  const sorted = [...trips].sort((a, b) => depAt(a, 0) - depAt(b, 0) || cmp(a.id, b.id) || cmp(a.serviceDate, b.serviceDate));
  const subs: RTrip[][] = [];
  for (const r of sorted) {
    const fits = subs.find((sub) => {
      const last = sub[sub.length - 1]!;
      for (let i = 0; i < r.dep.length; i++) if (depAt(r, i) < depAt(last, i) || arrAt(r, i) < arrAt(last, i)) return false;
      return true;
    });
    if (fits) fits.push(r);
    else subs.push([r]);
  }
  return subs;
}
