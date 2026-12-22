/** Planner ends given by a stop's name are that stop, without asking the geocoder. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, type Json } from "./planner-helpers.js";

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

describe("planner ends given by stop name", () => {
  const down = () => new Error("down");
  const q = "&date=2026-12-21&after=07:55&limit=2";

  it("answers as for the id, with the geocoder down", async () => {
    const get = api({ geocoder: down });
    const byId = (await get(`/plan?from=W1&to=T4${q}`)).body;
    const byName = await get(`/plan?from=stop%20w1&to=esta%C3%A7%C3%A3o%20de%20Stop%20T4${q}`);
    expect(byName.status).toBe(200);
    expect(byName.body).toEqual(byId);
    expect(byName.body.to).toMatchObject({ type: "stop", stopId: "T4", name: "Stop T4" });
  });

  it("sees the same stop by name, or by name and id", async () => {
    const get = api({ geocoder: down });
    for (const [from, to] of [["Stop T4", "stop t4"], ["Stop T4", "T4"], ["T4", "metro Stop T4"]]) {
      expect((await get(`/plan?from=${from}&to=${to}${q}`)).body.error.code).toBe("SAME_ORIGIN_AND_DESTINATION");
    }
    const many = (await get(`/plan-many?from=Stop%20W1&to=W1&to=Stop%20T4${q}`)).body;
    expect(many.results.map((r: Json) => [r.to, r.error?.code ?? r.destination.stopId])).toEqual([
      ["W1", "SAME_ORIGIN_AND_DESTINATION"],
      ["Stop T4", "T4"],
    ]);
  });

  it("starts from every pole of a name they share, and says which", async () => {
    // T4 and X stand 40 m apart and share a name; no bus calls at X.
    const get = api({ geocoder: down, stops: { X: [41.1504, -8.644] }, names: { X: "Stop T4" } });
    const { body } = await get(`/plan?from=Stop%20T4&to=E1&date=2026-12-21&after=07:55&limit=1`);
    expect(body.from).toMatchObject({ type: "stop", stopIds: ["T4", "X"], name: "Stop T4" });
    expect(body.from.stopId).toBeUndefined();
    expect(body.itineraries[0].legs[0]).toMatchObject({ mode: "bus", from: { stopId: "T4" } });
    expect((await get(`/plan?from=Stop%20T4&to=X${q}`)).body.error.code).toBe("SAME_ORIGIN_AND_DESTINATION");
  });
});
