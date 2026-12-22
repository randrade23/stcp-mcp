import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { BACKOFF_MS, REFRESH_MS } from "../src/services/feed/store.js";
import { checkFeeds, feedOptionsFromEnv, type FeedStore, parseFeed, schemaChanges } from "../src/services/feed/index.js";
import { CKAN_SHOW, ckan, type Fake, fakeSources, feedZip, HOUR, NEWEST, NOW, PORTAL, standard } from "./helpers.js";

let logs: string[];
beforeEach(() => {
  logs = [];
  vi.spyOn(console, "error").mockImplementation((s) => void logs.push(String(s)));
});
afterEach(() => vi.restoreAllMocks());

const mark = async (store: FeedStore, date: string) => (await store.forDate(date)).timetable.trip("AU1")!.headsign;
const portalCalls = (f: Fake) => f.count(CKAN_SHOW);
/** The portal has a new upload: a new address, as each upload is. */
const upload = (f: Fake, zip: Uint8Array, url = `${PORTAL}/next/gtfs.zip`, name = "GTFS STCP 30-12-2026") => {
  f.routes[CKAN_SHOW] = ckan([url, name]);
  f.routes[url] = zip;
};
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
  it("fetches nothing until asked, then lists the package and takes the newest file only", async () => {
    const f = standard(current, [stale]);
    const store = f.store();
    expect(f.requests).toEqual([]);
    const got = await store.forDate("2026-12-21");
    expect(got.feed).toMatchObject({ source: "portal", validFrom: "2026-09-07", validUntil: "2026-12-31", publishedAt: "2026-10-20T15:00:00" });
    expect(got.date).toBe("2026-12-21");
    expect(f.requests.map((r) => r.url)).toEqual([CKAN_SHOW, NEWEST]);
  });

  it("uses Last-Modified as publishedAt when sent", async () => {
    const f = standard();
    f.routes[NEWEST] = { body: current, lastModified: "Mon, 26 Oct 2026 16:46:04 GMT" };
    expect((await f.store().forDate("2026-12-21")).feed.publishedAt).toBe("2026-10-26T16:46:04.000Z");
  });

  it("falls back to the next file when the newest is broken, and reports no failure", async () => {
    const f = standard(new TextEncoder().encode("<html>maintenance</html>"), [current]);
    const store = f.store();
    expect(await mark(store, "2026-12-21")).toBe("current");
    expect(await store.refresh()).toEqual([{ source: "portal", ok: true }]);
  });

  it("never asks for a file the portal declares tiny", async () => {
    const f = standard(current);
    f.routes[CKAN_SHOW] = ckan([`${PORTAL}/tiny`, "GTFS STCP 30-12-2026", "ZIP", 219_677], [NEWEST, "GTFS STCP 28-12-2026", "ZIP", 6_000_000]);
    expect(await mark(f.store(), "2026-12-21")).toBe("current");
    expect(f.count(`${PORTAL}/tiny`)).toBe(0);
  });

  it("is a failure, not an absence, when the file that may hold today is broken", async () => {
    const f = standard(new TextEncoder().encode("junk"), [stale]);
    const store = f.store();
    await expect(store.forDate("2026-12-21")).rejects.toMatchObject({ status: 503, code: "TIMETABLE_UNAVAILABLE" });
    expect(await mark(store, "2026-10-01")).toBe("stale");
  });

  it("keeps the loaded feed for its dates when the portal's next file starts later", async () => {
    const f = standard(current);
    const store = f.store();
    expect(await mark(store, "2026-12-21")).toBe("current");
    upload(f, nextYear);
    await refreshLater(f, store);
    expect(await mark(store, "2026-12-21")).toBe("current");
    expect(await mark(store, "2027-01-04")).toBe("2027");
  });

  it("after a restart with only a future file, also loads the one before it", async () => {
    const f = standard(nextYear, [current]);
    const store = f.store();
    expect(await mark(store, "2026-12-21")).toBe("current");
    expect(await mark(store, "2027-01-04")).toBe("2027");
  });

  it("never uses an older file for a date it does not cover", async () => {
    const f = standard(nextYear, [stale, feedZip({ until: "2026-07-01", from: "2026-04-01" })]);
    const store = f.store();
    await expect(store.forDate("2026-12-21")).rejects.toMatchObject({
      status: 422,
      code: "TIMETABLE_NOT_PUBLISHED",
      details: { date: "2026-12-21", validFrom: "2026-09-07", validUntil: "2027-03-31" },
    });
    // The file before the newest has already ended, so older ones are not tried.
    expect(f.count(`${PORTAL}/1/___`)).toBe(0);
    expect(await mark(store, "2026-10-01")).toBe("stale");
  });

  it("is TIMETABLE_NOT_PUBLISHED for a date inside the range with no service at all", async () => {
    const zip = feedZip({ files: { "calendar_dates.txt": "service_id,date,exception_type\nAU,20261222,2\nBexpU,20261222,2\n" } });
    await expect(standard(zip).store().forDate("2026-12-22")).rejects.toMatchObject({ code: "TIMETABLE_NOT_PUBLISHED" });
  });

  it("honours a rollback: a replaced file loses to the source's current one", async () => {
    const f = standard(feedZip({ mark: "bad", mtime: "2026-12-20T10:00:00" }));
    const store = f.store();
    expect(await mark(store, "2026-12-21")).toBe("bad");
    upload(f, current);
    await refreshLater(f, store);
    expect(await mark(store, "2026-12-21")).toBe("current");
    expect(store.loaded()).toHaveLength(1);
  });

  it("forgets a replaced feed once its dates have passed", async () => {
    const f = standard(current);
    const store = f.store();
    await store.forDate("2026-12-21");
    upload(f, nextYear);
    await refreshLater(f, store);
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
      ckanUrl: undefined,
      extraUrls: ["https://a/x.zip", "https://b/y.zip"],
    });
  });
});

