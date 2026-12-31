/** The holiday notice: what it marks uncertain, and what it leaves alone. Also the clock-change nights. */
import { describe, expect, it } from "vitest";
import { addDays, lisbonToEpoch, serviceTimeToEpoch } from "../src/lib/time.js";
import { parseFeed, type Timetable } from "../src/services/feed/index.js";
import { NOTICES } from "../src/services/notices-data.js";
import { isRemoved, type Notice, noticeField, noticesFor, uncertainFlag, uncertainFrom, validateNotices } from "../src/services/notices.js";
import { lineSchedule } from "../src/services/schedule.js";
import { feedZip, NOW, standard } from "./helpers.js";

const csv = (...rows: string[]) => `${rows.join("\n")}\n`;
const SCHOOL = "UTIL ESCOLAR:FLUXO 3 20261210";
const SATURDAY = "SABADO:FLUXO 3 20261210";
const SUNDAY = "DOM|FERIADO:FLUXO 3 20261210";
const HOLIDAY = "UTIL FERIAS:FLUXO 3 20261216";

/** Every line: a morning, an evening and a late trip in each service, A -> B in ten minutes. */
const LINES = ["200", "900", "1M"];
const SERVICES = { school: SCHOOL, sat: SATURDAY, sun: SUNDAY, hol: HOLIDAY };
const TIMES = { early: "04:30", dawn: "06:30", noon: "12:00", eve: "19:25", late: "22:00" };
const trips = LINES.flatMap((line) => Object.entries(SERVICES).flatMap(([s, service]) => Object.entries(TIMES).map(([t, time]) => ({ id: `${line}-${s}-${t}`, line, service, time }))));
const DATES: [date: string, service: string][] = [
  ["20261215", SCHOOL],
  ["20261216", SCHOOL],
  ["20261218", SCHOOL],
  ["20261219", SATURDAY],
  ["20261221", SCHOOL],
  ["20261222", HOLIDAY],
  ["20261224", SCHOOL],
  ["20261225", SUNDAY],
  ["20270104", SCHOOL],
  ["20270105", SCHOOL],
];
const files = (dates = DATES) => ({
  "stops.txt": csv("stop_id,stop_name,stop_lat,stop_lon", "A,A,41.1,-8.6", "B,B,41.2,-8.6"),
  "routes.txt": csv("route_id,route_short_name", ...LINES.map((l) => `${l},${l}`)),
  "trips.txt": csv("route_id,service_id,trip_id", ...trips.map((x) => `${x.line},${x.service},${x.id}`)),
  "stop_times.txt": csv(
    "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
    ...trips.flatMap((x) => [`${x.id},${x.time}:00,${x.time}:00,A,1`, `${x.id},${x.time.replace(/(\d)\d$/, (_, d) => `${d}9`)}:00,${x.time.replace(/(\d)\d$/, (_, d) => `${d}9`)}:00,B,2`]),
  ),
  "calendar.txt": null,
  "calendar_dates.txt": csv("service_id,date,exception_type", ...dates.map(([d, s]) => `${s},${d},1`)),
});
const zip = feedZip({ files: files() });
const t: Timetable = parseFeed(zip);

const uncertain = (id: string, date: string) => uncertainFrom(t.trip(id)!, date) === 0;
const [notice] = NOTICES;
const REF = { text: notice!.text, sourceUrl: notice!.sourceUrl, publishedAt: "2026-12-16" };

describe("school holidays", () => {
  it("marks the school-day service from 16 December, from the 21st in Gaia, up to 4 January", () => {
    for (const [line, date, expected] of [
      ["200", "2026-12-15", false],
      ["200", "2026-12-16", true],
      ["1M", "2026-12-16", true],
      ["900", "2026-12-18", false],
      ["900", "2026-12-21", true],
      ["200", "2027-01-04", true],
      ["900", "2027-01-04", true],
      ["200", "2027-01-05", false],
    ] as const) {
      expect(uncertain(`${line}-school-noon`, date), `${line} ${date}`).toBe(expected);
    }
  });

  it("leaves a feed that already runs another service alone", () => {
    expect(uncertain("200-hol-noon", "2026-12-22")).toBe(false);
    expect(uncertain("200-sat-noon", "2026-12-19")).toBe(false);
  });
});

describe("24 and 25 December", () => {
  it("24th: a weekday service contradicts it after the small hours", () => {
    expect(uncertain("200-school-early", "2026-12-24")).toBe(true); // school holidays in any case
    expect(uncertain("900-school-noon", "2026-12-24")).toBe(true);
  });

  it("24th: a Saturday service is right by day and uncertain after 19:30", () => {
    expect(uncertain("200-sat-noon", "2026-12-24")).toBe(false);
    const eve = t.trip("200-sat-eve")!; // 19:25, at B 19:29
    expect(uncertainFrom(eve, "2026-12-24")).toBe(eve.stopIds.length);
    expect(uncertain("200-sat-late", "2026-12-24")).toBe(true);
    expect(uncertainFlag(t.trip("200-sat-late")!, "2026-12-24", 1)).toEqual({ uncertain: true });
    expect(uncertainFlag(t.trip("200-sat-noon")!, "2026-12-24", 1)).toEqual({});
  });

  it("25th: day trips before 07:00 are unconfirmed, night lines and the rest are not", () => {
    expect(uncertain("200-sun-dawn", "2026-12-25")).toBe(true);
    expect(uncertain("1M-sun-dawn", "2026-12-25")).toBe(false);
    expect(uncertain("200-sun-noon", "2026-12-25")).toBe(false);
  });

  it("never removes a trip", () => {
    expect(t.tripsOn("2026-12-25").filter((x) => x.serviceId === SUNDAY)).toHaveLength(15);
    expect(isRemoved(t.trip("200-sun-dawn")!, "2026-12-25")).toBe(false);
  });
});

