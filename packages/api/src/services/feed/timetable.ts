import { cmp, normalize } from "../../lib/text.js";
import { haversineMeters } from "../../lib/geo.js";
import type { ServiceCalendar } from "./calendar.js";
import { standInDay } from "./stand-in.js";
import type { Call, Fare, IsoDate, Line, Pattern, Stop, Transfer, Trip } from "./types.js";
import { announcedDay } from "../notices.js";

export interface TimetableData {
  stops: Stop[];
  lines: Line[];
  patterns: Pattern[];
  /** (origin zone, destination zone) -> fares, keyed by `fareKey`. */
  fares: Map<string, Fare[]>;
  transfers: Transfer[];
  /** file name -> its header line, for the daily schema check. */
  columns?: Readonly<Record<string, string>>;
  calendar: ServiceCalendar;
  validFrom: IsoDate;
  validUntil: IsoDate;
  version: string | null;
  warnings: string[];
}

export const fareKey = (from: string, to: string) => `${from}\n${to}`;

/**
 * The indexed contents of one GTFS feed. Every list is sorted totally (same feed, same order).
 *
 * To answer for a date, get the Timetable through `FeedStore.forDate` / `FeedStore.serviceDays`, which picks the
 * feed; don't keep a Timetable across requests.
 */
export class Timetable {
  readonly validFrom: IsoDate;
  readonly validUntil: IsoDate;
  readonly version: string | null;
  readonly warnings: readonly string[];
  /** Sorted by name, then id. */
  readonly stops: readonly Stop[];
  /** Sorted by id. */
  readonly lines: readonly Line[];
  /** Sorted by line, direction, then longest first. */
  readonly patterns: readonly Pattern[];
  /** Sorted by line, direction, first departure, id. */
  readonly trips: readonly Trip[];
  readonly transfers: readonly Transfer[];
  readonly columns: Readonly<Record<string, string>>;

  private readonly stopById = new Map<string, Stop>();
  private readonly lineByKey = new Map<string, Line>();
  private readonly patternById = new Map<string, Pattern>();
  private readonly tripById = new Map<string, Trip>();
  /** stop -> where patterns call there. The calls themselves are built per stop when asked: 660k objects otherwise. */
  private readonly patternCalls = new Map<string, { pattern: Pattern; index: number }[]>();
  private readonly calls = new Map<string, Call[]>();
  private readonly stopKey = new Map<string, string>();
  private tokens?: Map<string, Trip[]>;
  private spots?: Map<string, string[]>;
  private readonly fareTable: Map<string, Fare[]>;
  private readonly calendar: ServiceCalendar;
  private readonly servicesByDate = new Map<IsoDate, ReadonlySet<string>>();

  constructor(d: TimetableData) {
    this.validFrom = d.validFrom;
    this.validUntil = d.validUntil;
    this.version = d.version;
    this.warnings = d.warnings;
    this.calendar = d.calendar;
    this.fareTable = d.fares;
    this.columns = d.columns ?? {};
    this.stops = [...d.stops].sort((a, b) => cmp(normalize(a.name), normalize(b.name)) || cmp(a.id, b.id));
    this.lines = [...d.lines].sort((a, b) => cmp(a.id, b.id));
    const n = (p: Pattern) => Number(p.id.slice(p.id.lastIndexOf(":") + 1));
    this.patterns = [...d.patterns].sort((a, b) => cmp(a.lineId, b.lineId) || a.direction - b.direction || n(a) - n(b));
    this.trips = this.patterns
      .flatMap((p) => p.trips)
      .sort((a, b) => cmp(a.lineId, b.lineId) || a.direction - b.direction || a.departures[0]! - b.departures[0]! || cmp(a.id, b.id));
    this.transfers = [...d.transfers].sort((a, b) => cmp(a.fromStopId, b.fromStopId) || cmp(a.toStopId, b.toStopId) || a.type - b.type);

    for (const s of this.stops) {
      this.stopById.set(s.id, s);
      this.stopKey.set(s.id.toLowerCase(), s.id);
    }
    // Line ids win over route ids, whatever order they are added in.
    for (const l of this.lines) for (const r of l.routeIds) this.lineByKey.set(r.toLowerCase(), l);
    for (const l of this.lines) this.lineByKey.set(l.id.toLowerCase(), l);
    for (const p of this.patterns) {
      this.patternById.set(p.id, p);
      p.stopIds.forEach((id, index) => {
        let list = this.patternCalls.get(id);
        if (!list) this.patternCalls.set(id, (list = []));
        list.push({ pattern: p, index });
      });
    }
    for (const t of this.trips) this.tripById.set(t.id, t);
  }

  /** By stop id, case-insensitive. */
  stop(id: string): Stop | undefined {
    return this.stopById.get(id) ?? this.stopById.get(this.stopKey.get(id.toLowerCase()) ?? "");
  }

  /** By line id ("ZC") or route_id ("107"), case-insensitive. */
  line(idOrRouteId: string): Line | undefined {
    return this.lineByKey.get(idOrRouteId.toLowerCase());
  }

