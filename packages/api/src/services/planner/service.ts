import { AppError, badRequest, notFound, UpstreamError } from "../../lib/errors.js";
import { haversineMeters } from "../../lib/geo.js";
import { addDays, epochToLisbonIso, epochToLisbonTime, lisbonNow, lisbonToEpoch } from "../../lib/time.js";
import { lineNameOf, liveAt } from "../departures.js";
import { type FeedStore, serviceDays, type Stop, type Timetable } from "../feed/index.js";
import type { LiveData } from "../live/types.js";
import { noticeField, type NoticeRef } from "../notices.js";
import { type TimetableRef, timetableRef } from "../schedule.js";
import { looksLikeCoordinates, parseLatLon, type PlaceResolver, type ResolvedPlace, stopsNamed } from "../places.js";
import { findBackups } from "./backups.js";
import { arrAt, buildNetwork, depAt, type Network, type NetworkFeeds, walkMetres, walkSeconds, type WalkModel } from "./network.js";
import { withLive } from "./overlay.js";
import type { Endpoint, SearchOptions } from "./raptor.js";
import { type CloserRule, type Option, search, walkLess } from "./search.js";

/** Journey planning on STCP buses: the published timetable, with the buses on the road where their estimates say. */

export interface PlannerOptions extends WalkModel, SearchOptions {
  /** Walk to the first / from the last stop, up to this far (straight line). */
  maxWalkM: number;
  maxTransfers: number;
  limit: number;
  /** At a place or "lat,lon" end, the most a shorter walk on the same bus may cost in time (see `walkLess`). */
  closerStopToleranceSeconds: number;
  /** The least a walk must shorten by for that. */
  closerStopMinSavedM: number;
}

export const PLANNER_DEFAULTS: PlannerOptions = {
  walkSpeedMps: 1.2,
  detourFactor: 1.3,
  minChangeSeconds: 120,
  maxChangeWaitSeconds: 90 * 60,
  transferRadiusM: 400,
  sameSpotM: 15,
  maxWalkM: 800,
  maxTransfers: 2,
  limit: 5,
  closerStopToleranceSeconds: 3 * 60,
  closerStopMinSavedM: 50,
};

/** Most destinations of one planMany call. */
export const MAX_DESTINATIONS = 12;
/** Itineraries per destination when planMany is not told. */
const MANY_DEFAULT_LIMIT = 3;
const PROVIDER = "stcp";
/** Options leave within this long after `after`. */
export const HORIZON_S = 4 * 3600;
/** Live times are used when the search starts between this long before now... */
const LIVE_GRACE_S = 10 * 60;
/** ...and this long after it: further ahead no bus on the road matters. */
const LIVE_AHEAD_S = 3 * 3600;
/** Networks kept, one per query date. */
const MAX_NETWORKS = 2;
/** A stop code, so that a mistyped one is not looked up as a place. */
const STOP_CODE = /^[0-9A-Z]{2,5}\d$/;

export interface PlaceRef {
  type: "stop" | "place";
  stopId?: string;
  /** Set instead of stopId when a name is shared by several poles there: the journey may use any of them. */
  stopIds?: string[];
  name: string;
  area?: string;
  latitude: number;
  longitude: number;
  source?: "coordinates" | "geocoder";
  partialMatch?: true;
}

export interface StopRef {
  stopId: string;
  name: string;
}

export type Leg =
  | { mode: "walk"; from: PlaceRef | StopRef; to: PlaceRef | StopRef; distanceM: number; minutes: number }
  | {
      mode: "bus";
      line: string;
      lineName: string | null;
      headsign: string;
      tripId: string;
      serviceDate: string;
      from: StopRef;
      to: StopRef;
      /** By the timetable (a live-only bus: by its own schedule). */
      departureTime: string;
      departure: string;
      arrivalTime: string;
      arrival: string;
      stops: number;
      realtime: {
        estimatedDepartureTime: string | null;
        departureDelayMinutes: number | null;
        estimatedArrivalTime: string | null;
        arrivalDelayMinutes: number | null;
      } | null;
      estimateSource?: "position";
      /** Timetable only, and a notice or the buses on the road make it doubtful. */
      uncertain?: true;
    };

