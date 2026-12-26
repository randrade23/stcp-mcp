/** What a text stands for: a stop's name or id. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Stop } from "../src/services/feed/index.js";
import { placesNamed, resolvePlace } from "../src/services/places.js";
import { standard } from "./helpers.js";
import { FEED, STOPS } from "./network-fixtures.js";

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
const named = (text: string) => placesNamed(text, list).map((poles) => poles.map((s) => s.id));

describe("placesNamed", () => {
  it("ignores case, accents and punctuation", () => {
    for (const text of ["Trindade", "TRINDADE", "  tríndade. "]) expect(named(text)).toEqual([["1"]]);
    expect(named("vila d’este")).toEqual([["4"]]);
  });

  it("takes a name without its (METRO) or (ESTAÇÃO), and lets a whole name win over that", () => {
    for (const text of ["Senhora da Hora", "senhora hora metro", "metro Senhora da Hora"]) expect(named(text), text).toEqual([["2"]]);
    for (const text of ["Rio Tinto", "estação de Rio Tinto"]) expect(named(text), text).toEqual([["3"]]);
    expect(named("casa da musica")).toEqual([["9"]]);
  });

  it("gives every pole of one place, and both places of a name used far apart", () => {
    expect(named("parque")).toEqual([["5", "6"]]);
    expect(named("igreja")).toEqual([["7"], ["8"]]);
  });

  it("takes the region after the name, and no other context", () => {
    for (const text of ["Trindade, Porto", "Trindade, Porto, Portugal", "Trindade, 4050-509 Porto", "Trindade Porto"]) expect(named(text), text).toEqual([["1"]]);
    for (const text of ["Trindade, Gaia", "Trindade do Porto", "Trindade, Braga"]) expect(named(text), text).toEqual([]);
  });

  it("knows nothing of partial and near names", () => {
    for (const text of ["Trind", "Hora", "Trindade Braga", "hotel Trindade", "metro Trindade stop", "metro", "", "e"]) expect(named(text), text).toEqual([]);
  });
});

describe("resolvePlace", () => {
  const timetable = async () => (await standard(FEED).store().current()).timetable;

  it("takes a name or an id in any case", async () => {
    const t = await timetable();
    const [id, name] = STOPS[0];
    for (const text of [name, id, id.toLowerCase()]) expect(resolvePlace(text, t)).toMatchObject({ stops: [{ id }] });
    expect(resolvePlace("estação de São Bento", t)).toMatchObject({ stops: [{ id: "SBT1" }] });
    expect(resolvePlace("41.1496,-8.6109", t)).toEqual({ point: { latitude: 41.1496, longitude: -8.6109 } });
  });

  it("throws for anything else", async () => {
    const t = await timetable();
    expect(() => resolvePlace("Capela Secreta", t)).toThrow(expect.objectContaining({ status: 404, code: "PLACE_NOT_FOUND" }));
    expect(() => resolvePlace("Igreja", t)).toThrow(expect.objectContaining({ status: 409, code: "STOP_AMBIGUOUS" }));
  });
});
