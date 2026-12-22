/** The planner's Pareto set against an exhaustive search of small random networks (fixed seeds). */
import { describe, expect, it } from "vitest";
import type { Network, Route, RTrip, Walk } from "../src/services/planner/network.js";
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
      const trip: RTrip = { id: `${l}-${t}`, line: `${l}`, headsign: "", serviceDate: "2026-12-21", arr: times, dep: times, uncertainFrom: times.length };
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
    transferPoints: new Set([0, 1]),
  };
}

type Key = [leave: number, arrive: number, rides: number];

/** Every journey of up to `maxRides` trains, then those no other beats. */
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
