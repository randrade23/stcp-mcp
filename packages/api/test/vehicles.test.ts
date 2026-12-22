/** Boards, trips and vehicles with the buses on the road. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, type Json } from "./planner-helpers.js";

afterEach(() => vi.unstubAllGlobals());

const NOW = Date.parse("2026-12-21T08:05:00Z");
const ids = (rows: Json[]) => rows.map((r) => r.tripId);
const board = (stop: string) => `/stops/${stop}/departures?limit=4`;

describe("departure board with live buses", () => {
  it("shows estimates, orders by them and keeps a late bus whose time has passed", async () => {
    const get = api({ now: NOW, live: { runs: [{ trip: "A-0-0", next: 1, delay: 20, vehicle: "1833" }] } });
    const { body } = await get(board("T1"));
    expect(body).toMatchObject({ realtimeAvailable: true, notSeenOnRoad: 0, unmatchedRealtime: [], timetable: { matchesLiveService: null } });
    expect(ids(body.departures)).toEqual(["B-1-0", "B-1-1", "A-0-0", "A-0-1"]);
    expect(body.departures[2]).toEqual({
      line: "A",
      lineName: "Stop W1 - Stop T4",
      color: null,
      headsign: "T4",
      direction: 0,
      patternId: expect.any(String),
      tripId: "A-0-0",
      serviceDate: "2026-12-21",
      scheduledTime: "08:02",
      scheduled: "2026-12-21T08:02:00+00:00",
      realtime: true,
      estimatedTime: "08:22",
      estimated: "2026-12-21T08:22:00+00:00",
      delayMinutes: 20,
      estimateSource: "position",
      vehicleId: "1833",
      stopSequence: 2,
    });
    expect(body.departures[0]).toMatchObject({ realtime: false, estimatedTime: null, vehicleId: null });
  });

  it("does not list a bus already past the stop, even with its time still ahead", async () => {
    const { body } = await api({ now: NOW, live: { runs: [{ trip: "A-0-1", next: 3, delay: -19 }] } })(board("T1"));
    expect(ids(body.departures)).not.toContain("A-0-1");
  });

  it("lists a live-only bus and counts it at its last stop", async () => {
    const run = { like: "A-0-0", feedId: "A_0_0|353|D6|T1|N2", start: "08:03", next: 1, delay: 2 };
    const get = api({ now: NOW, live: { runs: [run] } });
    const { body } = await get(board("T1"));
    expect(body.departures.find((d: Json) => d.tripId === run.feedId)).toMatchObject({ scheduledTime: "08:05", estimatedTime: "08:07", delayMinutes: 2 });
    expect((await get(board("T4"))).body.arrivalsOnly).toBeGreaterThan(0);
  });

  it("leaves out trips not seen on the road only when the buses run another timetable", async () => {
    // S left W1 at 08:00, 15 minutes ago, and is due at T3 at 08:20.
    const lines = [{ line: "S", calls: "W1:0 T3:20 T4:30", starts: ["08:00", "08:40"] }];
    const now = Date.parse("2026-12-21T08:15:00Z");
    const off = (await api({ now, lines, live: { matches: false } })("/stops/T3/departures")).body;
    expect(off).toMatchObject({ notSeenOnRoad: 1, departures: [{ tripId: "S-0-1", realtime: false, uncertain: true }] });
    for (const matches of [true, null]) {
      const on = (await api({ now, lines, live: { matches } })("/stops/T3/departures")).body;
      expect(on).toMatchObject({ notSeenOnRoad: 0, departures: [{ tripId: "S-0-0" }, { tripId: "S-0-1" }] });
      expect(on.departures[0].uncertain).toBeUndefined();
    }
  });

  it("takes a missing bus as proof of nothing while the fleet is partial", async () => {
    const lines = [{ line: "S", calls: "W1:0 T3:20 T4:30", starts: ["08:00", "08:40"] }];
    const now = Date.parse("2026-12-21T08:15:00Z");
    for (const matches of [false, null]) {
      const { body } = await api({ now, lines, live: { matches, partial: true } })("/stops/T3/departures");
      expect(body).toMatchObject({ realtimeAvailable: true, realtimePartial: true, notSeenOnRoad: 0 });
      expect(ids(body.departures)).toEqual(["S-0-0", "S-0-1"]);
      expect(body.departures[0].uncertain).toBe(matches === false ? true : undefined);
    }
    const whole = (await api({ now, lines, live: { matches: false } })("/stops/T3/departures")).body;
    expect(whole).not.toHaveProperty("realtimePartial");
    const down = (await api({ now, lines, live: { matches: false, available: false, partial: true } })("/stops/T3/departures")).body;
    expect(down).toMatchObject({ realtimeAvailable: false, notSeenOnRoad: 0 });
    expect(down).not.toHaveProperty("realtimePartial");
  });

  it("says when live data is unavailable, and does not ask for it on another day", async () => {
    const down = (await api({ now: NOW, live: { available: false } })(board("T1"))).body;
    expect(down).toMatchObject({ realtimeAvailable: false, realtimeError: expect.stringContaining("not reaching") });
    expect(down.departures.length).toBe(4);
    const other = (await api({ now: NOW, live: { matches: false } })("/stops/T1/departures?date=2026-12-23")).body;
    expect(other).toMatchObject({ realtimeAvailable: false, timetable: { matchesLiveService: null } });
    expect(other.realtimeError).toBeUndefined();
  });

  it("names the stops at the same spot", async () => {
    const { body } = await api({ now: NOW, stops: { "0T1": [41.150072, -8.686] } })(board("T1"));
    expect(body.stop).toMatchObject({ id: "T1", sameSpot: ["0T1"] });
  });
});

describe("GET /trips/:tripId with live buses", () => {
  it("marks passed, next and upcoming stops and estimates the rest", async () => {
    const { body } = await api({ now: NOW, live: { runs: [{ trip: "A-0-0", next: 2, delay: 3, vehicle: "1833" }] } })("/trips/A-0-0");
    expect(body).toMatchObject({ tripId: "A-0-0", line: "A", live: true, statusSource: "eta", assignedVehicleId: "1833", realtimeAvailable: true });
    expect(body.stops.map((s: Json) => [s.status, s.realtime, s.estimatedTime])).toEqual([
      ["passed", false, null],
      ["passed", false, null],
      ["next", true, "08:07"],
      ["upcoming", true, "08:09"],
      ["upcoming", true, "08:11"],
    ]);
    expect(body.vehicles).toMatchObject([{ vehicleId: "1833", nextStop: { sequence: 3, delayMinutes: 3 } }]);
  });

  it("accepts the feed's id of a live-only bus, percent-encoded", async () => {
    const id = "A_0 0|353|D6|T1|N2";
    const get = api({ now: NOW, live: { runs: [{ like: "A-0-0", feedId: id, start: "08:03", next: 1, delay: 2 }] } });
    const { status, body } = await get(`/trips/${encodeURIComponent(id)}`);
    expect(status).toBe(200);
    expect(body).toMatchObject({ tripId: id, statusSource: "eta" });
    expect(body.stops[1]).toMatchObject({ scheduledTime: "08:05", estimatedTime: "08:07", status: "next" });
    // Off the road it is not a trip anywhere.
    expect((await api({ now: NOW, live: {} })(`/trips/${encodeURIComponent(id)}`)).body.error.code).toBe("TRIP_NOT_FOUND");
  });

  it("says when the fleet is partial", async () => {
    expect((await api({ now: NOW, live: { partial: true } })("/trips/A-0-1")).body).toMatchObject({ realtimeAvailable: true, realtimePartial: true });
    expect((await api({ now: NOW, live: {} })("/trips/A-0-1")).body).not.toHaveProperty("realtimePartial");
  });

  it("has no status without a bus", async () => {
    const { body } = await api({ now: NOW, live: {} })("/trips/A-0-1");
    expect(body).toMatchObject({ statusSource: "none", vehicles: [], assignedVehicleId: null });
    expect(body.stops[0]).toMatchObject({ status: null, realtime: false, estimated: null });
  });
});

describe("GET /vehicles", () => {
  const live = { runs: [{ trip: "A-0-0", next: 2, delay: 3, vehicle: "1833", age: 30 }, { like: "B-1-0", feedId: "B|353", start: "08:01", next: 1, delay: null, vehicle: "3001" }] };

  it("lists the buses of a line, or one by its number", async () => {
    const get = api({ now: NOW, live });
    const { body } = await get("/vehicles?line=a");
    expect(body).toMatchObject({ realtimeAvailable: true, unknownStops: 0, timetable: { matchesLiveService: null } });
    expect(body.vehicles).toEqual([
      expect.objectContaining({ vehicleId: "1833", line: "A", tripId: "A-0-0", headsign: "T4", fixAgeSeconds: 30, reportedStop: { id: "T2", name: "Stop T2" } }),
    ]);
    // A fix too old for estimates has a position and no next stop.
    expect((await get("/vehicles?vehicleId=3001")).body.vehicles).toMatchObject([{ line: "B", tripId: "B|353", nextStop: null }]);
  });

  it("does not pass off an empty list as no buses", async () => {
    expect((await api({ now: NOW, live: { partial: true } })("/vehicles?line=A")).body).toMatchObject({ vehicles: [], realtimeAvailable: true, realtimePartial: true });
    const down = (await api({ now: NOW, live: { available: false } })("/vehicles?line=A")).body;
    expect(down).toMatchObject({ vehicles: [], realtimeAvailable: false, realtimeError: expect.stringContaining("not reaching") });
  });

  it("needs a filter, and says when nothing is known rather than that there are no buses", async () => {
    expect((await api({ now: NOW, live })("/vehicles")).body.error.code).toBe("MISSING_FILTER");
    expect((await api({ now: NOW })("/vehicles?line=A")).body).toMatchObject({ vehicles: [], realtimeAvailable: false, realtimeError: expect.any(String) });
    expect((await api({ now: NOW, live })("/vehicles?line=ZZ")).body.error.code).toBe("LINE_NOT_FOUND");
  });
});