export interface Itinerary {
  leaveTime: string;
  leave: string;
  arriveTime: string;
  arrive: string;
  durationMinutes: number;
  /** Buses taken; 0 when walking all the way. */
  buses: number;
  transfers: number;
  walkM: number;
  legs: Leg[];
}

/** What every answer says about what it rests on. */
export interface Basis {
  date: string;
  after: string;
  timetable: TimetableRef;
  /** applied: the search used live times of the buses on the road (liveTrips of them). */
  realtime: { applied: boolean; liveTrips: number; partial?: true };
  /** Set when the day before is not available, so buses still running after midnight may be missing. */
  warning?: string;
  notices?: NoticeRef[];
  assumptions: PlannerOptions;
}

export interface TripPlan extends Basis {
  from: PlaceRef;
  to: PlaceRef;
  otherPlaces?: { from?: ResolvedPlace[]; to?: ResolvedPlace[] };
  itineraries: Itinerary[];
  /** Buses that leave before itineraries[backupFor] and arrive later, each with its best way on. */
  backups: (Itinerary & { backupFor: number })[];
  note?: string;
}

export interface DestinationResult {
  /** The destination as given. */
  to: string;
  /** Where it was resolved to; absent when it could not be. */
  destination?: PlaceRef;
  otherPlaces?: ResolvedPlace[];
  itineraries: Itinerary[];
  note?: string;
  /** This destination failed; the others are unaffected. */
  error?: { code: string; message: string; details?: unknown };
}

export interface TripPlans extends Basis {
  provider: string;
  from: PlaceRef;
  otherPlaces?: ResolvedPlace[];
  /** One per destination, in input order. */
  results: DestinationResult[];
}

export interface PlanRequest {
  from: string;
  to: string;
  date: string;
  after?: string;
  maxTransfers?: number;
  maxWalkM?: number;
  limit?: number;
}

export interface PlanManyRequest extends Omit<PlanRequest, "to"> {
  to: string[];
}

interface End {
  ref: PlaceRef;
  stops: Endpoint;
  others: ResolvedPlace[];
}

interface Context {
  o: PlannerOptions;
  net: Network;
  t0: number;
  date: string;
  current: Timetable;
  matches: boolean | null;
  basis: Omit<Basis, "notices">;
}

export class PlannerService {
  private readonly networks = new Map<string, { feeds: (Timetable | undefined)[]; net: Network }>();

  constructor(
    private readonly feeds: FeedStore,
    private readonly now: () => number,
    private readonly places: PlaceResolver,
    private readonly live: LiveData,
  ) {}

  async plan(req: PlanRequest): Promise<TripPlan> {
    const c = await this.context(req, PLANNER_DEFAULTS.limit);
    const [from, to] = await Promise.all([this.end(req.from, c), this.end(req.to, c)]);
    if (sameStop(from, to)) throw badRequest("SAME_ORIGIN_AND_DESTINATION", "Origin and destination are the same stop.");
    const unreachable = noStops(from, c.o) ?? noStops(to, c.o);
    if (unreachable && !walkOption(from.ref, to.ref, c)) throw unreachable;
    const [options] = this.search(c, from, [to]);
    const shown = this.rank(c, from, to, options!);
    const itineraries = shown.map((x) => x.it);
    const mains = shown.flatMap((x, index) => (x.option ? [{ option: x.option, index }] : []));
    const rule = closer(c.o, from, [to]);
    const backups = findBackups(c.net, from.stops, to.stops, mains, c.t0, c.o.maxTransfers + 1, c.o.limit, c.o, (start) => (j) =>
      walkLess(c.net, j, rule.origin ? from.stops : null, rule.dests[0] ? to.stops : null, start, rule),
    ).map(({ option, backupFor }) => ({ ...format(c, option, from.ref, to.ref), backupFor }));
    const otherPlaces =
      from.others.length || to.others.length
        ? { ...(from.others.length ? { from: from.others } : {}), ...(to.others.length ? { to: to.others } : {}) }
        : undefined;
    return {
      from: from.ref,
      to: to.ref,
      ...(otherPlaces ? { otherPlaces } : {}),
      ...header(c, [...itineraries, ...backups]),
      itineraries,
      backups,
      ...(itineraries.length === 0 ? { note: noJourneyNote(c.o) } : {}),
    };
  }

