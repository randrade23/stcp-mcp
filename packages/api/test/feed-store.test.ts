import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { BACKOFF_MS, REFRESH_MS } from "../src/services/feed/store.js";
import { checkFeeds, feedOptionsFromEnv, type FeedStore } from "../src/services/feed/index.js";
import { CKAN_SEARCH, ckan, type Fake, fakeSources, feedZip, HOUR, NOW, OPERATOR_PAGE, OPERATOR_ZIP, page, PAGE_URL, PORTAL, standard } from "./helpers.js";

let logs: string[];
beforeEach(() => {
  logs = [];
  vi.spyOn(console, "error").mockImplementation((s) => void logs.push(String(s)));
});
afterEach(() => vi.restoreAllMocks());

const mark = async (store: FeedStore, date: string) => (await store.forDate(date)).timetable.trip("AU1")!.headsign;
const portalCalls = (f: Fake) => f.count(CKAN_SEARCH);
const later = (f: Fake, ms = REFRESH_MS + 1) => (f.clock.now += ms);
/** Moves past the TTL and lets the due refreshes finish (a covered date would not wait for them). */
const refreshLater = async (f: Fake, store: FeedStore) => {
  later(f);
  await store.refresh();
};

const current = feedZip({ mark: "current" });
const nextYear = feedZip({ mark: "2027", from: "2027-01-01", until: "2027-03-31", mtime: "2026-12-15T10:00:00" });
/** Like the real portal file: ends before today. */
const stale = feedZip({ mark: "stale", until: "2026-10-25", mtime: "2026-09-04T09:00:00" });

