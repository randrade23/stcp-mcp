import { AppError, UpstreamError } from "../../lib/errors.js";
import { logFeedError } from "../../lib/log.js";
import { cmp } from "../../lib/text.js";
import { addDays, lisbonNow } from "../../lib/time.js";
import { CKAN_PACKAGE, DEFAULT_CKAN_URL, portalZips } from "./discovery.js";
import { noticesFor } from "../notices.js";
import { digestOf, FeedDisk, type SavedFeed } from "./disk.js";
import { safeGet } from "./http.js";
import { parseFeedAsync } from "./parse.js";
import type { Timetable } from "./timetable.js";
import type { FeedMeta, FeedSource, IsoDate } from "./types.js";
import { MAX_ZIP_BYTES, zipContentDate } from "./zip.js";

export const REFRESH_MS = 6 * 60 * 60 * 1000;
/** After a failure a source is left alone for this long, doubling each time up to `MAX_BACKOFF_MS`. */
export const BACKOFF_MS = 5 * 60 * 1000;
export const MAX_BACKOFF_MS = 60 * 60 * 1000;
/** Portal files tried, newest first, while looking for one that covers today. */
const PORTAL_TRIES = 3;
/** Feeds no source serves any more that are still kept for the dates only they cover. Each is a lot of memory. */
const MAX_RETIRED = 1;

/** How long after its end a timetable may stand in for a missing one: older than that, no times are better. */
export const STAND_IN_DAYS = 31;

const SOURCE_RANK: Record<FeedSource, number> = { extra: 1, portal: 0 };

export interface FeedStoreOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** The open-data portal's base URL (env STCP_CKAN_URL). */
  ckanUrl?: string;
  /** Extra GTFS zips to consider (env STCP_EXTRA_FEED_URLS, comma-separated, https). */
  extraUrls?: string[];
  /** Where to keep a copy of the held feeds across restarts (env STCP_DATA_DIR). Unset: memory only. */
  dataDir?: string;
}

