/** STCP shortens most of its stop names; people write them in full. */
import { describe, expect, it } from "vitest";
import { expand, normalize } from "../src/lib/text.js";
import type { Stop } from "../src/services/feed/index.js";
import { placesNamed } from "../src/services/places.js";
import { scoreStop } from "../src/services/stops.js";

describe("expand", () => {
  it.each([
    ["HOSP. S. JOÃO (CIRCUNVALAÇÃO)", "Hospital São João Circunvalação"],
    ["HOSPITAL S. JOÃO", "hospital sao joao"],
    ["HOSP. STO. ANTÓNIO", "Hospital de Santo António"],
    ["S.TO ISIDRO", "Santo Isidro"],
    ["S.RA DA PAZ", "Senhora da Paz"],
    ["IGREJA N.SRA DA AJUDA", "Igreja Nossa Senhora da Ajuda"],
    ["AV.ALIADOS", "Avenida dos Aliados"],
    ["PR.D.JOÃO I", "Praça D João I"],
    ["PR. D. JOÃO I", "Praça Dom João I"],
    ["D. AFONSO HENRIQUES", "Dom Afonso Henriques"],
    ["L.GO 1º DEZEMBRO", "Largo 1º de Dezembro"],
    ["R.CRISTAL", "Rua do Cristal"],
    ["C.SAÚDE DE RIO TINTO", "Centro de Saúde Rio Tinto"],
    ["B. V. LEÇA BALIO", "Bombeiros Voluntários de Leça do Balio"],
  ])("%s is %s", (short, long) => expect(expand(short)).toBe(expand(long)));

  it("leaves other letters and words alone", () => {
    for (const s of ["VILA D'ESTE", "ARCA D ÁGUA", "JOÃO R. CABRILHO", "TRINDADE", "SRPINTO", "R"]) expect(expand(s), s).toBe(normalize(s));
  });
});

const score = (name: string, q: string) => scoreStop({ id: "X1", name }, normalize(q));

describe("scoreStop", () => {
  it("finds a shortened name by its full one, just under a name written that way", () => {
    expect(score("HOSP. S. JOÃO (CIRCUNVALAÇÃO)", "Hospital São João")).toBe(83);
    expect(score("HOSPITAL SÃO JOÃO", "Hospital São João")).toBe(100);
    expect(score("HOSPITAL S. JOÃO", "hospital s. joao")).toBe(100);
  });

  it("takes an initial for a word only with another word whole", () => {
    expect(score("HOSP. P. HISPANO", "Hospital Pedro Hispano")).toBe(45);
    expect(score("HOSP. P. HISPANO", "Pedro")).toBe(0);
    expect(score("HOSP. P. HISPANO", "Hospital Santo António")).toBe(0);
    expect(score("TRINDADE", "Trindade Porto")).toBe(0);
  });
});

it("a query of filler words finds nothing, not even the stop named \".\"", () => {
  expect(scoreStop({ id: ".", name: "." }, normalize("de"))).toBe(0);
});

it("a full name is the stop, for journeys", () => {
  const stop = (id: string, name: string): Stop => ({ id, name, lat: 41, lon: -8, zone: null });
  const stops = [stop("1", "AV.ALIADOS"), stop("2", "SÃO BENTO"), stop("3", "S. BENTO")];
  expect(placesNamed("Avenida dos Aliados", stops).flat().map((s) => s.id)).toEqual(["1"]);
  // As written wins.
  expect(placesNamed("São Bento", stops).flat().map((s) => s.id)).toEqual(["2"]);
});
