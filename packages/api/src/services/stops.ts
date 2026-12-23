/** GET /stops and /stops/:id, in unir-mcp's shapes. */
import { badRequest, notFound } from "../lib/errors.js";
import { haversineMeters } from "../lib/geo.js";
import { cmp, cmpLineNumber, expand, normalize, scoreText } from "../lib/text.js";
import type { FeedStore, Stop, Timetable } from "./feed/index.js";
import { middle, resolvePlace, stemName } from "./places.js";
import { requireStop } from "./schedule.js";

export const DEFAULT_RADIUS_M = 500;
export const DEFAULT_LIMIT = 10;

export interface StopView {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  lines: string[];
  /** The (line, headsign) pairs departing from here: none for a trip that ends here. */
  directions: { line: string; headsign: string }[];
  /** Other stop ids within 15 m; absent when there are none. */
  sameSpot?: string[];
  /** Straight line from `place`. */
  distanceM?: number;
}

export interface StopSearch {
  query?: string;
  near?: string;
  radiusM?: number;
  limit?: number;
}

/** Where `near` is: the point given, or the stop (or the poles of one name) it names. */
export interface NearPlace {
  name: string;
  latitude: number;
  longitude: number;
  source?: "stop";
  /** Set when the text named one pole. */
  stopId?: string;
  /** Every pole of that name there; the position is their middle. */
  stopIds?: string[];
}

function nearPlace(text: string, t: Timetable): NearPlace {
  const found = resolvePlace(text, t);
  if ("point" in found) return { name: text, ...found.point };
  const poles = found.stops;
  return {
    name: poles[0]!.name,
    ...middle(poles),
    source: "stop",
    ...(poles.length === 1 ? { stopId: poles[0]!.id } : {}),
    stopIds: poles.map((s) => s.id),
  };
}

export function stopView(t: Timetable, s: Stop): StopView {
  const lines = new Set<string>();
  const directions = new Map<string, { line: string; headsign: string }>();
  for (const { pattern, index } of t.patternsAt(s.id)) {
    lines.add(pattern.lineId);
    if (index === pattern.stopIds.length - 1) continue;
    for (const { headsign } of pattern.trips) directions.set(`${pattern.lineId}\n${headsign}`, { line: pattern.lineId, headsign });
  }
  const sameSpot = t.sameSpot(s.id);
  return {
    id: s.id,
    name: s.name,
    latitude: s.lat,
    longitude: s.lon,
    lines: [...lines].sort(cmpLineNumber),
    directions: [...directions.values()].sort((a, b) => cmpLineNumber(a.line, b.line) || cmp(a.headsign, b.headsign)),
    ...(sameSpot.length ? { sameSpot: [...sameSpot] } : {}),
  };
}

/** Every query word starts a word of the name, or has its initial there: "hospital pedro hispano" for "HOSP. P. HISPANO". */
function initialsFit(name: string, q: string): boolean {
  if (!q || !/(?<!\p{L})\p{L}\./u.test(name)) return false;
  const words = expand(name).split(" ");
  let whole = 0;
  const fits = q.split(" ").every((w) => {
    if (words.some((x) => x.length > 1 && x.startsWith(w))) return ++whole > 0;
    return words.some((x) => x.length === 1 && w.length > 1 && w.startsWith(x));
  });
  return fits && whole > 0;
}

/**
 * How well a stop matches an already-normalized query (0 = not at all): id 200, then exact name, prefix, all
 * words, partial (see `scoreText`). A match on the name without its "(METRO)" counts just under one on the whole name,
 * and one that needs abbreviations written out ("HOSP. S. JOÃO") just under one that does not.
 */
export function scoreStop(s: Pick<Stop, "id" | "name">, q: string): number {
  // Nothing but filler words; the feed also has a stop whose id is ".".
  if (!q) return 0;
  if (q === normalize(s.id)) return 200;
  const stem = stemName(s.name);
  const best = Math.max(scoreText(s.name, q), stem === s.name ? 0 : scoreText(stem, q) - 1);
  const written = expand(q);
  const long = scoreText(expand(s.name), written) - 2;
  if (Math.max(best, long) > 0) return Math.max(best, long);
  if (initialsFit(s.name, written)) return 45;
  // "norte shopping" for "NORTESHOPPING".
  const squeezed = q.replaceAll(" ", "");
  return squeezed.length >= 4 && normalize(s.name).replaceAll(" ", "").includes(squeezed) ? 40 : 0;
}

export class StopService {
  constructor(private readonly feeds: FeedStore) {}

  async search(p: StopSearch) {
    const query = p.query?.trim() || undefined;
    const near = p.near?.trim() || undefined;
    if (!query && !near) throw badRequest("MISSING_QUERY", 'Pass a query (stop name or id), near (a stop name, stop id or "lat,lon"), or both.');
    const { timetable: t } = await this.feeds.current();
    const place = near ? nearPlace(near, t) : undefined;

    const q = query === undefined ? undefined : normalize(query);
    const radiusM = p.radiusM ?? DEFAULT_RADIUS_M;
    const limit = p.limit ?? DEFAULT_LIMIT;
    // The stops a place names come first, before any other that happens to be nearer its middle.
    const named = new Set(place?.stopIds);
    const hits = t.stops
      .map((s) => ({
        s,
        score: q === undefined ? 0 : scoreStop(s, q),
        distanceM: place ? Math.round(haversineMeters(place.latitude, place.longitude, s.lat, s.lon)) : undefined,
      }))
      .filter((x) => (q === undefined || x.score > 0) && (x.distanceM === undefined || x.distanceM <= radiusM))
      .sort((a, b) => Number(named.has(b.s.id)) - Number(named.has(a.s.id)) || b.score - a.score || (a.distanceM ?? 0) - (b.distanceM ?? 0) || cmp(a.s.id, b.s.id));

    return {
      ...(place ? { place } : {}),
      stops: hits.slice(0, limit).map(({ s, distanceM }) => ({ ...stopView(t, s), ...(distanceM === undefined ? {} : { distanceM }) })),
      truncated: hits.length > limit,
    };
  }

  async get(id: string) {
    const { timetable: t } = await this.feeds.current();
    return { stop: stopView(t, requireStop(id, t)) };
  }
}
