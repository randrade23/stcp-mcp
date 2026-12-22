/**
 * Place names to coordinates. A stop's own name is answered from the stop list (`stopsNamed`: the poles that share
 * it, as one position); everything else goes to the TML hub's geocoder, whose answers are re-ranked (`placeFit`, grown from unir-mcp's). A trailing
 * ", Porto" or ", Gaia" is context: it says where the place is, and is not part of its name.
 *
 * Privacy: the geocoder gets the place text and constants derived from the stop list, nothing else, and the text is
 * never logged (errors carry our own messages only). A stop's name, alone or with the region, never leaves the
 * process, nor does anything written as coordinates or made only of numbers and punctuation.
 */
import { restoreAccents } from "../lib/accents.js";
import { badRequest, UpstreamError } from "../lib/errors.js";
import { haversineMeters } from "../lib/geo.js";
import { cmp, expand, normalize } from "../lib/text.js";
import type { FeedStore, Stop } from "./feed/index.js";
import { safeGet } from "./feed/http.js";

export const DEFAULT_GEOCODER_URL = "https://go.tmlmobilidade.pt/hub/api/v1/motis/geocode";
/** Degrees added around the outermost stops, about 5 km: what counts as STCP's area. */
const AREA_MARGIN = 0.05;
/** Poles of one name this close (chained) are one place: the two sides of a road, the bays of a square. */
const GROUP_M = 250;
const CACHE_MS = 10 * 60 * 1000;
const CACHE_MAX = 200;
/** A geocoded answer this close to a stop is in the stop's municipality and parish. */
const STOP_AREA_RADIUS_M = 600;
/** A name from the geocoder borrows accents from data this close to the hit. */
const ACCENT_RADIUS_M = 300;

export interface ResolvedPlace {
  name: string;
  area?: string;
  latitude: number;
  longitude: number;
  /** No answer had every word of the query (in its name or area): the place may be the wrong one. */
  partialMatch?: true;
  /** "stop": the text named a stop, so this is where it is and nothing was geocoded. Absent otherwise. */
  source?: "stop";
  /** Set when the text named one pole. */
  stopId?: string;
  /** Every pole of that name there; the position is their middle. */
  stopIds?: string[];
}

export interface PlaceResolver {
  locate(text: string): Promise<{ place: ResolvedPlace; otherPlaces: ResolvedPlace[] } | null>;
}

const LABEL = String.raw`(?:(lat|lon|lng|long|latitude|longitude)\s*[:=]?\s*)?`;
const HEMISPHERE = String.raw`([NSEWO])?`;
const pairPattern = (number: string, separator: string) => {
  const part = String.raw`${LABEL}${HEMISPHERE}\s*([+-]?${number})(?:\s*[°º])?\s*${HEMISPHERE}`;
  return new RegExp(`^${part}(${separator})${part}$`, "i");
};
/** Decimal points, then decimal commas (three decimals or more, so that the comma cannot be a separator). */
const PAIRS = [
  pairPattern(String.raw`\d+(?:\.\d+)?`, String.raw`\s*[,;/]\s*|\s+`),
  pairPattern(String.raw`\d{1,3},\d{3,}`, String.raw`\s*[;/]\s*|,\s+|\s+`),
];

/** The two numbers of a text written as coordinates, in range or not; null for any other text. */
function readPair(text: string): { latitude: number; longitude: number } | null {
  const trim = (t: string) => t.trim().replace(/[\s,;.]+$/, "");
  const s = trim(trim(text.replace(/−/g, "-").replace(/\s+/g, " ").trim().replace(/^geo:/i, "")).replace(/^[([](.*)[)\]]$/, "$1"));
  for (const pattern of PAIRS) {
    const m = pattern.exec(s);
    if (!m) continue;
    const [, label1, before1, n1, after1, separator, , before2, n2, after2] = m;
    // Two bare integers with only a space between them could be anything.
    if (!separator!.trim() && !(/[.,]/.test(n1!) && /[.,]/.test(n2!))) return null;
    const value = (n: string, hemisphere: string | undefined) => {
      const v = Number(n.replace(",", "."));
      return hemisphere ? (/[swo]/i.test(hemisphere) ? -Math.abs(v) : Math.abs(v)) : v;
    };
    const h1 = before1 ?? after1;
    const first = value(n1!, h1);
    // In "N 41.1 W 8.6" the pattern hands the second letter to the first number.
    const second = value(n2!, before2 ?? after2 ?? (before1 ? after1 : undefined));
    const lonFirst = /^(lon|lng)/i.test(label1 ?? "") || /^[ewo]$/i.test(h1 ?? "");
    return lonFirst ? { latitude: second, longitude: first } : { latitude: first, longitude: second };
  }
  return null;
}

