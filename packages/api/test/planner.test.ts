import { afterEach, describe, expect, it, vi } from "vitest";
import { api, legs, LINES, plannerZip, times, type Json } from "./planner-helpers.js";

const at = (from: string, to: string, extra = "") => `/plan?from=${from}&to=${to}&date=2026-12-21&after=07:55${extra}`;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GET /plan", () => {
  it("rides direct, labelled as timetable data", async () => {
    const { status, body } = await api()(at("W1", "T4"));
    expect(status).toBe(200);
    expect(times(body)).toEqual(["08:00-08:08/0", "08:20-08:28/0", "08:40-08:48/0"]);
    expect(body).toMatchObject({
      realtime: { applied: false, liveTrips: 0 },
      date: "2026-12-21",
      after: "2026-12-21T07:55:00+00:00",
      timetable: { source: "portal", validFrom: "2026-09-07", validUntil: "2026-12-31", publishedAt: null, matchesLiveService: null },
      from: { type: "stop", stopId: "W1", name: "Stop W1" },
      assumptions: { walkSpeedMps: 1.2, detourFactor: 1.3, maxWalkM: 800, minChangeSeconds: 120 },
    });
    expect(body.itineraries[0]).toMatchObject({ leave: "2026-12-21T08:00:00+00:00", durationMinutes: 8, buses: 1, walkM: 0 });
    expect(body.itineraries[0].legs).toEqual([
      {
        mode: "bus",
        line: "A",
        lineName: "Stop W1 - Stop T4",
        headsign: "T4",
        tripId: "A-0-0",
        serviceDate: "2026-12-21",
        from: { stopId: "W1", name: "Stop W1" },
        to: { stopId: "T4", name: "Stop T4" },
        departureTime: "08:00",
        departure: "2026-12-21T08:00:00+00:00",
        arrivalTime: "08:08",
        arrival: "2026-12-21T08:08:00+00:00",
        stops: 4,
        realtime: null,
      },
    ]);
  });

  it("changes once, making a bus exactly the minimum change later and missing one a minute short", async () => {
    // A reaches T2 at 08:04; C leaves at 08:06.
    const { body } = await api()(at("W1", "N2", "&limit=2"));
    expect(legs(body.itineraries[0])).toEqual(["A W1>T2 08:00-08:04", "C T2>N2 08:06-08:12"]);
    // A's 08:20 reaches T2 at 08:24, one minute before C's 08:25: too short, so 08:45.
    expect(legs(body.itineraries[1])).toEqual(["A W1>T2 08:20-08:24", "C T2>N2 08:45-08:51"]);
  });

  it("changes twice", async () => {
    const { body } = await api()(at("W1", "D1", "&limit=1"));
    expect(legs(body.itineraries[0])).toEqual(["A W1>T2 08:00-08:04", "C T2>N2 08:06-08:12", "D N2>D1 08:15-08:18"]);
    expect(body.itineraries[0].transfers).toBe(2);
  });

  it("respects maxTransfers, and says when that leaves no journey", async () => {
    const get = api();
    expect(times((await get(at("W1", "D1", "&maxTransfers=2&limit=1"))).body)).toEqual(["08:00-08:18/2"]);
    for (const n of [0, 1]) {
      const { body } = await get(at("W1", "D1", `&maxTransfers=${n}`));
      expect(body.itineraries).toEqual([]);
      expect(body.note).toContain("maxTransfers");
    }
    const direct = await get(at("W1", "E1", "&maxTransfers=0"));
    expect(direct.body.itineraries).toEqual([]);
  });

  it("on a shared corridor takes the direct bus, and changes at the first of equally good stops", async () => {
    const get = api();
    // Both A and B run T1 to T4: never a change.
    const trunk = await get(at("T1", "T4", "&limit=4"));
    expect(trunk.body.itineraries.map((i: Json) => legs(i))).toEqual([
      ["A T1>T4 08:02-08:08"],
      ["B T1>T4 08:05-08:11"],
      ["B T1>T4 08:12-08:18"],
      ["A T1>T4 08:22-08:28"],
    ]);
    // W1 to E1: A then B, which share T1 to T4 with the same waiting at each.
    const change = await get(at("W1", "E1", "&limit=1"));
    expect(legs(change.body.itineraries[0])).toEqual(["A W1>T1 08:00-08:02", "B T1>E1 08:05-08:13"]);
  });

  it("prefers an express that overtakes, changing onto it where they meet", async () => {
    const lines = [
      { line: "B", calls: "W1:0 T1:4 T2:8 T3:12 T4:16", starts: ["08:00"] },
      { line: "Bx", calls: "T1:0 T4:4", starts: ["08:07"] },
    ];
    const get = api({ lines });
    // Both options leave at 08:00: the change arrives sooner, the slow bus needs none.
    expect((await get(at("W1", "T4"))).body.itineraries.map((i: Json) => legs(i))).toEqual([["B W1>T1 08:00-08:04", "Bx T1>T4 08:07-08:11"], ["B W1>T4 08:00-08:16"]]);
    expect(times((await get(at("W1", "T4", "&maxTransfers=0"))).body)).toEqual(["08:00-08:16/0"]);
    expect((await get(at("T1", "T4"))).body.itineraries.map((i: Json) => legs(i))).toEqual([["Bx T1>T4 08:07-08:11"]]);
  });

  it("walks between stops to change", async () => {
    const { body } = await api()(at("T3", "U1", "&limit=1"));
    // V at 08:15 is the first to reach V2's line U in time for 08:30; B's 08:09 is the last bus that catches it.
    expect(legs(body.itineraries[0])).toEqual(["B T3>T4 08:09-08:11", "V T4>V1 08:15-08:18", expect.stringMatching(/^walk 3\d\dm$/), "U V2>U1 08:30-08:33"]);
    expect(body.itineraries[0].legs[2]).toMatchObject({ mode: "walk", from: { stopId: "V1", name: "Stop V1" }, to: { stopId: "V2" }, minutes: 5 });
    expect(body.itineraries[0].walkM).toBe(body.itineraries[0].legs[2].distanceM);
  });

  it("walks from and to coordinates", async () => {
    // About 220 m south of W1, and 220 m north of D1.
    const { body } = await api()(at("41.148,-8.7", "41.188,-8.672", "&limit=1"));
    const it0 = body.itineraries[0];
    expect(body.from).toMatchObject({ type: "place", source: "coordinates", latitude: 41.148 });
    expect(legs(it0)).toEqual(["walk 289m", "A W1>T2 08:00-08:04", "C T2>N2 08:06-08:12", "D N2>D1 08:15-08:18", "walk 289m"]);
    expect(it0).toMatchObject({ leaveTime: "07:55", arriveTime: "08:22", walkM: 578 });
    expect(it0.legs[0]).toMatchObject({ from: { type: "place" }, to: { stopId: "W1", name: "Stop W1" }, minutes: 5 });
  });

  it("offers walking when the ends are close, without buses slower than that", async () => {
    const near = await api()(at("41.15,-8.7", "41.151,-8.699"));
    expect(near.body.itineraries).toHaveLength(1);
    expect(near.body.itineraries[0]).toMatchObject({ buses: 0, transfers: 0, leaveTime: "07:55", legs: [{ mode: "walk" }] });
    expect(near.body.note).toBeUndefined();
    const stops = await api()(at("V1", "V2"));
    expect(stops.body.itineraries.map((i: Json) => i.buses)).toEqual([0]);
  });

  it("finds no stop for a place too far away", async () => {
    const get = api();
    expect((await get(at("41.3,-8.3", "T1"))).body.error.code).toBe("NO_STOPS_NEARBY");
    expect((await get(at("41.148,-8.7", "T4", "&maxWalk=100"))).status).toBe(404);
  });

  it("rejects the same stop, unknown ids and bad parameters", async () => {
    const get = api();
    expect((await get(at("T1", "T1"))).body.error.code).toBe("SAME_ORIGIN_AND_DESTINATION");
    expect((await get(at("T1", "ZZZ9"))).body.error.code).toBe("STOP_NOT_FOUND");
    expect((await get(at("T1", "Nowhere"))).body.error.code).toBe("PLACE_NOT_FOUND");
    for (const [q, code] of [["&maxTransfers=4", "INVALID_REQUEST"], ["&maxWalk=-1", "INVALID_REQUEST"], ["&limit=0", "INVALID_LIMIT"]] as const) {
      expect((await get(at("T1", "T4", q))).body.error.code).toBe(code);
    }
    expect((await get("/plan?from=T1&to=T4&after=25:00")).body.error.code).toBe("INVALID_TIME");
    expect((await get(at("T1", "95,-8"))).body.error.code).toBe("INVALID_REQUEST");
    expect((await get("/plan?from=T1&to=T4&date=2026-02-30")).body.error.code).toBe("INVALID_DATE");
    expect((await get("/plan?from=T1")).body.error.code).toBe("INVALID_REQUEST");
  });

  it("searches places by name", async () => {
    const hit = (name: string, lat: number) => ({ name, lat, lon: -8.7, areas: [{ name: "Porto", default: true }] });
    const get = api({ geocoder: (text) => (text === "Praça" ? [hit("Praça", 41.148), hit("Praça Nova", 41.16)] : []) });
    const { body } = await get(at(encodeURIComponent("Praça"), "T4", "&limit=1"));
    expect(body.from).toMatchObject({ type: "place", source: "geocoder", name: "Praça", area: "Porto", latitude: 41.148 });
    expect(body.otherPlaces.from).toMatchObject([{ name: "Praça Nova" }]);
    expect(legs(body.itineraries[0])[0]).toBe("walk 289m");
    expect((await get(at("nowhere", "T4"))).body.error.code).toBe("PLACE_NOT_FOUND");
  });

  it("reports a geocoder that fails or hangs, without failing the other destinations", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const get = api({ geocoder: (text) => (text === "slow" ? new DOMException("late", "TimeoutError") : new Error("down")) });
    expect((await get(at("broken", "T4"))).status).toBe(502);
    expect((await get(at("W1", "slow"))).status).toBe(504);
    const { body } = await get("/plan-many?from=W1&to=broken&to=slow&to=T4&date=2026-12-21&after=07:55");
    expect(body.results.map((r: Json) => r.error?.code ?? "ok")).toEqual(["UPSTREAM_ERROR", "UPSTREAM_TIMEOUT", "ok"]);
  });

  it("starts from now when the date is today and no time is given", async () => {
    const { body } = await api({ now: Date.parse("2026-12-21T08:21:00Z") })("/plan?from=W1&to=T4&limit=1");
    expect(body.after).toBe("2026-12-21T08:21:00+00:00");
    expect(times(body)).toEqual(["08:40-08:48/0"]);
  });

  it("serves trips past midnight on both sides of it", async () => {
    const get = api();
    // The 21st's 23:50 and 24:30 buses, asked about on the 21st...
    const before = await get("/plan?from=W1&to=T4&date=2026-12-21&after=23:45");
    expect(before.body.itineraries.map((i: Json) => [i.leave, i.legs[0].serviceDate])).toEqual([
      ["2026-12-21T23:50:00+00:00", "2026-12-21"],
      ["2026-12-22T00:30:00+00:00", "2026-12-21"],
    ]);
    // ...and on the 22nd.
    const after = await get("/plan?from=W1&to=T4&date=2026-12-22&after=00:05&limit=1");
    expect(after.body.itineraries[0]).toMatchObject({ leave: "2026-12-22T00:30:00+00:00", legs: [{ serviceDate: "2026-12-21" }] });
    // A change after midnight.
    const change = await get("/plan?from=W1&to=N2&date=2026-12-21&after=23:59");
    expect(legs(change.body.itineraries[0])).toEqual(["A W1>T2 00:30-00:34", "C T2>N2 00:50-00:56"]);
  });

  it("says when nothing leaves within the window", async () => {
    const { status, body } = await api()("/plan?from=W1&to=T4&date=2026-12-22&after=02:00");
    expect(status).toBe(200);
    expect(body).toMatchObject({ itineraries: [], backups: [] });
    expect(body.note).toContain("leaves within 4 h");
    const night = await api()("/plan?from=W1&to=T4&date=2026-12-21&after=23:55&limit=1");
    expect(times(night.body)).toEqual(["00:30-00:38/0"]);
  });

  it("never waits overnight at a change", async () => {
    // The last bus of A from W1 passes T4 at 00:38; no V line runs until 08:15.
    const { body } = await api()("/plan?from=W1&to=V1&date=2026-12-22&after=00:10");
    expect(body.itineraries).toEqual([]);
    const morning = await api()("/plan?from=W1&to=V1&date=2026-12-22&after=04:30&limit=1");
    expect(legs(morning.body.itineraries[0])).toEqual(["A W1>T4 08:00-08:08", "V T4>V1 08:15-08:18"]);
  });

  it("makes stops at the same spot 0 m apart", async () => {
    // W9 is 8 m from W1: the bus of W1 is boarded from it without walking any distance.
    const { body } = await api({ stops: { W9: [41.150072, -8.7] } })(at("W9", "T4", "&limit=1"));
    expect(times(body)).toEqual(["08:00-08:08/0"]);
    expect(body.itineraries[0]).toMatchObject({ walkM: 0, legs: [{ from: { stopId: "W1" } }] });
  });

  it("ends with the timetable: 31 December is answered, 1 January is not published", async () => {
    const get = api();
    const eve = await get("/plan?from=W1&to=T4&date=2026-12-31&after=23:55&limit=1");
    expect(eve.body.itineraries[0].leave).toBe("2027-01-01T00:30:00+00:00");
    const jan = await get("/plan?from=W1&to=T4&date=2027-01-01");
    expect(jan.status).toBe(422);
    expect(jan.body.error.code).toBe("TIMETABLE_NOT_PUBLISHED");
    expect((await get("/plan-many?from=W1&to=T4&date=2027-01-01")).body.error.code).toBe("TIMETABLE_NOT_PUBLISHED");
  });

  it("warns when the day before is not covered", async () => {
    const { body } = await api({ from: "2026-12-21" })(at("W1", "T4"));
    expect(body.warning).toContain("day before");
  });

  it("gives backups: buses that leave earlier and arrive later than the options", async () => {
    const lines = [
      { line: "S", calls: "W1:0 T4:30", starts: ["08:00"] },
      { line: "F", calls: "W1:0 T4:10", starts: ["08:10"] },
    ];
    const { body } = await api({ lines })(at("W1", "T4"));
    expect(body.itineraries.map((i: Json) => legs(i))).toEqual([["F W1>T4 08:10-08:20"]]);
    expect(body.backups.map((i: Json) => [i.backupFor, legs(i)])).toEqual([[0, ["S W1>T4 08:00-08:30"]]]);
  });

  it("gives the same bytes for the same request", async () => {
    const path = at("41.148,-8.7", "D1");
    const first = (await api()(path)).text;
    expect((await api()(path)).text).toBe(first);
    // Nor does the order of lines in the feed change anything but the trip ids it names.
    const shuffled = (await api({ zip: plannerZip({ lines: [...LINES].reverse() }) })(path)).body;
    expect(shuffled.itineraries.map((i: Json) => legs(i))).toEqual(JSON.parse(first).itineraries.map((i: Json) => legs(i)));
  });
});

