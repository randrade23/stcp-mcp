/**
 * A line's timetable for one service date, plus the helpers shared with departures.ts and trips.ts.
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

export async function lineSchedule(feeds: FeedStore, lineInput: string, date: string, opts: { direction?: 0 | 1; stop?: string } = {}) {
  const { timetable: t, feed } = await feeds.forDate(date);
  const line = requireLine(lineInput, t);
  const stop = opts.stop === undefined ? undefined : requireStop(opts.stop, t);
  if (stop && !lineAtStop(t, line.id, stop.id)) throw lineNotAtStop(line, stop);

  const running = t.tripsOn(date).filter((x) => x.lineId === line.id);
  const head = { line: { id: line.id, color: line.color }, date, serviceDate: date, ...TIMETABLE_ONLY, feed: feedRef(feed), ...noticeField([date]) };
  if (!running.length) return { ...head, runs: false, ...notRunningReason(t, line.id, date), directions: [] };

  const directions = ([0, 1] as const)
    .filter((d) => opts.direction === undefined || d === opts.direction)
    .flatMap((direction) => {
      const rows: { trip: Trip; at: number; time: string; nextDay: boolean; uncertain?: true }[] = [];
      for (const trip of running) {
        if (trip.direction !== direction) continue;
        const i = stop ? trip.stopIds.indexOf(stop.id) : 0;
        if (i < 0 || i === trip.stopIds.length - 1) continue; // does not depart from there
        const { at, scheduledTime, scheduled } = departureInstant(date, trip.departures[i]!);
        rows.push({ trip, at, time: scheduledTime, nextDay: scheduled.slice(0, 10) !== date, ...uncertainFlag(trip, date, i) });
      }
      if (!rows.length) return [];
      rows.sort((a, b) => a.at - b.at || cmp(a.trip.id, b.trip.id));

      // Trips of one direction can start or end elsewhere: name each variant once and tag the rows with it.
      const used = t.patterns.filter((p) => rows.some((r) => r.trip.patternId === p.id));
      const keys = new Map(used.map((p, i) => [p.id, String.fromCharCode(97 + i)]));
      const patterns = used.map((p) => ({
        key: keys.get(p.id)!,
        from: stopRef(t, p.stopIds[0]!),
        to: stopRef(t, p.stopIds.at(-1)!),
        stops: p.stopIds.length,
        trips: rows.filter((r) => r.trip.patternId === p.id).length,
      }));
      return [
        {
          direction,
          headsign: [...new Set(rows.map((r) => r.trip.headsign))].sort(cmp).join(" / "),
          // Null: each time is at the start (`from`) of that row's pattern.
          stop: stop ? stopRef(t, stop.id) : null,
          patterns,
          first: rows[0]!.time,
          last: rows.at(-1)!.time,
          departures: rows.map((r) => ({
            time: r.time,
            ...(r.nextDay ? { nextDay: true } : {}),
            ...(r.uncertain ? { uncertain: true as const } : {}),
            ...(patterns.length > 1 ? { pattern: keys.get(r.trip.patternId)! } : {}),
            tripId: r.trip.id,
          })),
        },
      ];
    });
  return {
    ...head,
    runs: true,
    ...(directions.length ? {} : { reason: "No trips of the requested direction depart from this stop (they end here or do not call)." }),
    directions,
  };
}

type Schedule = Awaited<ReturnType<typeof lineSchedule>>;

/**
 * The same timetable with the times of each pattern as a list of "HH:mm" (those after midnight come last) and without
 * trip ids: a fifth of the size of one object per departure.
 */
export function compactSchedule({ directions, ...head }: Schedule) {
  return {
    ...head,
    directions: directions.map(({ departures, patterns, ...d }) => ({
      ...d,
      patterns: patterns.map(({ key, ...p }) => {
        const own = departures.filter((x) => patterns.length === 1 || x.pattern === key);
        const uncertainTimes = own.filter((x) => x.uncertain).map((x) => x.time);
        return { ...p, times: own.map((x) => x.time), ...(uncertainTimes.length ? { uncertainTimes } : {}) };
      }),
    })),
  };
}
