import { describe, expect, it, vi } from "vitest";
import { serviceDayStart } from "../src/lib/time.js";
import type { Timetable, Trip } from "../src/services/feed/index.js";
import { type Days, matchFix } from "../src/services/live/match.js";
import { type Feeds, LiveService } from "../src/services/live/service.js";
import { liveKey, type VehicleFix, type VehicleSource } from "../src/services/live/types.js";

const DATE = "2026-12-22";
const at = (hhmm: string, date = DATE) => {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  return serviceDayStart(date) + (h * 60 + m) * 60_000;
};
const secs = (hhmm: string) => (at(hhmm) - serviceDayStart(DATE)) / 1000;

/** Stops 0.005 degrees of longitude apart (about 420 m), west to east. */
const stopAt = (id: string) => ({ id, name: id, lat: 41.15, lon: -8.6 + Number(id.slice(1)) * 0.005, zone: null });

/** A trip with a stop every two minutes. */
function trip(id: string, start: string, stopIds = ["S0", "S1", "S2", "S3", "S4"], serviceId = "today"): Trip {
  const times = Int32Array.from(stopIds, (_, i) => secs(start) + i * 120);
  return { id, lineId: id.split("_")[0]!, routeId: id.split("_")[0]!, patternId: stopIds.join(), direction: 0, serviceId, headsign: "x", shapeId: null, wheelchairAccessible: null, stopIds, arrivals: times, departures: times };
}

function timetable(trips: Trip[], dates: Record<string, string[]> = { [DATE]: ["today"] }): Timetable {
  return {
    trips,
    trip: (id: string) => trips.find((t) => t.id === id),
    tripsByToken: (token: string) => trips.filter((t) => t.id.split("|")[0] === token),
    stop: stopAt,
    pattern: (id: string) => ({ id, lineId: "1", direction: 0, stopIds: id.split(","), trips: [] }),
    runsOn: (t: Trip, d: string) => !!dates[d]?.includes(t.serviceId),
  } as unknown as Timetable;
}

const days = (t: Timetable): Days => ({ forDate: () => t, fallback: t });

const PUBLISHED = "200_0_1|349|D1|T1|N5";
const tt = timetable([trip(PUBLISHED, "10:00"), trip("200_0_1|349|D1|T2|N6", "10:30"), trip("200_0_1|349|D9|T1|N1", "09:00", undefined, "other")]);

/** Halfway from S1 to S2 unless told otherwise. */
function fix(over: Partial<VehicleFix> = {}): VehicleFix {
  return {
    vehicleId: "1000",
    routeId: "200",
    direction: 0,
    tripId: "200_0_1|353|D6|T1|N9",
    startDate: DATE,
    startSeconds: secs("10:00"),
    lat: 41.15,
    lon: -8.6 + 1.5 * 0.005,
    bearing: 90,
    speedKmh: 20,
    stopId: "S2",
    stopSequence: 3,
    stopStatus: "in-transit",
    fixAt: at("10:05"),
    source: "gtfs-rt",
    ...over,
  };
}
const run = (over: Partial<VehicleFix> = {}, now = at("10:05"), t = tt) => matchFix(fix(over), days(t), now);
const clock = (etas: readonly (number | null)[]) => etas.map((e) => (e === null ? null : Math.round((e - serviceDayStart(DATE)) / 1000) - secs("10:00")));