describe("choosing a feed", () => {
  it("fetches nothing until asked, answers from the operator and leaves the portal alone", async () => {
    const f = standard(current);
    const store = f.store();
    expect(f.requests).toEqual([]);
    const got = await store.forDate("2026-12-21");
    expect(got.feed).toMatchObject({ source: "operator", validFrom: "2026-09-07", validUntil: "2026-12-31", publishedAt: "2026-10-20T15:00:00" });
    expect(got.date).toBe("2026-12-21");
    expect(portalCalls(f)).toBe(0);
  });

  it("uses Last-Modified as publishedAt when sent", async () => {
    const f = standard();
    f.routes[OPERATOR_ZIP] = { body: current, lastModified: "Mon, 26 Oct 2026 16:46:04 GMT" };
    expect((await f.store().forDate("2026-12-21")).feed.publishedAt).toBe("2026-10-26T16:46:04.000Z");
  });

  it("keeps the loaded feed for its dates when the operator publishes one that starts later", async () => {
    const f = standard(current);
    const store = f.store();
    expect(await mark(store, "2026-12-21")).toBe("current");
    f.routes[OPERATOR_ZIP] = nextYear;
    later(f);
    expect(await mark(store, "2026-12-21")).toBe("current");
    expect(await mark(store, "2027-01-04")).toBe("2027");
    expect(portalCalls(f)).toBe(0);
  });

  it("after a restart with only a future feed, uses the portal for today", async () => {
    const f = standard(nextYear, [current]);
    const store = f.store();
    expect((await store.forDate("2026-12-21")).feed.source).toBe("portal");
    expect((await store.forDate("2027-01-04")).feed.source).toBe("operator");
    expect(portalCalls(f)).toBe(1);
  });

  it("never uses an older portal file for a date it does not cover", async () => {
    const f = standard(nextYear, [stale, feedZip({ until: "2026-07-01", from: "2026-04-01" })]);
    const store = f.store();
    await expect(store.forDate("2026-12-21")).rejects.toMatchObject({
      status: 422,
      code: "TIMETABLE_NOT_PUBLISHED",
      details: { date: "2026-12-21", validFrom: "2026-09-07", validUntil: "2027-03-31" },
    });
    // The newest portal file has already ended, so older ones are not tried.
    expect(f.count(`${PORTAL}/1/___`)).toBe(0);
    expect(await mark(store, "2026-10-01")).toBe("stale");
  });

  it("tries an older portal file when the newest one starts in the future", async () => {
    const f = standard(nextYear, [nextYear, current]);
    expect(await mark(f.store(), "2026-12-21")).toBe("current");
  });

  it("is TIMETABLE_NOT_PUBLISHED with the covered range when no feed covers the date, never empty", async () => {
    const f = standard(current, [stale]);
    const store = f.store();
    await expect(store.forDate("2027-02-01")).rejects.toMatchObject({
      code: "TIMETABLE_NOT_PUBLISHED",
      details: { validFrom: "2026-09-07", validUntil: "2026-12-31", feeds: [{ source: "operator" }, { source: "portal" }] },
    });
    expect(store.peek("2027-02-01")).toBeNull();
  });

  it("is TIMETABLE_NOT_PUBLISHED for a date inside the range with no service at all", async () => {
    const zip = feedZip({ files: { "calendar_dates.txt": "service_id,date,exception_type\nAU,20261222,2\nBexpU,20261222,2\n" } });
    await expect(standard(zip).store().forDate("2026-12-22")).rejects.toMatchObject({ code: "TIMETABLE_NOT_PUBLISHED" });
  });

  it("prefers the later file when two cover the same dates", async () => {
    const corrected = feedZip({ mark: "corrected", mtime: "2026-11-01T10:00:00" });
    const f = standard(current, [corrected]);
    const store = f.store();
    await store.refresh({ portal: true });
    expect(await mark(store, "2026-12-21")).toBe("corrected");
  });

  it("honours a rollback: a replaced file loses to the source's current one", async () => {
    const f = standard(feedZip({ mark: "bad", mtime: "2026-12-20T10:00:00" }));
    const store = f.store();
    expect(await mark(store, "2026-12-21")).toBe("bad");
    f.routes[OPERATOR_ZIP] = current;
    await refreshLater(f, store);
    expect(await mark(store, "2026-12-21")).toBe("current");
    expect(store.loaded()).toHaveLength(1);
  });

  it("forgets a replaced feed once its dates have passed", async () => {
    const f = standard(current);
    const store = f.store();
    await store.forDate("2026-12-21");
    f.routes[OPERATOR_ZIP] = nextYear;
    later(f);
    await store.refresh();
    expect(store.loaded()).toHaveLength(2);
    f.clock.now = Date.parse("2027-01-03T12:00:00Z");
    await store.refresh();
    expect(store.loaded().map((l) => l.feed.validFrom)).toEqual(["2027-01-01"]);
  });

  it("current() falls back to the newest loaded feed once everything has expired", async () => {
    const f = standard(current);
    f.clock.now = Date.parse("2027-02-01T12:00:00Z");
    const { timetable, feed } = await f.store().current();
    expect(timetable.covers("2027-02-01")).toBe(false);
    expect(feed.validUntil).toBe("2026-12-31");
  });

  it("also reads extra feed URLs, and one failing does not hide the others", async () => {
    const f = standard(current);
    f.routes["https://files.example.org/next.zip"] = nextYear;
    const store = f.store({ extraUrls: ["https://files.example.org/gone.zip", "https://files.example.org/next.zip", "http://files.example.org/x.zip"] });
    expect((await store.forDate("2027-01-04")).feed.source).toBe("extra");
    expect(await store.refresh()).toContainEqual(expect.objectContaining({ source: "extra", ok: false }));
    expect(feedOptionsFromEnv({ STCP_EXTRA_FEED_URLS: " https://a/x.zip, ,https://b/y.zip", STCP_CKAN_URL: "" })).toEqual({
      pageUrl: undefined,
      ckanUrl: undefined,
      extraUrls: ["https://a/x.zip", "https://b/y.zip"],
    });
  });
});