  /**
   * One origin to several destinations, in input order. The origin is resolved once and the searches are shared; a
   * destination that cannot be resolved gets its own error. Each result's itineraries are those `plan` finds for it.
   */
  async planMany(req: PlanManyRequest): Promise<TripPlans> {
    if (req.to.length === 0 || req.to.length > MAX_DESTINATIONS) {
      throw badRequest("INVALID_DESTINATIONS", `Pass between 1 and ${MAX_DESTINATIONS} destinations.`);
    }
    const c = await this.context(req, MANY_DEFAULT_LIMIT);
    const [from, settled] = await Promise.all([
      this.end(req.from, c),
      Promise.all(req.to.map((input) => this.end(input, c).then((end) => ({ end }), (error: unknown) => ({ error })))),
    ]);
    const fromError = noStops(from, c.o);

    const results: DestinationResult[] = new Array(req.to.length);
    const routed: { i: number; end: End }[] = [];
    settled.forEach((r, i) => {
      const input = req.to[i]!;
      if ("error" in r) return void (results[i] = { to: input, itineraries: [], error: errorOf(r.error) });
      const failed = sameStop(from, r.end)
        ? badRequest("SAME_ORIGIN_AND_DESTINATION", "Origin and destination are the same stop.")
        : !walkOption(from.ref, r.end.ref, c)
          ? (fromError ?? noStops(r.end, c.o))
          : undefined;
      if (failed) return void (results[i] = { to: input, destination: r.end.ref, itineraries: [], error: errorOf(failed) });
      routed.push({ i, end: r.end });
    });

    const found = this.search(c, from, routed.map((r) => r.end));
    routed.forEach(({ i, end }, k) => {
      const itineraries = this.rank(c, from, end, found[k]!).map((x) => x.it);
      results[i] = {
        to: req.to[i]!,
        destination: end.ref,
        ...(end.others.length ? { otherPlaces: end.others } : {}),
        itineraries,
        ...(itineraries.length === 0 ? { note: noJourneyNote(c.o) } : {}),
      };
    });
    return {
      provider: PROVIDER,
      from: from.ref,
      ...(from.others.length ? { otherPlaces: from.others } : {}),
      ...header(c, results.flatMap((r) => r.itineraries)),
      results,
    };
  }

  /** What every search of one request shares: options, network (with live times when they matter) and the start time. */
  private async context(req: Omit<PlanRequest, "from" | "to">, defaultLimit: number): Promise<Context> {
    const o: PlannerOptions = {
      ...PLANNER_DEFAULTS,
      maxTransfers: req.maxTransfers ?? PLANNER_DEFAULTS.maxTransfers,
      maxWalkM: req.maxWalkM ?? PLANNER_DEFAULTS.maxWalkM,
      limit: req.limit ?? defaultLimit,
    };
    const now = this.now();
    const nowS = Math.floor(now / 1000);
    const days = await serviceDays(this.feeds, req.date);
    // The next morning is a bonus, so it never makes a request wait: if nothing loaded covers it, look for it in the
    // background for later requests (on the feed's last day that may hang on a source for as long as its timeout).
    const tomorrow = addDays(req.date, 1);
    const next = this.feeds.peek(tomorrow);
    if (!next) void this.feeds.forDate(tomorrow).catch(() => {});

    let net = this.network({ previous: days.previous, current: days.current, next });
    let t0 = req.after ? lisbonToEpoch(req.date, req.after) / 1000 : req.date === lisbonNow(now).date ? nowS : lisbonToEpoch(req.date, "00:00") / 1000;
    let matches: boolean | null = null;
    const realtime: Basis["realtime"] = { applied: false, liveTrips: 0 };
    // Buses on the road are where their estimates say. Nobody can leave in the past, so the search then starts no earlier than now.
    if (t0 >= nowS - LIVE_GRACE_S && t0 <= nowS + LIVE_AHEAD_S) {
      const snap = await liveAt(this.live, now);
      matches = snap.matchesTimetable;
      if (snap.status.available) {
        const overlay = withLive(net, snap, nowS);
        net = overlay.net;
        realtime.applied = true;
        realtime.liveTrips = overlay.liveTrips;
        if (snap.status.partial) realtime.partial = true;
        t0 = Math.max(t0, nowS);
      }
    }
    return {
      o,
      net,
      t0,
      date: req.date,
      current: days.current.timetable,
      matches,
      basis: {
        date: req.date,
        after: epochToLisbonIso(t0 * 1000),
        timetable: timetableRef(days.current.feed, matches),
        realtime,
        ...(days.previous ? {} : { warning: "No timetable for the day before is available: buses still running after midnight may be missing." }),
        assumptions: o,
      },
    };
  }

