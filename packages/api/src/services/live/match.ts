/**
 * One bus against the timetable: which trip it runs, where on it the bus is, and when it should reach the stops ahead.
 * Pure: the same fix, timetables and clock give the same run. The rules are in the wiki, "Live data and accuracy".
 */
import { haversineMeters } from "../../lib/geo.js";
import { cmp } from "../../lib/text.js";
import { addDays, lisbonNow, serviceDayStart } from "../../lib/time.js";
import type { IsoDate, Pattern, Timetable, Trip } from "../feed/index.js";
import type { LiveRun, VehicleFix } from "./types.js";

/** A fix older than this says nothing about arrival times. */
export const ETA_MAX_AGE_MS = 3 * 60_000;
/** Delays beyond these mean the trip or start time we matched is not the one being run. */
const MAX_LATE_S = 90 * 60;
const MAX_EARLY_S = 30 * 60;
/** Standing this long, past its start time, is a parked bus, not a late one. */
export const PARKED_MS = 15 * 60_000;
/** Without the feed's stop: further than this from every hop, the bus is not on the pattern. */
const OFF_PATTERN_M = 400;
/** For a bus still on its way to the first stop. */
const APPROACH_MPS = 5;
const DAY_S = 86_400;

/** The timetables a snapshot works with: one per service date, and any one to take running times from. */
export interface Days {
  forDate(date: IsoDate): Timetable | null;
  readonly fallback: Timetable | null;
}

/** The pattern token of a trip id: line, variant and direction ("703_0_2"). */
export const tokenOf = (tripId: string) => tripId.split("|", 1)[0]!;

const instant = (date: IsoDate, seconds: number) => serviceDayStart(date) + seconds * 1000;

/**
 * The (service date, start seconds) pairs a fix may mean. The feed may give a trip that started before midnight as
 * 24:30 of yesterday, as 00:30 of today, or as 24:30 of today.
 */
function startCandidates(fix: VehicleFix): { date: IsoDate; seconds: number | null }[] {
  if (fix.startSeconds === null) {
    const today = fix.startDate ?? lisbonNow(fix.fixAt).date;
    return fix.startDate ? [{ date: today, seconds: null }] : [today, addDays(today, -1)].map((date) => ({ date, seconds: null }));
  }
  let date = fix.startDate ?? lisbonNow(fix.fixAt).date;
  const s = fix.startSeconds;
  if (instant(date, s) - fix.fixAt > 12 * 3_600_000) date = addDays(date, -1);
  const out = [{ date, seconds: s }];
  if (s < DAY_S) out.push({ date: addDays(date, -1), seconds: s + DAY_S });
  return out;
}

/** Where `stopId` is on the trip: the occurrence nearest the feed's stop_sequence, or -1. */
function indexOfStop(trip: Trip, stopId: string, sequence: number | null): number {
  const wanted = (sequence ?? 1) - 1;
  let best = -1;
  for (let i = 0; i < trip.stopIds.length; i++) {
    if (trip.stopIds[i] === stopId && (best < 0 || Math.abs(i - wanted) < Math.abs(best - wanted))) best = i;
  }
  return best;
}

/** 0 the feed's stop is at its very sequence number, 1 elsewhere on the trip, 2 not on it. */
function stopFit(trip: Trip, fix: VehicleFix): number {
  if (!fix.stopId) return 0;
  if (fix.stopSequence !== null && trip.stopIds[fix.stopSequence - 1] === fix.stopId) return 0;
  return trip.stopIds.includes(fix.stopId) ? 1 : 2;
}

const best = <T>(list: readonly T[], compare: (a: T, b: T) => number): T | undefined => list.reduce<T | undefined>((a, b) => (a === undefined || compare(b, a) < 0 ? b : a), undefined);

interface Matched {
  match: LiveRun["match"];
  serviceDate: IsoDate;
  trip: Trip | null;
  reference: Trip | null;
  timetable: Timetable | null;
  /** Instant the run's own schedule starts; null when the feed gives no start time and no trip does. */
  start: number | null;
}