/** Coordinates ("lat,lon" and the other usual ways of writing them), or null for anything else or out of range. */
export function parseLatLon(text: string): { latitude: number; longitude: number } | null {
  const c = readPair(text);
  return c && Math.abs(c.latitude) <= 90 && Math.abs(c.longitude) <= 180 ? c : null;
}

/** Written as coordinates, valid or not: never a place name. */
export const looksLikeCoordinates = (text: string) => readPair(text) !== null;

/**
 * Text that must not reach the geocoder although it is not a readable pair: only numbers and punctuation, or two
 * precise numbers inside other words, which are a location.
 */
function isNumbers(text: string): boolean {
  if (/\d[.,]\d{3,}\D{1,12}\d[.,]\d{3,}/.test(text)) return true;
  let rest = text.replace(/[°º]/g, " ").replace(/\b(lat|lon|lng|long|latitude|longitude|geo)\b/gi, " ");
  // "41.1 N" or degrees and minutes; a road such as "N 14" keeps its letter.
  if (/\d\.\d|[°º]/.test(text)) rest = rest.replace(/(?<!\p{L})[NSEWO](?!\p{L})/giu, " ");
  return /\d/.test(rest) && !/\p{L}/u.test(rest);
}

/** Context that names STCP's whole region: it helps choose, but restricts nothing. */
const REGION = new Set(["porto", "portugal", "grande porto", "area metropolitana porto"]);
/** The municipalities STCP serves or borders: after a comma they are context even when no answer lies there. */
const MUNICIPALITIES = new Set(["matosinhos", "vila nova gaia", "gaia", "maia", "gondomar", "valongo", "vila conde"]);

/** A part after a comma as context: normalized, without a postcode. */
const contextOf = (part: string) => normalize(part.replace(/\b\d{4}-\d{3}\b/g, " "));

const commaParts = (text: string) =>
  text
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);

/**
 * "X Porto" without a comma, split into name and context, when "Porto" is unlikely to be part of the name: not after
 * "de", "do" or "da" ("Universidade do Porto"), nor after a short word ("FC Porto").
 */
function bareRegion(text: string): { name: string; context: string } | null {
  const m = /^(.*\S)\s+(porto|portugal)$/i.exec(text);
  const last = m && normalize(m[1]!.split(/\s+/).at(-1)!);
  // `normalize` leaves nothing of "de", "da" and "do".
  return m && last && last.length > 3 ? { name: m[1]!, context: normalize(m[2]!) } : null;
}

/** A name without the "(METRO)" or "(ESTAÇÃO)" that many stops by a station carry. */
export const stemName = (name: string): string => name.replace(/\s*\((?:metro|estação)\)\s*$/i, "") || name;

/**
 * Generic words a stop's name may be wrapped in, as `normalize` leaves them (it drops "de", "da" and "do", so
 * "paragem de X" is "paragem x"). One prefix or one suffix is removed, never both.
 */
const GENERIC_PREFIXES = ["paragem ", "estacao metro ", "estacao ", "metro "];
const GENERIC_SUFFIXES = [" paragem", " estacao", " metro", " stop"];

/** Stops split into places: chains of poles no more than GROUP_M apart. */
function clusters(stops: readonly Stop[]): Stop[][] {
  const out: Stop[][] = [];
  for (const s of stops) {
    const near = out.filter((g) => g.some((o) => haversineMeters(o.lat, o.lon, s.lat, s.lon) <= GROUP_M));
    const merged = [...near.flat(), s];
    for (const g of near) out.splice(out.indexOf(g), 1);
    out.push(merged);
  }
  return out;
}

