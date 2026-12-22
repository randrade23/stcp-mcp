/** The planner's Pareto set against an exhaustive search of small random networks (fixed seeds). */
import { describe, expect, it } from "vitest";
import { emptySnapshot, liveKey, type LiveRun } from "../src/services/live/types.js";
import type { Network, Route, RTrip, Walk } from "../src/services/planner/network.js";
import { withLive } from "../src/services/planner/overlay.js";
import type { Endpoint, SearchOptions } from "../src/services/planner/raptor.js";
import { search } from "../src/services/planner/search.js";

const OPTIONS: SearchOptions = { minChangeSeconds: 120, maxChangeWaitSeconds: 100_000 };
const STOPS = 10;
const T0 = 1000;
const UNTIL = 9000;

function random(seed: number) {
  let a = seed;
  return (n: number) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) % n);
  };
}

function network(rand: (n: number) => number): Network {
  const routes: Route[] = [];
  for (let l = 0; l < 5; l++) {
    const stops: number[] = [];
    const length = 3 + rand(4);
    while (stops.length < length) {
      const s = rand(STOPS);
      if (!stops.includes(s)) stops.push(s);
    }
    // One FIFO route per trip is the simplest way to allow overtaking.
    for (let t = 0; t < 6; t++) {
      let at = T0 + 60 * rand(150);
      const times = stops.map(() => {
        const x = at;
        at += 60 * (1 + rand(6));
        return x;
      });
      const trip: RTrip = { id: `${l}-${t}`, line: `${l}`, headsign: "", serviceDate: "2026-12-21", base: 0, arr: times, dep: times, uncertainFrom: times.length };
      routes.push({ stops, trips: [trip] });
    }
  }
  const footpaths: Walk[][] = Array.from({ length: STOPS }, () => []);
  for (let i = 0; i < 4; i++) {
    const [a, b] = [rand(STOPS), rand(STOPS)];
    if (a === b || footpaths[a]!.some((w) => w.to === b)) continue;
    const seconds = 60 * (1 + rand(5));
    footpaths[a]!.push({ to: b, seconds, metres: seconds });
    footpaths[b]!.push({ to: a, seconds, metres: seconds });
  }
  const stopRoutes: [number, number][][] = Array.from({ length: STOPS }, () => []);
  routes.forEach((r, ri) => r.stops.forEach((s, pos) => stopRoutes[s]!.push([ri, pos])));
  return {
    stops: Array.from({ length: STOPS }, (_, i) => ({ id: `${i}`, name: `${i}`, lat: 0, lon: 0, zone: null })),
    stopIndex: new Map(),
    routes,
    stopRoutes,
    footpaths,
  };
}

type Key = [leave: number, arrive: number, rides: number];

/** Every journey of up to `maxRides` buses, then those no other beats. */
function exhaustive(net: Network, origin: Endpoint, dest: Endpoint, maxRides: number): string[] {
  const all: Key[] = [];
  const ride = (stop: number, ready: number, leave: number | null, access: number, rides: number) => {
    for (const [r, pos] of net.stopRoutes[stop]!) {
      const route = net.routes[r]!;
      const trip = route.trips[0]!;
      const dep = trip.dep[pos]!;
      if (pos === route.stops.length - 1 || dep < ready) continue;
      if (leave !== null && dep > ready + OPTIONS.maxChangeWaitSeconds) continue;
      const left = leave ?? dep - access;
      for (let p = pos + 1; p < route.stops.length; p++) {
        const s = route.stops[p]!;
        const arr = trip.arr[p]!;
        const egress = dest.get(s);
        if (egress) all.push([left, arr + egress[0], rides + 1]);
        if (rides + 1 >= maxRides) continue;
        ride(s, arr + OPTIONS.minChangeSeconds, left, 0, rides + 1);
        for (const w of net.footpaths[s]!) ride(w.to, arr + OPTIONS.minChangeSeconds + w.seconds, left, 0, rides + 1);
      }
    }
  };
  for (const [s, [walk]] of origin) ride(s, T0 + walk, null, walk, 0);
  const uniq = [...new Map(all.map((k) => [k.join(), k])).values()];
  return uniq
    .filter((a) => !uniq.some((b) => b !== a && b[0] >= a[0] && b[1] <= a[1] && b[2] <= a[2]))
    .filter((a) => a[0] <= UNTIL)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2])
    .map((k) => k.join());
}

