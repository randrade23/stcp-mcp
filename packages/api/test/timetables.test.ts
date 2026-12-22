import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { type Fake, type FeedSpec, feedZip, standard } from "./helpers.js";

/**
 * Line A runs S1 - S2 - S3 (and back); one weekday trip turns back at S2. Line Bx runs S1 - S3 on weekdays only.
 * Weekday trips reach 25:20, Saturday's 25:40 (its last, S1 at 25:30). 8 and 25 December are holidays.
 */
const csv = (...rows: string[]) => `${rows.join("\n")}\n`;
const trip = (id: string, ...calls: [time: string, stop: string][]) => calls.map(([time, s], i) => `${id},${time}:00,${time}:00,${s},${i}`);

function spec({ from = "2026-09-07", until = "2026-12-31", prefix = "", mtime }: { from?: string; until?: string; prefix?: string; mtime?: string } = {}): FeedSpec {
  const range = `${from.replaceAll("-", "")},${until.replaceAll("-", "")}`;
  const t = (route: string, service: string, id: string, headsign: string, dir: number) => `${route},${service},${prefix}${id},${headsign},${dir},,1`;
  return {
    mtime,
    files: {
      "stops.txt": csv("stop_id,stop_name,stop_lat,stop_lon,zone_id", "S1,Um,41.1,-8.6,Z1", "S2,Dois,41.11,-8.61,Z1", "S3,Três,41.12,-8.62,Z2", "S4,Quatro,41.13,-8.63,Z2"),
      "trips.txt": csv(
        "route_id,service_id,trip_id,trip_headsign,direction_id,shape_id,wheelchair_accessible",
        t("A", "WD", "w1", "Três", 0),
        t("A", "WD", "w2", "Dois", 0),
        t("A", "WD", "w3", "Três", 0),
        t("A", "WD", "w4", "Três", 0),
        t("A", "WD", "wr", "Um", 1),
        t("Bexp", "BexpU", "x1", "Três", 0),
        t("A", "SA", "s1", "Três", 0),
        t("A", "SA", "s2", "Três", 0),
        t("A", "SU", "u1", "Três", 0),
      ),
      "stop_times.txt": csv(
        "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
        ...[
          trip("w1", ["6:00", "S1"], ["6:05", "S2"], ["6:10", "S3"]),
          trip("w2", ["12:00", "S1"], ["12:05", "S2"]),
          trip("w3", ["23:50", "S1"], ["24:00", "S2"], ["24:10", "S3"]),
          trip("w4", ["25:00", "S1"], ["25:10", "S2"], ["25:20", "S3"]),
          trip("wr", ["7:00", "S3"], ["7:05", "S2"], ["7:10", "S1"]),
          trip("x1", ["6:30", "S1"], ["6:38", "S3"]),
          trip("s1", ["8:00", "S1"], ["8:05", "S2"], ["8:10", "S3"]),
          trip("s2", ["25:30", "S1"], ["25:35", "S2"], ["25:40", "S3"]),
          trip("u1", ["9:00", "S1"], ["9:05", "S2"], ["9:10", "S3"]),
        ]
          .flat()
          .map((r) => `${prefix}${r}`),
      ),
      "calendar.txt": csv(
        "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date",
        `WD,1,1,1,1,1,0,0,${range}`,
        `BexpU,1,1,1,1,1,0,0,${range}`,
        `SA,0,0,0,0,0,1,0,${range}`,
        `SU,0,0,0,0,0,0,1,${range}`,
      ),
      "calendar_dates.txt": csv(
        "service_id,date,exception_type",
        ...["20261208", "20261225"].filter((d) => d >= range.slice(0, 8) && d <= range.slice(9)).flatMap((d) => [`SU,${d},1`, `BexDF,${d},1`, `WD,${d},2`]),
      ),
      "transfers.txt": null,
      "shapes.txt": null,
    },
  };
}

const current = feedZip(spec());
const nextYear = feedZip(spec({ from: "2027-01-01", until: "2027-04-30", prefix: "n", mtime: "2026-12-15T10:00:00" }));
const bothYears = feedZip(spec({ until: "2027-04-30" }));

let logs: string[];
beforeEach(() => {
  logs = [];
  for (const m of ["log", "warn", "error", "info"] as const) vi.spyOn(console, m).mockImplementation((s) => void logs.push(String(s)));
});
afterEach(() => vi.restoreAllMocks());

