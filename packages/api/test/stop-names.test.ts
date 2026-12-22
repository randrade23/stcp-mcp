/** A stop's name is that stop, without asking the geocoder. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Stop } from "../src/services/feed/index.js";
import { placeFit, PlaceService, stopNamed } from "../src/services/places.js";
import { standard } from "./helpers.js";
import { FEED, fakeFetch, GEOCODER, geocoded, hit, STOPS, testApp } from "./network-fixtures.js";
import { api, type Json } from "./planner-helpers.js";

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const stop = (id: string, name: string): Stop => ({ id, name, lat: 41, lon: -8, zone: null });
const list = [
  stop("1", "Trindade"),
  stop("2", "Senhora da Hora"),
  stop("3", "NorteShopping I Sete Bicas"),
  stop("4", "Modivas I Centro"),
  stop("5", "Modivas I Sul"),
  stop("6", "Vila d'Este"),
  stop("7", "Parque"),
  stop("8", "Parque"),
  stop("9", "Sul"),
];
const named = (text: string) => stopNamed(text, list)?.id ?? null;

describe("stopNamed", () => {
  it("ignores case, accents and punctuation", () => {
    for (const text of ["Trindade", "TRINDADE", "  tríndade. "]) expect(named(text)).toBe("1");
    expect(named("senhora hora")).toBe("2");
    expect(named("vila d’este")).toBe("6");
  });

  it("takes either half of a double name, or both without the bar", () => {
    for (const text of ["NorteShopping", "Sete Bicas", "NorteShopping I Sete Bicas", "norteshopping sete bicas", "Centro"]) {
      expect(named(text)).toBe(text === "Centro" ? "4" : "3");
    }
  });

  it("never guesses a shared name, and lets a whole name win over a half", () => {
    expect(named("Modivas")).toBeNull();
    expect(named("Parque")).toBeNull();
    expect(named("Sul")).toBe("9");
  });

  it("takes the listed generic words around a name, and nothing else", () => {
    const wrapped = ["estação X", "estação de X", "Estação da X", "estacao do X", "metro X", "metro de X", "metro da X", "metro do X", "estação de metro X", "estação do metro de X", "X metro", "X stop", "X metro stop"];
    for (const text of wrapped) expect(named(text.replace("X", "Trindade")), text).toBe("1");
    for (const text of ["parque de estacionamento da Trindade", "hotel Trindade", "Trindade hotel", "metro Trindade stop", "metro", "estação", "estação Parque"]) {
      expect(named(text), text).toBeNull();
    }
  });

  it("leaves partial and near names to the geocoder", () => {
    for (const text of ["Trind", "Hora", "Norte Shopping", "Vila", "Trindade Braga", "Trindade, Gaia", "", "e"]) expect(named(text), text).toBeNull();
  });
});

describe("PlaceService", () => {
  it("resolves every stop's own name to itself without the geocoder, which is down", async () => {
    const web = fakeFetch({ [GEOCODER]: 503 });
    const places = new PlaceService(standard(FEED).store(), { fetchImpl: web.fetch });
    for (const [id, name, latitude, longitude] of STOPS) {
      expect(await places.locate(name)).toEqual({ place: { name, latitude, longitude, source: "stop", stopId: id }, otherPlaces: [] });
    }
    expect((await places.locate("estacao de sete bicas"))!.place.stopId).toBe("5725");
    expect(web.requests).toEqual([]);
  });
});

describe("/stops?near= with a stop's name", () => {
  it("puts that stop first at 0 m and says where the place came from", async () => {
    const { get, web } = testApp({ [GEOCODER]: 503 });
    const { status, body } = await get("/stops?near=aliados");
    expect(status).toBe(200);
    expect(body.place).toEqual({ name: "Aliados", latitude: 41.1486, longitude: -8.6109, source: "stop", stopId: "5766" });
    expect(body.otherPlaces).toBeUndefined();
    expect(body.stops.slice(0, 2).map((s: Json) => [s.id, s.distanceM])).toEqual([
      ["5766", 0],
      ["5778", 346],
    ]);
    expect(web.requests).toEqual([]);
  });

  it("geocodes a partial name", async () => {
    const { get, web } = testApp({ [GEOCODER]: geocoded(hit("Sao Joao", 41.18, -8.6)) });
    expect((await get("/stops?near=S%C3%A3o%20Jo%C3%A3o")).body.place.source).toBeUndefined();
    expect(web.requests).toHaveLength(1);
  });
});

describe("planner ends given by stop name", () => {
  const down = () => new Error("down");
  const q = "&date=2026-12-21&after=07:55&limit=2";

  it("answers as for the id, with the geocoder down", async () => {
    const get = api({ geocoder: down });
    const byId = (await get(`/plan?from=W1&to=T4${q}`)).body;
    const byName = await get(`/plan?from=stop%20w1&to=esta%C3%A7%C3%A3o%20de%20Stop%20T4${q}`);
    expect(byName.status).toBe(200);
    expect(byName.body).toEqual(byId);
    expect(byName.body.to).toMatchObject({ type: "stop", id: "T4", name: "Stop T4" });
  });

  it("sees the same stop by name, or by name and id", async () => {
    const get = api({ geocoder: down });
    for (const [from, to] of [["Stop T4", "stop t4"], ["Stop T4", "T4"], ["T4", "metro Stop T4"]]) {
      expect((await get(`/plan?from=${from}&to=${to}${q}`)).body.error.code).toBe("SAME_STOP");
    }
    const many = (await get(`/plan-many?from=Stop%20W1&to=W1&to=Stop%20T4${q}`)).body;
    expect(many.results.map((r: Json) => [r.to, r.error?.code ?? r.destination.id])).toEqual([
      ["W1", "SAME_STOP"],
      ["Stop T4", "T4"],
    ]);
  });
});

describe("placeFit", () => {
  // Invented places.
  const fit = (q: string, name: string, category?: string, area?: string) => placeFit({ name, category, area }, q);
  const inOrder = (q: string, ...places: [string, string?][]) => {
    const scores = places.map(([name, category]) => fit(q, name, category));
    expect(scores, JSON.stringify(places)).toEqual([...scores].sort((a, b) => b - a));
    expect(new Set(scores).size, JSON.stringify(places)).toBe(scores.length);
  };

  it("ranks whole words over the start of a word, and the exact name over a longer one", () => {
    inOrder("lima", ["Lima"], ["Lima Velha"], ["Café Lima"], ["LimaBike"], ["Café LimaBike"]);
  });

  it("prefers the name with fewer words beyond the query's", () => {
    inOrder("escola norte", ["Loja da Escola do Norte"], ["Centro de Desporto da Escola do Norte"]);
  });

  it("lets a town named by the query win over a namesake that is no settlement", () => {
    // A city of that name, a parish of that name, a city holding the word, then anything else of that name.
    inOrder("lima", ["Lima", "place_6"], ["Lima", "place_capital_8"], ["Vila Nova de Lima", "place_6"], ["Lima do Monte", "suburb"], ["Lima", "mast_general"]);
    // A parish or village holding the word further on is just a longer name.
    expect(fit("lima", "Vale de Lima", "place_capital_8")).toBeLessThan(fit("lima", "Lima", "mast_general"));
    // Typing: a town whose word only begins with the query gets no help.
    expect(fit("lim", "Lima", "place_6")).toBe(fit("lim", "Lima"));
  });

  it("keeps matches that need the area below any match on the name, and others at 0", () => {
    expect(fit("lima porto", "Lima", "place_6", "Porto")).toBeLessThan(fit("lima porto", "Limas do Porto"));
    expect(fit("lima porto", "Lima", "place_6", "Braga")).toBe(0);
  });
});

describe("a bare town name", () => {
  it("answers the town the geocoder lists after its namesakes, keeping its order among equals", async () => {
    const town = { ...hit("Vila Nova de Lima", 41.19, -8.64), category: "place_6" };
    const web = fakeFetch({ [GEOCODER]: geocoded(hit("LimaBike", 41.2, -8.65), hit("Lima", 41.21, -8.66), hit("Lima", 41.22, -8.67), town) });
    const found = (await new PlaceService(standard(FEED).store(), { fetchImpl: web.fetch }).locate("Lima"))!;
    expect(found.place.name).toBe("Vila Nova de Lima");
    expect(found.otherPlaces.map((p) => p.latitude)).toEqual([41.21, 41.22, 41.2]);
  });
});