describe("outages", () => {
  it("keeps serving the loaded feed while the operator is down", async () => {
    const f = standard(current);
    const store = f.store();
    await store.forDate("2026-12-21");
    f.routes[PAGE_URL] = 500;
    await refreshLater(f, store);
    expect(await mark(store, "2026-12-21")).toBe("current");
    expect(portalCalls(f)).toBe(0);
  });

  it("keeps serving it when the new download is broken", async () => {
    const f = standard(current);
    const store = f.store();
    await store.forDate("2026-12-21");
    f.routes[OPERATOR_ZIP] = new TextEncoder().encode("<html>maintenance</html>");
    await refreshLater(f, store);
    expect(await mark(store, "2026-12-21")).toBe("current");
    expect(await store.refresh()).toContainEqual({ source: "operator", ok: false, error: "The GTFS download is not a readable zip file." });
  });

  it("falls back to the portal with nothing loaded", async () => {
    const f = standard(current, [current]);
    f.routes[PAGE_URL] = new TypeError("down");
    expect((await f.store().forDate("2026-12-21")).feed.source).toBe("portal");
  });

  it("says which source was unavailable when the date is not covered", async () => {
    const f = standard(current);
    await expect(f.store().forDate("2027-01-04")).rejects.toMatchObject({ code: "TIMETABLE_NOT_PUBLISHED", details: { sourcesUnavailable: ["portal"] } });
  });

  it("is unavailable when nothing can be loaded", async () => {
    const f = fakeSources();
    await expect(f.store().forDate("2026-12-21")).rejects.toMatchObject({ status: 503, code: "TIMETABLE_UNAVAILABLE" });
  });

  it("backs off after a failure, doubling up to an hour, and recovers", async () => {
    const f = fakeSources({ [PAGE_URL]: 500, [CKAN_SEARCH]: 500 });
    const store = f.store();
    const ask = () => store.forDate("2026-12-21").catch(() => "down");
    await Promise.all([ask(), ask(), ask()]);
    expect(f.count(PAGE_URL)).toBe(1);
    for (const [wait, total] of [[BACKOFF_MS - 1, 1], [1, 2], [BACKOFF_MS, 2], [BACKOFF_MS, 3]] as const) {
      f.clock.now += wait;
      await ask();
      expect(f.count(PAGE_URL)).toBe(total);
    }
    for (let i = 0; i < 6; i++) {
      f.clock.now += HOUR;
      await ask();
    }
    expect(f.count(PAGE_URL)).toBe(9);
    f.routes[PAGE_URL] = OPERATOR_PAGE;
    f.routes[OPERATOR_ZIP] = current;
    f.clock.now += HOUR;
    expect(await ask()).toMatchObject({ feed: { source: "operator" } });
  });

  it("logs metadata only", async () => {
    const f = standard(current);
    f.routes[PAGE_URL] = new TypeError("fetch failed for https://www.metrodoporto.pt/pages/337?token=abc");
    await f.store().forDate("2026-12-21").catch(() => {});
    expect(logs.map((l) => JSON.parse(l))).toContainEqual({ level: "error", msg: "feed load failed", source: "operator", error: { name: "UpstreamError" } });
    expect(logs.join()).not.toMatch(/http|token/);
  });

  it("answers 503 and 422 through the app", async () => {
    const app = (f: Fake) => {
      const store = f.store();
      const a = createApp({ feeds: store });
      a.get("/t", async (c) => c.json((await store.forDate(c.req.query("d")!)).feed));
      return a;
    };
    expect((await app(fakeSources()).request("/t?d=2026-12-21")).status).toBe(503);
    const res = await app(standard(current)).request("/t?d=2030-01-01");
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: { code: "TIMETABLE_NOT_PUBLISHED" } });
  });
});

