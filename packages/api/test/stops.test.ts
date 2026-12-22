import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseLatLon, PlaceService, placeFit } from "../src/services/places.js";
import { standard } from "./helpers.js";
import { FEED, fakeFetch, GEOCODER, geocoded, hit, testApp } from "./network-fixtures.js";

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const names = (body: any) => body.stops.map((s: any) => s.name);

describe("stop search", () => {
  const search = async (query: string) => names((await testApp().get(`/stops?query=${encodeURIComponent(query)}`)).body);

  it("ignores accents and case, and ranks exact, prefix, all words, partial", async () => {
    expect(await search("SAO BENTO")).toEqual(["São Bento"]);
    expect(await search("povoa varzim")).toEqual(["Póvoa de Varzim"]);
    expect(await search("sao")).toEqual(["São Bento", "Hospital São João"]); // prefix, then a word of the name
    expect(await search("indade")).toEqual(["Trindade"]); // partial
    expect(await search("joao hosp")).toEqual(["Hospital São João"]); // all words
    expect(await search("ar")).toEqual(["Araújo", "Árvore", "Póvoa de Varzim"]); // prefixes before the partial one
  });

  it("matches either half of a double name", async () => {
    for (const q of ["Sete Bicas", "NorteShopping", "norte shopping", "bicas"]) expect(await search(q)).toEqual(["NorteShopping I Sete Bicas"]);
  });

  it("takes an id, and finds nothing for nonsense", async () => {
    expect(await search("5726")).toEqual(["Trindade"]);
    expect(await search("572")).toEqual([]);
    expect(await search("zzz")).toEqual([]);
    expect(await search("de")).toEqual([]);
  });

  it("gives each stop its zone, lines and departing directions", async () => {
    const { status, body } = await testApp().get("/stops/5778");
    expect(status).toBe(200);
    expect(body).toEqual({
      realtime: false,
      source: "timetable",
      feed: { source: "operator", validFrom: "2026-09-07", validUntil: "2026-12-31" },
      stop: { id: "5778", name: "São Bento", latitude: 41.1455, longitude: -8.6105, zone: "PRT1", lines: ["D"], directions: [] },
    });
    const aliados = (await testApp().get("/stops/5766")).body.stop;
    expect(aliados.directions).toEqual([{ line: "D", headsign: "São Bento" }]); // not the trips ending here
  });

  it("answers STOP_NOT_FOUND for anything but an exact id, and validates", async () => {
    for (const id of ["Trindade", "57260"]) {
      expect(await testApp().get(`/stops/${id}`)).toMatchObject({ status: 404, body: { error: { code: "STOP_NOT_FOUND" } } });
    }
    expect((await testApp().get("/stops")).body.error.code).toBe("INVALID_REQUEST");
    for (const bad of ["radius=1", "radius=9000", "limit=0"]) {
      expect((await testApp().get(`/stops?query=a&${bad}`)).body.error.code).toBe(bad.startsWith("limit") ? "INVALID_LIMIT" : "INVALID_REQUEST");
    }
  });

  it("limits and says it truncated", async () => {
    const { body } = await testApp().get("/stops?query=sao&limit=1");
    expect(body.truncated).toBe(true);
    expect(body.stops).toHaveLength(1);
  });
});

describe("near", () => {
  it("coordinates: within the radius, nearest first, never sent anywhere", async () => {
    const { get, web } = testApp();
    const { body } = await get("/stops?near=41.1484,-8.6109&radius=500");
    expect(body.place).toEqual({ name: "41.1484,-8.6109", latitude: 41.1484, longitude: -8.6109 });
    expect(body.stops.map((s: any) => [s.name, s.distanceM])).toEqual([
      ["Aliados", 22],
      ["São Bento", 324],
      ["Trindade", 454],
    ]);
    // With a query as well, still nearest first.
    // "Aliados" is the better match for "a", but "Trindade" is nearer.
    expect(names((await get("/stops?near=41.152,-8.609&query=a")).body)).toEqual(["Trindade", "Aliados", "São Bento"]);
    expect(web.requests).toEqual([]);
  });

  it("refuses impossible coordinates without geocoding them", async () => {
    const { get, web } = testApp();
    expect(await get("/stops?near=141.1,-8.6")).toMatchObject({ status: 400, body: { error: { code: "INVALID_REQUEST" } } });
    expect(web.requests).toEqual([]);
  });

  it("a place: geocoded, kept to the metro's surroundings, re-ranked, with accents restored", async () => {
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
    expect(names(body)).toEqual(["São Bento"]);
    const sent = web.requests[0]!.searchParams;
    expect(sent.get("text")).toBe("Capela São");
    expect([...sent.keys()].sort()).toEqual(["numResults", "place", "placeBias", "text"]);
    expect(sent.get("place")).toBe("41.2617,-8.6800"); // the middle of the stops, not anything of the caller's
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