/** Every stop bearing the name a text gives exactly, wherever it is. */
function exactlyNamed(text: string, stops: readonly Stop[]): Stop[] {
  const q = normalize(text);
  const candidates = [
    q,
    ...GENERIC_PREFIXES.filter((p) => q.startsWith(p)).map((p) => q.slice(p.length)),
    ...GENERIC_SUFFIXES.filter((s) => q.endsWith(s)).map((s) => q.slice(0, -s.length)),
  ];
  // As written first, then with abbreviations written out on both sides ("Avenida dos Aliados" for "AV.ALIADOS").
  for (const form of [normalize, expand]) {
    for (const candidate of candidates) {
      if (!candidate) continue;
      const wanted = form(candidate);
      for (const name of [(s: Stop) => s.name, (s: Stop) => stemName(s.name)]) {
        const named = stops.filter((s) => form(name(s)) === wanted);
        if (named.length) return named;
      }
    }
  }
  return [];
}

/** One place's poles, else none: a name used in two places is never guessed between. */
const onePlace = (named: readonly Stop[]) => {
  const groups = clusters(named);
  return groups.length === 1 ? groups[0]!.sort((a, b) => cmp(a.id, b.id)) : [];
};

/**
 * The poles of the stop a text names exactly, ignoring case, accents and punctuation, possibly inside the generic
 * words above, possibly followed by ", Porto" or the like. Empty if nothing has the name, or places far apart share it.
 */
export function stopsNamed(text: string, stops: readonly Stop[]): Stop[] {
  const named = exactlyNamed(text, stops);
  if (named.length) return onePlace(named);
  // Every stop is in the Porto region, so that context is always right.
  const parts = commaParts(text);
  if (parts.length > 1) return parts.slice(1).every((p) => REGION.has(contextOf(p))) ? onePlace(exactlyNamed(parts[0]!, stops)) : [];
  const bare = bareRegion(text.trim());
  return bare ? onePlace(exactlyNamed(bare.name, stops)) : [];
}

/** `stopsNamed` when that is a single pole. */
export function stopNamed(text: string, stops: readonly Stop[]): Stop | null {
  const named = stopsNamed(text, stops);
  return named.length === 1 ? named[0]! : null;
}

interface Hit {
  name: string;
  lat: number;
  lon: number;
  /** Country 2, district 6, municipality 7, parish 8. */
  areas: { name: string; default?: boolean; adminLevel?: number }[];
  /** The geocoder's map-icon name: for a settlement "place_6", "place_capital_8", "suburb", "hamlet" and so on. */
  category?: string;
}

export interface PlaceServiceOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  url?: string;
  timeoutMs?: number;
}

export class PlaceService implements PlaceResolver {
  private readonly cache = new Map<string, { at: number; hits: Promise<Hit[]> }>();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly url: string;
  private readonly timeoutMs: number;

  constructor(
    private readonly feeds: FeedStore,
    o: PlaceServiceOptions = {},
  ) {
    this.fetchImpl = o.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = o.now ?? Date.now;
    this.url = o.url ?? DEFAULT_GEOCODER_URL;
    this.timeoutMs = o.timeoutMs ?? 10_000;
  }

