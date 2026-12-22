import { badRequest, notFound } from "../lib/errors.js";
import { haversineMeters } from "../lib/geo.js";
import { cmp, normalize, scoreText } from "../lib/text.js";
import type { FeedStore, Stop, Timetable } from "./feed/index.js";
import { looksLikeCoordinates, nameParts, parseLatLon, type PlaceResolver, type ResolvedPlace } from "./places.js";
import { feedRef, requireStop, TIMETABLE_ONLY } from "./schedule.js";

export { nameParts };

export const DEFAULT_RADIUS_M = 1000;
export const DEFAULT_LIMIT = 10;

export interface StopView {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  zone: string | null;
  lines: string[];
  /** The (line, headsign) pairs departing from here: none for a trip that ends here. */
  directions: { line: string; headsign: string }[];
  /** Straight line from `place`. */
  distanceM?: number;
}

export interface StopSearch {
  query?: string;
  near?: string;
  radiusM?: number;
  limit?: number;
}

export function stopView(t: Timetable, s: Stop): StopView {
  const lines = new Set<string>();
  const directions = new Map<string, { line: string; headsign: string }>();
  for (const { trip, index } of t.callsAt(s.id)) {
    lines.add(trip.lineId);
    if (index < trip.stopIds.length - 1) directions.set(`${trip.lineId}\n${trip.headsign}`, { line: trip.lineId, headsign: trip.headsign });
  }
  return {
    id: s.id,
    name: s.name,
    latitude: s.lat,
    longitude: s.lon,
    zone: s.zone,
    lines: [...lines].sort(cmp),
    directions: [...directions.values()].sort((a, b) => cmp(a.line, b.line) || cmp(a.headsign, b.headsign)),
  };
}

/**
 * How well a stop matches an already-normalized query (0 = not at all): id 200, then exact name, prefix, all
 * words, partial (see `scoreText`). A match on one half of a double name counts just under one on the whole name.
 */
export function scoreStop(s: Pick<Stop, "id" | "name">, q: string): number {
  if (q === normalize(s.id)) return 200;
  const parts = nameParts(s.name);
  const best = Math.max(scoreText(s.name, q), ...(parts.length > 1 ? parts.map((p) => scoreText(p, q) - 1) : []));
  if (best > 0) return best;
  // "norte shopping" for "NorteShopping".
  const squeezed = q.replaceAll(" ", "");
  return squeezed.length >= 4 && normalize(s.name).replaceAll(" ", "").includes(squeezed) ? 40 : 0;
}

export class StopService {
  constructor(
    private readonly feeds: FeedStore,
    private readonly places: PlaceResolver,
  ) {}

  async search(p: StopSearch) {
    const query = p.query?.trim() || undefined;
    const near = p.near?.trim() || undefined;
    if (!query && !near) throw badRequest("INVALID_REQUEST", 'Pass a query (stop name or id), near ("lat,lon" or a place), or both.');
    if (near && looksLikeCoordinates(near) && !parseLatLon(near)) throw badRequest("INVALID_REQUEST", "Those coordinates are out of range.");
    const { timetable: t, feed } = await this.feeds.current();

    let place: ResolvedPlace | undefined;
    let otherPlaces: ResolvedPlace[] | undefined;
    if (near) {
      const found = await this.places.locate(near);
      if (!found) throw notFound("PLACE_NOT_FOUND", 'No such place was found around the metro. Try another name or pass "lat,lon".');
      place = found.place;
      otherPlaces = found.otherPlaces.length ? found.otherPlaces : undefined;
    }

    const q = query === undefined ? undefined : normalize(query);
    const radiusM = p.radiusM ?? DEFAULT_RADIUS_M;
    const limit = p.limit ?? DEFAULT_LIMIT;
    const hits = t.stops
      .map((s) => ({
        s,
        score: q === undefined ? 0 : scoreStop(s, q),
        distanceM: place ? Math.round(haversineMeters(place.latitude, place.longitude, s.lat, s.lon)) : undefined,
      }))
      .filter((x) => (q === undefined || x.score > 0) && (x.distanceM === undefined || x.distanceM <= radiusM))
      // Near a place, nearest first (the stop it names, if it names one, before any other); otherwise the best name
      // first. `t.stops` is already in name order.
      .sort((a, b) => Number(b.s.id === place?.stopId) - Number(a.s.id === place?.stopId) || (a.distanceM ?? 0) - (b.distanceM ?? 0) || b.score - a.score);

    return {
      ...TIMETABLE_ONLY,
      feed: feedRef(feed),
      ...(place ? { place } : {}),
      ...(otherPlaces ? { otherPlaces } : {}),
      stops: hits.slice(0, limit).map(({ s, distanceM }) => ({ ...stopView(t, s), ...(distanceM === undefined ? {} : { distanceM }) })),
      truncated: hits.length > limit,
    };
  }

  async get(id: string) {
    const { timetable: t, feed } = await this.feeds.current();
    return { ...TIMETABLE_ONLY, feed: feedRef(feed), stop: stopView(t, requireStop(id, t)) };
  }
}