describe("outages", () => {
  it("keeps serving the loaded feed while the portal is down", async () => {
    const f = standard(current);
    const store = f.store();
    await store.forDate("2026-12-21");
    f.routes[CKAN_SHOW] = 500;
    await refreshLater(f, store);
    expect(await mark(store, "2026-12-21")).toBe("current");
  });

  it("keeps serving it when the new upload is broken", async () => {
    const f = standard(current);
    const store = f.store();
    await store.forDate("2026-12-21");
    upload(f, new TextEncoder().encode("<html>maintenance</html>"));
    await refreshLater(f, store);
    expect(await mark(store, "2026-12-21")).toBe("current");
    expect(await store.refresh()).toContainEqual({ source: "portal", ok: false, error: "The GTFS download is not a readable zip file." });
  });

  it("is unavailable when nothing can be loaded", async () => {
    const f = fakeSources();
    await expect(f.store().forDate("2026-12-21")).rejects.toMatchObject({ status: 503, code: "TIMETABLE_UNAVAILABLE" });
  });

  it("backs off after a failure, doubling up to an hour, and recovers", async () => {
    const f = fakeSources({ [CKAN_SHOW]: 500 });
    const store = f.store();
    const ask = () => store.forDate("2026-12-21").catch(() => "down");
    await Promise.all([ask(), ask(), ask()]);
    expect(portalCalls(f)).toBe(1);
    for (const [wait, total] of [[BACKOFF_MS - 1, 1], [1, 2], [BACKOFF_MS, 2], [BACKOFF_MS, 3]] as const) {
      f.clock.now += wait;
      await ask();
      expect(portalCalls(f)).toBe(total);
    }
    for (let i = 0; i < 6; i++) {
      f.clock.now += HOUR;
      await ask();
    }
    expect(portalCalls(f)).toBe(9);
    f.routes[CKAN_SHOW] = ckan([NEWEST, "GTFS STCP 28-12-2026"]);
    f.routes[NEWEST] = current;
    f.clock.now += HOUR;
    expect(await ask()).toMatchObject({ feed: { source: "portal" } });
  });

  it("logs metadata only", async () => {
    const f = standard(current);
    f.routes[CKAN_SHOW] = new TypeError("fetch failed for https://dadosabertos.cm-porto.pt/x?token=abc");
    await f.store().forDate("2026-12-21").catch(() => {});
    expect(logs.map((l) => JSON.parse(l))).toContainEqual({ level: "error", msg: "feed load failed", source: "portal", error: { name: "UpstreamError" } });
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
    f.routes[NEWEST] = { body: current, etag: '"v1"', lastModified: "Mon, 26 Oct 2026 16:46:04 GMT" };
    const store = f.store();
    const first = (await store.forDate("2026-12-21")).timetable;
    later(f, REFRESH_MS - 1);
    await store.forDate("2026-12-21");
    expect(f.count(NEWEST)).toBe(1);
    later(f, 2);
    await store.refresh();
    expect((await store.forDate("2026-12-21")).timetable).toBe(first);
    expect(f.requests.at(-1)!.headers).toMatchObject({ "if-none-match": '"v1"', "if-modified-since": "Mon, 26 Oct 2026 16:46:04 GMT" });
  });

  it("recognises the same content under a new address", async () => {
    const f = standard(current);
    const store = f.store();
    const first = (await store.forDate("2026-12-21")).timetable;
    upload(f, current);
    await refreshLater(f, store);
    expect((await store.forDate("2026-12-21")).timetable).toBe(first);
    expect(store.loaded()).toHaveLength(1);
  });

  it("shares one parsed copy when an extra URL serves the same file", async () => {
    const url = "https://files.example.org/same.zip";
    const f = standard(current);
    f.routes[url] = current;
    const store = f.store({ extraUrls: [url] });
    await store.refresh();
    const [a, b] = store.loaded();
    expect(a!.timetable).toBe(b!.timetable);
    expect(a!.feed.source).toBe("extra");
  });
});