describe("refresh", () => {
  it("sends conditional requests and does not parse an unchanged feed again", async () => {
    const f = standard();
    f.routes[OPERATOR_ZIP] = { body: current, etag: '"v1"', lastModified: "Mon, 26 Oct 2026 16:46:04 GMT" };
    const store = f.store();
    const first = (await store.forDate("2026-12-21")).timetable;
    later(f, REFRESH_MS - 1);
    await store.forDate("2026-12-21");
    expect(f.count(OPERATOR_ZIP)).toBe(1);
    later(f, 2);
    await store.refresh();
    expect((await store.forDate("2026-12-21")).timetable).toBe(first);
    expect(f.requests.at(-1)!.headers).toMatchObject({ "if-none-match": '"v1"', "if-modified-since": "Mon, 26 Oct 2026 16:46:04 GMT" });
  });

  it("recognises the same content without validators or under a new link", async () => {
    const f = standard(current);
    const store = f.store();
    const first = (await store.forDate("2026-12-21")).timetable;
    const moved = "https://www.metrodoporto.pt/metrodoporto/uploads/document/file/900/google_transit.zip";
    f.routes[PAGE_URL] = page([moved, "GTFS"]);
    f.routes[moved] = current;
    await refreshLater(f, store);
    expect((await store.forDate("2026-12-21")).timetable).toBe(first);
    expect(f.count(moved)).toBe(1);
    expect(store.loaded()).toHaveLength(1);
  });

  it("shares one parsed copy when the portal serves the same file", async () => {
    const f = standard(current, [current]);
    const store = f.store();
    await store.refresh({ portal: true });
    const [a, b] = store.loaded();
    expect(a!.timetable).toBe(b!.timetable);
    expect(a!.feed.source).toBe("operator");
    later(f);
    f.clock.now = Math.max(f.clock.now, Date.parse("2027-01-02T12:00:00Z"));
    await store.refresh({ portal: true });
    await store.refresh({ portal: true });
    expect(store.loaded()).toHaveLength(2);
  });
});

describe("feed check", () => {
  const run = (f: Fake) => checkFeeds({ fetchImpl: f.fetch, now: () => f.clock.now });

  it("passes with enough days, noting a portal failure", async () => {
    const r = await run(standard(current));
    expect(r).toMatchObject({ ok: true, reason: "OK: 11 days of timetable from 2026-12-21." });
    expect(r.summary).toContain("A data source answered 503.");
  });

  it("counts days over all feeds", async () => {
    const f = standard(nextYear, [current]);
    expect(await run(f)).toMatchObject({ ok: true, reason: "OK: 101 days of timetable from 2026-12-21." });
  });

  it("fails with fewer than 7 days left", async () => {
    const f = standard(current, [stale]);
    f.clock.now = NOW + 5 * 24 * HOUR;
    expect(await run(f)).toMatchObject({ ok: false, reason: "FAIL: only 6 days of timetable remain from 2026-12-26 (need 7)." });
  });

  it("fails when discovery or parsing breaks, even if the portal still works", async () => {
    const noLink = standard(current, [current]);
    noLink.routes[PAGE_URL] = page();
    expect(await run(noLink)).toMatchObject({ ok: false, reason: "FAIL: operator: No GTFS link was found on the operator's page." });
    const badSchema = standard(feedZip({ files: { "stops.txt": "id\n" } }), [current]);
    expect((await run(badSchema)).reason).toMatch(/^FAIL: operator: .*stops\.txt/);
  });

  it("works with the portal package listed as JSON only", async () => {
    const f = standard(current);
    f.routes[CKAN_SEARCH] = ckan();
    expect((await run(f)).ok).toBe(true);
  });
});

