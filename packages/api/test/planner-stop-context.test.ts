/** A stop confirmed by its municipality is the same end as its id. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { feedZip } from "./helpers.js";
import { api, type Json } from "./planner-helpers.js";

afterEach(() => vi.unstubAllGlobals());

// Santo Ovídio and D. João II are within walking distance, so a place there could be boarded at either.
const zip = feedZip({
  from: "2026-09-07",
  until: "2026-12-31",
  files: {
    "stops.txt": "stop_id,stop_name,stop_lat,stop_lon,zone_id\nSO,Santo Ovídio,41.1169,-8.6062,Z\nDJ,D. João II,41.1206,-8.6065,Z\nSB,São Bento,41.1455,-8.6105,Z\n",
    "routes.txt": "route_id,route_short_name\nD,D\n",
    "trips.txt": "route_id,service_id,trip_id,direction_id\nD,ALL,n,0\nD,ALL,s,1\n",
    "stop_times.txt":
      "trip_id,arrival_time,departure_time,stop_id,stop_sequence\nn,08:00:00,08:00:00,SO,0\nn,08:02:00,08:02:00,DJ,1\nn,08:10:00,08:10:00,SB,2\ns,08:15:00,08:15:00,SB,0\ns,08:23:00,08:23:00,DJ,1\ns,08:25:00,08:25:00,SO,2\n",
    "calendar.txt": "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nALL,1,1,1,1,1,1,1,20260907,20261231\n",
    "calendar_dates.txt": null,
    "transfers.txt": null,
    "shapes.txt": null,
  },
});
const beside = { name: "Café", lat: 41.117, lon: -8.606, areas: [{ name: "Vila Nova de Gaia", adminLevel: 7 }] };
const get = () => api({ zip, geocoder: () => [beside] });
const q = "&date=2026-10-07&after=07:30";
const named = encodeURIComponent("Santo Ovídio, Gaia");

describe("a stop named with its municipality", () => {
  it("answers in /plan as its id does, as origin and destination", async () => {
    for (const [from, to] of [["SO", "SB"], ["SB", "SO"]] as const) {
      const byId = await get()(`/plan?from=${from}&to=${to}${q}`);
      const byName = await get()(`/plan?from=${from === "SO" ? named : from}&to=${to === "SO" ? named : to}${q}`);
      expect(byName.status).toBe(200);
      expect(byName.body).toEqual(byId.body);
      expect(byName.body[from === "SO" ? "from" : "to"]).toMatchObject({ type: "stop", stopId: "SO" });
      expect(byName.body.itineraries.length).toBeGreaterThan(0);
    }
  });

  it("is the same stop as its id", async () => {
    for (const [from, to] of [[named, "SO"], ["SO", named]] as const) {
      expect((await get()(`/plan?from=${from}&to=${to}${q}`)).body.error.code).toBe("SAME_ORIGIN_AND_DESTINATION");
    }
  });

  it("works in /plan-many, at either end", async () => {
    const out = (await get()(`/plan-many?from=SB&to=${named}&to=SO${q}`)).body.results;
    expect(out[0].destination).toEqual(out[1].destination);
    expect(out[0].itineraries).toEqual(out[1].itineraries);
    const back = (await get()(`/plan-many?from=${named}&to=SO&to=SB${q}`)).body;
    expect(back.from).toMatchObject({ type: "stop", stopId: "SO" });
    expect(back.results.map((r: Json) => r.error?.code ?? r.destination.stopId)).toEqual(["SAME_ORIGIN_AND_DESTINATION", "SB"]);
  });
});