  private network(f: NetworkFeeds): Network {
    const feeds = [f.previous?.timetable, f.current.timetable, f.next?.timetable];
    const date = f.current.date;
    const hit = this.networks.get(date);
    if (hit && hit.feeds.every((t, i) => t === feeds[i])) return hit.net;
    // A network built from a replaced feed would keep that feed in memory.
    const loaded = new Set(this.feeds.loaded().map((l) => l.timetable));
    for (const [key, entry] of this.networks) if (entry.feeds.some((t) => t && !loaded.has(t))) this.networks.delete(key);
    const net = buildNetwork(f, PLANNER_DEFAULTS);
    this.networks.delete(date);
    this.networks.set(date, { feeds, net });
    while (this.networks.size > MAX_NETWORKS) this.networks.delete(this.networks.keys().next().value!);
    return net;
  }

  /** A stop id or name, "lat,lon" or a place, with the stops one can walk to from it. */
  private async end(input: string, c: Context): Promise<End> {
    const text = input.trim();
    // An id is that pole, a name every pole bearing it there, looked up in the query date's own feed.
    const exact = c.current.stop(text);
    const named = exact ? [exact] : looksLikeCoordinates(text) ? [] : stopsNamed(text, c.current.stops);
    if (named.length) return this.stopEnd(named, c);
    const byPoint = looksLikeCoordinates(text);
    if (byPoint && !parseLatLon(text)) throw badRequest("INVALID_REQUEST", "Those coordinates are out of range.");
    if (STOP_CODE.test(text)) throw notFound("STOP_NOT_FOUND", "No stop has this id. Search names with /stops?query= (find_stops).", { id: text });
    const located = await this.places.locate(text);
    if (!located) throw notFound("PLACE_NOT_FOUND", 'No such place was found around the network. Try another name or pass "lat,lon".');
    const { name, area, latitude, longitude, partialMatch, stopId, stopIds } = located.place;
    // A stop with a context only geocoder answers can confirm ("Bolhão, Porto") is still that stop.
    const confirmed = (stopIds ?? (stopId ? [stopId] : [])).flatMap((id) => c.current.stop(id) ?? []);
    if (confirmed.length) return this.stopEnd(confirmed, c);
    const ref: PlaceRef = {
      type: "place",
      name,
      ...(area ? { area } : {}),
      latitude,
      longitude,
      source: byPoint ? "coordinates" : "geocoder",
      ...(partialMatch ? { partialMatch } : {}),
    };
    return this.placeEnd(ref, located.otherPlaces, c);
  }

  private stopEnd(poles: Stop[], { net }: Context): End {
    const own = poles.map((s) => net.stopIndex.get(s.id)!);
    const stops: Endpoint = new Map(own.map((i) => [i, [0, 0]]));
    for (const i of own) {
      for (const w of net.footpaths[i]!) if (w.seconds < (stops.get(w.to)?.[0] ?? Infinity)) stops.set(w.to, [w.seconds, w.metres]);
    }
    const [first] = poles as [Stop, ...Stop[]];
    const mean = (of: (s: Stop) => number) => poles.reduce((sum, s) => sum + of(s), 0) / poles.length;
    const ids = poles.length === 1 ? { stopId: first.id } : { stopIds: poles.map((s) => s.id) };
    return { ref: { type: "stop", ...ids, name: first.name, latitude: mean((s) => s.lat), longitude: mean((s) => s.lon) }, stops, others: [] };
  }

