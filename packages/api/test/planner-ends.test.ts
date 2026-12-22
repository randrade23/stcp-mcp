/** Walking less at a point end: the same train, boarded or left at a stop closer to it. */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Network, Route } from "../src/services/planner/network.js";
import type { Endpoint, SearchOptions } from "../src/services/planner/raptor.js";
import { search, type Window } from "../src/services/planner/search.js";
import { api, legs, type Json } from "./planner-helpers.js";

afterEach(() => vi.unstubAllGlobals());

const OPTIONS: SearchOptions = { minChangeSeconds: 120, maxChangeWaitSeconds: 3600 };
const RULE = { toleranceSeconds: 180, minSavedM: 50 };

/** One trip per line: [stop, seconds] calls. */
function network(...lines: [number, number][][]): Network {
  const routes: Route[] = lines.map((calls, i) => {
    const times = calls.map((c) => c[1]);
    return { stops: calls.map((c) => c[0]), trips: [{ id: `t${i}`, line: `${i}`, headsign: "", serviceDate: "2026-12-21", arr: times, dep: times, uncertainFrom: times.length }] };
  });
  const n = 1 + Math.max(...routes.flatMap((r) => r.stops));
  const stopRoutes: [number, number][][] = Array.from({ length: n }, () => []);
  routes.forEach((r, ri) => r.stops.forEach((s, pos) => stopRoutes[s]!.push([ri, pos])));
  return {
    stops: Array.from({ length: n }, (_, i) => ({ id: `${i}`, name: `${i}`, lat: 0, lon: 0, zone: null })),
    stopIndex: new Map(),
    routes,
    stopRoutes,
    footpaths: Array.from({ length: n }, () => []),
    transferPoints: new Set(),
  };
}

/** stop: [walk seconds, walk metres] */
const at = (stops: Record<number, [number, number]>): Endpoint => new Map(Object.entries(stops).map(([s, w]) => [Number(s), w]));

const WINDOW: Window = { from: 0, until: 5000, maxRides: 3, limit: 5 };

function run(net: Network, origin: Endpoint, dest: Endpoint, moves: { origin?: boolean; dest?: boolean } = { origin: true, dest: true }, window = WINDOW) {
  const ends = { ...RULE, origin: moves.origin ?? false, dests: [moves.dest ?? false] };
  return search(net, origin, [dest], window, OPTIONS, ends)[0]!.map((x) => ({
    leave: x.leave,
    arrive: x.arrive,
    walkM: x.walkM,
    rides: x.journey.rides.map((r) => `${net.routes[r.route]!.stops[r.boardPos]}>${net.routes[r.route]!.stops[r.alightPos]}@${r.boardPos}-${r.alightPos}`),
  }));
}

describe("destination", () => {
  // Getting off at 1 and walking 300 m arrives at 1300; stop 2 is 100 m away.
  const origin = at({ 0: [0, 0] });
  const dest = at({ 1: [300, 300], 2: [100, 100] });
  const line = (atTwo: number) => network([[0, 100], [1, 1000], [2, atTwo]]);

  it("stays on the train to a closer stop that costs no more than the tolerance", () => {
    expect(run(line(1380), origin, dest)).toEqual([{ leave: 100, arrive: 1480, walkM: 100, rides: ["0>2@0-2"] }]);
  });

  it("gets off where it arrives first when the closer stop costs a second more", () => {
    expect(run(line(1381), origin, dest)).toEqual([{ leave: 100, arrive: 1300, walkM: 300, rides: ["0>1@0-1"] }]);
  });

  it("does not move for a walk shorter by less than the minimum", () => {
    expect(run(line(1100), origin, at({ 1: [300, 300], 2: [260, 251] }))[0]!.rides).toEqual(["0>1@0-1"]);
    expect(run(line(1100), origin, at({ 1: [300, 300], 2: [260, 250] }))[0]!.rides).toEqual(["0>2@0-2"]);
  });

  it("leaves a stop end alone", () => {
    expect(run(line(1380), origin, dest, { origin: true })[0]).toMatchObject({ arrive: 1300, rides: ["0>1@0-1"] });
  });

  it("moves the last train of a journey with a change", () => {
    const net = network([[0, 100], [1, 500]], [[1, 700], [2, 1000], [3, 1150]]);
    expect(run(net, origin, at({ 2: [300, 300], 3: [100, 100] }))).toEqual([{ leave: 100, arrive: 1250, walkM: 100, rides: ["0>1@0-1", "1>3@0-2"] }]);
  });

  it("takes the first call of a line that passes the closer stop twice", () => {
    // 2 is called at on the way out and again after the loop.
    const net = network([[0, 100], [1, 1000], [2, 1100], [3, 1150], [2, 1200]]);
    expect(run(net, origin, dest)[0]).toMatchObject({ arrive: 1200, rides: ["0>2@0-2"] });
  });
});

