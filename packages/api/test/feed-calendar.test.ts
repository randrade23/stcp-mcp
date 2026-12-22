import { describe, expect, it } from "vitest";
import { callsOnDay, formatClock, formatServiceTime, parseFeed, serviceDays, tripRuns } from "../src/services/feed/index.js";
import { serviceTimeToEpoch } from "../src/lib/time.js";
import { feedZip, standard } from "./helpers.js";

const t = parseFeed(feedZip());
const on = (date: string) => [...t.servicesOn(date)].sort();

describe("calendar", () => {
  it("applies weekdays, the range and exceptions, and ignores the undefined service", () => {
    expect(on("2026-12-21")).toEqual(["AU", "BexpU"]);
    expect(on("2026-12-19")).toEqual(["AS"]);
    expect(on("2026-12-20")).toEqual(["ADF"]);
    expect(on("2027-01-01")).toEqual([]);
    expect(on("2026-09-06")).toEqual([]);
    expect(t.warnings.join("\n")).toMatch(/do not exist, ignored: BexDF/);
  });

  it("takes the exceptions as they are: no holiday rule is built in", () => {
    expect(on("2026-12-08")).toEqual(["ADF", "BexpU"]);
    expect(t.runsOn(t.trip("BX1")!, "2026-12-08")).toBe(true);
  });
});

describe("after midnight", () => {
  const store = () => standard().store();

  it("adds the previous day's late trips to a day", async () => {
    const days = await serviceDays(store(), "2026-12-22");
    expect(days.previous?.date).toBe("2026-12-21");
    const calls = callsOnDay(days, "S3").map((c) => [c.trip.id, c.serviceDate, formatClock(c.clockSeconds)]);
    expect(calls).toEqual([
      ["AU2", "2026-12-21", "00:10"],
      ["AU1", "2026-12-22", "06:06"],
      ["BX1", "2026-12-22", "06:38"],
      ["AU3", "2026-12-22", "07:00"],
      ["AU2", "2026-12-22", "00:10"],
    ]);
    expect(callsOnDay(days, "S3").at(-1)!.clockSeconds).toBe(87_000);
    // Called before midnight yesterday: not part of today.
    expect(callsOnDay(days, "S1").filter((c) => c.serviceDate === "2026-12-21")).toEqual([]);
  });

  it("uses each date's own calendar", async () => {
    // Sunday's 25:00 trip belongs to Monday's early hours.
    const days = await serviceDays(store(), "2026-12-21");
    const runs = tripRuns(days).map((r) => `${r.trip.id}@${r.serviceDate}-${r.offsetSeconds}`);
    expect(runs).toEqual(["ADF2@2026-12-20-86400", "AU1@2026-12-21-0", "AU2@2026-12-21-0", "AU3@2026-12-21-0", "BX1@2026-12-21-0"]);
  });

  it("says when the previous day is not covered, and fails when the day itself is not", async () => {
    expect((await serviceDays(store(), "2026-09-07")).previous).toBeNull();
    await expect(serviceDays(store(), "2027-01-01")).rejects.toMatchObject({ code: "TIMETABLE_NOT_PUBLISHED" });
  });

  it("formats times for serviceTimeToEpoch", () => {
    expect(formatServiceTime(92_460)).toBe("25:41:00");
    expect(formatClock(92_460)).toBe("01:41");
    expect(serviceTimeToEpoch("2026-12-31", formatServiceTime(92_460))).toBe(Date.parse("2027-01-01T01:41:00Z"));
  });
});
