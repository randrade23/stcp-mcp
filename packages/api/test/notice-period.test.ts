/** Notices with a period: when they show, what they mark, and that they expire. On made-up notices, not the real data. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { NOTICES } from "../src/services/notices-data.js";
import { type Notice, validateNotices } from "../src/services/notices.js";
import { feedZip, standard } from "./helpers.js";

const list = vi.hoisted(() => {
  const base = { sourceUrl: "https://example.org/n", publishedAt: "2026-12-18" };
  return [
    { ...base, id: "strike", text: "Greve total.", textEn: "Full strike.", period: { from: "2026-12-30T04:00", until: "2027-01-02T04:00", uncertain: true } },
    { ...base, id: "partial", text: "Greve parcial.", textEn: "Partial strike.", period: { from: "2027-01-02T04:00", until: "2027-01-09T04:00" } },
    { ...base, id: "works", text: "Obras na linha Bx.", textEn: "Works on line Bx.", period: { from: "2026-12-22T06:35", until: "2026-12-22T12:00", uncertain: true, lines: ["Bx"] } },
    { ...base, id: "morning", text: "Obras de manhã.", textEn: "Morning works.", period: { from: "2026-12-23T06:02", until: "2026-12-23T06:04", uncertain: true } },
  ];
});
vi.mock("../src/services/notices-data.js", () => ({ NOTICES: list }));

beforeEach(() => {
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

/** The feed ends on 31 December 2026, S1 06:01 -> S3 06:05, S1 23:50 -> S3 00:10; Bx 06:30 -> 06:38. */
function setup(at: string, until?: string) {
  const fake = standard(feedZip({ until }));
  fake.clock.now = Date.parse(at);
  const app = createApp({ feeds: fake.store(), now: () => fake.clock.now });
  return async (path: string) => {
    const res = await app.request(path);
    return { status: res.status, body: (await res.json()) as any };
  };
}
const texts = (body: any) => (body.notices ?? []).map((n: any) => n.text);
const board = (date: string, more = "") => `/stops/S1/departures?date=${date}${more}`;

describe("a notice with a period", () => {
  it("is on every answer about a service day it touches, and on no other", async () => {
    const get = setup("2026-12-28T12:00:00Z");
    for (const path of [board("2026-12-30"), "/lines/A?date=2026-12-30", "/lines/A/schedule?date=2026-12-30", "/trips/AU1?date=2026-12-30", "/plan?from=S1&to=S3&date=2026-12-30"]) {
      expect(texts((await get(path)).body), path).toEqual(["Greve total."]);
    }
    expect((await get(board("2026-12-29"))).body).not.toHaveProperty("notices");
    // The small hours of the 30th belong to the 29th, before it starts.
    const night = (await get("/trips/AU2?date=2026-12-29")).body;
    expect(night).not.toHaveProperty("uncertain");
  });

  it("marks the calls inside it as uncertain, and only informs without `uncertain`", async () => {
    const get = setup("2026-12-28T12:00:00Z");
    const { departures } = (await get(board("2026-12-30"))).body;
    expect(departures.length).toBeGreaterThan(0);
    expect(departures.every((d: any) => d.uncertain)).toBe(true);
    const plan = (await get("/plan?from=S1&to=S3&date=2026-12-30&after=06:00")).body;
    expect(plan.itineraries[0].legs[0].uncertain).toBe(true);
    // From the first call inside the period on: a train stopped there does not go further either.
    const trip = (await get("/trips/AU1?date=2026-12-23")).body;
    expect(trip.stops.map((s: any) => !!s.uncertain)).toEqual([false, true, true]);
  });

  it("marks only the lines it names", async () => {
    const get = setup("2026-12-21T12:00:00Z");
    expect(texts((await get(board("2026-12-22"))).body)).toEqual(["Obras na linha Bx."]);
    // Bx leaves S1 at 06:30, five minutes before the works, and calls at S3 inside them; so does line A at S3, at 07:00.
    const bx = (await get("/trips/BX1?date=2026-12-22")).body;
    expect(bx.stops.map((x: any) => !!x.uncertain)).toEqual([false, true]);
    const a = (await get("/trips/AU3?date=2026-12-22")).body;
    expect(a.stops.some((x: any) => x.uncertain)).toBe(false);
  });

  it("expires at `until`, without a deploy", async () => {
    expect(texts((await setup("2026-12-22T11:59:00Z")(board("2026-12-22"))).body)).toEqual(["Obras na linha Bx."]);
    expect((await setup("2026-12-22T12:00:00Z")(board("2026-12-22"))).body).not.toHaveProperty("notices");
  });

  it("is on the error when the day has no timetable", async () => {
    const get = setup("2026-12-31T12:00:00Z", "2026-11-25");
    for (const [date, text] of [["2027-01-01", "Greve total."], ["2027-01-02", "Greve parcial."], ["2027-01-08", "Greve parcial."]] as const) {
      const { status, body } = await get(board(date));
      expect([status, body.error.code], date).toEqual([422, "TIMETABLE_NOT_PUBLISHED"]);
      expect(body.error.message).toContain(text);
      expect(texts(body.error.details)).toEqual([text]);
    }
    expect((await get(board("2027-01-09"))).body.error.details).not.toHaveProperty("notices");
  });
});

it("refuses mistakes in a period", () => {
  const good = NOTICES[0] as Notice;
  const period = good.period!;
  expect(() => validateNotices([{ ...good, period: { ...period, lines: ["A"] } }])).not.toThrow();
  for (const bad of [
    undefined,
    { ...period, until: period.from },
    { ...period, from: "2026-12-31" },
    { ...period, from: "2026-02-30T04:00" },
    { ...period, until: "2027-01-02T24:00" },
    { ...period, uncertain: false },
    { ...period, lines: [] },
    { from: period.from, until: period.until, lines: ["A"] },
    { ...period, end: "2027-01-02T04:00" },
  ]) {
    expect(() => validateNotices([{ ...good, period: bad } as Notice]), JSON.stringify(bad)).toThrow("Invalid service notice");
  }
});
