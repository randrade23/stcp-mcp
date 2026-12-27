/** Departure boards: the published timetable merged with the buses on the road. */
import { AppError } from "../lib/errors.js";
import { cmp, cmpLineNumber } from "../lib/text.js";
import { addDays, epochToLisbonIso, epochToLisbonTime, lisbonNow, lisbonToEpoch, serviceDayStart } from "../lib/time.js";
import { callsOnDay, type FeedStore, serviceDays, type ServiceDays, type Timetable, type Trip } from "./feed/index.js";
import { emptySnapshot, type LiveData, liveKey, type LiveRun, type LiveSnapshot } from "./live/types.js";
import { noticeField, uncertainFrom } from "./notices.js";
import { feedIfPublished, isNotPublished, lineAtStop, lineInfo, lineNotAtStop, requireLine, requireStop, timetableRef } from "./schedule.js";
import { stopView } from "./stops.js";

export const DEFAULT_LIMIT = 20;
/** A published trip that should have left this long ago, with no bus on it, is not on the road. */
export const NOT_SEEN_AFTER_S = 10 * 60;

/** A live layer that fails is one that knows nothing: the timetable still answers. */
export async function liveAt(live: LiveData, now: number): Promise<LiveSnapshot> {
  try {
    return await live.snapshot(now);
  } catch {
    return emptySnapshot(now, "Live data is unavailable.");
  }
}

/** Live data is about buses on the road now: today's, tomorrow's first ones late tonight, last night's in the small hours. */
export function liveApplies(date: string, afterMs: number, now: number): boolean {
  const { date: today, time } = lisbonNow(now);
  return date === today || (date === addDays(today, 1) && afterMs - now < 3 * 3600_000) || (date === addDays(today, -1) && time < "04:00");
}

/** `realtimeAvailable`, and why not when live data was wanted: unavailable never means "no buses". */
/**
 * Whether a published trip with no bus on it can be taken as not running: only a whole, fresh picture of a fleet that
 * runs another timetable says so. Just after connecting most buses have simply not reported yet.
 */
export const absenceProves = (snap: LiveSnapshot) => snap.status.available && !snap.status.partial && snap.matchesTimetable === false;

export const realtimeFields = (snap: LiveSnapshot | null) => ({
  realtimeAvailable: snap?.status.available ?? false,
  ...(snap?.status.available && snap.status.partial ? { realtimePartial: true as const } : {}),
  ...(snap && !snap.status.available ? { realtimeError: snap.status.error ?? "No live positions are available right now." } : {}),
});

/** A scheduled time and, when the bus on it says, the estimated one, in the fields every row uses. */
export function timing(scheduledMs: number, etaMs: number | null) {
  return {
    scheduledTime: epochToLisbonTime(scheduledMs),
    scheduled: epochToLisbonIso(scheduledMs),
    realtime: etaMs !== null,
    estimatedTime: etaMs === null ? null : epochToLisbonTime(etaMs),
    estimated: etaMs === null ? null : epochToLisbonIso(etaMs),
    delayMinutes: etaMs === null ? null : Math.round((etaMs - scheduledMs) / 60_000),
    ...(etaMs === null ? {} : { estimateSource: "position" as const }),
  };
}

/** Index into `run.reference` of the call at `index` of a trip with these stops; -1 if the reference does not call there. */
export function positionIn(run: LiveRun, stopIds: readonly string[], index: number): number {
  const ref = run.reference?.stopIds;
  if (!ref || ref === stopIds || ref[index] === stopIds[index]) return ref ? index : -1;
  // Loops call a stop twice: take the call nearest to the same position.
  let best = -1;
  ref.forEach((id, i) => {
    if (id === stopIds[index] && (best < 0 || Math.abs(i - index) < Math.abs(best - index))) best = i;
  });
  return best;
}

/** Runs of buses the published timetable does not have, but which have a schedule of their own; one per trip, the freshest. */
export function liveOnlyRuns(snap: LiveSnapshot): LiveRun[] {
  const byTrip = new Map<string, LiveRun>();
  for (const r of snap.runs) {
    if (r.match !== "profile" || !r.scheduled || !r.reference || !r.fix.tripId) continue;
    const key = liveKey(r.serviceDate, r.fix.tripId);
    const seen = byTrip.get(key);
    if (!seen || r.fix.fixAt > seen.fix.fixAt) byTrip.set(key, r);
  }
  return [...byTrip.values()];
}