  private placeEnd(ref: PlaceRef, others: ResolvedPlace[], { net, o }: Context): End {
    const stops: Endpoint = new Map();
    net.stops.forEach((s, i) => {
      const d = haversineMeters(ref.latitude, ref.longitude, s.lat, s.lon);
      if (d <= o.maxWalkM && net.stopRoutes[i]!.length) stops.set(i, [walkSeconds(d, o), walkMetres(d, o)]);
    });
    return { ref, stops, others };
  }

  /** Each destination's options, from shared searches. */
  private search(c: Context, from: End, dests: End[]): Option[][] {
    const window = { from: c.t0, until: c.t0 + HORIZON_S, maxRides: c.o.maxTransfers + 1, limit: c.o.limit };
    return search(c.net, from.stops, dests.map((d) => d.stops), window, c.o, closer(c.o, from, dests));
  }

  /** The itineraries shown: the options, and walking all the way when that is possible. */
  private rank(c: Context, from: End, to: End, options: Option[]) {
    const walk = walkOption(from.ref, to.ref, c);
    // A ride that takes as long as walking is pointless: leave at the same time on foot and be there sooner.
    const all: { at: number; arrive: number; it: Itinerary; option?: Option }[] = options
      .filter((x) => !walk || x.arrive - x.leave < walk.seconds)
      .map((x) => ({ at: x.leave, arrive: x.arrive, it: format(c, x, from.ref, to.ref), option: x }));
    if (walk) all.push({ at: c.t0, arrive: c.t0 + walk.seconds, it: walk.it });
    return all.sort((a, b) => a.at - b.at || a.arrive - b.arrive || a.it.buses - b.it.buses).slice(0, c.o.limit);
  }
}

const closer = (o: PlannerOptions, from: End, dests: End[]): CloserRule & { origin: boolean; dests: boolean[] } => ({
  toleranceSeconds: o.closerStopToleranceSeconds,
  minSavedM: o.closerStopMinSavedM,
  origin: from.ref.type === "place",
  dests: dests.map((d) => d.ref.type === "place"),
});

/** The notices of the service dates the answer is about: the query's, in the small hours the evening before, and those ridden. */
function header(c: Context, itineraries: Itinerary[]) {
  const ridden = itineraries.flatMap((it) => it.legs.flatMap((l) => (l.mode === "bus" ? [l.serviceDate] : [])));
  const evening = c.t0 * 1000 < lisbonToEpoch(c.date, "04:00") ? [addDays(c.date, -1)] : [];
  return { ...c.basis, ...noticeField([c.date, ...evening, ...ridden]) };
}

const noJourneyNote = (o: PlannerOptions) =>
  `No journey with at most ${o.maxTransfers} change(s) leaves within ${HORIZON_S / 3600} h. Try another time or date, more changes (maxTransfers), or a longer walk (maxWalk).`;

/** Both ends are stops and one's poles are all among the other's. */
function sameStop(a: End, b: End): boolean {
  if (a.ref.type !== "stop" || b.ref.type !== "stop") return false;
  const [x, y] = [a, b].map((e) => e.ref.stopIds ?? [e.ref.stopId!]) as [string[], string[]];
  return x.every((id) => y.includes(id)) || y.every((id) => x.includes(id));
}

function noStops(end: End, o: PlannerOptions): AppError | undefined {
  if (end.stops.size) return undefined;
  return notFound("NO_STOPS_NEARBY", `No STCP stop with service on this day is within ${o.maxWalkM} m.`, { place: end.ref });
}

/** Walking all the way, when the two ends are within maxWalkM (straight line). */
function walkOption(from: PlaceRef, to: PlaceRef, { o, t0 }: Context): { seconds: number; it: Itinerary } | null {
  const d = haversineMeters(from.latitude, from.longitude, to.latitude, to.longitude);
  if (d > o.maxWalkM) return null;
  const seconds = walkSeconds(d, o);
  return {
    seconds,
    it: {
      ...times(t0, t0 + seconds),
      durationMinutes: Math.ceil(seconds / 60),
      buses: 0,
      transfers: 0,
      walkM: walkMetres(d, o),
      legs: [{ mode: "walk", from, to, distanceM: walkMetres(d, o), minutes: Math.ceil(seconds / 60) }],
    },
  };
}

