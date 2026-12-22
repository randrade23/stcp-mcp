import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { anchors } from "../src/services/feed/discovery.js";
import { checkFeeds, parseFeed, serviceDays } from "../src/services/feed/index.js";
import { unzipText, zipContentDate } from "../src/services/feed/zip.js";
import { CKAN_SEARCH, type Fake, fakeSources, feedFiles, feedZip, OPERATOR_PAGE, OPERATOR_ZIP, PAGE_URL, PORTAL, standard, zipFiles } from "./helpers.js";

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

const current = feedZip({ mark: "current" });
const nextYear = feedZip({ mark: "2027", from: "2027-01-01", until: "2027-03-31", mtime: "2026-12-15T10:00:00" });
/** Like the real portal file: ends before today. */
const stale = feedZip({ mark: "stale", until: "2026-10-25", mtime: "2026-09-04T09:00:00" });
const siteDown = (f: Fake) => {
  f.routes[PAGE_URL] = new TypeError("down");
  return f;
};
const unavailable = { status: 503, code: "TIMETABLE_UNAVAILABLE" };
const notPublished = { status: 422, code: "TIMETABLE_NOT_PUBLISHED" };

describe("not published is only said when the operator was read", () => {
  it("is unavailable when only an older portal file could be loaded", async () => {
    const f = siteDown(standard(current, [stale]));
    const store = f.store();
    await expect(store.forDate("2026-12-21")).rejects.toMatchObject({
      ...unavailable,
      details: { date: "2026-12-21", sourcesUnavailable: ["operator"], validUntil: "2026-10-25" },
    });
    expect((await store.forDate("2026-10-01")).feed.source).toBe("portal");
  });

  it("is unavailable through the app when nothing at all loads", async () => {
    const res = await createApp({ feeds: fakeSources().store() }).request("/stops/S1");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: "TIMETABLE_UNAVAILABLE", details: { sourcesUnavailable: ["operator", "portal"] } } });
  });

  it("depends on whether a failed portal could have held the date", async () => {
    const f = standard(nextYear);
    const store = f.store();
    // Before the operator's file starts, the portal might have had it.
    await expect(store.forDate("2026-12-21")).rejects.toMatchObject({ ...unavailable, details: { sourcesUnavailable: ["portal"] } });
    // After it ends, the lagging portal cannot.
    await expect(store.forDate("2027-05-01")).rejects.toMatchObject({ ...notPublished, details: { sourcesUnavailable: ["portal"] } });
  });

  it("is unavailable when the operator or an extra URL fails later, for dates not held", async () => {
    const f = standard(current, [stale]);
    const store = f.store();
    await expect(store.forDate("2027-02-01")).rejects.toMatchObject(notPublished);
    siteDown(f);
    f.clock.now += 7 * 3_600_000;
    await expect(store.forDate("2027-02-01")).rejects.toMatchObject(unavailable);
    const extra = standard(current, [stale]).store({ extraUrls: ["https://files.example.org/gone.zip"] });
    await expect(extra.forDate("2027-02-01")).rejects.toMatchObject({ ...unavailable, details: { sourcesUnavailable: ["extra"] } });
  });

  it("answers a day whose day before cannot be fetched", async () => {
    const f = standard(feedZip({ from: "2026-12-21" }));
    const days = await serviceDays(f.store(), "2026-12-21");
    expect(days.previous).toBeNull();
    const app = createApp({ feeds: f.store(), now: () => f.clock.now });
    expect((await app.request("/stops/S1/departures?date=2026-12-21")).status).toBe(200);
    expect((await app.request("/plan?from=S1&to=S3&date=2026-12-21&after=08:00")).status).toBe(200);
  });
});