const lineNames = new WeakMap<Timetable, Map<string, string | null>>();
export function lineNameOf(t: Timetable, lineId: string): string | null {
  let names = lineNames.get(t);
  if (!names) lineNames.set(t, (names = new Map()));
  let name = names.get(lineId);
  if (name === undefined) {
    const line = t.line(lineId);
    names.set(lineId, (name = line ? lineInfo(t, line).name : null));
  }
  return name;
}

/** The feed's stop_sequence of a call. */
export const sequenceAt = (t: Timetable, trip: Trip, index: number) => t.pattern(trip.patternId)?.sequences?.[index] ?? index + 1;

export interface BoardOptions {
  after?: string; // "HH:mm"
  line?: string;
  limit?: number;
  now: number;
}

interface Row {
  trip: Trip;
  tripId: string;
  serviceDate: string;
  index: number;
  scheduled: number;
  eta: number | null;
  run: LiveRun | null;
  t: Timetable;
}

/**
 * Every call at a stop the board is about, with the bus on it if there is one. Published trips the bus has already
 * passed are gone; late ones stay, even from the night before; buses the timetable does not have are added.
 */
function calls(days: ServiceDays, stopId: string, snap: LiveSnapshot | null, now: number) {
  const starts = new Map<string, number>();
  const dayStart = (d: string) => starts.get(d) ?? starts.set(d, serviceDayStart(d)).get(d)!;
  const rows: Row[] = [];
  const seen = new Set<string>();
  let notSeen: Row[] = [];

  const published = (trip: Trip, serviceDate: string, index: number, t: Timetable) => {
    const key = liveKey(serviceDate, trip.id);
    if (seen.has(`${key}\n${index}`)) return;
    seen.add(`${key}\n${index}`);
    const run = snap?.byTrip.get(key) ?? null;
    const start = dayStart(serviceDate);
    const row: Row = { trip, tripId: trip.id, serviceDate, index, scheduled: start + trip.departures[index]! * 1000, eta: null, run, t };
    if (run) {
      const i = positionIn(run, trip.stopIds, index);
      if (i >= 0 && run.nextIndex !== null && i < run.nextIndex) return; // already passed
      row.eta = i >= 0 ? (run.etas[i] ?? null) : null;
    } else if (
      snap &&
      absenceProves(snap) &&
      start + trip.departures[0]! * 1000 < now - NOT_SEEN_AFTER_S * 1000 &&
      start + trip.arrivals.at(-1)! * 1000 > now
    ) {
      notSeen.push(row);
      return;
    }
    rows.push(row);
  };
  for (const c of callsOnDay(days, stopId)) published(c.trip, c.serviceDate, c.index, c.day.timetable);

  if (snap) {
    const dayOf = (d: string) => (d === days.current.date ? days.current : d === days.previous?.date ? days.previous : null);
    // Last night's buses running late are due after midnight although their scheduled time is before it.
    for (const run of snap.byTrip.values()) {
      const day = run.trip && dayOf(run.serviceDate);
      if (!day) continue;
      run.trip!.stopIds.forEach((id, i) => {
        const at = positionIn(run, run.trip!.stopIds, i);
        if (id === stopId && at >= 0 && run.etas[at] != null) published(run.trip!, run.serviceDate, i, day.timetable);
      });
    }
    for (const run of liveOnlyRuns(snap)) {
      const day = dayOf(run.serviceDate);
      if (!day) continue;
      run.reference!.stopIds.forEach((id, index) => {
        if (id !== stopId || (run.nextIndex !== null && index < run.nextIndex)) return;
        rows.push({ trip: run.reference!, tripId: run.fix.tripId!, serviceDate: run.serviceDate, index, scheduled: run.scheduled![index]!, eta: run.etas[index] ?? null, run, t: day.timetable });
      });
    }
  }
  return { rows, notSeen };
}

const due = (r: Row) => r.eta ?? r.scheduled;