  pattern(id: string): Pattern | undefined {
    return this.patternById.get(id);
  }

  trip(id: string): Trip | undefined {
    return this.tripById.get(id);
  }

  /** Trips whose id starts with this pattern token (the part before the first "|", e.g. "703_0_2"), in `trips` order. */
  tripsByToken(token: string): readonly Trip[] {
    if (!this.tokens) {
      this.tokens = new Map();
      for (const t of this.trips) {
        const key = t.id.split("|", 1)[0]!;
        const list = this.tokens.get(key);
        if (list) list.push(t);
        else this.tokens.set(key, [t]);
      }
    }
    return this.tokens.get(token) ?? [];
  }

  /** Other stop ids within 15 m of this one (several ids can stand on one pole), sorted. */
  sameSpot(stopId: string): readonly string[] {
    const stop = this.stop(stopId);
    if (!stop) return [];
    if (!this.spots) {
      this.spots = new Map();
      // Sorted by latitude, only neighbours within 15 m of latitude need comparing.
      const byLat = [...this.stops].sort((a, b) => a.lat - b.lat || cmp(a.id, b.id));
      const add = (a: string, b: string) => (this.spots!.get(a) ?? this.spots!.set(a, []).get(a)!).push(b);
      byLat.forEach((a, i) => {
        for (let j = i + 1; j < byLat.length && byLat[j]!.lat - a.lat < 0.00015; j++) {
          const b = byLat[j]!;
          if (haversineMeters(a.lat, a.lon, b.lat, b.lon) > 15) continue;
          add(a.id, b.id);
          add(b.id, a.id);
        }
      });
      for (const list of this.spots.values()) list.sort(cmp);
    }
    return this.spots.get(stop.id) ?? [];
  }

  /** Where patterns call at a stop. */
  patternsAt(stopId: string): readonly { pattern: Pattern; index: number }[] {
    return this.patternCalls.get(this.stop(stopId)?.id ?? stopId) ?? [];
  }

  /** Every trip's call at a stop (all services), sorted by departure, line, direction, trip id. */
  callsAt(stopId: string): readonly Call[] {
    const id = this.stop(stopId)?.id ?? stopId;
    let list = this.calls.get(id);
    if (list) return list;
    list = [];
    for (const { pattern, index } of this.patternCalls.get(id) ?? []) for (const trip of pattern.trips) list.push({ trip, index });
    list.sort(
      (a, b) =>
        a.trip.departures[a.index]! - b.trip.departures[b.index]! ||
        cmp(a.trip.lineId, b.trip.lineId) ||
        a.trip.direction - b.trip.direction ||
        cmp(a.trip.id, b.trip.id) ||
        a.index - b.index,
    );
    if (this.calls.size >= 256) this.calls.delete(this.calls.keys().next().value!);
    this.calls.set(id, list);
    return list;
  }

  /**
   * Fares from one zone to another, cheapest first. The feed lists TWO fares for a few zone pairs: report all of
   * them, never pick one silently. Empty if the feed has no rule for the pair.
   */
  fares(fromZone: string, toZone: string): readonly Fare[] {
    return this.fareTable.get(fareKey(fromZone, toZone)) ?? [];
  }

  /** Whether `date` is inside this feed's validity range. */
  covers(date: IsoDate): boolean {
    return date >= this.validFrom && date <= this.validUntil;
  }

  /** The day of this timetable that stands in for a date after its end (see stand-in.ts), if there is one. */
  standInFor(date: IsoDate): IsoDate | null {
    return date > this.validUntil ? standInDay(date, this.validFrom, this.validUntil, (d) => this.calendar.on(d)) : null;
  }

  /** The services the feed has on a date, or those of the day a notice says it runs as (see ../notices.ts). */
  private published(date: IsoDate): ReadonlySet<string> {
    const own = this.calendar.on(date);
    const day = announcedDay(date);
    if (!day || !this.covers(day.as) || ![...own].some((s) => s.startsWith(day.service))) return own;
    const other = this.calendar.on(day.as);
    return other.size ? other : own;
  }

  /**
   * Service ids running on a date. After the timetable's end: those of the day that
   * stands in for it (see stand-in.ts), which only `FeedStore.standIn` may answer with. Empty before its start.
   */
  servicesOn(date: IsoDate): ReadonlySet<string> {
    let s = this.servicesByDate.get(date);
    if (!s) {
      const day = this.covers(date) ? date : this.standInFor(date);
      s = day ? this.published(day) : new Set();
      if (this.servicesByDate.size >= 32) this.servicesByDate.delete(this.servicesByDate.keys().next().value!);
      this.servicesByDate.set(date, s);
    }
    return s;
  }

  /** Whether a trip runs on a service date. Notices never remove one: they mark it uncertain (see ../notices.ts). */
  runsOn(trip: Trip, date: IsoDate): boolean {
    return this.servicesOn(date).has(trip.serviceId);
  }

  /** The trips of one service date, in `trips` order. */
  tripsOn(date: IsoDate): Trip[] {
    return this.trips.filter((t) => this.runsOn(t, date));
  }
}
