/** The live snapshot every board, trip and plan reads: the fleet's fixes matched to the timetable. */
import { errorMeta } from "../../lib/log.js";
import { cmp } from "../../lib/text.js";
import { addDays, lisbonNow } from "../../lib/time.js";
import type { FeedStore, IsoDate, Timetable } from "../feed/index.js";
import { type Days, matchFix } from "./match.js";
import { emptySnapshot, type LiveCall, type LiveData, liveKey, type LiveRun, type LiveSnapshot, type VehicleSource } from "./types.js";

const TTL_MS = 5000;
/** Fewer buses with a start time cannot say whether the published timetable is the one being run. */
export const MIN_RUNS_TO_JUDGE = 20;
export const MATCH_SHARE = 0.8;

/** What the live layer asks of the feed store. */
export type Feeds = Pick<FeedStore, "forDate" | "current">;

export class LiveService implements LiveData {
  private held: LiveSnapshot | null = null;
  private inflight: Promise<LiveSnapshot> | null = null;

  constructor(
    private readonly source: VehicleSource,
    private readonly feeds: Feeds,
  ) {}

  /** Cached for a few seconds. Never rejects: what cannot be known is left out. */
  async snapshot(now: number): Promise<LiveSnapshot> {
    if (this.held && now >= this.held.at && now - this.held.at < TTL_MS) return this.held;
    this.inflight ??= this.build(now)
      .then((s) => (this.held = s))
      .catch((err: unknown) => {
        console.error(JSON.stringify({ level: "error", msg: "live snapshot failed", error: errorMeta(err) }));
        return emptySnapshot(now, "Live data could not be read.");
      })
      .finally(() => (this.inflight = null));
    return this.inflight;
  }

  private async build(now: number): Promise<LiveSnapshot> {
    const { fixes, status } = await this.source.fixes(now);
    if (!fixes.length) return { ...emptySnapshot(now), status };
    const days = await this.days(now);
    const runs = fixes
      .map((f) => matchFix(f, days, now))
      .sort((a, b) => cmp(a.fix.routeId, b.fix.routeId) || (a.fix.direction ?? -1) - (b.fix.direction ?? -1) || cmp(a.fix.vehicleId, b.fix.vehicleId));

    const byTrip = new Map<string, LiveRun>();
    const byStop = new Map<string, LiveCall[]>();
    let judged = 0;
    let matched = 0;
    for (const run of runs) {
      if (run.trip) {
        const key = liveKey(run.serviceDate, run.trip.id);
        const other = byTrip.get(key);
        if (!other || other.fix.fixAt < run.fix.fixAt) byTrip.set(key, run);
      }
      if (run.fix.tripId && run.fix.startSeconds !== null) {
        judged++;
        if (run.match === "trip-id" || run.match === "start-time") matched++;
      }
      run.etas.forEach((eta, index) => {
        if (eta === null || eta < now) return;
        const stopId = run.reference!.stopIds[index]!;
        const call = { run, index, eta };
        const list = byStop.get(stopId);
        if (list) list.push(call);
        else byStop.set(stopId, [call]);
      });
    }
    for (const list of byStop.values()) list.sort((a, b) => a.eta - b.eta || cmp(a.run.fix.vehicleId, b.run.fix.vehicleId) || a.index - b.index);
    // Without a timetable nothing matched, which says nothing about the timetable.
    const today = lisbonNow(now).date;
    const matchesTimetable = judged >= MIN_RUNS_TO_JUDGE && days.forDate(today) ? matched / judged >= MATCH_SHARE : null;
    return { at: now, status, runs, byTrip, byStop, matchesTimetable };
  }

  /** Yesterday, today and tomorrow: trips past midnight, and feeds that write a start as the next calendar day. */
  private async days(now: number): Promise<Days> {
    const today = lisbonNow(now).date;
    const map = new Map<IsoDate, Timetable>();
    await Promise.all(
      [addDays(today, -1), today].map(async (date) => {
        try {
          map.set(date, (await this.feeds.forDate(date)).timetable);
        } catch {
          // Not published or not reachable: runs of that date come out unmatched.
        }
      }),
    );
    let fallback: Timetable | null = map.get(today) ?? null;
    if (!fallback) {
      try {
        fallback = (await this.feeds.current()).timetable;
      } catch {
        fallback = null;
      }
    }
    return { forDate: (d) => map.get(d) ?? null, fallback };
  }
}
