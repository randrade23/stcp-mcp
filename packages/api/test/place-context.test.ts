/** ", Porto" says where a place is, and coordinates and bare numbers never reach the geocoder. */
import { describe, expect, it } from "vitest";
import { looksLikeCoordinates, parseLatLon, PlaceService, stopNamed } from "../src/services/places.js";
import { standard } from "./helpers.js";
import { FEED, fakeFetch, GEOCODER } from "./network-fixtures.js";

type Areas = [municipality: string, parish: string, district?: string];
const hit = (name: string, lat: number, lon: number, [municipality, parish, district = "Porto"]: Areas, category?: string) => ({
  name,
  lat,
  lon,
  ...(category ? { category } : {}),
  areas: [
    { name: "Portugal", adminLevel: 2 },
    { name: district, adminLevel: 6 },
    { name: municipality, adminLevel: 7 },
    { name: parish, adminLevel: 8, default: true },
  ],
});
const PORTO: Areas = ["Porto", "Cedofeita"];
const MATOSINHOS: Areas = ["Matosinhos", "Leça da Palmeira"];

async function places(...data: ReturnType<typeof hit>[]) {
  const web = fakeFetch({ [GEOCODER]: JSON.stringify({ data, error: null }) });
  const service = new PlaceService(standard(FEED).store(), { fetchImpl: web.fetch });
  const sent = () => web.requests.map((u) => new URL(u).searchParams.get("text"));
  return { locate: (text: string) => service.locate(text), sent };
}

const RIBEIRA = [hit("Street art Ribeira", 41.157, -8.61, PORTO), hit("Ribeira", 41.158, -8.62, PORTO, "quarter")];

describe("a context after the name", () => {
  it("is not part of the name, and the region is not sent to the geocoder", async () => {
    for (const text of ["Ribeira, Porto", "Ribeira, Portugal", "Ribeira, Porto, Portugal", "Ribeira, 4050-509 Porto", "Ribeira,"]) {
      const p = await places(...RIBEIRA);
      const found = await p.locate(text);
      expect(found!.place.name, text).toBe("Ribeira");
      expect(found!.place.partialMatch, text).toBeUndefined();
      expect(p.sent(), text).toHaveLength(1);
    }
    const p = await places(...RIBEIRA);
    await p.locate("Ribeira, Porto");
    expect(p.sent()).toEqual(["Ribeira"]);
  });

  it("chooses between places of one name, and says partialMatch only when no answer is there", async () => {
    const data = [hit("Mercado Velho", 41.158, -8.62, PORTO), hit("Mercado Velho", 41.19, -8.69, MATOSINHOS)];
    const there = await (await places(...data)).locate("Mercado Velho, Matosinhos");
    expect(there!.place).toMatchObject({ area: "Leça da Palmeira" });
    expect(there!.place.partialMatch).toBeUndefined();
    const parish = await (await places(...data)).locate("Mercado Velho, Leça da Palmeira");
    expect(parish!.place.area).toBe("Leça da Palmeira");
    const elsewhere = await (await places(...data)).locate("Mercado Velho, Gondomar");
    expect(elsewhere!.place).toMatchObject({ area: "Cedofeita", partialMatch: true });
  });

  it("prefers, short of the exact name, the place called after the parish", async () => {
    const paranhos: Areas = ["Porto", "Paranhos"];
    const p = await places(hit("Igreja da Areosa", 41.17, -8.58, paranhos), hit("Igreja de Paranhos", 41.17, -8.6, paranhos));
    expect((await p.locate("Igreja, Paranhos"))!.place.name).toBe("Igreja de Paranhos");
  });

  it("stays in the name when it is no area", async () => {
    const data = [hit("Faculdade de Letras da Universidade do Porto", 41.15, -8.63, PORTO)];
    const p = await places(...data);
    await p.locate("Faculdade de Letras, Universidade do Porto");
    expect(p.sent()).toEqual(["Faculdade de Letras, Universidade do Porto"]);
  });

  it("is taken off a final Porto without a comma only where the name does not need it", async () => {
    const after = await (await places(...RIBEIRA)).locate("Ribeira Porto");
    expect(after!.place.name).toBe("Ribeira");
    expect(after!.place.partialMatch).toBeUndefined();

    const university = [hit("Universo", 41.18, -8.65, PORTO), hit("Loja da Universidade do Porto", 41.15, -8.61, PORTO)];
    for (const text of ["Universidade do Porto", "Univ Porto"]) {
      expect((await (await places(...university)).locate(text))!.place.name, text).toBe("Loja da Universidade do Porto");
    }
  });
});

