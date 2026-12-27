/**
 * A line's timetable for one service date (GET /lines/:line/schedule), plus the helpers shared with departures.ts,
 * trips.ts and the network answers: `lineInfo` (a line as answers carry it) and `timetableRef` (which timetable an
 * answer rests on).
 *
 * A service time becomes an instant as GTFS defines it (lib/time.ts `serviceDayStart`), so on the nights the clocks
 * change the wall-clock time shown can differ by an hour from the one printed, and durations stay true.
 */
import { AppError, notFound } from "../lib/errors.js";
import { cmp } from "../lib/text.js";
import { addDays, epochToLisbonIso, epochToLisbonTime, serviceTimeToEpoch } from "../lib/time.js";
import { noticeField, uncertainFlag } from "./notices.js";
import { type FeedForDate, type FeedMeta, type FeedStore, formatServiceTime, type Line, type Stop, type Timetable, type Trip } from "./feed/index.js";

/** On every answer resting on a timetable: nothing in it was observed. */
export const TIMETABLE_ONLY = { realtime: false, source: "timetable" } as const;

/** Which timetable an answer rests on. */
export const feedRef = ({ source, validFrom, validUntil }: FeedMeta) => ({ source, validFrom, validUntil });

/** The `timetable` object of answers. */
export interface TimetableRef {
  source: FeedMeta["source"];
  validFrom: string;
  validUntil: string;
  publishedAt: string | null;
  version: string | null;
  /** Only when false: it ended before the date asked for, so the operator has not confirmed these times. */
  confirmed?: false;
  /** Whether the buses on the road run this timetable; null when not known (no live data, or not today). */
  matchesLiveService: boolean | null;
  /** Present when `matchesLiveService` is false. */
  note?: string;
}

export const MISMATCH_NOTE = "The buses are running a different timetable from the published one, so times without live data may be wrong.";

export function timetableRef(f: FeedMeta, matchesLiveService: boolean | null = null): TimetableRef {
  const { source, validFrom, validUntil, publishedAt, version, confirmed } = f;
  return { source, validFrom, validUntil, publishedAt, version, ...(confirmed === false ? { confirmed } : {}), matchesLiveService, ...(matchesLiveService === false ? { note: MISMATCH_NOTE } : {}) };
}

/**
 * The feed of an answer about several service dates: unconfirmed when it only stands in on any of them, such as a ride
 * after midnight on its last day.
 */
export const feedOver = (current: FeedForDate, dates: readonly string[], days: readonly (FeedForDate | null | undefined)[]): FeedMeta =>
  days.some((d) => d?.feed.confirmed === false && d.timetable === current.timetable && dates.includes(d.date)) ? { ...current.feed, confirmed: false } : current.feed;

/** A line's patterns, by direction, longest first. */
export const patternsOf = (t: Timetable, lineId: string) => t.patterns.filter((p) => p.lineId === lineId);

/** A line as answers carry it: `id` is the number painted on the bus. */
export interface LineInfo {
  id: string;
  routeId: string;
  name: string;
  color: string | null;
  textColor: string | null;
  patternIds: string[];
}

export function lineInfo(t: Timetable, l: Line): LineInfo {
  const patterns = patternsOf(t, l.id);
  // The feed's own long name; failing that, where the longest pattern starts and ends.
  const longest = [...patterns].sort((a, b) => b.stopIds.length - a.stopIds.length)[0];
  const ends = longest ? `${stopRef(t, longest.stopIds[0]!).name} - ${stopRef(t, longest.stopIds.at(-1)!).name}` : l.id;
  return { id: l.id, routeId: l.routeIds[0]!, name: l.longName || ends, color: l.color, textColor: l.textColor, patternIds: patterns.map((p) => p.id) };
}

export const headsignOf = (trips: readonly Trip[]) => [...new Set(trips.map((t) => t.headsign))].sort(cmp).join(" / ");

export const stopRef = (t: Timetable, id: string) => ({ id, name: t.stop(id)?.name ?? id });

export function departureInstant(serviceDate: string, seconds: number) {
  const at = serviceTimeToEpoch(serviceDate, formatServiceTime(seconds));
  return { at, scheduledTime: epochToLisbonTime(at), scheduled: epochToLisbonIso(at) };
}

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const dayName = (date: string) => DAY_NAMES[new Date(`${date}T00:00:00Z`).getUTCDay()]!;

export function requireStop(id: string, ...timetables: (Timetable | undefined)[]): Stop {
  for (const t of timetables) {
    const s = t?.stop(id);
    if (s) return s;
  }
  throw notFound("STOP_NOT_FOUND", "No stop has this id. Ids are exact: search names with /stops?query= (find_stops).", { stopId: id });
}

export function requireLine(input: string, ...timetables: (Timetable | undefined)[]): Line {
  for (const t of timetables) {
    const l = t?.line(input);
    if (l) return l;
  }
  throw notFound("LINE_NOT_FOUND", "There is no such line.", { line: input, lines: timetables[0]?.lines.map((l) => l.id) ?? [] });
}

