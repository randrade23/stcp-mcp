/**
 * The text of `near`, `from` or `to`: "lat,lon", a stop id, or a stop's own name (the poles that share it, as one
 * position). A trailing ", Porto" is context, not part of the name. Nothing else is understood, and nothing here
 * leaves the process: other place names and addresses are the caller's to resolve.
 */
import { badRequest, conflict, notFound } from "../lib/errors.js";
import { haversineMeters } from "../lib/geo.js";
import { cmp, cmpLineNumber, expand, normalize } from "../lib/text.js";
import type { Stop, Timetable } from "./feed/index.js";

/** Poles of one name this close (chained) are one place: the two sides of a road, the bays of a square. */
const GROUP_M = 250;
/** A stop code, so that a mistyped one is told apart from a name. */
const STOP_CODE = /^[0-9A-Z]{2,5}\d$/;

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

/** Context that names STCP's whole region, so it restricts nothing. */
const REGION = new Set(["porto", "portugal", "grande porto", "area metropolitana porto"]);
/** A part after a comma as context: normalized, without a postcode. */
const contextOf = (part: string) => normalize(part.replace(/\b\d{4}-\d{3}\b/g, " "));

const commaParts = (text: string) =>
  text
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);

/**
 * "X Porto" without a comma without its "Porto", when "Porto" is unlikely to be part of the name: not after
 * "de", "do" or "da" ("Universidade do Porto"), nor after a short word ("FC Porto").
 */
function bareRegion(text: string): string | null {
  const m = /^(.*\S)\s+(porto|portugal)$/i.exec(text);
  const last = m && normalize(m[1]!.split(/\s+/).at(-1)!);
  // `normalize` leaves nothing of "de", "da" and "do".
  return m && last && last.length > 3 ? m[1]! : null;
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

/** One entry per place bearing the name, each with its poles in id order. */
const places = (named: readonly Stop[]) =>
  clusters(named)
    .map((g) => g.sort((a, b) => cmp(a.id, b.id)))
    .sort((a, b) => cmp(a[0]!.id, b[0]!.id));

/**
 * The places of the stop a text names exactly, ignoring case, accents and punctuation, possibly inside the generic
 * words above, possibly followed by ", Porto" or the like. Empty if nothing has the name; more than one entry if stops
 * far apart share it.
 */
export function placesNamed(text: string, stops: readonly Stop[]): Stop[][] {
  const named = exactlyNamed(text, stops);
  if (named.length) return places(named);
  // Every stop is in the Porto region, so that context is always right.
  const parts = commaParts(text);
  if (parts.length > 1) return parts.slice(1).every((p) => REGION.has(contextOf(p))) ? places(exactlyNamed(parts[0]!, stops)) : [];
  const bare = bareRegion(text.trim());
  return bare ? places(exactlyNamed(bare, stops)) : [];
}

export type Resolved = { point: { latitude: number; longitude: number } } | { stops: Stop[] };

/**
 * What a text stands for. Throws STOP_AMBIGUOUS (with the places to choose from) for a name used far apart,
 * STOP_NOT_FOUND for an unknown stop code, INVALID_REQUEST for coordinates out of range and PLACE_NOT_FOUND for
 * anything else. No error echoes the text.
 */
export function resolvePlace(text: string, t: Timetable): Resolved {
  const query = text.trim();
  // An id has a digit, so another casing of it is not mistaken for a word.
  const byId = t.stop(query) ?? (/\d/.test(query) ? t.stops.find((s) => s.id.toLowerCase() === query.toLowerCase()) : undefined);
  if (byId) return { stops: [byId] };
  if (looksLikeCoordinates(query)) {
    const point = parseLatLon(query);
    if (!point) throw badRequest("INVALID_REQUEST", "Those coordinates are out of range.");
    return { point };
  }
  const found = placesNamed(query, t.stops);
  if (found.length === 1) return { stops: found[0]! };
  if (found.length > 1) {
    throw conflict("STOP_AMBIGUOUS", 'Stops far apart have this name. Pass the stop id of the one meant (see candidates), or "lat,lon".', {
      candidates: found.map((poles) => ({
        stopIds: poles.map((s) => s.id),
        name: poles[0]!.name,
        ...middle(poles),
        lines: [...new Set(poles.flatMap((s) => t.patternsAt(s.id).map((p) => p.pattern.lineId)))].sort(cmpLineNumber),
      })),
    });
  }
  if (STOP_CODE.test(query)) throw notFound("STOP_NOT_FOUND", "No stop has this id. Search names with /stops?query= (find_stops).", { id: query });
  throw notFound(
    "PLACE_NOT_FOUND",
    'Unknown place. This server accepts an exact stop name, a stop id or "lat,lon", not other place names or addresses. Search stop names with find_stops (query).',
  );
}

/** The middle of some poles, to six decimals. */
export function middle(poles: readonly Stop[]): { latitude: number; longitude: number } {
  const mean = (v: (s: Stop) => number) => Math.round((poles.reduce((n, s) => n + v(s), 0) / poles.length) * 1e6) / 1e6;
  return { latitude: mean((s) => s.lat), longitude: mean((s) => s.lon) };
}