/** A clock given as Lisbon wall time with its offset. */
function api(at = "2026-12-21T12:00:00+00:00", fake: Fake = standard(current)) {
  fake.clock.now = Date.parse(at);
  const app = createApp({ feeds: fake.store(), now: () => fake.clock.now });
  return async (path: string) => {
    const res = await app.request(path);
    return { status: res.status, body: (await res.json()) as any };
  };
}
const ids = (rows: { tripId: string }[]) => rows.map((r) => r.tripId);

describe("departures", () => {
  it("defaults to today from now, labelled as timetable with the feed's range", async () => {
    const { status, body } = await api("2026-12-21T12:00:40+00:00")("/stops/S1/departures");
    expect(status).toBe(200);
    expect(body).toMatchObject({
      stop: { id: "S1", name: "Um", zone: "Z1" },
      date: "2026-12-21",
      after: "2026-12-21T12:00:00+00:00",
      realtime: false,
      source: "timetable",
      feed: { source: "operator", validFrom: "2026-09-07", validUntil: "2026-12-31" },
      earlyDeparturesMayBeMissing: false,
      truncated: false,
    });
    expect(body.departures[0]).toEqual({
      line: "A",
      headsign: "Dois",
      direction: 0,
      scheduledTime: "12:00",
      scheduled: "2026-12-21T12:00:00+00:00",
      realtime: false,
      tripId: "w2",
      serviceDate: "2026-12-21",
    });
    // Late trips carry the next day's date on the same board.
    expect(body.departures.map((d: any) => d.scheduled)).toEqual(["2026-12-21T12:00:00+00:00", "2026-12-21T23:50:00+00:00", "2026-12-22T01:00:00+00:00"]);
    expect(body).not.toHaveProperty("nothingLeft");
  });

  it("starts another date at 04:00; after=00:00 shows the night before's late trips", async () => {
    const plain = (await api()("/stops/S1/departures?date=2026-12-22")).body;
    expect(plain.after).toBe("2026-12-22T04:00:00+00:00");
    expect(plain.departures[0]).toMatchObject({ tripId: "w1", serviceDate: "2026-12-22" });
    expect(plain.firstDepartures.map((f: any) => [f.line, f.headsign, f.tripId])).toEqual([
      ["A", "Três", "w1"],
      ["A", "Dois", "w2"],
      ["Bx", "Três", "x1"],
    ]);
    const { body } = await api()("/stops/S1/departures?date=2026-12-22&after=00:00");
    expect(body.departures[0]).toMatchObject({ tripId: "w4", serviceDate: "2026-12-21", scheduled: "2026-12-22T01:00:00+00:00" });
    expect(ids(body.departures).slice(1, 4)).toEqual(["w1", "x1", "w2"]);
    // A future date's last train is that day's own, unless the small hours are asked for.
    expect(body.lastDepartures.map((l: any) => l.serviceDate)).toEqual(["2026-12-21", "2026-12-21", "2026-12-21"]);
    expect(plain.lastDepartures.map((l: any) => [l.line, l.headsign, l.tripId, l.serviceDate])).toEqual([
      ["A", "Dois", "w2", "2026-12-22"],
      ["A", "Três", "w4", "2026-12-22"],
      ["Bx", "Três", "x1", "2026-12-22"],
    ]);
  });

  it("just after midnight still shows the evening before, and its last trains", async () => {
    const { body } = await api("2026-12-22T00:20:00+00:00")("/stops/S2/departures?line=A&direction=0");
    expect(body.date).toBe("2026-12-22");
    expect(body.departures[0]).toMatchObject({ tripId: "w4", serviceDate: "2026-12-21", scheduledTime: "01:10" });
    expect(body.lastDepartures).toEqual([expect.objectContaining({ tripId: "w4", serviceDate: "2026-12-21", scheduledTime: "01:10" })]);
  });

  it("does not list trips at their last stop, and counts them", async () => {
    const { body } = await api()("/stops/S2/departures?date=2026-12-22&after=11:00");
    expect(ids(body.departures)).toEqual(["w3", "w4"]);
    expect(body.arrivalsOnly).toBe(1);
  });

  it("limits and says it truncated; filters by line (either name) and direction", async () => {
    const get = api();
    const cut = (await get("/stops/S1/departures?date=2026-12-22&limit=2")).body;
    expect(cut.departures).toHaveLength(2);
    expect(cut.truncated).toBe(true);
    for (const name of ["Bx", "bexp"]) {
      const { body } = await get(`/stops/S1/departures?date=2026-12-22&line=${name}`);
      expect(ids(body.departures)).toEqual(["x1"]);
      expect(body.lastDepartures).toHaveLength(1);
    }
    expect(ids((await get("/stops/S3/departures?date=2026-12-22&direction=1")).body.departures)).toEqual(["wr"]);
  });

  it("uses the holiday and weekend timetables", async () => {
    const get = api();
    expect(ids((await get("/stops/S1/departures?date=2026-12-26&after=03:00")).body.departures)).toEqual(["s1", "s2"]);
    expect(ids((await get("/stops/S1/departures?date=2026-12-27&after=03:00")).body.departures)).toEqual(["u1"]);
    // 25 December: the Sunday service, and the express the feed forgot to remove does not run.
    expect(ids((await get("/stops/S1/departures?date=2026-12-25&after=03:00")).body.departures)).toEqual(["u1"]);
  });

  it("says nothing is left and when the next one is", async () => {
    const { body } = await api()("/stops/S1/departures?date=2026-12-22&after=09:00&line=Bx");
    expect(body.departures).toEqual([]);
    expect(body.nothingLeft.message).toContain("No departures are left on Tuesday 2026-12-22");
    expect(body.nothingLeft.nextDeparture).toMatchObject({ tripId: "x1", serviceDate: "2026-12-23", scheduledTime: "06:30" });
  });

  it("skips days a line does not run, saying why", async () => {
    const { body } = await api()("/stops/S1/departures?date=2026-12-26&line=Bx");
    expect(body.departures).toEqual([]);
    expect(body.nothingLeft.message).toContain("runs only on Monday, Tuesday, Wednesday, Thursday, Friday");
    expect(body.nothingLeft.nextDeparture).toMatchObject({ serviceDate: "2026-12-28" });
  });

  it("says when tomorrow has no published timetable instead of implying no service", async () => {
    const { body } = await api()("/stops/S3/departures?date=2026-12-31&after=09:00&direction=1");
    expect(body.departures).toEqual([]);
    expect(body.nothingLeft).toMatchObject({ nextDeparture: null, noTimetableDate: "2027-01-01" });
    expect(body.nothingLeft.message).toContain("does not mean there is no service");
  });

  it("says trips only end here without searching", async () => {
    const { body } = await api()("/stops/S3/departures?direction=0");
    expect(body.nothingLeft).toMatchObject({ nextDeparture: null, message: expect.stringContaining("only end here") });
  });

  it("is TIMETABLE_NOT_PUBLISHED on the first uncovered day, pointing at trips still running", async () => {
    const get = api("2027-01-01T00:20:00+00:00");
    const night = await get("/stops/S1/departures");
    expect(night.status).toBe(422);
    expect(night.body.error).toMatchObject({ code: "TIMETABLE_NOT_PUBLISHED", details: { date: "2027-01-01", stillRunningServiceDate: "2026-12-31" } });
    const hinted = await get("/stops/S1/departures?date=2026-12-31&after=23:59");
    expect(hinted.body.departures.map((d: any) => [d.tripId, d.scheduled])).toEqual([["w4", "2027-01-01T01:00:00+00:00"]]);

    const later = await get("/stops/S1/departures?date=2027-01-05");
    expect(later.status).toBe(422);
    expect(later.body.error.details).not.toHaveProperty("stillRunningServiceDate");
  });

  it("flags a missing night before", async () => {
    const { body } = await api()("/stops/S1/departures?date=2026-09-07");
    expect(body.earlyDeparturesMayBeMissing).toBe(true);
  });

  it("takes the night before from the old feed when the feed changes", async () => {
    const get = api("2027-01-01T00:20:00+00:00", standard(nextYear, [current]));
    const { body } = await get("/stops/S1/departures");
    expect(body.feed).toMatchObject({ source: "operator", validFrom: "2027-01-01" });
    expect(body.previousFeed).toMatchObject({ source: "portal", validUntil: "2026-12-31" });
    expect(body.departures.slice(0, 2).map((d: any) => [d.tripId, d.serviceDate])).toEqual([
      ["w4", "2026-12-31"],
      ["nw1", "2027-01-01"],
    ]);
    expect(body.earlyDeparturesMayBeMissing).toBe(false);
    // Each trip id resolves in its own date's feed.
    expect((await get("/trips/w4")).body).toMatchObject({ serviceDate: "2026-12-31" });
    expect((await get("/trips/nw4")).body).toMatchObject({ serviceDate: "2027-01-01" });
  });

  it("counts service times from noon minus 12 h on the autumn change night", async () => {
    const { body } = await api("2026-10-24T12:00:00+01:00", standard(bothYears))("/stops/S1/departures?date=2026-10-25&after=00:30");
    expect(body.after).toBe("2026-10-25T00:30:00+01:00");
    expect(body.departures[0]).toMatchObject({ tripId: "s2", serviceDate: "2026-10-24", scheduledTime: "01:30", scheduled: "2026-10-25T01:30:00+01:00" });
    expect(body.departures[1]).toMatchObject({ tripId: "u1", scheduled: "2026-10-25T09:00:00+00:00" });
  });

  it("moves a time in the skipped hour (28 March) one hour later", async () => {
    const { body } = await api("2027-03-27T12:00:00+00:00", standard(bothYears))("/stops/S1/departures?date=2027-03-28&after=00:30");
    expect(body.departures[0]).toMatchObject({ tripId: "s2", serviceDate: "2027-03-27", scheduledTime: "02:30", scheduled: "2027-03-28T02:30:00+01:00" });
    expect(body.departures[1]).toMatchObject({ tripId: "u1", scheduled: "2027-03-28T09:00:00+01:00" });
  });
});