function matchTrip(fix: VehicleFix, days: Days): Matched {
  const candidates = startCandidates(fix);
  const none: Matched = { match: "none", serviceDate: candidates[0]!.date, trip: null, reference: null, timetable: null, start: null };
  if (!fix.tripId) return none;
  const token = tokenOf(fix.tripId);
  const published = (match: "trip-id" | "start-time", date: IsoDate, trip: Trip, timetable: Timetable): Matched => ({
    match,
    serviceDate: date,
    trip,
    reference: trip,
    timetable,
    start: instant(date, trip.departures[0]!),
  });

  // By id. Without a start time, the date whose run of the trip is nearest to the fix.
  const byId: Matched[] = [];
  const told = candidates[0]!;
  for (const { date } of candidates) {
    const t = days.forDate(date);
    const trip = t?.trip(fix.tripId);
    if (!t || !trip || !t.runsOn(trip, date)) continue;
    const m = published("trip-id", date, trip, t);
    // The same id a day earlier or later is another run of it.
    if (told.seconds === null || Math.abs(m.start! - instant(told.date, told.seconds)) < 2 * 3_600_000) byId.push(m);
  }
  if (byId.length) {
    const away = (m: Matched) => Math.max(0, m.start! - fix.fixAt, fix.fixAt - instant(m.serviceDate, m.trip!.arrivals.at(-1)!));
    return fix.startSeconds === null ? best(byId, (a, b) => away(a) - away(b))! : byId[0]!;
  }

  // By pattern token and start time.
  for (const { date, seconds } of candidates) {
    const t = days.forDate(date);
    if (!t || seconds === null) continue;
    const same = t.tripsByToken(token).filter((x) => Math.abs(x.departures[0]! - seconds) < 60 && t.runsOn(x, date));
    const dayType = fix.tripId.split("|")[2];
    const trip = best(same, (a, b) => stopFit(a, fix) - stopFit(b, fix) || Number(a.id.split("|")[2] !== dayType) - Number(b.id.split("|")[2] !== dayType) || cmp(a.id, b.id));
    if (trip) return published("start-time", date, trip, t);
  }

  // Running times only: the trip of the same token that calls where the bus says, nearest in start time.
  const { date, seconds } = candidates[0]!;
  const t = days.forDate(date) ?? days.fallback;
  if (!t) return none;
  const clock = seconds ?? Math.round((fix.fixAt - serviceDayStart(date)) / 1000);
  const off = (x: Trip) => Math.abs(x.departures[0]! - clock);
  const reference = best(t.tripsByToken(token), (a, b) => stopFit(a, fix) - stopFit(b, fix) || Number(!t.runsOn(a, date)) - Number(!t.runsOn(b, date)) || off(a) - off(b) || cmp(a.id, b.id));
  if (!reference) return none;
  return { match: "profile", serviceDate: date, trip: null, reference, timetable: t, start: seconds === null ? null : instant(date, seconds) };
}

/** Distance in metres from a point to the segment a-b, on a flat projection (hops are short). */
function toSegment(lat: number, lon: number, a: { lat: number; lon: number }, b: { lat: number; lon: number }) {
  const k = Math.cos((lat * Math.PI) / 180);
  const ax = (a.lon - lon) * k, ay = a.lat - lat;
  const dx = (b.lon - a.lon) * k, dy = b.lat - a.lat;
  const len = dx * dx + dy * dy;
  const f = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
  const heading = len ? ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360 : null;
  return { metres: Math.hypot(ax + f * dx, ay + f * dy) * 111_195, heading };
}

/** The next stop of a bus whose feed gives none: the far end of the hop it is nearest to, going its way. */
function project(fix: VehicleFix, trip: Trip, t: Timetable, start: number | null): number | null {
  const first = t.stop(trip.stopIds[0]!);
  const options: { index: number; metres: number; wrongWay: number; late: number }[] = [];
  for (let i = 1; i < trip.stopIds.length; i++) {
    const a = t.stop(trip.stopIds[i - 1]!);
    const b = t.stop(trip.stopIds[i]!);
    if (!a || !b) continue;
    const { metres, heading } = toSegment(fix.lat, fix.lon, a, b);
    if (metres > OFF_PATTERN_M) continue;
    const turn = heading === null || fix.bearing === null || !fix.speedKmh ? 0 : Math.abs(((fix.bearing - heading + 540) % 360) - 180);
    // Where a line crosses or repeats itself, the hop it would be on by the clock.
    const late = start === null ? 0 : Math.abs(fix.fixAt - (start + (trip.departures[i]! - trip.departures[0]!) * 1000));
    options.push({ index: i, metres, wrongWay: turn > 100 ? 1 : 0, late });
  }
  const nearest = Math.min(...options.map((o) => o.metres));
  const close = options.filter((o) => o.metres <= nearest + 60);
  const found = best(close, (a, b) => a.wrongWay - b.wrongWay || a.late - b.late || a.metres - b.metres || a.index - b.index);
  if (!found) return null;
  // At the terminus before (or just as) it leaves.
  if (found.index === 1 && first && haversineMeters(fix.lat, fix.lon, first.lat, first.lon) < 60) return 0;
  return found.index;
}