const times = (leave: number, arrive: number) => ({
  leaveTime: epochToLisbonTime(leave * 1000),
  leave: epochToLisbonIso(leave * 1000),
  arriveTime: epochToLisbonTime(arrive * 1000),
  arrive: epochToLisbonIso(arrive * 1000),
});

function format(c: Context, x: Option, from: PlaceRef, to: PlaceRef): Itinerary {
  const { net } = c;
  const j = x.journey;
  const ref = (i: number): StopRef => ({ stopId: net.stops[i]!.id, name: net.stops[i]!.name });
  const legs: Leg[] = [];
  const walk = (a: PlaceRef | StopRef, b: PlaceRef | StopRef, metres: number, seconds: number) =>
    legs.push({ mode: "walk", from: a, to: b, distanceM: metres, minutes: Math.ceil(seconds / 60) });
  let previous: number | null = null;
  for (const [i, r] of j.rides.entries()) {
    const route = net.routes[r.route]!;
    const trip = route.trips[r.trip]!;
    const board = route.stops[r.boardPos]!;
    const alight = route.stops[r.alightPos]!;
    if (i === 0 && j.accessM > 0) walk(from, ref(board), j.accessM, j.accessS);
    if (previous !== null && previous !== board) {
      const w = net.footpaths[previous]!.find((f) => f.to === board)!;
      walk(ref(previous), ref(board), w.metres, w.seconds);
    }
    const planned = trip.live?.planned ?? trip;
    const dep = depAt(planned, r.boardPos) * 1000;
    const arr = arrAt(planned, r.alightPos) * 1000;
    const from_ = trip.live?.from ?? Infinity;
    const estDep = r.boardPos >= from_ ? depAt(trip, r.boardPos) * 1000 : null;
    const estArr = r.alightPos >= from_ ? arrAt(trip, r.alightPos) * 1000 : null;
    const live = estDep !== null || estArr !== null;
    const clock = (ms: number | null) => (ms === null ? null : epochToLisbonTime(ms));
    const delay = (est: number | null, sched: number) => (est === null ? null : Math.round((est - sched) / 60_000));
    legs.push({
      mode: "bus",
      line: trip.line,
      lineName: lineNameOf(c.current, trip.line),
      headsign: trip.headsign,
      tripId: trip.id,
      serviceDate: trip.serviceDate,
      from: ref(board),
      to: ref(alight),
      departureTime: epochToLisbonTime(dep),
      departure: epochToLisbonIso(dep),
      arrivalTime: epochToLisbonTime(arr),
      arrival: epochToLisbonIso(arr),
      stops: r.alightPos - r.boardPos,
      realtime: live
        ? {
            estimatedDepartureTime: clock(estDep),
            departureDelayMinutes: delay(estDep, dep),
            estimatedArrivalTime: clock(estArr),
            arrivalDelayMinutes: delay(estArr, arr),
          }
        : null,
      ...(live ? { estimateSource: "position" as const } : {}),
      ...(!live && (c.matches === false || r.alightPos >= trip.uncertainFrom) ? { uncertain: true as const } : {}),
    });
    previous = alight;
  }
  if (j.egressM > 0) walk(ref(previous!), to, j.egressM, j.egressS);
  return {
    ...times(x.leave, x.arrive),
    durationMinutes: Math.round((x.arrive - x.leave) / 60),
    buses: x.rides,
    transfers: x.rides - 1,
    walkM: x.walkM,
    legs,
  };
}

/** One destination's error, in the API's shape. Anything unexpected fails the request. */
function errorOf(e: unknown): { code: string; message: string; details?: unknown } {
  if (e instanceof AppError) return { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) };
  if (e instanceof UpstreamError) return { code: "UPSTREAM_ERROR", message: e.message };
  if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
    return { code: "UPSTREAM_TIMEOUT", message: "A data source did not answer in time." };
  }
  throw e;
}
