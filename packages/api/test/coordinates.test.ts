/** Coordinates, in the usual ways of writing them. */
import { describe, expect, it } from "vitest";
import { looksLikeCoordinates, parseLatLon } from "../src/services/places.js";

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
});