  /**
   * Coordinates are answered as given, and a stop's name (or id) with where its poles are (with no other places:
   * asking the geocoder for them would add its delay and failures to an answer that needs neither). Anything else is
   * geocoded, with one call, and kept to STCP's area. Null if nothing there matches, or if the text names a town
   * outside it. Throws INVALID_REQUEST for numbers that are not coordinates, and UpstreamError (or a timeout) if the
   * geocoder fails.
   */
  async locate(text: string): Promise<{ place: ResolvedPlace; otherPlaces: ResolvedPlace[] } | null> {
    const query = text.trim();
    if (looksLikeCoordinates(query)) {
      const c = parseLatLon(query);
      return c && { place: { name: query, ...c }, otherPlaces: [] };
    }
    if (isNumbers(query)) {
      throw badRequest("INVALID_REQUEST", 'Those numbers are not a readable location. Pass "lat,lon" in decimal degrees, for example "41.1496,-8.6109".');
    }
    if (!normalize(query)) return null;

    const { stops } = (await this.feeds.current()).timetable;
    const stopAnswer = (poles: Stop[]) => {
      const mean = (v: (s: Stop) => number) => Math.round((poles.reduce((n, s) => n + v(s), 0) / poles.length) * 1e6) / 1e6;
      return {
        place: {
          name: poles[0]!.name,
          latitude: mean((s) => s.lat),
          longitude: mean((s) => s.lon),
          source: "stop" as const,
          ...(poles.length === 1 ? { stopId: poles[0]!.id } : {}),
          stopIds: poles.map((s) => s.id),
        },
        otherPlaces: [],
      };
    };
    // An id has a digit; a bare word is a name.
    const byId = /\d/.test(query) ? stops.find((s) => s.id.toLowerCase() === query.toLowerCase()) : undefined;
    if (byId) return stopAnswer([byId]);
    const poles = stopsNamed(query, stops);
    if (poles.length) return stopAnswer(poles);

    const area = surroundings(stops);
    const parts = commaParts(query);
    // "X, Porto" asks the geocoder for "X": with the city added it prefers things named after the city. A narrower
    // context is sent along, so that the answers include places there.
    const regionOnly = parts.length > 1 && parts.slice(1).every((p) => REGION.has(contextOf(p)));
    const results = await this.geocode(regionOnly ? parts[0]! : query, area);
    const inArea = results.filter((r) => r.lat >= area.minLat && r.lat <= area.maxLat && r.lon >= area.minLon && r.lon <= area.maxLon);
    const { name, context } = splitContext(parts, results, inArea);
    const q = normalize(name);

    // A narrower context than the region can make the name a stop's: "Santo Ovídio, Gaia".
    const there = context.length
      ? clusters(exactlyNamed(name, stops)).filter((g) =>
          results.some((r) => isIn(r, context) && g.some((s) => haversineMeters(r.lat, r.lon, s.lat, s.lon) <= STOP_AREA_RADIUS_M)),
        )
      : [];
    if (there.length === 1) return stopAnswer(there[0]!.sort((a, b) => cmp(a.id, b.id)));

    const fitOf = (hit: Hit) => placeFit({ name: hit.name, area: defaultArea(hit), category: hit.category }, q);
    // A town of exactly that name elsewhere, and nothing here of that name: not found beats something merely similar.
    if (results.some((r) => !inArea.includes(r) && fitOf(r) === 600) && !inArea.some((r) => fitOf(r) >= 300)) return null;

    const narrow = context.filter((c) => !REGION.has(c));
    const ranked = inArea
      .map((hit, i) => {
        const fit = fitOf(hit);
        const local = narrow.length > 0 && fit >= 200 && isIn(hit, narrow);
        // Among places of exactly the name, ", Porto" means the city before its neighbours.
        const home = context.includes("porto") && fit >= 300 && hit.areas.some((a) => a.adminLevel === 7 && a.name === "Porto");
        // Short of the exact name, "Igreja, Paranhos" is the church called after Paranhos before another one there.
        const called = local && fit < 300 && placeFit({ name: hit.name }, `${q} ${narrow.join(" ")}`) > 0;
        const rank = [Number(fit > 0), Number(local), Number(fit >= 300), Number(called), fit, Number(home), Number(isIn(hit, context)), -i];
        return { hit, fit, rank };
      })
      .sort((a, b) => compareRanks(b.rank, a.rank))
      .slice(0, 5);
    const places = ranked.map(({ hit }): ResolvedPlace => {
      const areaName = defaultArea(hit);
      return {
        name: restoreAccents(hit.name, accentSources(hit, results, stops)),
        ...(areaName ? { area: areaName } : {}),
        latitude: hit.lat,
        longitude: hit.lon,
      };
    });
    const [first, ...otherPlaces] = places;
    if (!first) return null;
    const { hit, fit } = ranked[0]!;
    return { place: fit > 0 && isIn(hit, context) ? first : { ...first, partialMatch: true }, otherPlaces };
  }

