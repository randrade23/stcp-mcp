/** Service notices (the 2026 Christmas one, on a hand-made feed), "last metro to X" and the clock-change nights. */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { AppError } from "../src/lib/errors.js";
import { addDays, lisbonToEpoch, serviceTimeToEpoch } from "../src/lib/time.js";
import { NOTICES } from "../src/services/notices-data.js";
import { type Notice, validateNotices } from "../src/services/notices.js";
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
const flagged = (rows: { tripId: string; uncertain?: true }[]) => ids(rows.filter((r) => r.uncertain));
const [natal] = NOTICES;
const NOTICE = { text: natal!.text, sourceUrl: natal!.sourceUrl, publishedAt: "2026-12-21" };

describe("the Christmas notice", () => {
  it("24 December: removes late starts and the small hours, and marks what may not run", async () => {
    const { body } = await setup().get("/stops/5746/departures?date=2026-12-24");
    expect(ids(body.departures)).toEqual(["day", "t1950", "t2000", "t2025"]);
    expect(flagged(body.departures)).toEqual(["t2000", "t2025"]);
    expect(body.notices).toEqual([NOTICE]);
    expect(ids(body.lastDepartures)).toEqual(["t2025"]);
    // At the middle stop, the 19:50 is past 21:00 only further on.
    const m = (await setup().get("/stops/M/departures?date=2026-12-24&to=T&after=19:00")).body;
    expect(m.departures.map((d: any) => [d.tripId, d.arrivalTime, !!d.uncertain])).toEqual([
      ["t2000", "20:20", true],
      ["t2025", "21:10", true],
      ["t1950", "21:05", true],
    ]);
  });

  it("an empty board says why and gives the next departure, on the 25th", async () => {
    const { body } = await setup().get("/stops/5746/departures?date=2026-12-24&after=21:00");
    expect(body.departures).toEqual([]);
    expect(body.nothingLeft.message).toContain(natal!.text);
    expect(body.nothingLeft.nextDeparture).toMatchObject({ tripId: "h0836", serviceDate: "2026-12-25", scheduledTime: "08:36", uncertain: true });
  });

  it("25 December: starts at 08:36, and at 09:10 from Aeroporto; the 24th's night trips are gone", async () => {
    const { body } = await setup().get("/stops/5746/departures?date=2026-12-25&after=00:00");
    expect(ids(body.departures)).toEqual(["h0836", "h0850", "h0910"]);
    expect(flagged(body.departures)).toEqual(["h0836", "h0850"]);
    expect(ids(body.firstDepartures)).toEqual(["h0836"]);
    expect(body.notices).toEqual([NOTICE]);
    const airport = (await setup().get("/stops/5782/departures?date=2026-12-25")).body;
    expect(ids(airport.departures)).toEqual(["a0910"]);
    expect(airport.departures[0]).not.toHaveProperty("uncertain");
    expect(airport.notices).toEqual([NOTICE]);
  });

  it("leaves the 23rd's small hours and other days alone", async () => {
    const eve = (await setup().get("/stops/5746/departures?date=2026-12-24&after=00:00")).body;
    expect(eve.departures[0]).toMatchObject({ tripId: "night", serviceDate: "2026-12-23" });
    const other = (await setup().get("/stops/5746/departures?date=2026-12-23")).body;
    expect(ids(other.departures)).toContain("night");
    expect(other).not.toHaveProperty("notices");
    expect(flagged(other.departures)).toEqual([]);
  });

  it("schedule, lines and trip say the same", async () => {
    const { get } = setup();
    const schedule = (await get("/lines/A/schedule?date=2026-12-24&direction=0")).body;
    expect(schedule.notices).toEqual([NOTICE]);
    expect(flagged(schedule.directions[0].departures)).toEqual(["t2000", "t2025"]);
    const compact = (await get("/lines/A/schedule?date=2026-12-24&direction=0&compact=1")).body;
    expect(compact.directions[0].patterns.flatMap((p: any) => p.uncertainTimes ?? [])).toEqual(["20:00", "20:25"]);

    const line = (await get("/lines/A?date=2026-12-24")).body;
    expect(line.notices).toEqual([NOTICE]);
    expect(line.line.tripsOnDate).toBe(4);
    expect((await get("/lines?date=2026-12-25&compact=1")).body.notices).toEqual([NOTICE]);

    const trip = (await get("/trips/t1950?date=2026-12-24")).body;
    expect(trip.notices).toEqual([NOTICE]);
    expect(trip.stops.map((s: any) => !!s.uncertain)).toEqual([false, false, true]);
    expect(trip).not.toHaveProperty("uncertain");
    expect((await get("/trips/t2000?date=2026-12-24")).body.uncertain).toBe(true);

    for (const [id, date] of [["t2026", "2026-12-24"], ["night", "2026-12-25"], ["h0600", "2026-12-25"]]) {
      const gone = await get(`/trips/${id}?date=${date}`);
      expect([gone.status, gone.body.error.code], `${id} ${date}`).toEqual([404, "TRIP_NOT_RUNNING"]);
      expect(gone.body.error.details.notices).toEqual([NOTICE]);
      expect(gone.body.error.message).toContain(natal!.text);
    }
    // Asked for the 24th, the run on its calendar day is the 23rd's, still going after midnight.
    expect((await get("/trips/night?date=2026-12-24")).body.serviceDate).toBe("2026-12-23");
  });

  it("the planner removes, marks, explains and finds the next journey", async () => {
    const { get } = setup();
    const day = (await get("/plan?from=5746&to=T&date=2026-12-24&after=19:45")).body;
    expect(day.itineraries.map((i: any) => [i.legs[0].tripId, !!i.legs[0].uncertain])).toEqual([["t2000", true], ["t2025", true], ["t2025", true]]);
    expect(day.notices).toEqual([NOTICE]);

    const late = (await get("/plan?from=5746&to=T&date=2026-12-24&after=22:00")).body;
    expect(late.itineraries).toEqual([]);
    expect(late.note).toContain(natal!.text);
    expect(late.nextJourney.legs[0]).toMatchObject({ tripId: "h0836", serviceDate: "2026-12-25", uncertain: true });
    expect(late.notices).toEqual([NOTICE]);

    const many = (await get("/plan-many?from=5746&to=T&to=M&date=2026-12-25")).body;
    expect(many.after).toBe("2026-12-25T04:00:00+00:00");
    expect(many.notices).toEqual([NOTICE]);
    // Nothing before 08:00, so the first journey comes as nextJourney, with the reason.
    expect(many.results[0].itineraries).toEqual([]);
    expect(many.results[0].nextJourney.legs[0].tripId).toBe("h0836");
    expect(many.results[0].note).toContain(natal!.text);
    // Any other date lists its first trains, though they leave more than 2 h after 04:00.
    const first = (await get("/plan?from=5746&to=T&date=2026-12-27")).body;
    expect(first.itineraries[0].legs[0].tripId).toBe("h0600");
    expect(first.itineraries.map((i: any) => i.leaveTime)).toContain("06:00");
  });

  /**
   * Every endpoint, on the two affected dates. A new route fails this test until it is listed here with what it must
   * not show, or as one that has nothing to do with dates.
   */
  it("no endpoint shows a cancelled trip", async () => {
    const { app, get } = setup();
    const gone = /"(t2026|short|long|back|night|h0600|a0900)"|\b(20:26|23:00|23:20|24:30|06:00)\b/;
    const probes: Record<string, string[]> = {
      "/health": [],
      "/healthz": [],
      "/stops": [],
      "/stops/:id": [],
      "/lines": ["/lines?date=2026-12-24", "/lines?date=2026-12-25"],
      "/lines/:line": ["/lines/A?date=2026-12-24"],
      "/stops/:id/departures": ["/stops/5746/departures?date=2026-12-24", "/stops/M/departures?date=2026-12-25&after=00:00", "/stops/5782/departures?date=2026-12-25"],
      "/lines/:line/schedule": ["/lines/A/schedule?date=2026-12-24", "/lines/E/schedule?date=2026-12-25", "/lines/A/schedule?date=2026-12-25&stop=M"],
      "/trips/:tripId": ["/trips/day?date=2026-12-24"],
      "/plan": ["/plan?from=5746&to=T&date=2026-12-24&after=20:00", "/plan?from=5746&to=T&date=2026-12-25&after=00:00"],
      "/plan-many": ["/plan-many?from=5746&to=T&date=2026-12-24&after=22:30"],
    };
    const routes = [...new Set(app.routes.filter((r) => r.method === "GET").map((r) => r.path))].filter((p) => !p.includes("*"));
    expect(routes.sort()).toEqual(Object.keys(probes).sort());
    for (const path of Object.values(probes).flat()) {
      const { status, body } = await get(path);
      expect(status, path).toBe(200);
      expect(body.notices, path).toEqual([NOTICE]);
      expect(JSON.stringify({ ...body, notices: undefined, note: undefined }), path).not.toMatch(gone);
    }
    const count = (await get("/lines/A?date=2026-12-25")).body.line.tripsOnDate;
    expect(count).toBe(3);
  });

  it("nothing asks whether a service runs without going through runsOn", () => {
    const root = fileURLToPath(new URL("../src/", import.meta.url));
    const using = (readdirSync(root, { recursive: true }) as string[])
      .filter((f) => f.endsWith(".ts") && /\.servicesOn\(/.test(readFileSync(root + f, "utf8")))
      .sort();
    // timetable.ts defines runsOn; store.ts asks if a feed has anything; schedule.ts names a line's weekdays; trips.ts
    // tells a cancelled trip from one that never ran that day.
    expect(using).toEqual(["services/feed/store.ts", "services/feed/timetable.ts", "services/schedule.ts", "services/trips.ts"]);
  });

  it("the data is valid, and mistakes in it are refused", () => {
    expect(() => validateNotices(NOTICES)).not.toThrow();
    const good: Notice = { id: "x", sourceUrl: "https://example.org/n", publishedAt: "2026-12-01", text: "t", rules: [{ serviceDate: "2026-12-31", lastStart: "20:00" }] };
    expect(() => validateNotices([good])).not.toThrow();
    const bad: object[] = [
      { ...good, sourceUrl: "nope" },
      { ...good, publishedAt: "2026-02-30" },
      { ...good, rules: [] },
      { ...good, rules: [{ serviceDate: "2026-12-31", lastStart: "8pm" }] },
      { ...good, rules: [{ serviceDate: "2026-12-31", lastTrip: "20:00" }] },
      { ...good, rules: [{ serviceDate: "2026-12-31", uncertain: { after: "21:00" } }] },
      { ...good, rules: [{ serviceDate: "2026-12-31", stops: { "1": { from: "09:00" } } }] },
    ];
    for (const n of bad) expect(() => validateNotices([n as Notice]), JSON.stringify(n)).toThrow("Invalid service notice");
    expect(() => validateNotices([good, good])).toThrow("repeated id");
  });
});

describe("first and last train", () => {
  it("to= gives only trains that go on there, with the arrival, and one first and one last", async () => {
    const { get } = setup();
    const t = (await get("/stops/5746/departures?date=2026-12-23&to=T")).body;
    expect(t.to).toEqual({ id: "T", name: "Termo" });
    expect(ids(t.departures)).not.toContain("short");
    expect(t.lastDepartures).toEqual([expect.objectContaining({ tripId: "night", arrivalTime: "01:13", arrival: "2026-12-24T01:13:00+00:00" })]);
    expect(t.firstDepartures).toEqual([expect.objectContaining({ tripId: "day", arrivalTime: "10:20" })]);
    // The later train with the longer headsign serves the shorter one's stop too.
    const m = (await get("/stops/5746/departures?date=2026-12-23&to=M&after=22:59")).body;
    expect(ids(m.departures)).toEqual(["short", "long", "night"]);
    expect(ids(m.lastDepartures)).toEqual(["night"]);
  });

  it("to= with no direct train points to the planner; bad values are refused", async () => {
    const { get } = setup();
    const { body } = await get("/stops/5746/departures?date=2026-12-23&to=Q");
    expect(body).toMatchObject({ departures: [], lastDepartures: [], firstDepartures: [], noDirectTrain: expect.stringContaining("plan_trip") });
    expect(body).not.toHaveProperty("nothingLeft");
    expect((await get("/stops/5746/departures?to=nope")).body.error.code).toBe("STOP_NOT_FOUND");
    expect((await get("/stops/5746/departures?to=5746")).body.error.code).toBe("SAME_STOP");
  });

  it("in the small hours, lists the last trains of directions that finished before midnight too", async () => {
    const { body } = await setup("2026-12-24T00:10:00+00:00").get("/stops/M/departures");
    expect(body.departures[0]).toMatchObject({ tripId: "night", serviceDate: "2026-12-23" });
    expect(body.lastDepartures.map((l: any) => [l.tripId, l.serviceDate])).toEqual([
      ["night", "2026-12-23"],
      ["back", "2026-12-23"],
      ["bq", "2026-12-23"],
    ]);
    // The first trains are this morning's.
    expect(body.firstDepartures[0]).toMatchObject({ serviceDate: "2026-12-24" });
  });
});

describe("clock changes", () => {
  it("leaves every other day exactly as wall clock", () => {
    const changes = ["2026-03-29", "2026-10-25", "2027-03-28", "2027-10-31"];
    for (let d = "2026-01-01"; d <= "2027-12-31"; d = addDays(d, 1)) {
      if (changes.includes(d) || changes.includes(addDays(d, 1))) continue;
      for (const [time, day, clock] of [["00:30:00", d, "00:30"], ["05:44:00", d, "05:44"], ["23:59:00", d, "23:59"], ["25:41:00", addDays(d, 1), "01:41"]] as const) {
        expect(serviceTimeToEpoch(d, time), `${d} ${time}`).toBe(lisbonToEpoch(day, clock));
      }
    }
  });

  it("keeps durations true on both change nights", () => {
    for (const eve of ["2026-10-24", "2027-03-27"]) {
      expect(serviceTimeToEpoch(eve, "25:13:00") - serviceTimeToEpoch(eve, "24:40:00"), eve).toBe(33 * 60_000);
    }
    expect(serviceTimeToEpoch("2026-10-25", "06:00:00")).toBe(Date.parse("2026-10-25T06:00:00Z"));
    expect(serviceTimeToEpoch("2027-03-28", "06:00:00")).toBe(Date.parse("2027-03-28T06:00:00+01:00"));
  });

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

  it("for the next day, does not call it unpublished", async () => {
    const { get, store } = setup();
    without(store, "2026-12-24");
    const { body } = await get("/stops/5746/departures?date=2026-12-23&after=23:59&line=A&direction=0&to=T");
    const empty = (await get("/stops/T/departures?date=2026-12-23&after=23:00&direction=1")).body;
    expect(body.departures).toHaveLength(1);
    expect(empty.nothingLeft).toMatchObject({ nextDeparture: null, noTimetableDate: "2026-12-24" });
    expect(empty.nothingLeft.message).toContain("No timetable for 2026-12-24 is available");
    expect(empty.nothingLeft.message).not.toContain("publish");
  });
});
