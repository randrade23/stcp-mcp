/**
 * The contract between the live layer and everything that uses it (boards, trips, vehicles, planner).
 * The rules behind the fields are in the wiki, "Live data and accuracy". Instants are epoch milliseconds.
 */
import type { IsoDate, Pattern, Trip } from "../feed/index.js";

export type LiveSource = "gtfs-rt" | "fiware";

/** One bus, as its feed last reported it. Nothing here is derived from the timetable. */
export interface VehicleFix {
  /** Fleet number, e.g. "1833". */
  readonly vehicleId: string;
  /** GTFS route_id ("107"), not the painted number ("ZC"). */
  readonly routeId: string;
  readonly direction: 0 | 1 | null;
  /** The feed's own trip id, e.g. "107_0_1|353|D6|T1|N24". Often not in the published timetable. */
  readonly tripId: string | null;
  readonly startDate: IsoDate | null;
  /** Trip start in seconds from 00:00 of startDate; null from FIWARE. */
  readonly startSeconds: number | null;
  readonly lat: number;
  readonly lon: number;
  readonly bearing: number | null;
  readonly speedKmh: number | null;
  /** The stop the bus is heading for or standing at; null from FIWARE. */
  readonly stopId: string | null;
  /** GTFS stop_sequence of stopId; null from FIWARE. */
  readonly stopSequence: number | null;
  readonly stopStatus: "incoming" | "stopped" | "in-transit" | null;
  /** When the bus reported it, never when we read it. */
  readonly fixAt: number;
  readonly source: LiveSource;
  /** Since when the bus has reported the same trip, stop and place; absent when not tracked. */
  readonly stillSince?: number;
}

export interface LiveStatus {
  /** Whether at least one source has fresh fixes. False means "we do not know", never "no buses". */
  readonly available: boolean;
  /** The source most fixes came from. */
  readonly source: LiveSource | null;
  readonly newestFixAt: number | null;
  readonly vehicles: number;
  /** The fleet picture may be incomplete: a bus that is not in it proves nothing. */
  readonly partial?: boolean;
  /** Our own message, safe to show. */
  readonly error?: string;
}

export interface VehicleSource {
  /** Opens connections. Safe to call twice; never throws. */
  start(): void;
  stop(): void;
  /** Newest fix per vehicle, none older than 10 minutes. The first call after a cold start may wait a few seconds. */
  fixes(now: number): Promise<{ fixes: readonly VehicleFix[]; status: LiveStatus }>;
}

/** A bus matched to the timetable. */
export interface LiveRun {
  readonly fix: VehicleFix;
  /**
   * How it was matched: the very trip id, the same pattern token and start time, only a trip of the same token
   * (running times only), or not at all.
   */
  readonly match: "trip-id" | "start-time" | "profile" | "none";
  /** The published trip it is running; null for "profile" and "none". */
  readonly trip: Trip | null;
  /** Service date of the run. */
  readonly serviceDate: IsoDate;
  /** The trip whose stops and running times the ETAs use: `trip`, or the nearest in start time. Null for "none". */
  readonly reference: Trip | null;
  readonly pattern: Pattern | null;
  /** Index into reference.stopIds of the next stop (or the one it stands at); null when unknown. */
  readonly nextIndex: number | null;
  /** Estimated departure per index of reference.stopIds; null for passed stops, and everywhere when not known. */
  readonly etas: readonly (number | null)[];
  /** The run's own schedule per index: start time + running times. Null without a start time. */
  readonly scheduled: readonly number[] | null;
  /** At the next stop: etas - scheduled. Null without a start time or an ETA. */
  readonly delaySeconds: number | null;
}

export interface LiveSnapshot {
  readonly at: number;
  readonly status: LiveStatus;
  /** Sorted by route, direction, vehicle id. */
  readonly runs: readonly LiveRun[];
  /** Runs with a published trip, by `liveKey(serviceDate, trip.id)`. Two buses on one trip: the freshest fix. */
  readonly byTrip: ReadonlyMap<string, LiveRun>;
  /** Every run with an ETA at a stop from `at` on, by stop id, soonest first. */
  readonly byStop: ReadonlyMap<string, readonly LiveCall[]>;
  /** Whether the buses run the published timetable of today; null when too few buses say. */
  readonly matchesTimetable: boolean | null;
}

export interface LiveCall {
  readonly run: LiveRun;
  /** Index into run.reference.stopIds. */
  readonly index: number;
  readonly eta: number;
}

export const liveKey = (serviceDate: IsoDate, tripId: string) => `${serviceDate}\n${tripId}`;

/** What boards, trips and the planner depend on; tests pass a fake. */
export interface LiveData {
  snapshot(now: number): Promise<LiveSnapshot>;
}

/** The snapshot when nothing is known: every consumer must work with it. */
export const emptySnapshot = (at: number, error?: string): LiveSnapshot => ({
  at,
  status: { available: false, source: null, newestFixAt: null, vehicles: 0, ...(error ? { error } : {}) },
  runs: [],
  byTrip: new Map(),
  byStop: new Map(),
  matchesTimetable: null,
});