describe("a stop's name with a context", () => {
  it("is the stop for the region, without the geocoder", () => {
    const list = [{ id: "1", name: "TRINDADE", lat: 41.152, lon: -8.609, zone: null }];
    for (const text of ["Trindade, Porto", "Trindade, Porto, Portugal", "Trindade Porto"]) expect(stopNamed(text, list)?.id, text).toBe("1");
    for (const text of ["Trindade, Gaia", "Trindade do Porto", "Trindade, Braga"]) expect(stopNamed(text, list), text).toBeNull();
  });

  it("is the stop for a municipality when answers beside the stop lie there", async () => {
    const [, name, lat, lon] = (await import("./network-fixtures.js")).STOPS[0]!;
    const data = [hit("Café", lat, lon, MATOSINHOS)];
    expect((await (await places(...data)).locate(`${name}, Matosinhos`))!.place.source).toBe("stop");
    expect((await (await places(...data)).locate(`${name}, Gaia`))!.place.source).toBeUndefined();
  });
});

describe("one name in two places", () => {
  it("is the one the context names, when answers beside it lie there", async () => {
    const p = await places(hit("Café", 41.188, -8.69, MATOSINHOS));
    expect((await p.locate("Igreja, Matosinhos"))!.place).toMatchObject({ source: "stop", stopId: "IGR1" });
  });

  it("is never guessed without a context", async () => {
    const p = await places();
    expect(await p.locate("Igreja")).toBeNull();
    expect(p.sent()).toEqual(["Igreja"]);
  });
});

describe("a town outside STCP's area", () => {
  const town = hit("Espinho", 41.008, -8.639, ["Espinho", "Espinho", "Aveiro"], "place_6");
  it("is not found, whatever similar thing lies inside them", async () => {
    const similar = hit("Espinho Cópia", 41.15, -8.61, PORTO);
    for (const text of ["Espinho", "Espinho, Porto"]) expect(await (await places(similar, town)).locate(text), text).toBeNull();
  });

  it("does not hide a place of exactly that name inside them", async () => {
    const inside = hit("Espinho", 41.15, -8.61, PORTO, "hamlet");
    expect((await (await places(town, inside)).locate("Espinho"))!.place.area).toBe("Cedofeita");
  });
});

describe("coordinates", () => {
  const same = { latitude: 41.1496, longitude: -8.6109 };

  it("are read in the usual ways of writing them", () => {
    const forms = [
      "41.1496,-8.6109",
      " 41.1496 , -8.6109 ",
      "41.1496 -8.6109",
      "41.1496; -8.6109",
      "41.1496, -8.6109,",
      "(41.1496, -8.6109)",
      "[41.1496 -8.6109];",
      "41.1496° -8.6109°",
      "41.1496° N, 8.6109° W",
      "N 41.1496 W 8.6109",
      "8.6109 W, 41.1496 N",
      "41,1496 -8,6109",
      "41,1496; -8,6109",
      "41,1496, -8,6109",
      "41.1496 / -8.6109",
      "41.1496 −8.6109",
      "lat: 41.1496, lon: -8.6109",
      "lng=-8.6109 lat=41.1496",
      "geo:41.1496,-8.6109",
    ];
    for (const text of forms) {
      expect(parseLatLon(text), text).toEqual(same);
      expect(looksLikeCoordinates(text), text).toBe(true);
    }
    expect(looksLikeCoordinates("91, 0")).toBe(true);
    expect(parseLatLon("91, 0")).toBeNull();
  });

  it("and any other bare numbers are refused, never sent out", async () => {
    const p = await places();
    const bad = ["41.1496", "41 8", "41,1496,-8,6109", "41.1496 -8.6109 12", "41°08'58\"N 8°36'39\"W", "4000-285", "41.1496 - 8.6109 ", "I am at 41.1496, -8.6109"];
    for (const text of bad) await expect(p.locate(text), text).rejects.toMatchObject({ status: 400, code: "INVALID_REQUEST" });
    expect(p.sent()).toEqual([]);
  });

  it("leaves names with numbers in them alone", async () => {
    for (const text of ["N 14", "Rua 5 de Outubro, 100", "Via 8"]) {
      const p = await places();
      await p.locate(text);
      expect(p.sent(), text).toHaveLength(1);
    }
  });
});