describe("line schedule", () => {
  it("gives each direction's departures and tells the variants apart", async () => {
    const { body } = await api()("/lines/A/schedule?date=2026-12-22");
    expect(body).toMatchObject({ line: { id: "A" }, serviceDate: "2026-12-22", runs: true, realtime: false, source: "timetable", feed: { source: "operator" } });
    const [out, back] = body.directions;
    expect(out).toMatchObject({ direction: 0, headsign: "Dois / Três", stop: null, first: "06:00", last: "01:00" });
    expect(out.patterns).toEqual([
      { key: "a", from: { id: "S1", name: "Um" }, to: { id: "S3", name: "Três" }, stops: 3, trips: 3 },
      { key: "b", from: { id: "S1", name: "Um" }, to: { id: "S2", name: "Dois" }, stops: 2, trips: 1 },
    ]);
    expect(out.departures).toEqual([
      { time: "06:00", pattern: "a", tripId: "w1" },
      { time: "12:00", pattern: "b", tripId: "w2" },
      { time: "23:50", pattern: "a", tripId: "w3" },
      { time: "01:00", nextDay: true, pattern: "a", tripId: "w4" },
    ]);
    expect(back.departures).toEqual([{ time: "07:00", tripId: "wr" }]);
  });

  it("takes a stop and a direction", async () => {
    const { body } = await api()("/lines/A/schedule?date=2026-12-22&stop=S2&direction=0");
    expect(body.directions).toHaveLength(1);
    expect(body.directions[0].stop).toEqual({ id: "S2", name: "Dois" });
    expect(body.directions[0].departures.map((d: any) => d.time)).toEqual(["06:05", "00:00", "01:10"]);
    const end = await api()("/lines/A/schedule?date=2026-12-22&stop=S3&direction=0");
    expect(end.body).toMatchObject({ runs: true, directions: [], reason: expect.stringContaining("end here") });
  });

  it("says why a line does not run; not an error", async () => {
    const get = api();
    const sat = await get("/lines/bexp/schedule?date=2026-12-26");
    expect(sat.status).toBe(200);
    expect(sat.body).toMatchObject({ line: { id: "Bx" }, runs: false, directions: [], runsOnDays: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"] });
    expect((await get("/lines/Bx/schedule?date=2026-12-25")).body.reason).toContain("holiday or other calendar exception");
  });
});

describe("trip", () => {
  it("lists every stop with its scheduled time and no observed position", async () => {
    const { body } = await api()("/trips/w3?date=2026-12-22");
    expect(body).toMatchObject({ tripId: "w3", line: "A", headsign: "Três", serviceDate: "2026-12-22", realtime: false, source: "timetable", from: { id: "S1" }, to: { id: "S3" } });
    expect(body.stops[2]).toEqual({ stopId: "S3", name: "Três", sequence: 2, scheduledTime: "00:10", scheduled: "2026-12-23T00:10:00+00:00" });
    expect(body).not.toHaveProperty("expectedByTimetable");
  });

  it("uses yesterday's run only while it is still going past midnight", async () => {
    const night = (await api("2026-12-26T00:05:00+00:00")("/trips/w3")).body; // Saturday after a holiday Friday, when w3 did not run
    expect(night.error.code).toBe("TRIP_NOT_RUNNING");
    const going = (await api("2026-12-19T00:05:00+00:00")("/trips/w3")).body; // Saturday after a normal Friday
    expect(going).toMatchObject({ date: "2026-12-19", serviceDate: "2026-12-18" });
    expect(going.expectedByTimetable).toMatchObject({ betweenStopIds: ["S2", "S3"] });
    const over = await api("2026-12-19T15:00:00+00:00")("/trips/w3");
    expect(over.status).toBe(404);
    expect(over.body.error).toMatchObject({ code: "TRIP_NOT_RUNNING", details: { nextDate: "2026-12-21" } });
  });

  it("keeps today's run when it runs today, and mentions yesterday's still under way", async () => {
    const { body } = await api("2026-12-22T00:05:00+00:00")("/trips/w3");
    expect(body).toMatchObject({ serviceDate: "2026-12-22", previousDayRunStillUnderWay: "2026-12-21" });
    expect(body).not.toHaveProperty("expectedByTimetable");
  });

  it("answers for a run of 31 December still going on 1 January", async () => {
    const get = api("2027-01-01T00:05:00+00:00");
    expect((await get("/trips/w3")).body).toMatchObject({ serviceDate: "2026-12-31" });
    expect((await get("/trips/w1")).body.error.code).toBe("TIMETABLE_NOT_PUBLISHED");
  });

  it("is TRIP_NOT_RUNNING with no next date when the published dates run out, TRIP_NOT_FOUND for unknown ids", async () => {
    const get = api();
    const last = await get("/trips/s1?date=2026-12-31");
    expect(last.body.error).toMatchObject({ code: "TRIP_NOT_RUNNING", details: { nextDate: null, searchedUntil: "2026-12-31" } });
    const unknown = await get("/trips/W1");
    expect([unknown.status, unknown.body.error.code]).toEqual([404, "TRIP_NOT_FOUND"]);
  });
});

describe("invalid input and logs", () => {
  it.each([
    ["/stops/s1/departures", 404, "STOP_NOT_FOUND"],
    ["/stops/Um/departures", 404, "STOP_NOT_FOUND"],
    ["/stops/S1/departures?line=Z", 404, "LINE_NOT_FOUND"],
    ["/stops/S4/departures?line=A", 404, "LINE_NOT_AT_STOP"],
    ["/stops/S1/departures?date=2026-02-30", 400, "INVALID_DATE"],
    ["/stops/S1/departures?after=25:00", 400, "INVALID_TIME"],
    ["/stops/S1/departures?direction=2", 400, "INVALID_DIRECTION"],
    ["/stops/S1/departures?direction=", 400, "INVALID_DIRECTION"],
    ["/stops/S1/departures?limit=0", 400, "INVALID_LIMIT"],
    ["/stops/S1/departures?limit=101", 400, "INVALID_LIMIT"],
    ["/lines/Z/schedule", 404, "LINE_NOT_FOUND"],
    ["/lines/A/schedule?stop=nope", 404, "STOP_NOT_FOUND"],
    ["/lines/A/schedule?stop=S4", 404, "LINE_NOT_AT_STOP"],
    ["/lines/A/schedule?date=2027-01-01", 422, "TIMETABLE_NOT_PUBLISHED"],
    ["/trips/w1?date=2027-01-02", 422, "TIMETABLE_NOT_PUBLISHED"],
    ["/trips/w1?date=soon", 400, "INVALID_DATE"],
  ])("%s -> %i %s", async (path, status, code) => {
    const res = await api()(path);
    expect([res.status, res.body.error.code]).toEqual([status, code]);
    expect(res.body.error.message).toEqual(expect.any(String));
  });

  it("logs no arguments", async () => {
    const get = api();
    await get("/stops/SECRET-STOP/departures?line=SECRETLINE&after=13:37");
    await get("/trips/SECRET-TRIP");
    await get("/lines/SECRETLINE/schedule?stop=SECRET-STOP");
    await get("/stops/S1/departures?date=SECRETDATE");
    // And when the sources fail.
    const down = api("2026-12-21T12:00:00+00:00", standard(new Uint8Array([1, 2, 3])));
    expect((await down("/stops/SECRET-STOP/departures?line=SECRETLINE")).status).toBeGreaterThanOrEqual(500);
    expect(logs.join("\n")).not.toMatch(/SECRET|13:37/);
    expect(logs.length).toBeGreaterThan(0);
  });
});
