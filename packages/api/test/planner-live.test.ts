/** Planning with the buses on the road: snapshots written by hand over the planner tests' network. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, type Json, legs, times } from "./planner-helpers.js";

afterEach(() => vi.unstubAllGlobals());

const NOW = Date.parse("2026-12-21T07:55:00Z");
const plan = (from: string, to: string, extra = "") => `/plan?from=${from}&to=${to}${extra}`;
const rides = (body: Json) => body.itineraries.map((i: Json) => legs(i));

describe("GET /plan with live buses", () => {
  it("routes a late bus at its estimates, keeping both times on the leg", async () => {
    // A-0-0 (08:00) is heading for W1, 5 minutes late.
    const get = api({ now: NOW, live: { runs: [{ trip: "A-0-0", next: 0, delay: 5 }] } });
    const { body } = await get(plan("W1", "T4", "&limit=1"));
    expect(body.realtime).toEqual({ applied: true, liveTrips: 1 });
    expect(times(body)).toEqual(["08:05-08:13/0"]);
    expect(body.itineraries[0].legs[0]).toMatchObject({
      tripId: "A-0-0",
      departureTime: "08:00",
      arrivalTime: "08:08",
      realtime: { estimatedDepartureTime: "08:05", departureDelayMinutes: 5, estimatedArrivalTime: "08:13", arrivalDelayMinutes: 5 },
      estimateSource: "position",
    });
  });

  it("does not board a bus where it has passed, but rides it from further on", async () => {
    // Early: already past T1, although T1's time (08:02) is ahead.
    const get = api({ now: NOW, live: { runs: [{ trip: "A-0-0", next: 2, delay: -6 }] } });
    expect((await get(plan("W1", "T4", "&limit=1"))).body.itineraries[0].legs[0].tripId).toBe("A-0-1");
    expect((await get(plan("T1", "T4", "&limit=1"))).body.itineraries[0].legs[0].tripId).not.toBe("A-0-0");
    expect((await get(plan("T2", "T4", "&limit=1"))).body.itineraries[0].legs[0]).toMatchObject({ tripId: "A-0-0", departureTime: "08:04" });
  });

  it("takes a late bus whose scheduled time has passed", async () => {
    const get = api({ now: Date.parse("2026-12-21T08:10:00Z"), live: { runs: [{ trip: "A-0-0", next: 0, delay: 15 }] } });
    const { body } = await get(plan("W1", "T4", "&limit=1"));
    expect(times(body)).toEqual(["08:15-08:23/0"]);
  });

  it("adds a bus the timetable does not have, with its own schedule and the feed's trip id", async () => {
    const run = { like: "A-0-0", feedId: "A|353|D6", start: "07:57", next: 0, delay: 1 };
    const { body } = await api({ now: NOW, live: { runs: [run] } })(plan("W1", "T4", "&limit=1"));
    expect(times(body)).toEqual(["07:58-08:06/0"]);
    expect(body.itineraries[0].legs[0]).toMatchObject({ tripId: "A|353|D6", departureTime: "07:57", realtime: { departureDelayMinutes: 1 } });
  });

  it("leaves out trips not seen on the road when the buses run another timetable, and marks the rest uncertain", async () => {
    // S left W1 at 08:00, 15 minutes ago, and is due at T3 at 08:20.
    const lines = [{ line: "S", calls: "W1:0 T3:20 T4:30", starts: ["08:00", "08:40"] }];
    const now = Date.parse("2026-12-21T08:15:00Z");
    const gone = (await api({ now, lines, live: { matches: false } })(plan("T3", "T4", "&limit=1"))).body;
    expect(gone.timetable).toMatchObject({ matchesLiveService: false, note: expect.stringContaining("different timetable") });
    expect(gone.itineraries[0].legs[0]).toMatchObject({ tripId: "S-0-1", realtime: null, uncertain: true });
    const kept = (await api({ now, lines, live: { matches: true } })(plan("T3", "T4", "&limit=1"))).body;
    expect(kept.itineraries[0].legs[0].tripId).toBe("S-0-0");
    expect(kept.itineraries[0].legs[0].uncertain).toBeUndefined();
  });

  it("leaves out nothing while the fleet is partial, and says so", async () => {
    const lines = [{ line: "S", calls: "W1:0 T3:20 T4:30", starts: ["08:00", "08:40"] }];
    const now = Date.parse("2026-12-21T08:15:00Z");
    const { body } = await api({ now, lines, live: { matches: false, partial: true } })(plan("T3", "T4", "&limit=1"));
    expect(body.realtime).toEqual({ applied: true, liveTrips: 0, partial: true });
    expect(body.itineraries[0].legs[0]).toMatchObject({ tripId: "S-0-0", uncertain: true });
    const many = (await api({ now, lines, live: { partial: true } })("/plan-many?from=T3&to=T4&limit=1")).body;
    expect(many.realtime.partial).toBe(true);
    expect((await api({ now, lines, live: {} })(plan("T3", "T4"))).body.realtime).not.toHaveProperty("partial");
  });

  it("answers from the timetable when live data is unavailable, or the question is about later", async () => {
    const down = (await api({ now: NOW, live: { available: false } })(plan("W1", "T4", "&limit=1"))).body;
    expect(down.realtime).toEqual({ applied: false, liveTrips: 0 });
    expect(times(down)).toEqual(["08:00-08:08/0"]);
    const later = (await api({ now: NOW, live: { matches: false } })(plan("W1", "T4", "&date=2026-12-22&after=08:00&limit=1"))).body;
    expect(later).toMatchObject({ realtime: { applied: false }, timetable: { matchesLiveService: null } });
  });

  it("starts no earlier than now when live times are applied", async () => {
    const { body } = await api({ now: NOW, live: {} })(plan("W1", "T4", "&after=07:50&limit=1"));
    expect(body.after).toBe("2026-12-21T07:55:00+00:00");
  });

  it("gives every destination of /plan-many the same live network", async () => {
    const get = api({ now: NOW, live: { runs: [{ trip: "A-0-0", next: 0, delay: 5 }] } });
    const many = (await get("/plan-many?from=W1&to=T4&to=N2&limit=1")).body;
    expect(many.realtime).toEqual({ applied: true, liveTrips: 1 });
    for (const r of many.results) expect(r.itineraries).toEqual((await get(plan("W1", r.to, "&limit=1"))).body.itineraries);
    expect(rides((await get(plan("W1", "N2", "&limit=1"))).body)).toEqual([["A W1>T2 08:00-08:04", "C T2>N2 08:25-08:31"]]);
  });
});