describe("Pareto set", () => {
  it("is the exhaustive one on random networks, for one destination and several at once", () => {
    let compared = 0;
    for (let seed = 1; seed <= 250; seed++) {
      const rand = random(seed);
      const net = network(rand);
      const origin: Endpoint = new Map([[rand(STOPS), [0, 0]]]);
      origin.set(rand(STOPS), [60 * rand(8), 1]);
      const dests: Endpoint[] = Array.from({ length: 3 }, () => new Map([[rand(STOPS), [60 * rand(4), 0] as [number, number]]]));
      const maxRides = 1 + rand(3);
      const window = { from: T0, until: UNTIL, maxRides, limit: 1000 };
      const together = search(net, origin, dests, window, OPTIONS);
      dests.forEach((dest, d) => {
        const want = exhaustive(net, origin, dest, maxRides);
        const got = together[d]!.map((x) => `${x.leave},${x.arrive},${x.rides}`);
        expect(got, `seed ${seed}, destination ${d}`).toEqual(want);
        compared += want.length;
        // A small limit stops searching early and must still give the first options.
        const few = search(net, origin, [dest], { ...window, limit: 2 }, OPTIONS)[0]!;
        expect(few.map((x) => `${x.leave},${x.arrive},${x.rides}`), `seed ${seed}, limit`).toEqual(want.slice(0, 2));
      });
    }
    expect(compared).toBeGreaterThan(1000);
  }, 30_000); // a second or two alone, much longer on a busy machine
});

/** A trip as the rules say it runs, worked out apart from the overlay: where it may be boarded and when it calls. */
interface Expected {
  stops: number[];
  times: number[];
  boardFrom: number;
}

const NOW_S = 100_000;

/** Random trips, some with a bus on them (early, late or too old to estimate), some not seen, plus live-only buses. */
function liveCase(rand: (n: number) => number) {
  const routes: Route[] = [];
  const expected: Expected[] = [];
  const byTrip = new Map<string, LiveRun>();
  const runs: LiveRun[] = [];
  const drop = rand(2) === 0;
  const stops = Array.from({ length: STOPS }, (_, i) => ({ id: `${i}`, name: `${i}`, lat: 0, lon: 0, zone: null }));

  const run = (path: number[], planned: number[], match: "trip-id" | "profile", id: string) => {
    // Where the bus is by the clock, give or take a stop.
    const due = planned.findIndex((t) => t >= NOW_S);
    const next = Math.max(0, Math.min(path.length - 1, (due < 0 ? path.length - 1 : due) + rand(3) - 1));
    const stale = rand(5) === 0;
    const delay = 60 * (rand(24) - 3);
    const times = planned.map((t, p) => (p >= next && !stale ? t + delay : t));
    expected.push({ stops: path, times, boardFrom: next });
    return {
      fix: { tripId: id, fixAt: NOW_S * 1000 },
      match,
      serviceDate: "2026-12-21",
      reference: { stopIds: path.map(String), lineId: "x", headsign: "" },
      nextIndex: next,
      etas: times.map((t, p) => (p >= next && !stale ? t * 1000 : null)),
      scheduled: planned.map((t) => t * 1000),
    } as unknown as LiveRun;
  };
  const path = () => {
    const out: number[] = [];
    const length = 3 + rand(4);
    while (out.length < length) {
      const s = rand(STOPS);
      if (!out.includes(s)) out.push(s);
    }
    return out;
  };

  for (let l = 0; l < 4; l++) {
    const way = path();
    const hops = way.map((_, i) => (i ? 60 * (1 + rand(6)) : 0));
    let start = NOW_S - 1800 + 60 * rand(10);
    const trips: RTrip[] = [];
    for (let n = 0; n < 6; n++, start += 60 * (3 + rand(20))) {
      let at = start;
      const times = hops.map((h) => (at += h));
      const id = `${l}-${n}`;
      trips.push({ id, line: `${l}`, headsign: "", serviceDate: "2026-12-21", base: 0, arr: times, dep: times, uncertainFrom: times.length });
      if (rand(2) === 0) byTrip.set(liveKey("2026-12-21", id), run(way, times, "trip-id", id));
      else if (!(drop && times[0]! < NOW_S - 600 && times.at(-1)! > NOW_S)) expected.push({ stops: way, times, boardFrom: 0 });
    }
    routes.push({ stops: way, trips });
  }
  for (let n = 0; n < 3; n++) {
    const way = path();
    let at = NOW_S - 600 + 60 * rand(30);
    const times = way.map(() => (at += 60 * (1 + rand(5))));
    runs.push(run(way, times, "profile", `only-${n}`));
  }

  const stopRoutes: [number, number][][] = Array.from({ length: STOPS }, () => []);
  routes.forEach((r, ri) => r.stops.forEach((s, pos) => stopRoutes[s]!.push([ri, pos])));
  const net: Network = { stops, stopIndex: new Map(stops.map((s, i) => [s.id, i])), routes, stopRoutes, footpaths: Array.from({ length: STOPS }, () => []) };
  const status = { ...emptySnapshot(NOW_S * 1000).status, available: true };
  const snap = { ...emptySnapshot(NOW_S * 1000), status, runs, byTrip, matchesTimetable: drop ? false : null };
  return { net, snap, expected };
}