describe("serving while refreshing", () => {
  /** A store whose requests to `hung` URLs stay unanswered until released. */
  function hanging(f: Fake, options: Parameters<Fake["store"]>[0] = {}) {
    const hung = new Set<string>();
    const waiting: { url: string; resume: (error?: Error) => void }[] = [];
    const store = f.store({
      fetchImpl: ((input, init) => {
        const url = String(input);
        if (!hung.has(url)) return f.fetch(input, init);
        return new Promise<Response>((resolve, reject) => {
          waiting.push({ url, resume: (error) => (error ? reject(error) : resolve(f.fetch(input, init))) });
        });
      }) as typeof fetch,
      ...options,
    });
    const release = (error?: Error) => {
      hung.clear();
      for (const w of waiting.splice(0)) w.resume(error);
    };
    return { store, hung, waiting, release };
  }
  /** Whether a promise settles without any request being released. */
  const settled = async (p: Promise<unknown>) => {
    let done = false;
    p.then(
      () => (done = true),
      () => (done = true),
    );
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    return done;
  };

  let unhandled: unknown[];
  const record = (reason: unknown) => void unhandled.push(reason);
  beforeEach(() => {
    unhandled = [];
    process.on("unhandledRejection", record);
  });
  afterEach(async () => {
    await new Promise((r) => setImmediate(r));
    process.off("unhandledRejection", record);
    expect(unhandled).toEqual([]);
  });

  it("answers at once from a covering feed while the operator hangs, for every caller", async () => {
    const f = standard(current);
    const h = hanging(f);
    const first = (await h.store.forDate("2026-12-21")).timetable;
    h.hung.add(PAGE_URL);
    later(f);
    for (const call of [h.store.forDate("2026-12-21"), h.store.forDate("2026-12-22"), h.store.current()]) {
      expect(await settled(call)).toBe(true);
      expect((await call).timetable).toBe(first);
    }
    expect(h.waiting.map((w) => w.url)).toEqual([PAGE_URL]);
    // The server's timer refreshing does not make callers wait either.
    const timer = h.store.refresh();
    expect(await settled(h.store.forDate("2026-12-21"))).toBe(true);
    h.release();
    await timer;
  });

  it("waits on a cold start", async () => {
    const h = hanging(standard(current));
    h.hung.add(PAGE_URL);
    const calls = [h.store.forDate("2026-12-21"), h.store.current()];
    for (const c of calls) expect(await settled(c)).toBe(false);
    h.release();
    for (const c of calls) expect((await c).feed.source).toBe("operator");
  });

  it("waits for a due refresh on an uncovered date, and does not force one that is not due", async () => {
    const f = standard(current, [current]);
    const h = hanging(f);
    await h.store.forDate("2026-12-21");
    await h.store.refresh({ portal: true });
    h.hung.add(PAGE_URL);
    expect(await settled(h.store.forDate("2027-01-04").catch(() => {}))).toBe(true);
    expect(h.waiting).toEqual([]);
    later(f);
    const call = h.store.forDate("2027-01-04");
    const outcome = expect(call).rejects.toMatchObject({ code: "TIMETABLE_NOT_PUBLISHED" });
    expect(await settled(call)).toBe(false);
    h.release();
    await outcome;
    expect(f.count(PAGE_URL)).toBe(2);
  });

  it("uses the new feed once the background refresh finishes; the old timetable stays usable", async () => {
    const f = standard(current);
    const h = hanging(f);
    const old = await h.store.forDate("2026-12-21");
    f.routes[OPERATOR_ZIP] = feedZip({ mark: "corrected", mtime: "2026-12-21T08:00:00" });
    h.hung.add(OPERATOR_ZIP);
    later(f);
    expect(await mark(h.store, "2026-12-21")).toBe("current");
    h.release();
    await h.store.refresh();
    expect(await mark(h.store, "2026-12-21")).toBe("corrected");
    expect(h.store.loaded()).toHaveLength(1);
    expect(old.timetable.trip("AU1")!.headsign).toBe("current");
    expect(old.timetable.tripsOn("2026-12-21")).not.toHaveLength(0);
  });

  it("refreshes a covering portal feed's sources in the background too", async () => {
    const f = standard(nextYear, [current]);
    const h = hanging(f);
    await h.store.forDate("2026-12-21");
    h.hung.add(PAGE_URL).add(CKAN_SEARCH);
    later(f);
    expect(await settled(h.store.forDate("2026-12-21"))).toBe(true);
    h.release();
    await h.store.refresh({ portal: true });
    expect(portalCalls(f)).toBe(2);
  });

  it("keeps a background failure to a log line", async () => {
    const f = standard(current);
    const h = hanging(f);
    await h.store.forDate("2026-12-21");
    h.hung.add(PAGE_URL);
    later(f);
    await h.store.forDate("2026-12-21");
    h.release(new TypeError("down"));
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    expect(logs.map((l) => JSON.parse(l))).toContainEqual(expect.objectContaining({ source: "operator" }));
    expect(await mark(h.store, "2026-12-21")).toBe("current");
  });
});