describe("GET /plan-many", () => {
  const many = (to: string[], extra = "") => `/plan-many?from=W1&date=2026-12-21&after=07:55${to.map((t) => `&to=${t}`).join("")}${extra}`;

  it("answers each destination in input order, with what /plan answers for it alone", async () => {
    const get = api();
    const to = ["D1", "T4", "U1", "41.188,-8.672", "N2", "41.151,-8.699"];
    for (const extra of ["&limit=3", "&limit=1", "&maxTransfers=0", "&after=23:45"]) {
      const q = extra.startsWith("&after") ? many(to).replace("&after=07:55", extra) : many(to, extra);
      const { body } = await get(q);
      expect(body).toMatchObject({ provider: "stcp", realtime: { applied: false, liveTrips: 0 }, timetable: { source: "portal" }, date: "2026-12-21", from: { stopId: "W1" } });
      expect(body.results.map((r: Json) => r.to)).toEqual(to);
      for (const r of body.results) {
        const single = (await get(`/plan?${q.split("?")[1]!.replace(/&to=[^&]*/g, "")}&to=${r.to}`)).body;
        expect(r.itineraries).toEqual(single.itineraries);
        expect(r.destination).toEqual(single.to);
      }
    }
  });

  it("keeps one destination's error to itself", async () => {
    const { status, body } = await api()(many(["ZZZ9", "W1", "41.3,-8.3", "Somewhere", "T4"]));
    expect(status).toBe(200);
    expect(body.results.map((r: Json) => r.error?.code ?? "ok")).toEqual(["STOP_NOT_FOUND", "SAME_ORIGIN_AND_DESTINATION", "NO_STOPS_NEARBY", "PLACE_NOT_FOUND", "ok"]);
    expect(body.results[4].itineraries.length).toBeGreaterThan(0);
  });

  it("fails as a whole for a bad origin, and takes 1 to 12 destinations", async () => {
    const get = api();
    expect((await get("/plan-many?from=ZZZ9&to=T4")).body.error.code).toBe("STOP_NOT_FOUND");
    expect((await get("/plan-many?from=W1")).status).toBe(400);
    expect((await get(many(Array(12).fill("T4")))).status).toBe(200);
    expect((await get(many(Array(13).fill("T4")))).body.error.code).toBe("INVALID_DESTINATIONS");
  });
});
