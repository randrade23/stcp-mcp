import { AppError, badRequest, notFound, UpstreamError } from "../../lib/errors.js";
import { haversineMeters } from "../../lib/geo.js";
import { addDays, DAY_START, epochToLisbonIso, epochToLisbonTime, lisbonNow, lisbonToEpoch } from "../../lib/time.js";
import { type FeedMeta, type FeedStore, serviceDays, type Stop, type Timetable } from "../feed/index.js";
import { looksLikeCoordinates, parseLatLon, type PlaceResolver, type ResolvedPlace, stopNamed } from "../places.js";
import { noticeField, type NoticeRef, noticesFor } from "../notices.js";
import { feedRef, TIMETABLE_ONLY } from "../schedule.js";
import { buildNetwork, type Network, type NetworkFeeds, walkMetres, walkSeconds, type WalkModel } from "./network.js";
import type { Endpoint, SearchOptions } from "./raptor.js";
import { type Option, search } from "./search.js";

/** Journey planning on the metro, by the timetable only. */

export interface PlannerOptions extends WalkModel, SearchOptions {
  /** Walk to the first / from the last stop, up to this far (straight line). */
  maxWalkM: number;
  maxTransfers: number;
  limit: number;
  /** At a place or "lat,lon" end, the most a shorter walk on the same train may cost in time (see `walkLess`). */
  closerStopToleranceSeconds: number;
  /** The least a walk must shorten by for that. */
  closerStopMinSavedM: number;
}

