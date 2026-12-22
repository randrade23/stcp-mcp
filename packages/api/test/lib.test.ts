import { describe, expect, it } from "vitest";
import { Cached, CachedMap } from "../src/lib/cache.js";
import { haversineMeters, parseLatLon } from "../src/lib/geo.js";
import { cmp, normalize, scoreText } from "../src/lib/text.js";
import { addDays, epochToLisbonIso, isTime, lisbonNow, lisbonToEpoch, resolveDate, serviceTimeToEpoch } from "../src/lib/time.js";

describe("text", () => {
  it("normalizes accents, case, punctuation and connecting words", () => {
    expect(normalize("Estádio do Dragão")).toBe("estadio dragao");
    expect(normalize("Vila d'Este")).toBe("vila d este");
  });
  it("scores matches", () => {
    expect(scoreText("Trindade", "trindade")).toBe(100);
    expect(scoreText("Senhora da Hora", "senhora")).toBe(85);
    expect(scoreText("Trindade", "trin")).toBe(80);
    expect(scoreText("Hospital São João", "sao hosp")).toBe(60);
    expect(scoreText("Trindade", "rinda")).toBe(50);
    expect(scoreText("Trindade", "povoa")).toBe(0);
  });
  it("cmp is locale independent", () => {
    expect(["b", "a", "B"].sort(cmp)).toEqual(["B", "a", "b"]);
  });
});

describe("time", () => {
  it("handles Lisbon winter and summer time", () => {
    expect(lisbonNow(Date.parse("2026-12-07T08:00:00Z"))).toEqual({ date: "2026-12-07", time: "08:00" });
    expect(epochToLisbonIso(lisbonToEpoch("2026-07-01", "08:00"))).toBe("2026-07-01T08:00:00+01:00");
  });
  it("accepts service times that are not zero-padded or are past midnight", () => {
    expect(serviceTimeToEpoch("2026-12-07", "6:01:00")).toBe(Date.parse("2026-12-07T06:01:00Z"));
    expect(serviceTimeToEpoch("2026-12-31", "25:41:00")).toBe(Date.parse("2027-01-01T01:41:00Z"));
  });
  it("resolves dates", () => {
    const now = Date.parse("2026-12-31T23:30:00Z");
    expect(resolveDate(undefined, now)).toBe("2026-12-31");
    expect(resolveDate("amanhã", now)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(() => resolveDate("2026-13-01", now)).toThrow(RangeError);
  });
  it("isTime wants HH:mm", () => {
    expect(isTime("23:59")).toBe(true);
    expect(isTime("6:01")).toBe(false);
  });
});

describe("geo", () => {
  it("measures distances and parses coordinates", () => {
    expect(haversineMeters(0, 0, 1, 0)).toBeCloseTo(111_195, -1);
    expect(parseLatLon("41.15, -8.61")).toEqual({ lat: 41.15, lon: -8.61 });
    expect(parseLatLon("Trindade")).toBeNull();
    expect(parseLatLon("91,0")).toBeNull();
  });
});

describe("cache", () => {
  it("shares a load, refreshes after the TTL and serves stale when a refresh fails", async () => {
    let now = 0;
    let loads = 0;
    let broken = false;
    const c = new Cached(
      async () => {
        if (broken) throw new Error("down");
        return ++loads;
      },
      10,
      () => now,
    );
    expect(await Promise.all([c.get(), c.get()])).toEqual([1, 1]);
    now = 11;
    expect(await c.get()).toBe(2);
    broken = true;
    now = 30;
    expect(await c.get()).toBe(2);
  });
  it("does not cache a failure, and can refuse stale values", async () => {
    let now = 0;
    let broken = false;
    const c = new Cached(
      async () => {
        if (broken) throw new Error("down");
        return 1;
      },
      10,
      () => now,
      false,
    );
    expect(await c.get()).toBe(1);
    broken = true;
    now = 11;
    await expect(c.get()).rejects.toThrow("down");
    broken = false;
    expect(await c.get()).toBe(1);
  });
  it("CachedMap caches per key", async () => {
    const seen: string[] = [];
    const m = new CachedMap(async (k) => (seen.push(k), k), 1000);
    await m.get("a");
    await m.get("a");
    await m.get("b");
    expect(seen).toEqual(["a", "b"]);
  });
});