describe("matching a fix to the timetable", () => {
  it("by exact trip id", () => {
    const r = run({ tripId: PUBLISHED });
    expect(r).toMatchObject({ match: "trip-id", serviceDate: DATE, nextIndex: 2 });
    expect(r.trip!.id).toBe(PUBLISHED);
  });

  it("by pattern token and start time, with ETAs from the share of the hop still ahead", () => {
    const r = run();
    expect(r.match).toBe("start-time");
    expect(r.trip!.id).toBe(PUBLISHED);
    // At 10:05 with half of a 2 min hop to go: next stop 10:06, then every 2 min; due 10:04, so 2 min late.
    expect(clock(r.etas)).toEqual([null, null, 360, 480, 600]);
    expect(r.scheduled![2]).toBe(at("10:04"));
    expect(r.delaySeconds).toBe(120);
  });

  it("only as a profile when no trip starts then, with the run's own schedule", () => {
    const r = run({ startSeconds: secs("10:07"), fixAt: at("10:12") }, at("10:12"));
    expect(r).toMatchObject({ match: "profile", trip: null });
    expect(r.reference!.id).toBe(PUBLISHED);
    expect(r.scheduled![0]).toBe(at("10:07"));
    expect(r.delaySeconds).toBe(120);
  });

  it("not at all for an unknown token or without a timetable", () => {
    expect(run({ tripId: "999_0_1|353|D6|T1|N1" })).toMatchObject({ match: "none", trip: null, reference: null, etas: [], scheduled: null });
    expect(matchFix(fix(), { forDate: () => null, fallback: null }, at("10:05")).match).toBe("none");
    expect(run({ tripId: null }).match).toBe("none");
  });

  it("finds the stop under either numbering, and the right visit of a stop served twice", () => {
    expect(run({ stopSequence: 2 }).nextIndex).toBe(2);
    const loop = timetable([trip("300_0_3|1|D1|T1|N1", "10:00", ["S0", "S1", "S2", "S1", "S0"])]);
    const over = { tripId: "300_0_3|9|D6|T1|N1", stopId: "S1" };
    expect(run({ ...over, stopSequence: 2 }, at("10:05"), loop).nextIndex).toBe(1);
    expect(run({ ...over, stopSequence: 4 }, at("10:05"), loop).nextIndex).toBe(3);
  });

  it("picks among short turns the reference that has the stop at that number", () => {
    const short = trip("205_0_1|1|D1|T1|N1", "10:00", ["S2", "S3", "S4"]);
    const full = trip("205_0_1|1|D1|T2|N2", "12:00");
    const r = run({ tripId: "205_0_1|9|D6|T1|N1", startSeconds: secs("10:02") }, at("10:05"), timetable([short, full]));
    expect(r.reference!.id).toBe(full.id);
  });

  it("gives no ETAs when the stop is not on the trip", () => {
    const r = run({ stopId: "S9" });
    expect(r).toMatchObject({ match: "start-time", nextIndex: null, delaySeconds: null });
    expect(r.etas.every((e) => e === null)).toBe(true);
  });

  it("keeps a bus at the terminus to its start time", () => {
    const r = run({ stopId: "S0", stopSequence: 1, stopStatus: "stopped", lon: -8.6, fixAt: at("09:50") }, at("09:50"));
    expect(clock(r.etas)).toEqual([0, 120, 240, 360, 480]);
    expect(r.delaySeconds).toBe(0);
    // Reporting the second stop while still standing at the first.
    expect(clock(run({ stopId: "S1", stopSequence: 2, lon: -8.6, fixAt: at("09:50") }, at("09:50")).etas)[1]).toBe(120);
  });

  it("calls a stop due now, not gone, when the fix lags", () => {
    const r = run({}, at("10:07"));
    expect(clock(r.etas)).toEqual([null, null, 420, 540, 660]);
  });

  it("gives no ETA from a fix older than three minutes", () => {
    const r = run({}, at("10:09"));
    expect(r.etas.every((e) => e === null)).toBe(true);
    expect(r).toMatchObject({ match: "start-time", nextIndex: 2, delaySeconds: null });
  });

  it("drops a bus that has been standing for a quarter of an hour past its start", () => {
    const standing = { fixAt: at("10:20"), stillSince: at("10:03"), stopStatus: "stopped" as const };
    expect(run(standing, at("10:20")).etas.every((e) => e === null)).toBe(true);
    // A long layover before the start is not parking.
    const layover = { fixAt: at("10:01"), stillSince: at("09:30"), stopId: "S0", stopSequence: 1, lon: -8.6 };
    expect(run(layover, at("10:01")).etas[0]).toBe(at("10:01"));
  });

  it("claims no delay when it would be implausible", () => {
    const r = run({ tripId: PUBLISHED, startSeconds: null, fixAt: at("11:45") }, at("11:45"));
    expect(r).toMatchObject({ match: "profile", trip: null, delaySeconds: null, scheduled: null });
    expect(r.etas[2]).not.toBeNull();
  });

  it("reads start times past midnight in all the ways a feed may write them", () => {
    const night = timetable([trip("1_0_1|1|D1|T1|N1", "24:30")], { [DATE]: ["today"] });
    const fixAt = at("24:35");
    for (const [startDate, startSeconds] of [
      [DATE, secs("24:30")],
      ["2026-12-23", secs("00:30")],
      ["2026-12-23", secs("24:30")],
    ] as const) {
      const r = run({ tripId: "1_0_1|9|D6|T1|N1", startDate, startSeconds, fixAt }, fixAt, night);
      expect(r).toMatchObject({ match: "start-time", serviceDate: DATE, delaySeconds: 120 });
    }
  });

  it("keeps durations true on the night the clocks go back", () => {
    const date = "2026-10-25";
    const t = timetable([trip("1_0_1|1|D1|T1|N1", "00:50")], { [date]: ["today"] });
    const start = serviceDayStart(date) + secs("00:50") * 1000;
    const r = run({ tripId: "1_0_1|1|D1|T1|N1", startDate: date, startSeconds: secs("00:50"), fixAt: start + 300_000 }, start + 300_000, t);
    expect(r.delaySeconds).toBe(120);
  });

  it("projects a position without a next stop on to the pattern", () => {
    const none = { stopId: null, stopSequence: null, stopStatus: null, startSeconds: null, startDate: null, source: "fiware" as const };
    const r = run({ ...none, tripId: PUBLISHED });
    expect(r).toMatchObject({ match: "trip-id", nextIndex: 2, delaySeconds: 120 });
    expect(run({ ...none, lon: -8.6 }, at("10:05")).nextIndex).toBe(0);
    expect(run({ ...none, lat: 41.2 }).nextIndex).toBeNull();
    const profile = run(none);
    expect(profile).toMatchObject({ match: "profile", scheduled: null, delaySeconds: null, nextIndex: 2 });
    expect(profile.etas[2]).not.toBeNull();
  });

  it("never lets ETAs decrease along the trip", () => {
    for (let lon = -8.61; lon < -8.57; lon += 0.001) {
      const etas = run({ lon }).etas.filter((e): e is number => e !== null);
      expect(etas).toEqual([...etas].sort((a, b) => a - b));
    }
  });
});

