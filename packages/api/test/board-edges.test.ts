/** Boards and plans at their edges: the night before, the clock-change nights, a day that cannot be fetched. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { AppError } from "../src/lib/errors.js";
import { addDays } from "../src/lib/time.js";
import { type Fake, type FeedSpec, feedZip, standard } from "./helpers.js";

/**
 * Line A: 5746 (Póvoa) - M - T, about 1.1 km apart, and back. 5782 (Aeroporto) starts line E to T. Line B runs M - Q.
 * WD runs Monday to Friday (23 and 24 December), SU on Sundays and on the 25 December holiday.
 */
const csv = (...rows: string[]) => `${rows.join("\n")}\n`;
type Call = [time: string, stop: string];
const TRIPS: [id: string, service: "WD" | "SU", headsign: string, calls: Call[], route?: string][] = [
  ["day", "WD", "T", [["10:00", "5746"], ["10:10", "M"], ["10:20", "T"]]],
  ["t1950", "WD", "T", [["19:50", "5746"], ["20:55", "M"], ["21:05", "T"]]],
  ["t2000", "WD", "T", [["20:00", "5746"], ["20:10", "M"], ["20:20", "T"]]],
  ["t2025", "WD", "T", [["20:25", "5746"], ["20:50", "M"], ["21:10", "T"]]],
  ["t2026", "WD", "T", [["20:26", "5746"], ["20:36", "M"], ["20:46", "T"]]],
  ["short", "WD", "M", [["23:00", "5746"], ["23:10", "M"]]],
  ["long", "WD", "T", [["23:20", "5746"], ["23:30", "M"], ["23:40", "T"]]],
  ["back", "WD", "5746", [["22:00", "T"], ["22:10", "M"], ["22:20", "5746"]]],
  ["night", "WD", "T", [["24:30", "5746"], ["24:40", "M"], ["25:13", "T"]]],
  ["bq", "WD", "Q", [["11:00", "M"], ["11:10", "Q"]], "B"],
  ["h0600", "SU", "T", [["6:00", "5746"], ["6:10", "M"], ["6:20", "T"]]],
  ["h0836", "SU", "T", [["8:36", "5746"], ["8:46", "M"], ["8:56", "T"]]],
  ["h0850", "SU", "T", [["8:50", "5746"], ["9:00", "M"], ["9:10", "T"]]],
  ["h0910", "SU", "T", [["9:10", "5746"], ["9:20", "M"], ["9:30", "T"]]],
  ["a0900", "SU", "T", [["9:00", "5782"], ["9:20", "T"]], "E"],
  ["a0910", "SU", "T", [["9:10", "5782"], ["9:30", "T"]], "E"],
];

const spec: FeedSpec = {
  until: "2027-04-30",
  files: {
    "stops.txt": csv(
      "stop_id,stop_name,stop_lat,stop_lon,zone_id",
      "5746,Póvoa,41.10,-8.60,Z1",
      "M,Meio,41.11,-8.60,Z1",
      "T,Termo,41.12,-8.60,Z1",
      "Q,Quarta,41.13,-8.60,Z1",
      "5782,Aeroporto,41.14,-8.60,Z1",
    ),
    "routes.txt": csv("route_id,route_short_name", "A,A", "B,B", "E,E"),
    "trips.txt": csv("route_id,service_id,trip_id,trip_headsign,direction_id", ...TRIPS.map(([id, s, head, , route = "A"]) => `${route},${s},${id},${head},${id === "back" ? 1 : 0}`)),
    "stop_times.txt": csv(
      "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
      ...TRIPS.flatMap(([id, , , calls]) => calls.map(([t, s], i) => `${id},${t}:00,${t}:00,${s},${i}`)),
    ),
    "calendar.txt": csv(
      "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date",
      "WD,1,1,1,1,1,0,0,20260907,20270430",
      "SU,0,0,0,0,0,0,1,20260907,20270430",
    ),
    "calendar_dates.txt": csv("service_id,date,exception_type", "SU,20261225,1", "WD,20261225,2"),
    "transfers.txt": null,
    "shapes.txt": null,
  },
};
const zip = feedZip(spec);

beforeEach(() => {
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

function setup(at = "2026-12-22T12:00:00+00:00", fake: Fake = standard(zip)) {
  fake.clock.now = Date.parse(at);
  const store = fake.store();
  const app = createApp({ feeds: store, now: () => fake.clock.now });
  const get = async (path: string) => {
    const res = await app.request(path);
    return { status: res.status, body: (await res.json()) as any };
  };
  return { app, store, get };
}
const ids = (rows: { tripId: string }[]) => rows.map((r) => r.tripId);
describe("the night before", () => {
  it("stays on the board in the small hours, and another date lists it from 00:00", async () => {
    const { body } = await setup("2026-12-24T00:10:00+00:00").get("/stops/M/departures");
    expect(body.departures[0]).toMatchObject({ tripId: "night", serviceDate: "2026-12-23", scheduled: "2026-12-24T00:40:00+00:00" });
    const dated = (await setup().get("/stops/5746/departures?date=2026-12-24")).body;
    expect(ids(dated.departures).slice(0, 2)).toEqual(["night", "day"]);
  });
});

describe("clock changes", () => {
  it.each([
    ["2026-10-25", "00:35", "2026-10-25T00:40:00+01:00", "2026-10-25T01:13:00+01:00"],
    ["2027-03-28", "00:35", "2027-03-28T00:40:00+00:00", "2027-03-28T02:13:00+01:00"],
  ])("plans across the night of %s", async (date, after, leave, arrive) => {
    // The night trip is a weekday one: move it onto the Saturday.
    const saturday = feedZip({ ...spec, files: { ...spec.files, "calendar.txt": spec.files!["calendar.txt"]!.replace("WD,1,1,1,1,1,0,0", "WD,1,1,1,1,1,1,0") } });
    const { body } = await setup(`${addDays(date, -1)}T12:00:00Z`, standard(saturday)).get(`/plan?from=M&to=T&date=${date}&after=${after}&limit=1`);
    expect(body.itineraries[0]).toMatchObject({ durationMinutes: 33, leave, arrive });
  });
});

describe("a timetable that cannot be fetched", () => {
  const without = (store: ReturnType<typeof setup>["store"], date: string) => {
    const forDate = store.forDate.bind(store);
    store.forDate = async (d) => {
      if (d === date) throw new AppError(503, "TIMETABLE_UNAVAILABLE", "The timetable could not be fetched.");
      return forDate(d);
    };
  };

  it("for the day before, answers the day asked and says early departures may be missing", async () => {
    const { get, store } = setup();
    without(store, "2026-12-22");
    const board = await get("/stops/5746/departures?date=2026-12-23");
    expect(board.status).toBe(200);
    expect(board.body.earlyDeparturesMayBeMissing).toBe(true);
    const plan = await get("/plan?from=5746&to=T&date=2026-12-23&after=09:00");
    expect(plan.status).toBe(200);
    expect(plan.body.warning).toContain("No timetable for the day before is available");
  });

  it("for the next day, still answers the board of the day asked", async () => {
    const { get, store } = setup();
    without(store, "2026-12-24");
    const { status, body } = await get("/stops/5746/departures?date=2026-12-23&after=23:59&line=A");
    expect(status).toBe(200);
    expect(ids(body.departures)).toEqual(["night"]);
  });
});
