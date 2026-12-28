/** GET /lines and /lines/:line, in unir-mcp's shapes. */
import { badRequest } from "../lib/errors.js";
import { cmp, cmpLineNumber, expand, normalize, scoreText } from "../lib/text.js";
import { addDays, lisbonNow } from "../lib/time.js";
import type { FeedStore, IsoDate, Line, LoadedFeed, Pattern, Timetable } from "./feed/index.js";
import { noticeField } from "./notices.js";
import { feedIfPublished, headsignOf, type LineInfo, lineInfo, patternsOf, requireLine, timetableRef } from "./schedule.js";

export const DEFAULT_LINE_LIMIT = 20;

/** Number or route id first, then the line's name, then where its buses are headed. */
export function scoreLine(t: Timetable, line: Line, info: LineInfo, q: string): number {
  const ids = [line.id, ...line.routeIds].map(normalize);
  if (ids.includes(q)) return 200;
  if (/^\d+$/.test(q)) return ids.some((id) => id.startsWith(q)) ? 150 : 0;
  const written = expand(q);
  // As written, or just under that with abbreviations written out on both sides.
  const score = (text: string) => Math.max(scoreText(text, q), scoreText(expand(text), written) - 2);
  const byName = score(info.name);
  const byPlace = Math.max(0, ...patternsOf(t, line.id).flatMap((p) => p.trips.map((trip) => trip.headsign)).filter((h, i, all) => all.indexOf(h) === i).map(score));
  return Math.max(byName, Math.round(byPlace * 0.7));
}

/** Every date this pattern has a trip on, within its feed. */
function serviceDates(t: Timetable, p: Pattern): IsoDate[] {
  const services = new Set(p.trips.map((trip) => trip.serviceId));
  const out: IsoDate[] = [];
  for (let d = t.validFrom; d <= t.validUntil; d = addDays(d, 1)) if ([...services].some((s) => t.servicesOn(d).has(s))) out.push(d);
  return out;
}

export class LineService {
  constructor(
    private readonly feeds: FeedStore,
    private readonly now: () => number = Date.now,
  ) {}

  /** Every line's colours, under the name departures and trips give it. */
  async colors() {
    const { timetable: t } = await this.feeds.current();
    return { lines: t.lines.map((l) => ({ line: l.id, color: l.color, textColor: l.textColor })) };
  }

  /** Lines outlive the timetable: listed from today's feed, or the newest one. */
  async list(p: { query?: string; limit?: number } = {}) {
    const { timetable: t } = await this.feeds.current();
    const query = p.query?.trim() || undefined;
    const q = query === undefined ? undefined : normalize(query);
    if (query !== undefined && !q) throw badRequest("INVALID_REQUEST", "The query has no letters or digits.");
    const limit = p.limit ?? DEFAULT_LINE_LIMIT;
    const ranked = t.lines
      .map((line) => {
        const info = lineInfo(t, line);
        return { info, score: q === undefined ? 1 : scoreLine(t, line, info, q) };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || cmpLineNumber(a.info.id, b.info.id));
    return { lines: ranked.slice(0, limit).map((x) => x.info), truncated: ranked.length > limit };
  }

  /** By painted number or route id ("ZC" or "107"), any case. `timetable` is null when no feed covers the date. */
  async get(id: string, date: IsoDate = lisbonNow(this.now()).date) {
    const found = await feedIfPublished(this.feeds, date);
    const { timetable: t, feed }: LoadedFeed = found ?? (await this.feeds.current());
    const line = requireLine(id, t);
    const directions = patternsOf(t, line.id).map((p) => {
      const dates = serviceDates(t, p);
      const tripsOnDate = found ? p.trips.filter((trip) => t.runsOn(trip, date)).length : 0;
      return {
        patternId: p.id,
        direction: p.direction,
        headsign: headsignOf(p.trips),
        runsOnDate: tripsOnDate > 0,
        tripsOnDate,
        firstServiceDate: dates[0] ?? null,
        lastServiceDate: dates.at(-1) ?? null,
        nextServiceDate: dates.find((d) => d >= date) ?? (tripsOnDate > 0 ? date : null),
        stops: p.stopIds.map((stopId, i) => ({
          sequence: p.sequences?.[i] ?? i + 1,
          stopId,
          known: true,
          name: t.stop(stopId)!.name,
          distance: p.distances?.[i] ?? null,
        })),
      };
    });
    directions.sort((a, b) => a.direction - b.direction || cmp(a.patternId, b.patternId));
    return { line: lineInfo(t, line), date, timetable: found ? timetableRef(feed) : null, ...noticeField([date], this.now()), directions };
  }
}