describe("feed check", () => {
  // The fixtures are not STCP's columns: compare them with themselves unless the schema is the point.
  const expected = parseFeed(feedZip()).columns;
  const run = (f: Fake, schema = expected) => checkFeeds({ fetchImpl: f.fetch, now: () => f.clock.now }, schema);

  it("passes with enough days", async () => {
    expect(await run(standard(current))).toMatchObject({ ok: true, reason: "OK: 11 days of timetable from 2026-12-21." });
  });

  it("counts days over all feeds", async () => {
    expect(await run(standard(nextYear, [current]))).toMatchObject({ ok: true, reason: "OK: 101 days of timetable from 2026-12-21." });
  });

  it("fails with fewer than 5 days left", async () => {
    const f = standard(current, [stale]);
    f.clock.now = NOW + 7 * 24 * HOUR;
    expect(await run(f)).toMatchObject({ ok: false, reason: "FAIL: only 4 days of timetable remain from 2026-12-28 (need 5)." });
  });

  it("fails when discovery or parsing breaks", async () => {
    const empty = standard(current);
    empty.routes[CKAN_SHOW] = ckan();
    expect(await run(empty)).toMatchObject({ ok: false, reason: "FAIL: portal: The open-data portal has no usable GTFS file." });
    expect((await run(standard(feedZip({ files: { "stops.txt": "id\n" } })))).reason).toMatch(/^FAIL: portal: .*stops\.txt/);
  });

  it("fails when a file gains or loses a column", async () => {
    const r = await run(standard(current), { ...expected, "routes.txt": "route_id,route_short_name,route_url" });
    expect(r).toMatchObject({ ok: false });
    expect(r.reason).toBe("FAIL: the feed's schema changed: routes.txt lost route_url; routes.txt gained route_color, route_text_color.");
    expect(schemaChanges({ "a.txt": "x" }, { "b.txt": "x" })).toEqual(["a.txt is new", "b.txt is gone"]);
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

  it("answers at once from a covering feed while the portal hangs, for every caller", async () => {
    const f = standard(current);
    const h = hanging(f);
    const first = (await h.store.forDate("2026-12-21")).timetable;
    h.hung.add(CKAN_SHOW);
    later(f);
    for (const call of [h.store.forDate("2026-12-21"), h.store.forDate("2026-12-22"), h.store.current()]) {
      expect(await settled(call)).toBe(true);
      expect((await call).timetable).toBe(first);
    }
    expect(h.waiting.map((w) => w.url)).toEqual([CKAN_SHOW]);
    // The server's timer refreshing does not make callers wait either.
    const timer = h.store.refresh();
    expect(await settled(h.store.forDate("2026-12-21"))).toBe(true);
    h.release();
    await timer;
  });

  it("waits on a cold start", async () => {
    const h = hanging(standard(current));
    h.hung.add(CKAN_SHOW);
    const calls = [h.store.forDate("2026-12-21"), h.store.current()];
    for (const c of calls) expect(await settled(c)).toBe(false);
    h.release();
    for (const c of calls) expect((await c).feed.source).toBe("portal");
  });

  it("waits for a due refresh on an uncovered date, and does not force one that is not due", async () => {
    const f = standard(current, [current]);
    const h = hanging(f);
    await h.store.forDate("2026-12-21");
    h.hung.add(CKAN_SHOW);
    expect(await settled(h.store.forDate("2027-01-04").catch(() => {}))).toBe(true);
    expect(h.waiting).toEqual([]);
    later(f);
    const call = h.store.forDate("2027-01-04");
    const outcome = expect(call).rejects.toMatchObject({ code: "TIMETABLE_NOT_PUBLISHED" });
    expect(await settled(call)).toBe(false);
    h.release();
    await outcome;
    expect(f.count(CKAN_SHOW)).toBe(2);
  });

  it("uses the new feed once the background refresh finishes; the old timetable stays usable", async () => {
    const f = standard(current);
    const h = hanging(f);
    const old = await h.store.forDate("2026-12-21");
    upload(f, feedZip({ mark: "corrected", mtime: "2026-12-21T08:00:00" }), `${PORTAL}/corrected`);
    h.hung.add(`${PORTAL}/corrected`);
    later(f);
    expect(await mark(h.store, "2026-12-21")).toBe("current");
    h.release();
    await h.store.refresh();
    expect(await mark(h.store, "2026-12-21")).toBe("corrected");
    expect(h.store.loaded()).toHaveLength(1);
    expect(old.timetable.trip("AU1")!.headsign).toBe("current");
    expect(old.timetable.tripsOn("2026-12-21")).not.toHaveLength(0);
  });

  it("keeps a background failure to a log line", async () => {
    const f = standard(current);
    const h = hanging(f);
    await h.store.forDate("2026-12-21");
    h.hung.add(CKAN_SHOW);
    later(f);
    await h.store.forDate("2026-12-21");
    h.release(new TypeError("down"));
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    expect(logs.map((l) => JSON.parse(l))).toContainEqual(expect.objectContaining({ source: "portal" }));
    expect(await mark(h.store, "2026-12-21")).toBe("current");
  });
});