describe("feeds kept on disk", () => {
  let dir: string;
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "stcp-test-"))));
  afterEach(() => {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  });
  const zips = () => readdirSync(dir).filter((n) => n.endsWith(".zip"));
  const manifest = () => JSON.parse(readFileSync(join(dir, "feeds.json"), "utf8")).feeds as { source: string; current: boolean }[];
  const mark = async (store: ReturnType<Fake["store"]>, date: string) => (await store.forDate(date)).timetable.trip("AU1")!.headsign;
  const served = async (f: Fake) => {
    const store = f.store({ dataDir: dir });
    await store.refresh();
    return store;
  };

  it("serves at once after a restart while the site is down, keeping provenance", async () => {
    const f = standard(current);
    f.routes[OPERATOR_ZIP] = { body: current, etag: '"v1"', lastModified: "Mon, 26 Oct 2026 16:46:04 GMT" };
    await served(f);
    expect(zips()).toHaveLength(1);
    const down = siteDown(standard(current));
    const store = down.store({ dataDir: dir });
    expect(down.requests).toEqual([]);
    const got = await store.forDate("2026-12-21");
    expect(got.feed).toMatchObject({ source: "operator", publishedAt: "2026-10-26T16:46:04.000Z" });
    await store.refresh();
    expect(await mark(store, "2026-12-21")).toBe("current");
    await expect(store.forDate("2027-01-04")).rejects.toMatchObject(unavailable);
  });

  it("asks again conditionally, and a 304 keeps the restored feed", async () => {
    const f = standard(current);
    f.routes[OPERATOR_ZIP] = { body: current, etag: '"v1"' };
    await served(f);
    const again = standard(current);
    again.routes[OPERATOR_ZIP] = { body: current, etag: '"v1"' };
    const store = await served(again);
    expect(again.requests.find((r) => r.url === OPERATOR_ZIP)!.headers["if-none-match"]).toBe('"v1"');
    expect(store.loaded()).toHaveLength(1);
  });

  it("keeps December when the operator has moved on to January, across restarts", async () => {
    await served(standard(current));
    await served(standard(nextYear));
    expect(zips()).toHaveLength(2);
    const store = siteDown(standard(nextYear)).store({ dataDir: dir });
    expect(await mark(store, "2026-12-21")).toBe("current");
    expect(await mark(store, "2027-01-04")).toBe("2027");
  });

  it("does not let a disk copy outrank a newer download", async () => {
    await served(standard(feedZip({ mark: "old-but-newer-looking", mtime: "2026-12-20T10:00:00" })));
    // A rollback: the download is older by its own timestamps, but it is what the operator serves now.
    const store = await served(standard(current));
    expect(await mark(store, "2026-12-21")).toBe("current");
    expect(store.loaded()).toHaveLength(1);
    expect(zips()).toHaveLength(1);
  });

  it("answers from disk without waiting for a hanging source", async () => {
    await served(standard(current));
    const store = standard(current).store({ dataDir: dir, fetchImpl: (() => new Promise(() => {})) as typeof fetch });
    expect(await mark(store, "2026-12-21")).toBe("current");
  });

  it("prunes what has ended, keeping the operator's current file, and touches no other file", async () => {
    writeFileSync(join(dir, "notes.txt"), "mine");
    writeFileSync(join(dir, "other.zip"), "mine");
    await served(standard(current));
    const f = standard(nextYear);
    f.clock.now = Date.parse("2027-01-05T12:00:00Z");
    await served(f);
    expect(manifest()).toMatchObject([{ source: "operator", current: true }]);
    expect(zips().sort()).toHaveLength(2);
    expect(readdirSync(dir)).toEqual(expect.arrayContaining(["notes.txt", "other.zip"]));
  });

  it("forgets the feed of an extra URL that is no longer configured", async () => {
    const url = "https://files.example.org/next.zip";
    const f = standard(current);
    f.routes[url] = nextYear;
    await f.store({ dataDir: dir, extraUrls: [url] }).refresh();
    expect(standard(current).store({ dataDir: dir, extraUrls: [url] }).loaded()).toHaveLength(2);
    expect(standard(current).store({ dataDir: dir }).loaded()).toHaveLength(1);
  });

  it("ignores a damaged zip or manifest, and replaces it", async () => {
    await served(standard(current));
    const [name] = zips();
    writeFileSync(join(dir, name!), "garbage");
    expect(standard(current).store({ dataDir: dir }).loaded()).toEqual([]);
    expect(zips()).toEqual([]);
    await served(standard(current));
    expect(zips()).toEqual([name]);
    for (const bad of ["{", '{"feeds":[{"digest":"../../etc/passwd","source":"operator"}]}', "x".repeat(70_000)]) {
      writeFileSync(join(dir, "feeds.json"), bad);
      expect(standard(current).store({ dataDir: dir }).loaded()).toEqual([]);
    }
    expect(await mark(await served(standard(current)), "2026-12-21")).toBe("current");
  });

  it("works with a directory that is missing, not writable or not a directory", async () => {
    const nested = join(dir, "a", "b");
    await standard(current).store({ dataDir: nested }).refresh();
    expect(existsSync(join(nested, "feeds.json"))).toBe(true);

    const readOnly = join(dir, "ro");
    mkdirSync(readOnly, { mode: 0o500 });
    writeFileSync(join(dir, "file"), "");
    for (const dataDir of [readOnly, join(dir, "file")]) {
      const store = standard(current).store({ dataDir });
      expect(await mark(store, "2026-12-21")).toBe("current");
    }
  });

  it("keeps the last good copy when a new one cannot be written, and tries again", async () => {
    await served(standard(current));
    const before = zips();
    const corrected = feedZip({ mark: "corrected", mtime: "2026-12-01T10:00:00" });
    const f = standard(corrected);
    f.routes[OPERATOR_ZIP] = { body: corrected, etag: '"v2"' };
    // A directory where the new zip should go: the write fails, as on a full disk.
    const { createHash } = await import("node:crypto");
    const blocked = join(dir, `feed-${createHash("sha256").update(corrected).digest("hex")}.zip`);
    mkdirSync(join(blocked, "x"), { recursive: true });
    const store = f.store({ dataDir: dir });
    await store.refresh();
    expect(await mark(store, "2026-12-21")).toBe("corrected");
    expect(zips()).toEqual(expect.arrayContaining(before));
    // A restart now still has the old one. (`peek` only: a second store must not refresh into the same directory.)
    expect(standard(current).store({ dataDir: dir }).peek("2026-12-21")!.timetable.trip("AU1")!.headsign).toBe("current");

    rmSync(blocked, { recursive: true });
    f.clock.now += 7 * 3_600_000;
    await store.refresh();
    // Without the forgotten validators this would be a 304 and never be saved.
    expect(f.requests.at(-1)!.headers["if-none-match"]).toBeUndefined();
    expect(zips()).toEqual([blocked.slice(dir.length + 1)]);
  });

  it("is not used by the feed check", async () => {
    await served(standard(current));
    const f = siteDown(standard(current));
    const r = await checkFeeds({ fetchImpl: f.fetch, now: () => f.clock.now, dataDir: dir });
    expect(r.ok).toBe(false);
  });
});