describe("LiveService", () => {
  const source = (fixes: VehicleFix[]) => {
    const s: VehicleSource = { start() {}, stop() {}, fixes: vi.fn(async () => ({ fixes, status: { available: true, source: "gtfs-rt" as const, newestFixAt: null, vehicles: fixes.length } })) };
    return s;
  };
  const feeds = (t: Timetable | null): Feeds => ({
    forDate: async (date) => {
      if (!t) throw new Error("unavailable");
      return { date, timetable: t, feed: {} as never };
    },
    current: async () => {
      throw new Error("unavailable");
    },
  });
  const many = (n: number, over: Partial<VehicleFix> = {}) => Array.from({ length: n }, (_, i) => fix({ vehicleId: String(1000 + i), ...over }));
  const now = at("10:05");

  it("indexes runs by trip (freshest bus) and by stop (soonest first)", async () => {
    const s = await new LiveService(source([fix({ vehicleId: "2" }), fix({ vehicleId: "1", fixAt: at("10:04") })]), feeds(tt)).snapshot(now);
    expect(s.byTrip.get(liveKey(DATE, PUBLISHED))!.fix.vehicleId).toBe("2");
    const calls = s.byStop.get("S3")!;
    expect(calls.map((c) => c.index)).toEqual([3, 3]);
    expect(calls[0]!.eta).toBeLessThanOrEqual(calls[1]!.eta);
    expect(s.runs.map((r) => r.fix.vehicleId)).toEqual(["1", "2"]);
    expect(s.byStop.has("S1")).toBe(false);
  });

  it("says whether the buses run the published timetable only with enough of them", async () => {
    const judge = async (fixes: VehicleFix[]) => (await new LiveService(source(fixes), feeds(tt)).snapshot(now)).matchesTimetable;
    expect(await judge(many(19))).toBeNull();
    expect(await judge(many(20))).toBe(true);
    const off = many(10, { startSeconds: secs("10:03") }).map((f) => ({ ...f, vehicleId: `x${f.vehicleId}` }));
    expect(await judge([...many(40), ...off])).toBe(true);
    expect(await judge([...many(30), ...off])).toBe(false);
  });

  it("still lists buses when there is no timetable", async () => {
    const s = await new LiveService(source(many(30)), feeds(null)).snapshot(now);
    expect(s.runs).toHaveLength(30);
    expect(s.runs.every((r) => r.match === "none")).toBe(true);
    expect(s.matchesTimetable).toBeNull();
  });

  it("caches for five seconds and shares one build", async () => {
    const src = source(many(1));
    const live = new LiveService(src, feeds(tt));
    const [a, b] = await Promise.all([live.snapshot(now), live.snapshot(now)]);
    expect(a).toBe(b);
    expect(await live.snapshot(now + 4000)).toBe(a);
    expect(await live.snapshot(now + 6000)).not.toBe(a);
    expect(src.fixes).toHaveBeenCalledTimes(2);
  });

  it("does not hold a partial picture beyond the usual 5 s, and judges the timetable from it", async () => {
    let partial = true;
    const src: VehicleSource = { start() {}, stop() {}, fixes: async () => ({ fixes: many(20), status: { available: true, source: "gtfs-rt", newestFixAt: now, vehicles: 20, partial } }) };
    const live = new LiveService(src, feeds(tt));
    expect(await live.snapshot(now)).toMatchObject({ status: { partial: true }, matchesTimetable: true });
    partial = false;
    expect((await live.snapshot(now + 5000)).status.partial).toBe(false);
  });

  it("never rejects", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const broken: VehicleSource = { start() {}, stop() {}, fixes: async () => Promise.reject(new Error("boom")) };
    expect((await new LiveService(broken, feeds(tt)).snapshot(now)).status.available).toBe(false);
    vi.restoreAllMocks();
  });
});
