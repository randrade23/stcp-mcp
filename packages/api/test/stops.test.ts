import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseLatLon, PlaceService, placeFit } from "../src/services/places.js";
import { lineSchedule } from "../src/services/schedule.js";
import { standard } from "./helpers.js";
import { FEED, fakeFetch, GEOCODER, geocoded, hit, testApp } from "./network-fixtures.js";

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const names = (body: any) => body.stops.map((s: any) => s.name);
const ids = (body: any) => body.stops.map((s: any) => s.id);

describe("stop search", () => {
  const search = async (query: string) => ids((await testApp().get(`/stops?query=${encodeURIComponent(query)}`)).body);

  it("ignores accents, case and punctuation, and ranks exact, prefix, all words, partial", async () => {
    expect(await search("SAO BENTO")).toEqual(["SBT1"]);
    expect(await search("av aliados")).toEqual(["1AL2", "AAL1", "AAL2"]);
    expect(await search("indade")).toEqual(["TRD1"]);
    expect(await search("joao hosp")).toEqual(["HSJ1"]);
    expect(await search("casa da música")).toEqual(["CMS1"]); // the name without "(METRO)"
  });

  it("takes an id in any case, and finds nothing for nonsense", async () => {
    expect(await search("aal2")).toEqual(["AAL2"]);
    expect(await search("zzz")).toEqual([]);
    expect(await search("de")).toEqual([]);
  });

  it("gives each stop its lines, departing directions and the other ids on its pole", async () => {
    const { status, body } = await testApp().get("/stops/aal2");
    expect(status).toBe(200);
    expect(body).toEqual({
      stop: {
        id: "AAL2",
        name: "AV. ALIADOS",
        latitude: 41.14961,
        longitude: -8.61016,
        lines: ["200"],
        directions: [{ line: "200", headsign: "TRINDADE" }],
        sameSpot: ["1AL2"],
      },
    });
    const bento = (await testApp().get("/stops/SBT1")).body.stop;
    expect(bento.directions).toEqual([{ line: "200", headsign: "TRINDADE" }]); // not the trips ending here
    expect(bento.sameSpot).toBeUndefined();
    expect((await testApp().get("/stops/TRD1")).body.stop.lines).toEqual(["3M", "200"]);
  });

  it("answers STOP_NOT_FOUND for anything but an id, and validates", async () => {
    for (const id of ["TRINDADE", "AAL9"]) {
      expect(await testApp().get(`/stops/${id}`)).toMatchObject({ status: 404, body: { error: { code: "STOP_NOT_FOUND" } } });
    }
    expect((await testApp().get("/stops")).body.error.code).toBe("MISSING_QUERY");
    for (const bad of ["radius=1", "radius=9000", "limit=0"]) {
      expect((await testApp().get(`/stops?query=a&${bad}`)).body.error.code).toBe(bad.startsWith("limit") ? "INVALID_LIMIT" : "INVALID_REQUEST");
    }
  });

  it("refuses a municipality filter rather than ignore it", async () => {
    for (const path of ["/stops?query=a&municipality=Maia", "/lines?municipality=Maia"]) {
      expect(await testApp().get(path)).toMatchObject({ status: 400, body: { error: { code: "MUNICIPALITY_NOT_SUPPORTED" } } });
    }
  });

  it("limits and says it truncated", async () => {
    const { body } = await testApp().get("/stops?query=aliados&limit=1");
    expect(body.truncated).toBe(true);
    expect(body.stops).toHaveLength(1);
  });
});