describe("origin", () => {
  // Boarding at 1 leaves at 1000 - 300 = 700; stop 0 is 100 m away.
  const origin = at({ 0: [100, 100], 1: [300, 300] });
  const dest = at({ 2: [0, 0] });
  const line = (atZero: number) => network([[0, atZero], [1, 1000], [2, 1500]]);

  it("boards at a closer stop that means leaving no earlier than the tolerance allows", () => {
    expect(run(line(620), origin, dest)).toEqual([{ leave: 520, arrive: 1500, walkM: 100, rides: ["0>2@0-2"] }]);
    expect(run(line(619), origin, dest)).toEqual([{ leave: 700, arrive: 1500, walkM: 300, rides: ["1>2@1-2"] }]);
  });

  it("never asks to leave before the time asked for", () => {
    const from = (t: number) => run(line(620), origin, dest, undefined, { ...WINDOW, from: t })[0]!;
    expect(from(520)).toMatchObject({ leave: 520, walkM: 100 });
    expect(from(521)).toMatchObject({ leave: 700, walkM: 300 });
  });

  it("leaves a stop end alone", () => {
    expect(run(line(620), origin, dest, { dest: true })[0]).toMatchObject({ leave: 700, rides: ["1>2@1-2"] });
  });

  it("boards further along when that is the shorter walk and the raw search did not", () => {
    // Walking to 1 is shorter, but its train is caught earlier at 0 by leaving later.
    const net = network([[0, 1000], [1, 1100], [2, 1500]]);
    expect(run(net, at({ 0: [100, 300], 1: [250, 100] }), dest)[0]).toMatchObject({ leave: 850, walkM: 100, rides: ["1>2@1-2"] });
  });

  it("takes the later call of a line that passes the closer stop twice", () => {
    const net = network([[0, 850], [3, 900], [0, 950], [1, 1000], [2, 1500]]);
    expect(run(net, origin, dest)).toEqual([{ leave: 850, arrive: 1500, walkM: 100, rides: ["0>2@2-4"] }]);
  });
});

describe("comparing options as moved", () => {
  it("drops one the move leaves beaten, and keeps no two the same", () => {
    const origin = at({ 0: [0, 0] });
    const dest = at({ 1: [300, 300], 2: [100, 100] });
    // The first line's option arrives at 1300 as searched and 1450 moved; the second leaves later and arrives at 1420.
    const net = network([[0, 100], [1, 1000], [2, 1350]], [[0, 120], [2, 1320]]);
    expect(run(net, origin, dest)).toEqual([{ leave: 120, arrive: 1420, walkM: 100, rides: ["0>2@0-1"] }]);
  });

  it("still gives the first options when the limit ends the search early", () => {
    const origin = at({ 0: [100, 100], 1: [300, 300] });
    const lines = Array.from({ length: 6 }, (_, i): [number, number][] => [[0, 620 + 60 * i], [1, 1000 + 60 * i], [2, 1500 + 60 * i]]);
    const net = network(...lines);
    const all = run(net, origin, at({ 2: [0, 0] }), undefined, { ...WINDOW, limit: 100 });
    expect(all.map((x) => x.walkM)).toEqual([100, 100, 100, 100, 100, 100]);
    for (const limit of [1, 2, 4]) expect(run(net, origin, at({ 2: [0, 0] }), undefined, { ...WINDOW, limit })).toEqual(all.slice(0, limit));
  });
});

describe("GET /plan with a point for an end", () => {
  const plan = (from: string, to: string) => `/plan?from=${from}&to=${to}&date=2026-12-21&after=07:55&limit=1`;
  // Both points are about 550 m from one stop and 620 m from the next.
  const NEAR_T4 = "41.15,-8.65058";
  const NEAR_T1 = "41.15,-8.67942";

  it("rides one stop further rather than walk further", async () => {
    const { body } = await api()(plan("W1", NEAR_T4));
    expect(legs(body.itineraries[0])).toEqual(["A W1>T4 08:00-08:08", expect.stringMatching(/^walk 7\d\dm$/)]);
    expect(body.assumptions).toMatchObject({ closerStopToleranceSeconds: 180, closerStopMinSavedM: 50 });
  });

  it("boards one stop earlier rather than walk further", async () => {
    const { body } = await api()(plan(NEAR_T1, "E1"));
    expect(legs(body.itineraries[0])).toEqual([expect.stringMatching(/^walk 7\d\dm$/), expect.stringMatching(/^[AB] T1>/), ...legs(body.itineraries[0]).slice(2)]);
  });

  it("answers the same for one destination and several, and still offers walking", async () => {
    const get = api();
    const to = [NEAR_T4, "T4", NEAR_T1, "41.188,-8.672"];
    for (const from of ["W1", NEAR_T1]) {
      const many = (await get(`/plan-many?from=${from}&date=2026-12-21&after=07:55&${to.map((t) => `to=${t}`).join("&")}`)).body;
      for (const r of many.results) {
        const single = (await get(`/plan?from=${from}&to=${r.to}&date=2026-12-21&after=07:55&limit=3`)).body;
        expect(r.itineraries).toEqual(single.itineraries);
      }
    }
    const walk = (await get(plan(NEAR_T1, "41.15,-8.6795"))).body;
    expect(walk.itineraries.map((i: Json) => i.rides)).toEqual([0]);
  });
});
