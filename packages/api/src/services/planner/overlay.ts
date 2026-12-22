/**
 * The network with what the buses on the road say, for one query. Only the routes that change are copied.
 * - A trip with a bus on it runs at the bus's estimates. Stops the bus has passed get times before now, so nobody
 *   boards there. A position without an estimate keeps the last known delay, and times never go back along a trip.
 * - Buses the timetable does not have are extra trips.
 * - When the buses run another timetable, a published trip that should have left over 10 minutes ago and has no bus
 *   is left out, as on the departure boards.
 * - Trips that now overtake each other are split into separate routes again.
 */
import { NOT_SEEN_AFTER_S, absenceProves, liveOnlyRuns, positionIn } from "../departures.js";
import { liveKey, type LiveRun, type LiveSnapshot } from "../live/types.js";
import { arrAt, depAt, type Network, type Route, type RTrip, splitFifo } from "./network.js";

/** `planned` with the times of a bus that says where it is; `planned` itself when it says nothing of use. */
function liveTrip(planned: RTrip, next: number | null, etas: readonly (number | null)[], nowS: number): RTrip {
  const n = planned.dep.length;
  let first = -1;
  for (let p = next ?? 0; p < n && first < 0; p++) if (etas[p] != null) first = p;
  const boardable = next ?? Math.max(first, 0);
  if (first < 0 && boardable === 0) return planned;

  const arr = new Float64Array(n);
  const dep = new Float64Array(n);
  const passed = Math.min(nowS - 1, first < 0 ? Infinity : Math.round(etas[first]! / 1000));
  let delay = 0;
  for (let p = 0; p < n; p++) {
    let v: number;
    if (p < boardable) v = Math.min(depAt(planned, p), passed);
    else if (first >= 0 && etas[p] != null) {
      v = Math.round(etas[p]! / 1000);
      delay = v - depAt(planned, p);
    } else v = depAt(planned, p) + delay;
    const floor = p > 0 ? dep[p - 1]! : 0;
    dep[p] = Math.max(v, floor);
    // The timetable's dwell, as far as the estimate of the stop before allows.
    arr[p] = Math.max(dep[p]! - (depAt(planned, p) - arrAt(planned, p)), floor);
  }
  return { ...planned, base: 0, arr, dep, live: { planned, from: first < 0 ? n : first } };
}

const estimated = (t: RTrip) => !!t.live && t.live.from < t.dep.length;

/** The run's estimates on a trip with these stops. */
function alongTrip(run: LiveRun, stopIds: readonly string[]): { next: number | null; etas: readonly (number | null)[] } {
  const ref = run.reference?.stopIds;
  if (!ref || ref === stopIds || ref.join() === stopIds.join()) return { next: run.nextIndex, etas: run.etas };
  const at = stopIds.map((_, i) => positionIn(run, stopIds, i));
  const next = run.nextIndex === null ? -1 : at.findIndex((j) => j >= run.nextIndex!);
  return { next: next < 0 ? null : next, etas: at.map((j) => (j < 0 ? null : (run.etas[j] ?? null))) };
}

export function withLive(net: Network, snap: LiveSnapshot, nowS: number): { net: Network; liveTrips: number } {
  const routes = net.routes.slice();
  const extra: Route[] = [];
  let liveTrips = 0;
  const drop = absenceProves(snap);

  net.routes.forEach((route, ri) => {
    let trips: RTrip[] | null = null;
    let retimed = false;
    let ids: string[] | undefined;
    for (let ti = 0; ti < route.trips.length; ti++) {
      const t = route.trips[ti]!;
      const run = snap.byTrip.get(liveKey(t.serviceDate, t.id));
      let to: RTrip | null = t;
      if (run) {
        ids ??= route.stops.map((s) => net.stops[s]!.id);
        const { next, etas } = alongTrip(run, ids);
        to = liveTrip(t, next, etas, nowS);
        if (to !== t) retimed = true;
        if (estimated(to)) liveTrips++;
      } else if (drop && depAt(t, 0) < nowS - NOT_SEEN_AFTER_S && arrAt(t, t.arr.length - 1) > nowS) to = null;
      if (to !== t && !trips) trips = route.trips.slice(0, ti);
      if (to) trips?.push(to);
    }
    if (!trips) return;
    // Leaving trips out keeps the rest in order; new times may not.
    const [head = [], ...rest] = retimed ? splitFifo(trips) : [trips];
    routes[ri] = { stops: route.stops, trips: head };
    for (const sub of rest) extra.push({ stops: route.stops, trips: sub });
  });

  const added = new Map<string, { stops: number[]; trips: RTrip[] }>();
  for (const run of liveOnlyRuns(snap)) {
    const ref = run.reference!;
    const stops = ref.stopIds.map((id) => net.stopIndex.get(id));
    if (stops.length < 2 || stops.includes(undefined)) continue;
    const times = Float64Array.from(run.scheduled!, (ms) => ms / 1000);
    const planned: RTrip = {
      id: run.fix.tripId!,
      line: ref.lineId,
      headsign: ref.headsign,
      serviceDate: run.serviceDate,
      base: 0,
      arr: times,
      dep: times,
      uncertainFrom: times.length,
    };
    const trip = liveTrip(planned, run.nextIndex, run.etas, nowS);
    if (estimated(trip)) liveTrips++;
    const key = stops.join();
    let g = added.get(key);
    if (!g) added.set(key, (g = { stops: stops as number[], trips: [] }));
    g.trips.push(trip);
  }
  for (const key of [...added.keys()].sort()) {
    const g = added.get(key)!;
    for (const trips of splitFifo(g.trips)) extra.push({ stops: g.stops, trips });
  }

  if (!extra.length) return { net: { ...net, routes }, liveTrips };
  const stopRoutes = net.stopRoutes.slice();
  const copied = new Set<number>();
  for (const route of extra) {
    const ri = routes.push(route) - 1;
    route.stops.forEach((s, pos) => {
      if (!copied.has(s)) {
        copied.add(s);
        stopRoutes[s] = stopRoutes[s]!.slice();
      }
      stopRoutes[s]!.push([ri, pos]);
    });
  }
  return { net: { ...net, routes, stopRoutes }, liveTrips };
}