describe("lines", () => {
  const get = async (path: string) => (await testApp().get(path)).body;

  it("lists them by number, painted number and route id", async () => {
    const all = await get("/lines");
    expect(all.lines.map((l: any) => l.id)).toEqual(["3M", "10M", "200", "ZC"]);
    expect(all.truncated).toBe(false);
    expect(all.lines[3]).toEqual({ id: "ZC", routeId: "107", name: "ESTÁDIO DO DRAGÃO - AREIAS", color: "#187EC2", textColor: "#FFFFFF", patternIds: ["ZC:0:1"] });
    expect(all.lines[0].name).toBe("TRINDADE - IGREJA"); // no long name in the feed
    for (const q of ["zc", "107", "dragao", "areias"]) expect((await get(`/lines?query=${q}`)).lines.map((l: any) => l.id), q).toEqual(["ZC"]);
    expect((await get("/lines?query=10")).lines.map((l: any) => l.id)).toEqual(["10M", "ZC"]);
    expect((await get("/lines?limit=1")).truncated).toBe(true);
  });

  it("gives a line's directions with their stops, on the date asked", async () => {
    const body = await get("/lines/200?date=2026-12-21");
    expect(body).toMatchObject({
      line: { id: "200", routeId: "200" },
      date: "2026-12-21",
      timetable: { source: "portal", validFrom: "2026-09-07", validUntil: "2026-12-31", matchesLiveService: null },
    });
    expect(body.directions.map((d: any) => [d.patternId, d.direction, d.headsign, d.tripsOnDate, d.runsOnDate])).toEqual([
      ["200:0:1", 0, "SÃO BENTO", 1, true],
      ["200:0:2", 0, "AV.ALIADOS", 1, true],
      ["200:1:1", 1, "TRINDADE", 1, true],
    ]);
    expect(body.directions[0]).toMatchObject({ firstServiceDate: "2026-09-07", lastServiceDate: "2026-12-31", nextServiceDate: "2026-12-21" });
    expect(body.directions[0].stops[1]).toEqual({ sequence: 2, stopId: "AAL1", known: true, name: "AV.ALIADOS", distance: 400 });
  });

  it("shows the route with no timetable for a date no feed covers", async () => {
    const body = await get("/lines/107?date=2027-03-01");
    expect(body.line.id).toBe("ZC");
    expect(body.timetable).toBeNull();
    expect(body.directions[0]).toMatchObject({ tripsOnDate: 0, nextServiceDate: null });
    expect(await testApp().get("/lines/999")).toMatchObject({ status: 404, body: { error: { code: "LINE_NOT_FOUND" } } });
  });

  it("gives the schedule per pattern, at the first stop or the one asked", async () => {
    const all = await get("/lines/200/schedule?date=2026-12-21&direction=0");
    expect(all).toMatchObject({ line: { id: "200" }, date: "2026-12-21", timetable: { matchesLiveService: null } });
    expect(all.directions.map((d: any) => [d.patternId, d.stop.id, d.trips.length])).toEqual([
      ["200:0:1", "TRD1", 1],
      ["200:0:2", "TRD1", 1],
    ]);
    const at = await get("/lines/200/schedule?date=2026-12-21&stop=aal1");
    expect(at.directions).toEqual([
      {
        patternId: "200:0:1",
        direction: 0,
        headsign: "SÃO BENTO",
        stop: { id: "AAL1", name: "AV.ALIADOS" },
        trips: [{ time: "08:01", scheduled: "2026-12-21T08:01:00+00:00", tripId: "t0", stopSequence: 2, endTime: "08:02" }],
      },
    ]); // the other pattern ends there
    expect((await get("/lines/200/schedule?date=2026-12-21&compact=1")).directions[0].times).toEqual(["08:00"]);
    expect((await get("/lines/ZC/schedule?date=2026-12-19")).directions).toEqual([]);
    expect(await testApp().get("/lines/200/schedule?date=2027-03-01")).toMatchObject({ status: 422 });
    expect(await testApp().get("/lines/200/schedule?stop=ARV1")).toMatchObject({ status: 404, body: { error: { code: "LINE_NOT_AT_STOP" } } });
  });

  it("marks every time uncertain when the buses run another timetable", async () => {
    const feeds = standard(FEED).store();
    const s = await lineSchedule(feeds, "200", "2026-12-21", { matchesLiveService: false });
    expect(s.timetable).toMatchObject({ matchesLiveService: false, note: expect.stringMatching(/different timetable/) });
    expect(s.directions.flatMap((d) => d.trips).every((x) => x.uncertain)).toBe(true);
  });
});

