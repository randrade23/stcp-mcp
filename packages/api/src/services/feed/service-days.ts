import { AppError } from "../../lib/errors.js";
import { cmp } from "../../lib/text.js";
import { addDays } from "../../lib/time.js";
import type { FeedForDate, FeedStore } from "./store.js";
import type { Call, IsoDate, Trip } from "./types.js";

/**
 * A calendar day D is served by two service dates: D itself, and D-1 for the trips still running past midnight.
 * Each may come from a different feed (e.g. 1 January from the new one, 31 December's late trips from the old).
 *
 * "Clock seconds" below count from 00:00 of D: `serviceTime - offsetSeconds` (service seconds, so off by an hour
 * on the nights the clocks change). `serviceTimeToEpoch(serviceDate, formatServiceTime(serviceTime))` gives the instant.
 */
export interface ServiceDays {
  readonly date: IsoDate;
  readonly current: FeedForDate;
  /** Null if no feed for D-1 is available: then D's first hours may be missing trips, so say so. */
  readonly previous: FeedForDate | null;
}

export const DAY_SECONDS = 86_400;

/** Throws as `FeedStore.forDate` does when D itself is not covered. */
export async function serviceDays(store: FeedStore, date: IsoDate): Promise<ServiceDays> {
  const current = await store.forDate(date);
  let previous: FeedForDate | null = null;
  try {
    previous = await store.forDate(addDays(date, -1));
  } catch (e) {
    // Not published, or could not be fetched: either way D itself can still be answered.
    if (!(e instanceof AppError && (e.code === "TIMETABLE_NOT_PUBLISHED" || e.code === "TIMETABLE_UNAVAILABLE"))) throw e;
  }
  return { date, current, previous };
}

/** A trip as it runs on one service date, seen from day D. */
export interface TripRun {
  readonly trip: Trip;
  readonly serviceDate: IsoDate;
  /** Subtract from the trip's times to get clock seconds on D: 0, or 86400 for D-1's trips. */
  readonly offsetSeconds: number;
  /** The service date's timetable and feed. Trip, pattern and service ids are only meaningful within it. */
  readonly day: FeedForDate;
}

/** D's trips plus D-1's that are still running at or after 00:00 of D. Unsorted across the two dates. */
export function tripRuns(days: ServiceDays): TripRun[] {
  const out: TripRun[] = [];
  const p = days.previous;
  if (p) {
    for (const trip of p.timetable.tripsOn(p.date)) {
      if (trip.arrivals.at(-1)! >= DAY_SECONDS) out.push({ trip, serviceDate: p.date, offsetSeconds: DAY_SECONDS, day: p });
    }
  }
  const c = days.current;
  for (const trip of c.timetable.tripsOn(c.date)) out.push({ trip, serviceDate: c.date, offsetSeconds: 0, day: c });
  return out;
}

export interface DatedCall extends Call, TripRun {
  /** Departure in clock seconds on D; 86400 or more means after the following midnight. */
  readonly clockSeconds: number;
}

/**
 * Calls at a stop on day D (including D-1's after-midnight ones), with clock departure >= 0, sorted by departure,
 * line, direction, service date and trip id. Includes each trip's last stop, where one cannot board: filter on
 * `index < trip.stopIds.length - 1` for departures.
 */
export function callsOnDay(days: ServiceDays, stopId: string): DatedCall[] {
  const out: DatedCall[] = [];
  for (const [day, offsetSeconds] of [
    [days.previous, DAY_SECONDS],
    [days.current, 0],
  ] as const) {
    if (!day) continue;
    for (const { trip, index } of day.timetable.callsAt(stopId)) {
      const clockSeconds = trip.departures[index]! - offsetSeconds;
      if (clockSeconds >= 0 && day.timetable.runsOn(trip, day.date)) out.push({ trip, index, serviceDate: day.date, offsetSeconds, day, clockSeconds });
    }
  }
  return out.sort(
    (a, b) =>
      a.clockSeconds - b.clockSeconds ||
      cmp(a.trip.lineId, b.trip.lineId) ||
      a.trip.direction - b.trip.direction ||
      cmp(a.serviceDate, b.serviceDate) ||
      cmp(a.trip.id, b.trip.id) ||
      a.index - b.index,
  );
}

/** 90630 -> "25:10:30" (GTFS style, hours may exceed 23): the form `serviceTimeToEpoch` takes. */
export function formatServiceTime(seconds: number): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(Math.floor(seconds / 3600))}:${p(Math.floor(seconds / 60) % 60)}:${p(seconds % 60)}`;
}

/** Seconds -> wall-clock "HH:MM", wrapping past midnight. */
export function formatClock(seconds: number): string {
  return formatServiceTime(((seconds % DAY_SECONDS) + DAY_SECONDS) % DAY_SECONDS).slice(0, 5);
}