export const PLANNER_DEFAULTS: PlannerOptions = {
  walkSpeedMps: 1.2,
  detourFactor: 1.3,
  minChangeSeconds: 120,
  maxChangeWaitSeconds: 60 * 60,
  transferRadiusM: 400,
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
const PROVIDER = "metro";
/** Options leave within this long after `after`; later than that, the answer says there is no metro until then. */
export const HORIZON_S = 2 * 3600;
/** For another date with no `after`: from DAY_START, far enough to reach the first trains. */
export const DAY_START_HORIZON_S = 4 * 3600;
/** How far ahead the first journey is looked for when none leaves within the horizon. */
const NEXT_SEARCH_S = 26 * 3600;
/** Networks kept, one per query date. */
const MAX_NETWORKS = 4;

export interface PlaceRef {
  type: "stop" | "place";
  id?: string;
  stopId?: string;
  name: string;
  area?: string;
  latitude: number;
  longitude: number;
  source?: "coordinates" | "geocoder";
  partialMatch?: true;
}

export interface StopRef {
  id: string;
  /** Same as id: the name unir-mcp's walk legs use. */
  stopId: string;
  name: string;
}

export type Leg =
  | { mode: "walk"; from: PlaceRef | StopRef; to: PlaceRef | StopRef; distanceM: number; minutes: number }
  | {
      mode: "metro";
      line: string;
      headsign: string;
      tripId: string;
      serviceDate: string;
      from: StopRef;
      to: StopRef;
      departureTime: string;
      departure: string;
      arrivalTime: string;
      arrival: string;
      stops: number;
      realtime: false;
      /** A service notice makes it doubtful that this train runs as far as `to`. */
      uncertain?: true;
    };

export interface Itinerary {
  leaveTime: string;
  leave: string;
  arriveTime: string;
  arrive: string;
  durationMinutes: number;
  /** Trains taken; 0 when walking all the way. */
  rides: number;
  transfers: number;
  walkM: number;
  legs: Leg[];
}

/** What every answer says about where it comes from. */
export interface Origin {
  realtime: false;
  source: "timetable";
  feed: Pick<FeedMeta, "source" | "validFrom" | "validUntil">;
  /** Set when the day before is not available, so trains still running after midnight may be missing. */
  warning?: string;
  /** The operator's announcements about the dates the answer rests on. */
  notices?: NoticeRef[];
}

export interface Outcome {
  itineraries: Itinerary[];
  /** When no train leaves within the horizon: the first journey after it, if the timetable has one. */
  nextJourney?: Itinerary;
  note?: string;
}

export interface TripPlan extends Outcome, Origin {
  provider: string;
  from: PlaceRef;
  to: PlaceRef;
  otherPlaces?: { from?: ResolvedPlace[]; to?: ResolvedPlace[] };
  date: string;
  after: string;
  assumptions: PlannerOptions;
}

export interface DestinationResult extends Outcome {
  /** The destination as given. */
  to: string;
  /** Where it was resolved to; absent when it could not be. */
  destination?: PlaceRef;
  otherPlaces?: ResolvedPlace[];
  /** This destination failed; the others are unaffected. */
  error?: { code: string; message: string; details?: unknown };
}

export interface TripPlans extends Origin {
  provider: string;
  from: PlaceRef;
  otherPlaces?: ResolvedPlace[];
  date: string;
  after: string;
  assumptions: PlannerOptions;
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
  horizon: number;
  date: string;
  nextCovered: boolean;
  origin: Origin;
  current: Timetable;
}

export class PlannerService {
  private readonly networks = new Map<string, { feeds: (Timetable | undefined)[]; net: Network }>();

  constructor(
    private readonly feeds: FeedStore,
    private readonly now: () => number,
    private readonly places: PlaceResolver,
  ) {}

  async plan(req: PlanRequest): Promise<TripPlan> {
    const c = await this.context(req, PLANNER_DEFAULTS.limit);
    const [from, to] = await Promise.all([this.end(req.from, c), this.end(req.to, c)]);
    if (sameStop(from, to)) throw badRequest("SAME_STOP", "Origin and destination are the same stop.");
    const unreachable = noStops(from, c.o) ?? noStops(to, c.o);
    const walk = walkOption(from.ref, to.ref, c);
    if (unreachable && !walk) throw unreachable;
    const [outcome] = this.route(c, from, [to]);
    const otherPlaces =
      from.others.length || to.others.length
        ? { ...(from.others.length ? { from: from.others } : {}), ...(to.others.length ? { to: to.others } : {}) }
        : undefined;
    return {
      provider: PROVIDER,
      from: from.ref,
      to: to.ref,
      ...(otherPlaces ? { otherPlaces } : {}),
      ...header(c, [outcome!]),
      ...outcome!,
    };
  }

  /**
   * One origin to several destinations, in input order. The origin is resolved once and the searches are shared; a
   * destination that cannot be resolved gets its own error. Each result is what `plan` answers for it alone.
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
        ? badRequest("SAME_STOP", "Origin and destination are the same stop.")
        : !walkOption(from.ref, r.end.ref, c)
          ? (fromError ?? noStops(r.end, c.o))
          : undefined;
      if (failed) return void (results[i] = { to: input, destination: r.end.ref, itineraries: [], error: errorOf(failed) });
      routed.push({ i, end: r.end });
    });

    const outcomes = this.route(c, from, routed.map((r) => r.end));
    routed.forEach(({ i, end }, k) => {
      results[i] = { to: req.to[i]!, destination: end.ref, ...(end.others.length ? { otherPlaces: end.others } : {}), ...outcomes[k]! };
    });
    return { provider: PROVIDER, from: from.ref, ...(from.others.length ? { otherPlaces: from.others } : {}), ...header(c, results), results };
  }

  private async context(req: Omit<PlanRequest, "from" | "to">, defaultLimit: number): Promise<Context> {
    const o: PlannerOptions = {
      ...PLANNER_DEFAULTS,
      maxTransfers: req.maxTransfers ?? PLANNER_DEFAULTS.maxTransfers,
      maxWalkM: req.maxWalkM ?? PLANNER_DEFAULTS.maxWalkM,
      limit: req.limit ?? defaultLimit,
    };
    const now = this.now();
    const days = await serviceDays(this.feeds, req.date);
    // The next morning is a bonus, so it never makes a request wait: if nothing loaded covers it, look for it in the
    // background for later requests (on 31 December that may hang on a source for as long as its timeout).
    const tomorrow = addDays(req.date, 1);
    const next = this.feeds.peek(tomorrow);
    if (!next) void this.feeds.forDate(tomorrow).catch(() => {});
    const after = req.after ?? (req.date === lisbonNow(now).date ? undefined : DAY_START);
    return {
      o,
      net: this.network({ previous: days.previous, current: days.current, next }),
      t0: after ? lisbonToEpoch(req.date, after) / 1000 : Math.floor(now / 1000),
      horizon: after && !req.after ? DAY_START_HORIZON_S : HORIZON_S,
      date: req.date,
      nextCovered: next !== null,
      current: days.current.timetable,
      origin: {
        ...TIMETABLE_ONLY,
        feed: feedRef(days.current.feed),
        ...(days.previous ? {} : { warning: "No timetable for the day before is available: trains still running after midnight may be missing." }),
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
    const { net } = c;
    // A stop's name is that stop, looked up in the query date's own feed.
    const stop = c.current.stop(text) ?? (looksLikeCoordinates(text) ? null : stopNamed(text, c.current.stops));
    if (stop) return this.stopEnd(stop, c);
    const byPoint = looksLikeCoordinates(text);
    if (byPoint && !parseLatLon(text)) throw badRequest("INVALID_REQUEST", "Those coordinates are out of range.");
    if (/^\d+$/.test(text)) throw notFound("STOP_NOT_FOUND", "No stop has this id.", { id: text });
    const located = await this.places.locate(text);
    if (!located) throw notFound("PLACE_NOT_FOUND", 'No such place was found around the metro. Try another name or pass "lat,lon".');
    const { name, area, latitude, longitude, partialMatch, stopId } = located.place;
    // A stop with a context only geocoder answers can confirm ("Santo Ovídio, Gaia") is still that stop.
    const confirmed = stopId ? c.current.stop(stopId) : undefined;
    if (confirmed) return this.stopEnd(confirmed, c);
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

  private stopEnd({ id, name, lat, lon }: Stop, { net }: Context): End {
    const i = net.stopIndex.get(id)!;
    const stops: Endpoint = new Map([[i, [0, 0]]]);
    for (const w of net.footpaths[i]!) stops.set(w.to, [w.seconds, w.metres]);
    return { ref: { type: "stop", id, stopId: id, name, latitude: lat, longitude: lon }, stops, others: [] };
  }

  private placeEnd(ref: PlaceRef, others: ResolvedPlace[], { net, o }: Context): End {
    const stops: Endpoint = new Map();
    net.stops.forEach((s, i) => {
      const d = haversineMeters(ref.latitude, ref.longitude, s.lat, s.lon);
      if (d <= o.maxWalkM && net.stopRoutes[i]!.length) stops.set(i, [walkSeconds(d, o), walkMetres(d, o)]);
    });
    return { ref, stops, others };
  }

  /** Every destination's answer, from shared searches. */
  private route(c: Context, from: End, dests: End[]): Outcome[] {
    const { o, net, t0 } = c;
    const window = { from: t0, until: t0 + c.horizon, maxRides: o.maxTransfers + 1, limit: o.limit };
    const isPlace = (end: End) => end.ref.type === "place";
    const closer = (ends: End[]) => ({
      toleranceSeconds: o.closerStopToleranceSeconds,
      minSavedM: o.closerStopMinSavedM,
      origin: isPlace(from),
      dests: ends.map(isPlace),
    });
    const found = search(net, from.stops, dests.map((d) => d.stops), window, o, closer(dests));
    const walks = dests.map((d) => walkOption(from.ref, d.ref, c));
    /** A ride that takes as long as walking is pointless: leave at the same time on foot and be there sooner. */
    const useful = (k: number) => (x: Option) => !walks[k] || x.arrive - x.leave < walks[k]!.seconds;

    // Destinations no train reaches in time: when is the first one after that?
    const served = (k: number) => from.stops.size > 0 && dests[k]!.stops.size > 0;
    const late = dests.map((_, k) => k).filter((k) => served(k) && !found[k]!.length);
    const nextFound = late.length
      ? search(
          net,
          from.stops,
          late.map((k) => dests[k]!.stops),
          { ...window, from: window.until + 1, until: t0 + NEXT_SEARCH_S, limit: 1 },
          o,
          closer(late.map((k) => dests[k]!)),
        )
      : [];

    return dests.map((to, k) => {
      const rides = found[k]!.filter(useful(k)).map((x) => ({ leave: x.leave, it: format(net, x, from.ref, to.ref) }));
      const walk = walks[k];
      const all = walk ? [{ leave: t0, it: walk.it }, ...rides] : rides;
      const outcome: Outcome = { itineraries: all.sort((a, b) => a.leave - b.leave || a.it.arrive.localeCompare(b.it.arrive)).slice(0, o.limit).map((x) => x.it) };
      if (rides.length) return outcome;
      // An answer with no train says so with the day's notices, which may be why.
      const why = noticesFor(dates(c)).map((n) => ` ${n.text}`).join("");
      // No train in the answer, but not for lack of trains at this hour: walking is all there is to say.
      if (!served(k) || found[k]!.length) return { ...outcome, note: `Walking all the way is the best option: no metro journey helps.${why}` };
      const first = nextFound[late.indexOf(k)]?.filter(useful(k))[0];
      // Close ends that no train ever helps between: walking is the answer, with nothing to add.
      if (walk && !first) return outcome;
      if (first) outcome.nextJourney = format(net, first, from.ref, to.ref);
      outcome.note = note(c, walk !== null, first) + why;
      return outcome;
    });
  }
}

/** The service dates a question is about: its own, and in the small hours the evening before. */
const dates = (c: Context) => (c.t0 * 1000 < lisbonToEpoch(c.date, DAY_START) ? [addDays(c.date, -1), c.date] : [c.date]);

function header(c: Context, outcomes: Outcome[]) {
  const ridden = outcomes
    .flatMap((o) => [...o.itineraries, ...(o.nextJourney ? [o.nextJourney] : [])])
    .flatMap((it) => it.legs.flatMap((l) => (l.mode === "metro" ? [l.serviceDate] : [])));
  return {
    date: c.date,
    after: epochToLisbonIso(c.t0 * 1000),
    ...c.origin,
    ...noticeField([...dates(c), ...ridden]),
    assumptions: c.o,
  };
}

function note(c: Context, walkable: boolean, first: Option | undefined): string {
  const none = `No metro journey with at most ${c.o.maxTransfers} change(s) leaves within ${c.horizon / 3600} h of ${epochToLisbonTime(c.t0 * 1000)}`;
  const walk = walkable ? " Walking all the way is possible." : "";
  if (first) {
    const at = epochToLisbonIso(first.leave * 1000);
    return `${none}: there is no train at this time. The first journey after that leaves on ${at.slice(0, 10)} at ${at.slice(11, 16)} (nextJourney).${walk}`;
  }
  const unsearched = c.nextCovered ? "" : ` No timetable for ${addDays(c.date, 1)} is available, so the next morning could not be searched.`;
  return `${none}.${unsearched} If it is not late at night, try more changes (maxTransfers) or a longer walk (maxWalk).${walk}`;
}

const sameStop = (a: End, b: End) => a.ref.type === "stop" && a.ref.id === b.ref.id;

function noStops(end: End, o: PlannerOptions): AppError | undefined {
  if (end.stops.size) return undefined;
  return notFound("NO_STOPS_NEARBY", `No stop with trains on this day is within ${o.maxWalkM} m.`, { place: end.ref });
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
      rides: 0,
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

function format(net: Network, x: Option, from: PlaceRef, to: PlaceRef): Itinerary {
  const j = x.journey;
  const ref = (i: number): StopRef => ({ id: net.stops[i]!.id, stopId: net.stops[i]!.id, name: net.stops[i]!.name });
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
    const dep = trip.dep[r.boardPos]! * 1000;
    const arr = trip.arr[r.alightPos]! * 1000;
    legs.push({
      mode: "metro",
      line: trip.line,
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
      realtime: false,
      ...(r.alightPos >= trip.uncertainFrom ? { uncertain: true as const } : {}),
    });
    previous = alight;
  }
  if (j.egressM > 0) walk(ref(previous!), to, j.egressM, j.egressS);
  return {
    ...times(x.leave, x.arrive),
    durationMinutes: Math.round((x.arrive - x.leave) / 60),
    rides: x.rides,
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