/**
 * Seconds from the fix until the bus reaches stop `next`: the share of the scheduled hop still ahead of it. Before the
 * first stop there is no hop, so the straight distance at a city bus's pace.
 */
function toNext(fix: VehicleFix, trip: Trip, t: Timetable, next: number): number {
  if (fix.stopStatus === "stopped") return 0;
  const b = t.stop(trip.stopIds[next]!);
  if (!b) return 0;
  const left = haversineMeters(fix.lat, fix.lon, b.lat, b.lon);
  if (next === 0) return left < 50 ? 0 : left / APPROACH_MPS;
  const a = t.stop(trip.stopIds[next - 1]!);
  const hop = Math.max(0, trip.departures[next]! - trip.departures[next - 1]!);
  if (!a) return hop;
  const done = haversineMeters(fix.lat, fix.lon, a.lat, a.lon);
  return done + left ? hop * (left / (done + left)) : 0;
}

/** Matches one fix. `patterns` come from the timetable the reference trip is from. */
export function matchFix(fix: VehicleFix, days: Days, now: number): LiveRun {
  const m = matchTrip(fix, days);
  const { reference, timetable, start } = m;
  const pattern: Pattern | null = reference && timetable ? (timetable.pattern(reference.patternId) ?? null) : null;
  let nextIndex: number | null = null;
  if (reference && timetable) {
    if (fix.stopId) {
      const i = indexOfStop(reference, fix.stopId, fix.stopSequence);
      nextIndex = i < 0 ? null : i;
    } else nextIndex = project(fix, reference, timetable, start);
  }

  const offset = (i: number) => (reference!.departures[i]! - reference!.departures[0]!) * 1000;
  let scheduled = reference && start !== null ? reference.stopIds.map((_, i) => start + offset(i)) : null;
  let etas: (number | null)[] = reference ? reference.stopIds.map(() => null) : [];
  let delaySeconds: number | null = null;
  let match = m.match;
  let trip = m.trip;

  const parked = fix.stillSince !== undefined && fix.fixAt - Math.max(fix.stillSince, start ?? 0) >= PARKED_MS;
  if (reference && timetable && nextIndex !== null && now - fix.fixAt <= ETA_MAX_AGE_MS && !parked) {
    const next = nextIndex;
    let eta = fix.fixAt + toNext(fix, reference, timetable, next) * 1000;
    // A bus at the start of its trip leaves no earlier than the start time.
    if (start !== null && next <= 1 && start > fix.fixAt) eta = Math.max(eta, start + (next === 0 ? 0 : eta - fix.fixAt));
    // A fix that lags behind the clock: the stop it has not reported passing is due now.
    eta = Math.round(Math.max(eta, now));
    let last = eta;
    etas = reference.stopIds.map((_, i) => (i < next ? null : (last = Math.max(last, eta + offset(i) - offset(next)))));
    if (scheduled) delaySeconds = Math.round((eta - scheduled[next]!) / 1000);
    if (delaySeconds !== null && (delaySeconds > MAX_LATE_S || delaySeconds < -MAX_EARLY_S)) {
      // Not the run we took it for: keep the arrival times, claim nothing about its timetable.
      match = "profile";
      trip = null;
      scheduled = null;
      delaySeconds = null;
    }
  }
  return { fix, match, trip, serviceDate: m.serviceDate, reference, pattern, nextIndex, etas, scheduled, delaySeconds };
}