describe("near", () => {
  it("coordinates: within the radius, nearest first, never sent anywhere", async () => {
    const { get, web } = testApp();
    const { body } = await get("/stops?near=41.1489,-8.6113");
    expect(body.place).toEqual({ name: "41.1489,-8.6113", latitude: 41.1489, longitude: -8.6113 });
    expect(body.stops.map((s: any) => [s.id, s.distanceM])).toEqual([
      ["AAL1", 0],
      ["1AL2", 124],
      ["AAL2", 124],
      ["TRD1", 352],
      ["SBT1", 384],
    ]);
    // With a query as well, the better name first.
    expect(ids((await get("/stops?near=41.1489,-8.6113&query=trindade")).body)).toEqual(["TRD1"]);
    expect(web.requests).toEqual([]);
  });

  it("a stop name shared by both sides of a road: their middle, and those poles first", async () => {
    const { get, web } = testApp();
    const { body } = await get("/stops?near=Av.%20Aliados");
    expect(body.place).toEqual({ name: "AV.ALIADOS", latitude: 41.149373, longitude: -8.61054, source: "stop", stopIds: ["1AL2", "AAL1", "AAL2"] });
    expect(ids(body).slice(0, 3).sort()).toEqual(["1AL2", "AAL1", "AAL2"]);
    expect(web.requests).toEqual([]);
  });

  it("refuses impossible coordinates without geocoding them", async () => {
    const { get, web } = testApp();
    expect(await get("/stops?near=141.1,-8.6")).toMatchObject({ status: 400, body: { error: { code: "INVALID_REQUEST" } } });
    expect(web.requests).toEqual([]);
  });

  it("a place: geocoded, kept to STCP's area, re-ranked, with accents restored", async () => {
    const { get, web } = testApp({
      [GEOCODER]: geocoded(
        hit("Loja Capela Sao Bento", 41.1456, -8.6106, "Sé"),
        hit("Capela Sao Bento", 38.71, -9.15, "Lisboa"), // outside
        hit("Capela Sao Bento", 41.1455, -8.6104, "Sé"),
      ),
    });
    const { body } = await get("/stops?near=Capela%20S%C3%A3o&radius=200");
    expect(body.place).toEqual({ name: "Capela São Bento", area: "Sé", latitude: 41.1455, longitude: -8.6104 });
    expect(body.otherPlaces).toEqual([{ name: "Loja Capela São Bento", area: "Sé", latitude: 41.1456, longitude: -8.6106 }]);
    expect(names(body)).toEqual(["SÃO BENTO"]);
    const sent = web.requests[0]!.searchParams;
    expect(sent.get("text")).toBe("Capela São");
    expect([...sent.keys()].sort()).toEqual(["numResults", "place", "placeBias", "text"]);
    expect(sent.get("place")).toBe("41.2428,-8.6610"); // the middle of the stops, not anything of the caller's
    await get("/stops?near=Capela%20S%C3%A3o");
    expect(web.requests).toHaveLength(1); // cached
  });

  it("flags a partial match, and reports nothing found", async () => {
    const partial = testApp({ [GEOCODER]: geocoded(hit("Rua Direita", 41.15, -8.61)) });
    expect((await partial.get("/stops?near=Rua%20Torta")).body.place).toMatchObject({ name: "Rua Direita", partialMatch: true });
    const none = testApp({ [GEOCODER]: geocoded(hit("Sintra", 38.8, -9.39)) });
    expect(await none.get("/stops?near=Sintra")).toMatchObject({ status: 404, body: { error: { code: "PLACE_NOT_FOUND" } } });
  });

  it("a geocoder that is down is a clear error, and is asked again", async () => {
    const { get, web } = testApp({ [GEOCODER]: 503 });
    for (let i = 0; i < 2; i++) {
      expect(await get("/stops?near=Bolh%C3%A3o")).toMatchObject({
        status: 502,
        body: { error: { code: "UPSTREAM_ERROR", message: 'The place search service failed. Pass "lat,lon" instead.', details: { upstreamStatus: 503 } } },
      });
    }
    expect(web.requests).toHaveLength(2);
    for (const body of ["<html>", JSON.stringify({ data: null, error: "boom" })]) {
      expect((await testApp({ [GEOCODER]: body }).get("/stops?near=x")).status).toBe(502);
    }
  });

  it("a geocoder that hangs times out", async () => {
    const places = new PlaceService(standard(FEED).store(), { fetchImpl: fakeFetch({ [GEOCODER]: "hang" }).fetch, timeoutMs: 20 });
    await expect(places.locate("Bolhão")).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("parses coordinates and ranks as unir-mcp does", () => {
    expect(parseLatLon(" 41.15, -8.61 ")).toEqual({ latitude: 41.15, longitude: -8.61 });
    expect(parseLatLon("Trindade")).toBeNull();
    const q = "universidade aveiro";
    expect(placeFit({ name: "Universidade de Aveiro" }, q)).toBeGreaterThan(placeFit({ name: "Livraria da Universidade de Aveiro" }, q));
    expect(placeFit({ name: "Universidade", area: "Aveiro" }, q)).toBe(99);
    expect(placeFit({ name: "Universidade do Porto" }, q)).toBe(0);
  });
});
