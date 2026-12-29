/** The last timetable standing in after its end, until the next one is published. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { isHoliday } from "../src/lib/holidays.js";
import { addDays } from "../src/lib/time.js";
import { checkFeeds } from "../src/services/feed/index.js";
import { standInDay } from "../src/services/feed/stand-in.js";
import { type Fake, feedFiles, feedZip, NEWEST, standard } from "./helpers.js";

// The real strikes and holiday notices of these days have tests of their own.
vi.mock("../src/services/notices-data.js", () => ({
  NOTICES: [{ id: "strike", sourceUrl: "https://example.org/n", publishedAt: "2026-12-18", text: "Greve.", textEn: "Strike.", period: { from: "2027-01-04T04:00", until: "2027-01-05T04:00", uncertain: true } }],
}));

beforeEach(() => {
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const current = feedZip();
const nextYear = feedZip({ mark: "2027", from: "2027-01-04", until: "2027-03-31", mtime: "2027-01-03T10:00:00" });

function setup(at: string, fake: Fake = standard(current)) {
  fake.clock.now = Date.parse(at);
  const store = fake.store();
  const app = createApp({ feeds: store, now: () => fake.clock.now });
  const get = async (path: string) => {
    const res = await app.request(path);
    return { status: res.status, body: (await res.json()) as any };
  };
  return { fake, store, get };
}
const board = (date: string) => `/stops/S1/departures?date=${date}&after=04:00`;
const trips = (body: any) => body.departures.map((d: any) => d.tripId);
const texts = (body: any) => (body.notices ?? []).map((n: any) => n.text);

describe("after the timetable's last day", () => {
  it("answers as on a like day: a holiday as a Sunday, else the same weekday", async () => {
    const { get } = setup("2027-01-02T12:00:00Z");
    expect(trips((await get(board("2027-01-01"))).body)).toEqual(["ADF1", "ADF2"]); // a Friday, but New Year's Day
    expect(trips((await get(board("2027-01-02"))).body)).toEqual(["AS1"]);
    expect(trips((await get(board("2027-01-03"))).body)).toEqual(["ADF1", "ADF2"]);
    expect(trips((await get(board("2027-01-04"))).body)).toEqual(["AU1", "BX1", "AU2"]);
  });

  it("says so on every answer with times, next to what the operator announced", async () => {
    const { get } = setup("2026-12-30T12:00:00Z");
    for (const path of [board("2027-01-04"), "/lines/A?date=2027-01-04", "/lines/A/schedule?date=2027-01-04", "/trips/AU1?date=2027-01-04", "/plan?from=S1&to=S3&date=2027-01-04&after=06:00"]) {
      const { status, body } = await get(path);
      expect(status, path).toBe(200);
      expect(body.timetable, path).toMatchObject({ source: "portal", validUntil: "2026-12-31", confirmed: false });
      expect(texts(body), path).toEqual(["Greve."]);
    }
  });

  it("says nothing of it about the days the timetable covers", async () => {
    const { body } = await setup("2026-12-30T12:00:00Z").get(board("2026-12-30"));
    expect(body.timetable).not.toHaveProperty("confirmed");
    expect(body).not.toHaveProperty("notices");
  });

  it("says it in a plan made on the last evening when the ride is on the next day", async () => {
    // A Sunday bus at 00:30.
    const files = { "stop_times.txt": feedFiles()["stop_times.txt"]!.replaceAll(",9:00:00", ",0:30:00").replaceAll(",9:10:00", ",0:40:00") };
    const { get, store } = setup("2026-12-30T12:00:00Z", standard(feedZip({ files })));
    await store.refresh();
    const ride = (body: any) => body.itineraries.flatMap((i: any) => i.legs.map((l: any) => l.serviceDate));
    const late = (await get("/plan?from=S1&to=S3&date=2026-12-31&after=23:55")).body;
    expect([ride(late), late.timetable.confirmed]).toEqual([["2027-01-01"], false]);
    const evening = (await get("/plan?from=S1&to=S3&date=2026-12-31&after=22:00&limit=1")).body;
    expect([ride(evening), evening.timetable.confirmed]).toEqual([["2026-12-31"], undefined]);
  });

  it("gives way to a timetable that covers the date, and keeps standing in until that one starts", async () => {
    const { fake, store, get } = setup("2027-01-02T12:00:00Z");
    expect((await store.forDate("2027-01-04")).feed.confirmed).toBe(false);
    fake.routes[NEWEST] = nextYear;
    fake.clock.now += 7 * 3_600_000;
    await store.refresh();
    const { body } = await get(board("2027-01-04"));
    expect(body.timetable).toMatchObject({ validFrom: "2027-01-04" });
    expect(body.timetable).not.toHaveProperty("confirmed");
    expect(texts(body)).toEqual(["Greve."]);
    expect((await store.forDate("2027-01-03")).feed).toMatchObject({ validUntil: "2026-12-31", confirmed: false });
    // Once nothing can be asked about its days any more, it goes.
    fake.clock.now = Date.parse("2027-01-06T12:00:00Z");
    await store.refresh();
    expect(store.loaded().map((l) => l.feed.validFrom)).toEqual(["2027-01-04"]);
  });

  it("looks for the next timetable first, and never counts as one", async () => {
    const { store } = setup("2027-01-02T12:00:00Z", standard(nextYear));
    expect(store.standIn("2027-01-04")).toBeNull();
    expect((await store.forDate("2027-01-04")).feed).not.toHaveProperty("confirmed");
    const old = setup("2027-01-02T12:00:00Z").store;
    await old.forDate("2027-01-04");
    expect(old.peek("2027-01-04")).toBeNull();
  });

  it("is listed by the feed check, which does not count it", async () => {
    const fake = standard(current);
    fake.clock.now = Date.parse("2026-12-30T12:00:00Z");
    const { ok, reason, summary } = await checkFeeds({ fetchImpl: fake.fetch, now: () => fake.clock.now });
    expect(ok).toBe(false);
    expect(reason).toContain("only 2 days");
    expect(summary).toContain("| 2027-01-01 | 2026-12-27 | ADF | 2 |\n| 2027-01-02 | 2026-12-26 | AS | 1 |");
    expect(summary).toContain("| 2027-01-04 | 2026-12-28 | AU, BexpU | 4 |");
    expect(summary).not.toContain("2027-01-08");
  });

  it("stops a month after the timetable's end", async () => {
    const { get } = setup("2027-01-31T12:00:00Z");
    expect((await get(board("2027-01-31"))).status).toBe(200);
    expect((await get(board("2027-02-01"))).body.error.code).toBe("TIMETABLE_NOT_PUBLISHED");
  });

  it("survives a restart while the source is down", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stand-in-"));
    try {
      const first = setup("2027-01-02T12:00:00Z").fake;
      await first.store({ dataDir: dir }).refresh();
      const down = standard(current);
      down.clock.now = Date.parse("2027-01-03T12:00:00Z");
      for (const url of Object.keys(down.routes)) down.routes[url] = new TypeError("down");
      expect((await down.store({ dataDir: dir }).forDate("2027-01-04")).feed.confirmed).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the day that stands in", () => {
  const pick = (date: string, on: (d: string) => string[], from = "2026-09-07", until = "2026-12-31") => standInDay(date, from, until, (d) => new Set(on(d)));

  it("is the latest like day, never a holiday or the eve of one", () => {
    expect(pick("2027-01-04", () => ["X"])).toBe("2026-12-28");
    expect(pick("2027-01-07", () => ["X"])).toBe("2026-12-17"); // Thursdays 24 and 31 December are eves
    expect(pick("2027-01-08", () => ["X"])).toBe("2026-12-18"); // Friday 25 December is a holiday
    expect(pick("2027-01-01", () => ["X"])).toBe("2026-12-27");
  });

  it("follows most of the last weeks, not one odd week", () => {
    expect(pick("2027-01-04", (d) => [d > "2026-12-20" ? "HOLIDAYS" : "SCHOOL"])).toBe("2026-12-14");
  });

  it("sees through a date in the service id", () => {
    expect(pick("2027-01-04", (d) => [`${d > "2026-12-20" ? "FERIAS" : "ESCOLAR"} ${d.replaceAll("-", "")}`])).toBe("2026-12-14");
  });

  it("is null when the timetable has no such day", () => {
    expect(pick("2027-01-04", () => ["X"], "2026-12-29")).toBeNull();
    expect(pick("2027-01-04", () => [])).toBeNull();
  });
});

it("knows the national holidays, Easter's included", () => {
  const year = (y: number) => Array.from({ length: 365 }, (_, i) => addDays(`${y}-01-01`, i)).filter(isHoliday);
  expect(year(2026)).toEqual(["2026-01-01", "2026-04-03", "2026-04-05", "2026-04-25", "2026-05-01", "2026-06-04", "2026-06-10", "2026-08-15", "2026-10-05", "2026-11-01", "2026-12-01", "2026-12-08", "2026-12-25"]);
  expect(year(2027).slice(1, 6)).toEqual(["2027-03-26", "2027-03-28", "2027-04-25", "2027-05-01", "2027-05-27"]);
});