export function feedOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): FeedStoreOptions {
  return {
    ckanUrl: env.STCP_CKAN_URL || undefined,
    extraUrls: (env.STCP_EXTRA_FEED_URLS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    dataDir: env.STCP_DATA_DIR || undefined,
  };
}

/** A timetable and where it came from. */
export interface LoadedFeed {
  readonly timetable: Timetable;
  readonly feed: FeedMeta;
}

export interface FeedForDate extends LoadedFeed {
  readonly date: IsoDate;
}

export interface SourceStatus {
  source: FeedSource;
  ok: boolean;
  /** Our own message, safe to show; never an upstream one. */
  error?: string;
}

interface Entry {
  digest: string;
  source: FeedSource;
  timetable: Timetable;
  lastModified: string | null;
  contentDate: string | null;
}

interface Source {
  checkedAt: number | null;
  failedAt: number;
  failures: number;
  error?: Error;
  inflight?: Promise<void>;
  /** Digests of what the source serves now. */
  current: string[];
  /** URL -> validators and the digest they belong to. */
  seen: Map<string, { etag: string | null; lastModified: string | null; digest: string }>;
}

const newSource = (): Source => ({ checkedAt: null, failedAt: 0, failures: 0, current: [], seen: new Map() });

/**
 * Holds the timetables and picks one per service date.
 *
 * Sources: the open-data portal, plus any extra zips configured. Choice: among the feeds whose validity range contains
 * the date, the newest, where newest means the later (in order) newest file timestamp inside the zip, validFrom,
 * validUntil, source (extra > portal) and content hash. A file a source has replaced loses to that source's current file
 * on any date the current one covers, so a rollback is honoured; it is kept only for dates nothing newer covers (e.g.
 * today, when the new file starts later).
 *
 * Each source is read at most every 6 h, with conditional requests. Nothing is fetched until the first call.
 *
 * A call that a loaded feed can answer never waits: any refresh that is due runs in the background and takes effect
 * for later calls. Only a date nothing loaded answers (cold start, date not covered) waits for it.
 *
 * With `dataDir`, the held zips are also kept on disk and loaded again at construction (see disk.ts): calls wait for
 * that, not for the portal, and the first one starts the usual refresh.
 */
export class FeedStore {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly ckanUrl: string;
  private readonly extraUrls: string[];
  private entries: Entry[] = [];
  private readonly sources: Record<FeedSource, Source> = { portal: newSource(), extra: newSource() };
  /** Parsing is one at a time, so memory peaks at one feed being built beside those held. */
  private parsing: Promise<unknown> = Promise.resolve();
  private readonly disk?: FeedDisk;
  /** Set while the saved copy is being loaded. */
  private restoring?: Promise<void>;

  constructor(o: FeedStoreOptions = {}) {
    this.fetchImpl = o.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = o.now ?? Date.now;
    this.ckanUrl = (o.ckanUrl ?? DEFAULT_CKAN_URL).replace(/\/+$/, "");
    this.extraUrls = o.extraUrls ?? [];
    if (o.dataDir) {
      this.disk = new FeedDisk(o.dataDir);
      this.restoring = this.restore(this.disk)
        .catch((e: unknown) => logFeedError("disk", e))
        .finally(() => (this.restoring = undefined));
    }
  }

  /** Resolves when the saved copy has been loaded: before that `peek` and `loaded` do not have it. */
  async ready(): Promise<void> {
    await this.restoring;
  }

  private names(): FeedSource[] {
    return ["portal", ...(this.extraUrls.length ? (["extra"] as const) : [])];
  }

  /**
   * The timetable for one service date.
   * When no timetable covers it, the last one stands in, marked `confirmed: false` (see `standIn`).
   * Never returns an empty day. When nothing answers it throws AppError 422 TIMETABLE_NOT_PUBLISHED if the portal was
   * read and no source failed, else AppError 503 TIMETABLE_UNAVAILABLE: we do not know.
   */
  async forDate(date: IsoDate): Promise<FeedForDate> {
    const found = await this.prepare(date);
    if (found) return found;
    throw this.unavailable(date);
  }

  /**
   * The feed for questions with no date (stops, lines, fares): today's, else the newest loaded one, so these keep
   * working when the timetable has expired. Check `timetable.covers(date)` before answering about times.
   */
  async current(): Promise<LoadedFeed> {
    const today = lisbonNow(this.now()).date;
    const held = await this.prepare(today);
    if (held) return { timetable: held.timetable, feed: held.feed };
    const best = this.pick(today) ?? [...this.entries].sort((a, b) => cmp(b.timetable.validUntil, a.timetable.validUntil) || this.newer(b, a))[0];
    if (!best) throw this.unavailable(today);
    return { timetable: best.timetable, feed: this.meta(best) };
  }

  /** What is loaded now answers for `date`, or null. Never fetches. */
  peek(date: IsoDate): FeedForDate | null {
    const e = this.pick(date);
    if (!e || e.timetable.servicesOn(date).size === 0) return null;
    return { date, timetable: e.timetable, feed: this.meta(e) };
  }

  /**
   * For a date no loaded feed covers: the last timetable that ended before it, as it ran on a like day, marked
   * `confirmed: false`. The owner's choice over showing no times when an operator is late with the next one. A feed that
   * covers the date always wins, so this ends by itself. Null more than STAND_IN_DAYS after its end. Never fetches.
   */
  standIn(date: IsoDate): FeedForDate | null {
    const e = this.lastBefore(date);
    if (!e || e.timetable.servicesOn(date).size === 0) return null;
    return { date, timetable: e.timetable, feed: { ...this.meta(e), confirmed: false } };
  }

  private lastBefore(date: IsoDate): Entry | undefined {
    if (this.pick(date)) return undefined;
    const ended = this.entries.filter((e) => e.timetable.validUntil < date && date <= addDays(e.timetable.validUntil, STAND_IN_DAYS));
    return this.unreplaced(ended).sort((a, b) => cmp(b.timetable.validUntil, a.timetable.validUntil) || this.newer(b, a))[0];
  }

  /** Whether a feed stands in for any date from yesterday on. */
  private standsIn(e: Entry): boolean {
    const from = addDays(lisbonNow(this.now()).date, -1);
    for (let i = 0; i <= STAND_IN_DAYS; i++) if (this.lastBefore(addDays(from, i)) === e) return true;
    return false;
  }

  /** Every source has answered or failed at least once, so a missing timetable is not just one not looked for yet. */
  private allAsked(): boolean {
    return this.names().every((n) => this.sources[n].checkedAt !== null || this.sources[n].failures > 0);
  }

  /** Everything loaded, newest first. Never fetches. */
  loaded(): LoadedFeed[] {
    return [...this.entries].sort((a, b) => this.newer(b, a)).map((e) => ({ timetable: e.timetable, feed: this.meta(e) }));
  }

  /**
   * Reads the sources that are due, without throwing. `server.ts` calls it on a timer so that a feed is already held
   * when the portal replaces it with one that starts later.
   */
  async refresh(): Promise<SourceStatus[]> {
    await this.restoring;
    const names = this.names();
    await Promise.all(names.map((n) => this.refreshIfDue(n)));
    return names.map((source) => {
      const e = this.sources[source].error;
      return { source, ok: !e, ...(e ? { error: e.message } : {}) };
    });
  }

  /** What answers for `date`: at once if something loaded does, else after the refreshes that are due. */
  private async prepare(date: IsoDate): Promise<FeedForDate | null> {
    await this.restoring;
    // Taken before refreshing, so that a refresh finishing (and pruning) cannot take it away from this call.
    const held = this.peek(date);
    const refresh = Promise.all(this.names().map((n) => this.refreshIfDue(n)));
    // While the last timetable stands in, a covering one is looked for in the background once all sources were asked.
    const ready = held ?? (this.allAsked() ? this.standIn(date) : null);
    if (ready) {
      // `load` failures are recorded and logged per source; this is for anything else.
      refresh.catch((err: unknown) => logFeedError("refresh", err));
      return ready;
    }
    await refresh;
    return this.peek(date) ?? this.standIn(date);
  }

  /** Why nothing answers for `date`. "Not published" is a claim about the portal, made only when it was read. */
  private unavailable(date: IsoDate): AppError {
    const errors = this.names().filter((n) => this.sources[n].error);
    const portal = this.sources.portal;
    const unknown = portal.checkedAt === null || errors.length > 0;

    const feeds = this.loaded().map(({ feed }) => ({ source: feed.source, validFrom: feed.validFrom, validUntil: feed.validUntil }));
    // What is announced for a day matters most when there is no timetable to show for it.
    const notices = noticesFor([date], this.now());
    const why = notices.map((n) => ` ${n.text}`).join("");
    const details = {
      date,
      ...(notices.length ? { notices } : {}),
      ...(feeds.length ? { validFrom: feeds.map((f) => f.validFrom).sort()[0], validUntil: feeds.map((f) => f.validUntil).sort().at(-1), feeds } : {}),
      ...(errors.length ? { sourcesUnavailable: errors } : {}),
    };
    return unknown
      ? new AppError(503, "TIMETABLE_UNAVAILABLE", `The STCP timetable for ${date} could not be fetched. It may well be published: try again later.${why}`, details)
      : new AppError(422, "TIMETABLE_NOT_PUBLISHED", `No STCP timetable is published for ${date}.${why}`, details);
  }

  private newer(a: Entry, b: Entry): number {
    return (
      cmp(a.contentDate ?? "", b.contentDate ?? "") ||
      cmp(a.timetable.validFrom, b.timetable.validFrom) ||
      cmp(a.timetable.validUntil, b.timetable.validUntil) ||
      SOURCE_RANK[a.source] - SOURCE_RANK[b.source] ||
      cmp(a.digest, b.digest)
    );
  }

  private isCurrent(e: Entry): boolean {
    return this.sources[e.source].current.includes(e.digest);
  }

  private pick(date: IsoDate): Entry | undefined {
    return this.unreplaced(this.entries.filter((e) => e.timetable.covers(date))).sort((a, b) => this.newer(b, a))[0];
  }

  /** Without the files a source has replaced, where its current one is among them too. */
  private unreplaced(entries: Entry[]): Entry[] {
    return entries.filter((e) => this.isCurrent(e) || !entries.some((c) => c.source === e.source && this.isCurrent(c)));
  }

  private meta(e: Entry): FeedMeta {
    const published = e.lastModified ? Date.parse(e.lastModified) : NaN;
    return {
      source: e.source,
      publishedAt: Number.isNaN(published) ? e.contentDate : new Date(published).toISOString(),
      validFrom: e.timetable.validFrom,
      validUntil: e.timetable.validUntil,
      version: e.timetable.version,
      warnings: e.timetable.warnings,
    };
  }

  private refreshIfDue(name: FeedSource): Promise<void> {
    const s = this.sources[name];
    if (s.inflight) return s.inflight;
    const t = this.now();
    if (s.failures) {
      if (t - s.failedAt < Math.min(BACKOFF_MS * 2 ** (s.failures - 1), MAX_BACKOFF_MS)) return Promise.resolve();
    } else if (s.checkedAt !== null && t - s.checkedAt < REFRESH_MS) return Promise.resolve();

    s.inflight = this.load(name)
      .then(() => {
        s.checkedAt = this.now();
        s.failures = 0;
        s.error = undefined;
      })
      .catch((err: unknown) => {
        s.failedAt = this.now();
        s.failures++;
        s.error = err instanceof Error ? err : new UpstreamError("A data source could not be read.");
        logFeedError(name, err);
      })
      .finally(() => {
        this.prune();
        this.persist();
        s.inflight = undefined;
      });
    return s.inflight;
  }

  private async load(name: FeedSource): Promise<void> {
    if (name === "portal") return this.loadPortal();
    // Each URL on its own, so one that fails does not hide the others.
    const current: string[] = [];
    let failure: unknown;
    for (const url of this.extraUrls) {
      try {
        if (!URL.canParse(url)) throw new UpstreamError("An extra feed URL is not valid.");
        current.push((await this.download(name, url, [new URL(url).hostname])).digest);
      } catch (e) {
        failure = e;
        const prev = this.sources.extra.seen.get(url);
        if (prev) current.push(prev.digest);
      }
    }
    this.sources.extra.current = current;
    if (failure) throw failure;
  }

  private async loadPortal(): Promise<void> {
    const domains = ["cm-porto.pt", new URL(this.ckanUrl).hostname];
    const list = await safeGet(`${this.ckanUrl}/api/3/action/package_show?id=${CKAN_PACKAGE}`, {
      fetchImpl: this.fetchImpl,
      domains,
      maxBytes: 5 * 1024 * 1024,
      timeoutMs: 20_000,
    });
    if (list.notModified) throw new UpstreamError("The open-data portal could not be read.");
    let json: unknown;
    try {
      json = JSON.parse(Buffer.from(list.body).toString());
    } catch {
      throw new UpstreamError("The open-data portal did not answer with JSON.");
    }
    const today = lisbonNow(this.now()).date;
    const current: string[] = [];
    let failure: unknown;
    let answersToday = false;
    // A newest file that is broken falls back to the next; one that starts later is joined by the one before.
    for (const url of portalZips(json, domains).slice(0, PORTAL_TRIES)) {
      let e: Entry;
      try {
        e = await this.download("portal", url, domains);
      } catch (err) {
        failure = err;
        continue;
      }
      current.push(e.digest);
      answersToday = e.timetable.covers(today);
      // Covering today is what we want; a file that already ended means the older ones are older still.
      if (answersToday || e.timetable.validUntil < today) break;
    }
    if (!current.length) throw failure;
    this.sources.portal.current = current;
    // Keep what did load, but do not pass for read: today may well be in the file that failed.
    if (failure && !answersToday) throw failure;
  }

  /** Conditional download; parses only content not already held. */
  private async download(source: FeedSource, url: string, domains: string[]): Promise<Entry> {
    const s = this.sources[source];
    const prev = s.seen.get(url);
    const held = prev && this.entries.find((e) => e.digest === prev.digest && e.source === source);
    const res = await safeGet(url, {
      fetchImpl: this.fetchImpl,
      domains,
      maxBytes: MAX_ZIP_BYTES,
      timeoutMs: 60_000,
      ...(held ? { etag: prev.etag, lastModified: prev.lastModified } : {}),
    });
    if (res.notModified) {
      if (held) return held;
      throw new UpstreamError("A data source answered 304 to an unconditional request.");
    }
    const digest = digestOf(res.body);
    const entry = await this.serially(async () => {
      const e = await this.hold(source, digest, res.body, res.lastModified);
      // Only what parsed, so the copy on disk is always a good one.
      this.disk?.put(digest, res.body);
      return e;
    });
    s.seen.delete(url); // the latest address goes last
    s.seen.set(url, { etag: res.etag, lastModified: res.lastModified, digest });
    return entry;
  }

  /** Parses (or shares) the bytes and keeps them as this source's entry. */
  private async hold(source: FeedSource, digest: string, bytes: Uint8Array, lastModified: string | null): Promise<Entry> {
    const own = this.entries.find((e) => e.digest === digest && e.source === source);
    if (own) return own;
    // Another source serves the same bytes: share its parsed copy.
    const same = this.entries.find((e) => e.digest === digest);
    const e: Entry = { digest, source, timetable: same?.timetable ?? (await parseFeedAsync(bytes)), lastModified, contentDate: zipContentDate(bytes) };
    this.entries.push(e);
    return e;
  }

  /**
   * Loads the saved feeds as they were held, validated like a download. No source counts as read: each is still due,
   * and a newer download ranks against these by the same rules as against anything else held.
   */
  private async restore(disk: FeedDisk): Promise<void> {
    for (const saved of disk.list()) {
      // An extra URL since removed from the configuration takes its feed with it.
      if (saved.source === "extra" && !(saved.url && this.extraUrls.includes(saved.url))) continue;
      const bytes = disk.read(saved.digest);
      if (!bytes) continue;
      try {
        await this.serially(() => this.hold(saved.source, saved.digest, bytes, saved.lastModified));
      } catch (e) {
        logFeedError("disk", e);
        continue;
      }
      const s = this.sources[saved.source];
      if (saved.current) s.current.push(saved.digest);
      if (saved.url) s.seen.set(saved.url, { etag: saved.etag, lastModified: saved.lastModified, digest: saved.digest });
    }
  }

  /** Saves what is held: the portal's current files, and any other still covering today or later. */
  private persist(): void {
    if (!this.disk || Object.values(this.sources).filter((s) => s.inflight).length > 1) return;
    const today = lisbonNow(this.now()).date;
    const feeds: SavedFeed[] = this.entries
      .filter((e) => (e.source === "portal" && this.isCurrent(e)) || e.timetable.validUntil >= today || this.standsIn(e))
      .map((e) => {
        const seen = [...this.sources[e.source].seen].reverse().find(([, v]) => v.digest === e.digest);
        return {
          digest: e.digest,
          source: e.source,
          current: this.isCurrent(e),
          url: seen?.[0] ?? null,
          etag: seen?.[1].etag ?? null,
          lastModified: e.lastModified,
        };
      });
    if (!feeds.length) return;
    // Forget the validators of anything that did not reach the disk, so it is downloaded (and saved) again.
    for (const digest of this.disk.keep(feeds)) {
      for (const s of Object.values(this.sources)) for (const [url, v] of s.seen) if (v.digest === digest) s.seen.delete(url);
    }
  }

  private serially<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.parsing.then(fn);
    this.parsing = next.catch(() => {});
    return next;
  }

  /** Drops replaced feeds that no longer answer, or stand in, for any date from yesterday on. */
  private prune(): void {
    // Another source mid-load has not settled its `current` yet; the last one to finish prunes.
    if (Object.values(this.sources).filter((s) => s.inflight).length > 1) return;
    const from = addDays(lisbonNow(this.now()).date, -1);
    const needed = (e: Entry) => {
      let d = e.timetable.validFrom > from ? e.timetable.validFrom : from;
      for (let i = 0; i < 400 && d <= e.timetable.validUntil; i++, d = addDays(d, 1)) if (this.pick(d) === e) return true;
      return this.standsIn(e);
    };
    const retired = this.entries.filter((e) => !this.isCurrent(e));
    const keep = new Set(
      retired
        .filter(needed)
        .sort((a, b) => this.newer(b, a))
        .slice(0, MAX_RETIRED),
    );
    this.entries = this.entries.filter((e) => this.isCurrent(e) || keep.has(e));
  }
}