export async function departureBoard(feeds: FeedStore, live: LiveData, stopId: string, date: string, opts: BoardOptions) {
  const today = lisbonNow(opts.now).date;
  // "Now" is floored to the minute, so a bus due this minute is still listed.
  const afterEpoch = opts.after ? lisbonToEpoch(date, opts.after) : date === today ? opts.now - (opts.now % 60_000) : lisbonToEpoch(date, "00:00");

  const days = await serviceDays(feeds, date).catch(async (e: unknown) => {
    throw await withStillRunning(feeds, e, date);
  });
  const t = days.current.timetable;
  const p = days.previous?.timetable;
  const stop = requireStop(stopId, t, p);
  const line = opts.line === undefined ? undefined : requireLine(opts.line, t, p);
  if (line && ![t, p].some((x) => x && lineAtStop(x, line.id, stop.id))) throw lineNotAtStop(line, stop);

  const snap = liveApplies(date, afterEpoch, opts.now) ? await liveAt(live, opts.now) : null;
  const matches = snap?.matchesTimetable ?? null;
  const { rows, notSeen } = calls(days, stop.id, snap, opts.now);
  const wanted = (r: Row) => (!line || r.trip.lineId === line.id) && due(r) >= afterEpoch;
  const ends = (r: Row) => r.index === r.trip.stopIds.length - 1;

  const upcoming = rows.filter(wanted);
  const departing = upcoming
    .filter((r) => !ends(r))
    .sort((a, b) => due(a) - due(b) || cmpLineNumber(a.trip.lineId, b.trip.lineId) || cmp(a.tripId, b.tripId) || a.index - b.index);
  const limit = opts.limit ?? DEFAULT_LIMIT;

  const departures = departing.slice(0, limit).map((r) => {
    const feedLine = r.t.line(r.trip.lineId);
    return {
      line: r.trip.lineId,
      lineName: lineNameOf(r.t, r.trip.lineId),
      color: feedLine?.color ?? null,
      headsign: r.trip.headsign,
      direction: r.trip.direction,
      patternId: r.trip.patternId,
      tripId: r.tripId,
      serviceDate: r.serviceDate,
      ...timing(r.scheduled, r.eta),
      vehicleId: r.eta === null ? null : r.run!.fix.vehicleId,
      stopSequence: sequenceAt(r.t, r.trip, r.index),
      ...(r.eta === null && (matches === false || r.index >= uncertainFrom(r.trip, r.serviceDate)) ? { uncertain: true as const } : {}),
    };
  });

  // Buses with an estimate here but no schedule to hang it on (the fallback feed gives no start time).
  const unmatchedRealtime = (snap?.byStop.get(stop.id) ?? [])
    .filter((c) => !c.run.trip && !c.run.scheduled && c.eta >= afterEpoch && (!line || c.run.reference?.lineId === line.id))
    .map((c) => ({ tripId: c.run.fix.tripId, vehicleId: c.run.fix.vehicleId, stopSequence: c.index + 1, estimated: epochToLisbonIso(c.eta) }));

  return {
    stop: stopView(t.stop(stop.id) ? t : p!, stop),
    date,
    after: epochToLisbonIso(afterEpoch),
    timetable: timetableRef(days.current.feed, matches),
    ...realtimeFields(snap),
    unreliableEtasIgnored: 0,
    arrivalsOnly: upcoming.filter(ends).length,
    notSeenOnRoad: notSeen.filter((r) => wanted(r) && !ends(r)).length,
    departures,
    truncated: departing.length > limit,
    unmatchedRealtime,
    ...(days.previous === null ? { earlyDeparturesMayBeMissing: true } : {}),
    ...noticeField([date, ...(afterEpoch < lisbonToEpoch(date, "04:00") ? [addDays(date, -1)] : []), ...departures.map((d) => d.serviceDate)], opts.now, days.previous ? [days.current, days.previous] : [days.current]),
  };
}

/** An uncovered date stays an error. But the night before may still have trips to come: say where to find them. */
async function withStillRunning(feeds: FeedStore, error: unknown, date: string): Promise<unknown> {
  if (!isNotPublished(error)) return error;
  const e = error as AppError;
  const yesterday = addDays(date, -1);
  const day = await feedIfPublished(feeds, yesterday);
  const end = serviceDayStart(yesterday) + 24 * 3600_000;
  const running = day && day.timetable.tripsOn(yesterday).some((x) => serviceDayStart(yesterday) + x.arrivals.at(-1)! * 1000 > end);
  if (!running) return e;
  return new AppError(e.status, e.code, `${e.message} Trips of ${yesterday} are still running: ask for date ${yesterday} with after=23:59.`, {
    ...e.details,
    stillRunningServiceDate: yesterday,
  });
}