  /** One call per distinct text within the TTL; concurrent callers share it, and a failure is not kept. */
  private geocode(text: string, area: Area): Promise<Hit[]> {
    const cached = this.cache.get(text);
    if (cached && this.now() - cached.at < CACHE_MS) return cached.hits;
    this.cache.delete(text);
    if (this.cache.size >= CACHE_MAX) this.cache.delete(this.cache.keys().next().value!);
    const entry = { at: this.now(), hits: this.fetchHits(text, area) };
    this.cache.set(text, entry);
    entry.hits.catch(() => {
      if (this.cache.get(text) === entry) this.cache.delete(text);
    });
    return entry.hits;
  }

  private async fetchHits(text: string, area: Area): Promise<Hit[]> {
    const url = new URL(this.url);
    url.search = new URLSearchParams({ text, numResults: "20", place: area.center, placeBias: "5" }).toString();
    let body: unknown;
    try {
      const res = await safeGet(url.toString(), { fetchImpl: this.fetchImpl, domains: [url.hostname], maxBytes: 1024 * 1024, timeoutMs: this.timeoutMs });
      if (res.notModified) throw new UpstreamError("Unexpected answer.");
      body = JSON.parse(Buffer.from(res.body).toString());
    } catch (e) {
      if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) throw e;
      throw new UpstreamError('The place search service failed. Pass "lat,lon" instead.', e instanceof UpstreamError ? e.upstreamStatus : undefined);
    }
    const env = body as { data?: unknown; error?: unknown } | null;
    if (!env || env.error || !Array.isArray(env.data)) throw new UpstreamError('The place search service failed. Pass "lat,lon" instead.');
    return env.data.flatMap((r: Partial<Hit> | null): Hit[] =>
      r && typeof r.name === "string" && Number.isFinite(r.lat) && Number.isFinite(r.lon)
        ? [
            {
              name: r.name,
              lat: r.lat!,
              lon: r.lon!,
              areas: Array.isArray(r.areas) ? r.areas.filter((a) => typeof a?.name === "string") : [],
              ...(typeof r.category === "string" ? { category: r.category } : {}),
            },
          ]
        : [],
    );
  }
}

const defaultArea = (hit: Hit) => hit.areas.find((a) => a.default)?.name;

/** Whether the hit lies in every part of the context: the part's words are words of one of its areas. */
function isIn(hit: Hit, context: readonly string[]): boolean {
  return context.every((part) =>
    hit.areas.some((a) => {
      const words = normalize(a.name).split(" ");
      return part.split(" ").every((w) => words.includes(w));
    }),
  );
}

const compareRanks = (a: number[], b: number[]) => a.map((x, i) => x - b[i]!).find((d) => d !== 0) ?? 0;

/**
 * What the query names and where it says that is. A part after the last commas is context when it is the region, one of
 * the municipalities above or an area of some answer; otherwise it stays in the name. Without a comma, a final
 * "Porto" is context only if an answer here has the other words in its name and none is named by the whole query
 * ("Univ Porto" stays whole).
 */
function splitContext(parts: string[], results: Hit[], inArea: Hit[]): { name: string; context: string[] } {
  if (parts.length > 1) {
    const context: string[] = [];
    let end = parts.length;
    for (; end > 1; end--) {
      const part = contextOf(parts[end - 1]!);
      if (part && !REGION.has(part) && !MUNICIPALITIES.has(part) && !results.some((r) => isIn(r, [part]))) break;
      if (part) context.unshift(part);
    }
    return { name: parts.slice(0, end).join(" "), context };
  }
  const query = parts[0]!;
  const bare = bareRegion(query);
  if (bare) {
    const words = normalize(query).split(" ");
    const head = normalize(bare.name).split(" ");
    const names = inArea.map((r) => normalize(r.name).split(" "));
    const namedSo = names.some((name) => words.every((w, i) => name[i]?.startsWith(w)));
    if (!namedSo && names.some((name) => head.every((w) => name.includes(w)))) return { name: bare.name, context: [bare.context] };
  }
  return { name: query, context: [] };
}