function exhaustiveLive(expected: Expected[], origin: number, dest: number, maxRides: number, until: number): string[] {
  const all: Key[] = [];
  const ride = (stop: number, ready: number, leave: number | null, rides: number) => {
    for (const trip of expected) {
      for (let pos = trip.boardFrom; pos < trip.stops.length - 1; pos++) {
        const dep = trip.times[pos]!;
        if (trip.stops[pos] !== stop || dep < ready || (leave !== null && dep > ready + OPTIONS.maxChangeWaitSeconds)) continue;
        for (let p = pos + 1; p < trip.stops.length; p++) {
          const arr = trip.times[p]!;
          if (trip.stops[p] === dest) all.push([leave ?? dep, arr, rides + 1]);
          if (rides + 1 < maxRides) ride(trip.stops[p]!, arr + OPTIONS.minChangeSeconds, leave ?? dep, rides + 1);
        }
      }
    }
  };
  ride(origin, NOW_S, null, 0);
  const uniq = [...new Map(all.map((k) => [k.join(), k])).values()];
  return uniq
    .filter((a) => !uniq.some((b) => b !== a && b[0] >= a[0] && b[1] <= a[1] && b[2] <= a[2]))
    .filter((a) => a[0] <= until)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2])
    .map((k) => k.join());
}

describe("Pareto set with buses on the road", () => {
  it("is the exhaustive one over the trips as the rules say they run", () => {
    let compared = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const rand = random(seed);
      const { net, snap, expected } = liveCase(rand);
      const overlaid = withLive(net, snap, NOW_S).net;
      const [origin, dest] = [rand(STOPS), rand(STOPS)];
      if (origin === dest) continue;
      const maxRides = 1 + rand(3);
      const until = NOW_S + 7200;
      const got = search(overlaid, new Map([[origin, [0, 0]]]), [new Map([[dest, [0, 0]]])], { from: NOW_S, until, maxRides, limit: 1000 }, OPTIONS)[0]!;
      const want = exhaustiveLive(expected, origin, dest, maxRides, until);
      expect(got.map((x) => `${x.leave},${x.arrive},${x.rides}`), `seed ${seed}`).toEqual(want);
      compared += want.length;
      // The network the overlay started from is untouched.
      expect(net.routes.every((r) => r.trips.length === 6)).toBe(true);
    }
    expect(compared).toBeGreaterThan(300);
  }, 30_000);
});