/** Rewrites the sizes the central directory declares for every entry. */
function declare(zip: Uint8Array, size: (actual: number) => number): Uint8Array {
  const out = Uint8Array.from(zip);
  const v = new DataView(out.buffer);
  for (let at = 0; at + 46 <= out.length; at++) if (v.getUint32(at, true) === 0x02014b50) v.setUint32(at + 24, size(v.getUint32(at + 24, true)), true);
  return out;
}

describe("zip sizes are not taken on trust", () => {
  const wanted = new Set(["stops.txt", "trips.txt"]);
  const text = strToU8("x".repeat(1000));

  it.each([
    ["stored, declaring 0", declare(zipSync({ "stops.txt": text }, { level: 0 }), () => 0), /inconsistent sizes/],
    ["stored, declaring more", declare(zipSync({ "stops.txt": text }, { level: 0 }), (n) => n + 1), /inconsistent sizes/],
    ["deflated, declaring 0", declare(zipSync({ "stops.txt": text }), () => 0), /inconsistent sizes/],
    ["deflated, declaring less", declare(zipSync({ "stops.txt": text }), (n) => n - 1), /inconsistent sizes/],
    ["deflated, declaring more", declare(zipSync({ "stops.txt": text }), (n) => n + 1), /inconsistent sizes/],
    ["a name twice", zipSync({ "stops.txt": text, "a/stops.txt": text }), /lists a file twice/],
  ])("refuses an entry %s", (_name, zip, message) => {
    expect(() => unzipText(zip, wanted)).toThrow(message);
  });

  it("caps the total whether stored or deflated, before unpacking", () => {
    for (const level of [0, 6] as const) {
      expect(() => unzipText(zipSync({ "stops.txt": text, "trips.txt": text }, { level }), wanted, 1500)).toThrow(/too large/);
    }
    expect(unzipText(zipSync({ "stops.txt": text, "big.bin": text }, { level: 0 }), wanted, 1000).get("stops.txt")).toHaveLength(1000);
  });

  it("reads stored and nested entries, and keeps a BOM for the CSV reader", () => {
    const files = Object.fromEntries(Object.entries(feedFiles()).map(([k, v]) => [`gtfs/${k}`, strToU8(v)]));
    expect(parseFeed(zipSync(files, { level: 0 })).trips).toHaveLength(7);
    expect(unzipText(zipFiles({ "stops.txt": "﻿a" }), wanted).get("stops.txt")).toBe("﻿a");
    expect(zipContentDate(declare(current, () => 0))).not.toBeNull();
  });
});

describe("page parsers stay linear on hostile pages", () => {
  const big = (s: string) => s.repeat(Math.ceil((1 << 20) / s.length));
  const fast = (f: () => unknown) => {
    const t = performance.now();
    f();
    // Quadratic versions take many seconds on a megabyte; this leaves a slow CI runner plenty of room.
    expect(performance.now() - t).toBeLessThan(1500);
  };
  const heading = "<h2>Estado das Linhas</h2>";

  it("links", () => {
    for (const page of [big("<a "), big("<a x>"), `<a>${big("<")}</a>`, `<a ${big("href ")}>x</a>`]) fast(() => [...anchors(page)]);
    expect([...anchors('<abbr>x</abbr><A href="1">one</A ><a\nhref="2">two</a>')].map(([, inner]) => inner)).toEqual(["one", "two"]);
    expect([...anchors(OPERATOR_PAGE)]).toHaveLength(2);
  });

});

describe("portal fallback still works", () => {
  it("loads a portal file when the site is down", async () => {
    const f = siteDown(standard(current, [current]));
    expect((await f.store().forDate("2026-12-21")).feed.source).toBe("portal");
    expect(f.count(CKAN_SEARCH) + f.count(`${PORTAL}/0/___`)).toBe(2);
  });
});