interface Area {
  minLat: number;
  maxLat: number;
  minLon: number;
  maxLon: number;
  /** "lat,lon" of the middle, the geocoder's bias. */
  center: string;
}

function surroundings(stops: readonly Stop[]): Area {
  const lats = stops.map((s) => s.lat);
  const lons = stops.map((s) => s.lon);
  const [s, n, w, e] = [Math.min(...lats), Math.max(...lats), Math.min(...lons), Math.max(...lons)];
  return {
    minLat: s - AREA_MARGIN,
    maxLat: n + AREA_MARGIN,
    minLon: w - AREA_MARGIN,
    maxLon: e + AREA_MARGIN,
    center: `${((s + n) / 2).toFixed(4)},${((w + e) / 2).toFixed(4)}`,
  };
}

/** Texts that may spell a geocoded name's words with their accents: its areas, answers nearby and stops nearby. */
function accentSources(hit: Hit, results: Hit[], stops: readonly Stop[]): string[] {
  const near = (lat: number, lon: number) => haversineMeters(hit.lat, hit.lon, lat, lon) <= ACCENT_RADIUS_M;
  return [
    ...hit.areas.map((a) => a.name),
    ...results.filter((r) => r !== hit && near(r.lat, r.lon)).map((r) => r.name),
    ...stops.filter((s) => near(s.lat, s.lon)).map((s) => s.name),
  ];
}

/** Cities and towns: "place_6" and the like (the smaller the number, the bigger the place). Parishes are 8. */
const CITY = /^(city|town|place_(capital_)?[2-7])$/;
/** Anything else people live in: parishes, parts of a city, villages. */
const SETTLEMENT = /^(place_(capital_)?\d+|village|suburb|quarter|neighbourhood|hamlet|locality)$/;

/**
 * How well a geocoded place accounts for the query, to re-rank the geocoder's fuzzy answers (higher is better).
 * Ties keep the geocoder's order. When every query word is in the name, or begins a word of it:
 *
 *  600  a city or town of exactly that name
 *  500  another settlement (parish, quarter, village...) of exactly that name
 *  400  a city or town with all those words in its name: "Vila Nova de Gaia" for "Gaia"
 *  350  another settlement whose name begins with those words: "Baixa do Porto" for "Baixa"
 *  300  anything of exactly that name
 *  200  the words are whole words of a longer name
 *  100  some are only the start of a word, as when typing
 *
 * In the last two, a name that begins with the words gets 20, any other 10, less one for each word it has beyond them
 * (at most 9): the shorter name is more likely the thing itself.
 *
 * Otherwise 0 when some query word is in neither the name nor the area; else 1 to 99, lower the less of the area the
 * query names.
 */
export function placeFit(p: { name: string; area?: string; category?: string }, q: string): number {
  const words = q.split(" ").filter(Boolean);
  if (!words.length) return 0;
  const name = normalize(p.name).split(" ");
  const area = p.area ? normalize(p.area).split(" ") : [];
  const has = (ws: string[], w: string) => ws.some((x) => x.startsWith(w));
  const fromArea = words.filter((w) => !has(name, w));
  if (!fromArea.every((w) => has(area, w))) return 0;
  if (fromArea.length) {
    const unnamed = area.filter((a) => !words.some((w) => a.startsWith(w))).length;
    return 99 - Math.min(unnamed, 98);
  }
  const whole = words.every((w) => name.includes(w));
  const exact = name.join(" ") === words.join(" ");
  const city = CITY.test(p.category ?? "");
  const settlement = SETTLEMENT.test(p.category ?? "");
  if (exact && city) return 600;
  if (exact && settlement) return 500;
  if (whole && city) return 400;
  const begins = words.every((w, i) => (whole ? name[i] === w : name[i]?.startsWith(w)));
  if (whole && begins && settlement) return 350;
  if (exact) return 300;
  return (whole ? 200 : 100) + (begins ? 20 : 10) - Math.min(name.length - words.length, 9);
}
