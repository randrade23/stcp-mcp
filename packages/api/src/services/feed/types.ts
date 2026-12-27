/**
 * Public types of the feed layer. Import from "./index.js".
 *
 * Conventions:
 * - `IsoDate` is "YYYY-MM-DD", a Lisbon calendar date.
 * - Times are integer seconds from 00:00 of the trip's **service date** and may be 86400 or more (after midnight).
 * - Everything returned is shared and immutable: copy before sorting or changing.
 */

export type IsoDate = string;

export interface Stop {
  /** GTFS stop_id (the parent stop's id, if the feed ever has platforms): the code printed on the pole, e.g. "AAL1". */
  readonly id: string;
  readonly name: string;
  readonly lat: number;
  readonly lon: number;
  /** Andante fare zone (stops.zone_id), e.g. "PRT1". Not a municipality. */
  readonly zone: string | null;
}

export interface Line {
  /** route_short_name ("200", "ZC"), which is what is painted on the bus; the route_id if a route has none. */
  readonly id: string;
  /** GTFS route_ids behind this line, e.g. ["107"] for ZC. */
  readonly routeIds: readonly string[];
  /** "#RRGGBB" */
  readonly color: string | null;
  readonly textColor: string | null;
  /** route_long_name, as published (upper case). */
  readonly longName?: string | null;
}

/** A distinct stop sequence of one line in one direction. */
export interface Pattern {
  /** "<line>:<direction>:<n>". Stable only within one feed. */
  readonly id: string;
  readonly lineId: string;
  readonly direction: 0 | 1;
  readonly stopIds: readonly string[];
  /** GTFS stop_sequence per index of `stopIds` (from one trip of the pattern). */
  readonly sequences?: readonly number[];
  /** shape_dist_traveled per index, as published (metres); null where the feed has none. */
  readonly distances?: readonly (number | null)[];
  /** Trips following this pattern (all services), sorted by first departure then id. */
  readonly trips: readonly Trip[];
}

export interface Trip {
  /** GTFS trip_id. Stable only within one feed. */
  readonly id: string;
  readonly lineId: string;
  readonly routeId: string;
  readonly patternId: string;
  readonly direction: 0 | 1;
  readonly serviceId: string;
  /** trip_headsign, or the last stop's name. */
  readonly headsign: string;
  readonly shapeId: string | null;
  readonly wheelchairAccessible: boolean | null;
  /** Same array as the pattern's; `stopIds[i]` is called at `arrivals[i]` / `departures[i]`. */
  readonly stopIds: readonly string[];
  /** Seconds from 00:00 of the service date. */
  readonly arrivals: Int32Array;
  readonly departures: Int32Array;
}

/** One trip calling at one stop. */
export interface Call {
  readonly trip: Trip;
  /** Index into trip.stopIds / arrivals / departures. */
  readonly index: number;
}

export interface Fare {
  /** fare_id, e.g. "Z2". */
  readonly id: string;
  readonly price: number;
  readonly currency: string;
}

export interface Transfer {
  readonly fromStopId: string;
  readonly toStopId: string;
  /** GTFS transfer_type. */
  readonly type: number;
  readonly minSeconds: number | null;
}

export type FeedSource = "portal" | "extra";

/** Where the data behind an answer came from. */
export interface FeedMeta {
  readonly source: FeedSource;
  /** ISO timestamp: the download's Last-Modified, else the newest file timestamp inside the zip. */
  readonly publishedAt: string | null;
  readonly validFrom: IsoDate;
  readonly validUntil: IsoDate;
  /** feed_info.feed_version */
  readonly version: string | null;
  readonly warnings: readonly string[];
  /** Set when this timetable ended before the date it answers for and only stands in: see `FeedStore.standIn`. */
  readonly confirmed?: false;
}
