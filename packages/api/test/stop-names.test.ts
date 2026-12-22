/** A stop's name is that stop, without asking the geocoder. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Stop } from "../src/services/feed/index.js";
import { placeFit, PlaceService, stopNamed, stopsNamed } from "../src/services/places.js";
import { standard } from "./helpers.js";
import { FEED, fakeFetch, GEOCODER, geocoded, hit, STOPS } from "./network-fixtures.js";

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

const stop = (id: string, name: string, lat = 41, lon = -8): Stop => ({ id, name, lat, lon, zone: null });
const list = [
  stop("1", "TRINDADE"),
  stop("2", "SENHORA DA HORA (METRO)"),
  stop("3", "RIO TINTO (ESTAÇÃO)"),
  stop("4", "VILA D'ESTE"),
  // Two sides of a road.
  stop("5", "PARQUE", 41, -8),
  stop("6", "PARQUE", 41.001, -8),
  // Two places.
  stop("7", "IGREJA", 41, -8),
  stop("8", "IGREJA", 41.1, -8),
  stop("9", "CASA DA MÚSICA"),
  stop("10", "CASA DA MÚSICA (METRO)", 41.3, -8),
];
const named = (text: string) => stopsNamed(text, list).map((s) => s.id);

describe("stopsNamed", () => {
  it("ignores case, accents and punctuation", () => {
    for (const text of ["Trindade", "TRINDADE", "  tríndade. "]) expect(named(text)).toEqual(["1"]);
    expect(named("vila d’este")).toEqual(["4"]);
  });

  it("takes a name without its (METRO) or (ESTAÇÃO), and lets a whole name win over that", () => {
    for (const text of ["Senhora da Hora", "senhora hora metro", "metro Senhora da Hora"]) expect(named(text), text).toEqual(["2"]);
    for (const text of ["Rio Tinto", "estação de Rio Tinto"]) expect(named(text), text).toEqual(["3"]);
    expect(named("casa da musica")).toEqual(["9"]);
  });

  it("gives every pole of one place, and nothing for a name used in two", () => {
    expect(named("parque")).toEqual(["5", "6"]);
    expect(stopNamed("parque", list)).toBeNull();
    expect(named("igreja")).toEqual([]);
  });

  it("leaves partial and near names to the geocoder", () => {
    for (const text of ["Trind", "Hora", "Trindade Braga", "Trindade, Gaia", "hotel Trindade", "metro Trindade stop", "metro", "", "e"]) expect(named(text), text).toEqual([]);
  });
});

describe("PlaceService", () => {
  it("resolves stops by name or id without the geocoder, which is down", async () => {
    const web = fakeFetch({ [GEOCODER]: 503 });
    const places = new PlaceService(standard(FEED).store(), { fetchImpl: web.fetch });
    const [id, name, latitude, longitude] = STOPS[0];
    for (const text of [name, id.toLowerCase()]) {
      expect(await places.locate(text)).toEqual({ place: { name, latitude, longitude, source: "stop", stopId: id, stopIds: [id] }, otherPlaces: [] });
    }
    expect((await places.locate("estação de São Bento"))!.place.stopId).toBe("SBT1");
    expect(web.requests).toEqual([]);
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