export const lineAtStop = (t: Timetable, lineId: string, stopId: string) => t.patterns.some((p) => p.lineId === lineId && p.stopIds.includes(stopId));

export const lineNotAtStop = (line: Line, stop: Stop) =>
  notFound("LINE_NOT_AT_STOP", `Line ${line.id} does not call at ${stop.name}.`, { line: line.id, stopId: stop.id });

export const isNotPublished = (e: unknown) => e instanceof AppError && e.code === "TIMETABLE_NOT_PUBLISHED";

/** The feed for a date, or null if none is available: not published, or it could not be fetched. */
export async function feedIfPublished(feeds: FeedStore, date: string): Promise<FeedForDate | null> {
  try {
    return await feeds.forDate(date);
  } catch (e) {
    if (isNotPublished(e) || (e instanceof AppError && e.code === "TIMETABLE_UNAVAILABLE")) return null;
    throw e;
  }
}

/** Why a line has no trips on a date the timetable covers. */
export function notRunningReason(t: Timetable, lineId: string, date: string) {
  const services = new Set(t.trips.filter((x) => x.lineId === lineId).map((x) => x.serviceId));
  const days = new Set<string>();
  for (let d = t.validFrom; d <= t.validUntil && days.size < 7; d = addDays(d, 1)) {
    if ([...t.servicesOn(d)].some((s) => services.has(s))) days.add(dayName(d));
  }
  const runsOnDays = [...DAY_NAMES.slice(1), DAY_NAMES[0]!].filter((d) => days.has(d));
  const day = dayName(date);
  const why = !runsOnDays.length
    ? "it has no trips anywhere in this timetable"
    : runsOnDays.includes(day)
      ? `it usually runs on ${day}s, but not on this date (holiday or other calendar exception)`
      : `in this timetable it runs only on ${runsOnDays.join(", ")}`;
  return { reason: `Line ${lineId} is not scheduled on ${day} ${date}: ${why}.`, runsOnDays };
}

export interface ScheduleOptions {
  now: number;
  direction?: 0 | 1;
  stop?: string;
  /** Today's answer from the live layer; false marks every time uncertain. */
  matchesLiveService?: boolean | null;
}

export async function lineSchedule(feeds: FeedStore, lineInput: string, date: string, opts: ScheduleOptions) {
  const { timetable: t, feed } = await feeds.forDate(date);
  const line = requireLine(lineInput, t);
  const stop = opts.stop === undefined ? undefined : requireStop(opts.stop, t);
  if (stop && !lineAtStop(t, line.id, stop.id)) throw lineNotAtStop(line, stop);
  const matches = opts.matchesLiveService ?? null;

  const directions = patternsOf(t, line.id)
    .filter((p) => opts.direction === undefined || p.direction === opts.direction)
    .flatMap((pattern) => {
      const running = pattern.trips.filter((x) => t.runsOn(x, date));
      // Where times are given: every call at the stop asked for (a loop may call twice), else the first stop.
      const at = pattern.stopIds.flatMap((id, i) => (i < pattern.stopIds.length - 1 && (stop ? id === stop.id : i === 0) ? [i] : []));
      if (!running.length || !at.length) return [];
      const rows = running.flatMap((trip) =>
        at.map((i) => {
          const { at: instant, scheduledTime, scheduled } = departureInstant(date, trip.departures[i]!);
          return {
            instant,
            time: scheduledTime,
            scheduled,
            tripId: trip.id,
            stopSequence: pattern.sequences?.[i] ?? i + 1,
            endTime: departureInstant(date, trip.arrivals.at(-1)!).scheduledTime,
            ...(matches === false ? { uncertain: true as const } : uncertainFlag(trip, date, i)),
          };
        }),
      );
      rows.sort((a, b) => a.instant - b.instant || cmp(a.tripId, b.tripId) || a.stopSequence - b.stopSequence);
      return [
        {
          patternId: pattern.id,
          direction: pattern.direction,
          headsign: headsignOf(running),
          stop: stopRef(t, pattern.stopIds[at[0]!]!),
          trips: rows.map(({ instant: _, ...row }) => row),
        },
      ];
    });
  return { line: lineInfo(t, line), date, timetable: timetableRef(feed, matches), ...noticeField([date], opts.now), directions };
}

type Schedule = Awaited<ReturnType<typeof lineSchedule>>;

/** The same timetable with the times of each pattern as a list of "HH:mm" and without trip ids: far smaller. */
export function compactSchedule({ directions, ...head }: Schedule) {
  return {
    ...head,
    directions: directions.map(({ trips, ...d }) => {
      const uncertainTimes = trips.filter((x) => x.uncertain).map((x) => x.time);
      return { ...d, times: trips.map((x) => x.time), ...(uncertainTimes.length ? { uncertainTimes } : {}) };
    }),
  };
}