describe("New Year's Eve", () => {
  const at = (iso: string) => Date.parse(iso);

  it("marks the lines whose terminal moves from 18:00, and leaves the day alone", () => {
    expect(uncertain("200-hol-noon", "2026-12-31")).toBe(false);
    expect(uncertain("200-hol-eve", "2026-12-31")).toBe(true);
    expect(uncertain("1M-sun-early", "2027-01-01")).toBe(true);
    expect(uncertain("200-sun-noon", "2027-01-01")).toBe(false);
    expect(uncertain("900-hol-eve", "2026-12-31")).toBe(true);
    expect(uncertain("900-hol-noon", "2026-12-31")).toBe(false);
  });

  it("runs the 31st as a Saturday and the 1st as a holiday, only where the feed has a weekday", () => {
    const dates: [string, string][] = [["20261226", SATURDAY], ["20261227", SUNDAY], ["20261230", SCHOOL], ["20261231", SCHOOL], ["20270101", SCHOOL]];
    const services = (zipDates: [string, string][], date: string) => [...parseFeed(feedZip({ files: files(zipDates) })).servicesOn(date)];
    expect(services(dates, "2026-12-30")).toEqual([SCHOOL]);
    expect(services(dates, "2026-12-31")).toEqual([SATURDAY]);
    expect(services(dates, "2027-01-01")).toEqual([SUNDAY]);
    // A corrected feed is left alone, and so is one without the other day.
    expect(services([["20261226", SCHOOL], ["20261231", SUNDAY]], "2026-12-31")).toEqual([SUNDAY]);
    expect(services([["20261230", SCHOOL], ["20261231", SCHOOL]], "2026-12-31")).toEqual([SCHOOL]);
  });

  it("marks the lines diverted for the concerts, only in their hours", () => {
    expect(uncertain("200-sat-eve", "2027-01-02")).toBe(true);
    expect(uncertain("200-sat-noon", "2027-01-02")).toBe(false);
    expect(uncertain("200-sat-late", "2027-01-02")).toBe(false);
    expect(uncertain("900-sat-eve", "2027-01-02")).toBe(false);
    expect(noticesFor(["2027-01-02"], at("2027-01-01T12:00:00Z")).map((n) => n.text).join()).toContain("a 2 de janeiro");
    expect(noticesFor(["2027-01-02"], at("2027-01-02T21:00:00Z")).map((n) => n.text).join()).not.toContain("Concertos");
  });

  it("is on both days, not the day before, and goes away at 08:00", () => {
    const shows = (date: string, now: string) => noticesFor([date], at(now)).some((n) => n.text.startsWith("Passagem de ano"));
    expect(shows("2026-12-30", "2026-12-30T12:00:00Z")).toBe(false);
    expect(shows("2026-12-31", "2026-12-30T12:00:00Z")).toBe(true);
    expect(shows("2027-01-01", "2027-01-01T07:59:00Z")).toBe(true);
    expect(shows("2027-01-01", "2027-01-01T08:00:00Z")).toBe(false);
  });
});

describe("what answers carry", () => {
  it("gives the notice for the dates it is about", () => {
    expect(noticesFor(["2026-12-15", "2026-12-16"], NOW)).toEqual([REF]);
    expect(noticeField(["2027-01-05"], NOW)).toEqual({});
  });

  it("is on the line schedule, with the times it affects", async () => {
    const s = await lineSchedule(standard(zip).store(), "200", "2026-12-16", { now: NOW });
    expect(s.notices).toEqual([REF]);
    expect(s.directions[0]!.trips.every((x) => x.uncertain)).toBe(true);
  });
});

describe("the data", () => {
  it("is valid, and mistakes in it are refused", () => {
    expect(() => validateNotices(NOTICES)).not.toThrow();
    // transportai cuts longer texts.
    for (const n of NOTICES.filter((x) => x.period)) expect(n.text.length, n.id).toBeLessThanOrEqual(500);
    const rule = { from: "2026-12-31", until: "2026-12-31", callsAfter: "20:00" };
    const good: Notice = { id: "x", sourceUrl: "https://example.org/n", publishedAt: "2026-12-01", text: "t", rules: [rule] };
    expect(() => validateNotices([good])).not.toThrow();
    const bad: object[] = [
      { ...good, sourceUrl: "nope" },
      { ...good, publishedAt: "2026-02-30" },
      { ...good, rules: [] },
      { ...good, rules: [{ ...rule, callsAfter: "8pm" }] },
      { ...good, rules: [{ ...rule, until: "2026-12-30" }] },
      { ...good, rules: [{ ...rule, lastStart: "20:00" }] },
      { ...good, days: [{ date: "2026-12-31", as: "2026-12-26" }] },
      { ...good, days: [{ date: "2026-12-31", as: "2026-12-31", service: "UTIL" }] },
    ];
    for (const n of bad) expect(() => validateNotices([n as Notice]), JSON.stringify(n)).toThrow("Invalid service notice");
    expect(() => validateNotices([good, good])).toThrow("repeated id");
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

});
