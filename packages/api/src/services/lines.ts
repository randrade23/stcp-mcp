import { lisbonNow } from "../lib/time.js";
import type { FeedStore, IsoDate, Line, LoadedFeed, Pattern, Timetable } from "./feed/index.js";
import { noticeField } from "./notices.js";
import { feedRef, requireLine, TIMETABLE_ONLY } from "./schedule.js";

export interface LineView {
  /** Short name, e.g. "Bx". */
  id: string;
  /** Built from the stops where its trips start and end: "Campanhã – ISMAI / Fórum Maia". */
  name: string;
  color: string | null;
  textColor: string | null;
  /** Null when no timetable covers the date. Service date: trips after midnight belong to the day they started. */
  runsOnDate: boolean | null;
  tripsOnDate: number | null;
  directions: {
    direction: 0 | 1;
    headsigns: string[];
    /** Longest first; a line can have more than one stop sequence in a direction. */
    patterns: { headsign: string; tripsOnDate: number | null; stops: { id: string; name: string }[] }[];
  }[];
}

/** The two ends, each with every stop that trips use there, longest pattern first. */
export function lineName(t: Timetable, patterns: readonly Pattern[]): string {
  const ends = [new Set<string>(), new Set<string>()] as const;
  for (const p of [...patterns].sort((a, b) => a.direction - b.direction)) {
    ends[p.direction].add(t.stop(p.stopIds[0]!)!.name);
    ends[1 - p.direction]!.add(t.stop(p.stopIds.at(-1)!)!.name);
  }
  return ends
    .map((e) => [...e].join(" / "))
    .filter(Boolean)
    .join(" – ");
}

function lineView(t: Timetable, line: Line, date: IsoDate): LineView {
  const covered = t.covers(date);
  const patterns = t.patterns.filter((p) => p.lineId === line.id);
  const count = (p: Pattern) => p.trips.filter((trip) => t.runsOn(trip, date)).length;
  const directions = ([0, 1] as const).flatMap((direction) => {
    const own = patterns.filter((p) => p.direction === direction);
    if (!own.length) return [];
    const views = own.map((p) => ({
      headsign: p.trips[0]!.headsign,
      tripsOnDate: covered ? count(p) : null,
      stops: p.stopIds.map((id) => ({ id, name: t.stop(id)!.name })),
    }));
    return [{ direction, headsigns: [...new Set(own.flatMap((p) => p.trips.map((trip) => trip.headsign)))], patterns: views }];
  });
  const trips = covered ? directions.flatMap((d) => d.patterns).reduce((n, p) => n + p.tripsOnDate!, 0) : null;
  return {
    id: line.id,
    name: lineName(t, patterns),
    color: line.color,
    textColor: line.textColor,
    runsOnDate: trips === null ? null : trips > 0,
    tripsOnDate: trips,
    directions,
  };
}

/** A line without its stop lists. */
const summary = ({ textColor: _, directions, ...line }: LineView) => ({
  ...line,
  directions: directions.map(({ direction, headsigns }) => ({ direction, headsigns })),
});

export class LineService {
  constructor(
    private readonly feeds: FeedStore,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * A date asked for must be published (422 otherwise). Without one the lines are still listed after the timetable
   * expires, with `runsOnDate` null.
   */
  private async load(date: IsoDate | undefined): Promise<LoadedFeed & { date: IsoDate }> {
    if (date) return this.feeds.forDate(date);
    return { ...(await this.feeds.current()), date: lisbonNow(this.now()).date };
  }

  async list(date?: IsoDate, { compact = false } = {}) {
    const d = await this.load(date);
    const lines = d.timetable.lines.map((l) => lineView(d.timetable, l, d.date));
    return { ...TIMETABLE_ONLY, feed: feedRef(d.feed), date: d.date, ...noticeField([d.date]), lines: compact ? lines.map(summary) : lines };
  }

  /** By short name or route id ("Bx" or "Bexp"), any case. */
  async get(id: string, date?: IsoDate) {
    const d = await this.load(date);
    const line = requireLine(id, d.timetable);
    return { ...TIMETABLE_ONLY, feed: feedRef(d.feed), date: d.date, ...noticeField([d.date]), line: lineView(d.timetable, line, d.date) };
  }
}
