/**
 * Service notices: what the operator has announced for special days. A notice informs, and marks as uncertain the
 * timetable times that the announced service contradicts. Only `days` changes which trips are listed, and a feed whose
 * service for a date already agrees with the announcement is not flagged.
 *
 * Three kinds (one notice can be several):
 * - `period`: anything announced from one instant to another (a strike, a closure). Answers about a service day it
 *   touches carry the text, until it ends: then it disappears by itself. The same shape in every operator's server.
 * - `rules`: which timetable services contradict what was announced for some dates.
 * - `days`: dates announced to run another day's timetable, which the feed does not know. `Timetable.servicesOn` then
 *   answers with the services of that other day.
 */
import { addDays, DAY_START, isLisbonDateTime, lisbonToEpoch, serviceDayStart } from "../lib/time.js";
import { NOTICES } from "./notices-data.js";
import type { IsoDate, Trip } from "./feed/types.js";

/**
 * Which calls of which trips contradict the announcement, on the service dates from `from` to `until`. Times are
 * "HH:mm" of the service date ("24:30" is 00:30 the next day). Every condition given must hold; with no time, the
 * whole trip is uncertain.
 */
export interface NoticeRule {
  from: IsoDate;
  until: IsoDate;
  /** Only these lines. */
  lines?: readonly string[];
  exceptLines?: readonly string[];
  /** Only trips whose service_id starts with this: a feed that carries another service for the day agrees. */
  service?: string;
  /** Trips leaving their first stop at or after this. */
  startFrom?: string;
  /** Trips leaving their first stop before this. */
  startBefore?: string;
  /** Calls later than this. */
  callsAfter?: string;
}

/** Lisbon wall-clock times, "YYYY-MM-DDTHH:mm": from `from` up to, not including, `until`. */
export interface NoticePeriod {
  from: string;
  until: string;
  /** Calls inside the period may not happen: marks them uncertain. Leave it out to only inform. */
  uncertain?: true;
  /** Only these line ids are marked uncertain; all of them without it. */
  lines?: readonly string[];
}

/** `date` runs the timetable of `as`, unless the feed already has something else than a `service` service for it. */
export interface NoticeDay {
  date: IsoDate;
  as: IsoDate;
  /** What the feed wrongly has on `date`: how the service_id starts. */
  service: string;
}

export interface Notice {
  id: string;
  sourceUrl: string;
  publishedAt: IsoDate;
  /** Portuguese, in our own words. */
  text: string;
  /** At least one of the three. */
  period?: NoticePeriod;
  rules?: readonly NoticeRule[];
  days?: readonly NoticeDay[];
}

/** What answers carry. */
export type NoticeRef = Pick<Notice, "text" | "sourceUrl" | "publishedAt">;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([0-3]\d|4[0-7]):[0-5]\d$/;
const TIMES = ["startFrom", "startBefore", "callsAfter"] as const;
const seconds = (hhmm: string) => Number(hhmm.slice(0, 2)) * 3600 + Number(hhmm.slice(3)) * 60;

/** Throws on anything malformed, unknown keys included: a typo must not silently switch a rule off. */
export function validateNotices(list: readonly Notice[]): void {
  const ids = new Set<string>();
  const check = (ok: unknown, what: string) => {
    if (!ok) throw new Error(`Invalid service notice: ${what}`);
  };
  const keys = (o: object, allowed: readonly string[], where: string) => {
    for (const k of Object.keys(o)) check(allowed.includes(k), `unknown key "${k}" in ${where}`);
  };
  const isDate = (d: string) => DATE.test(d) && new Date(`${d}T00:00:00Z`).toJSON()?.startsWith(d);
  for (const n of list) {
    keys(n, ["id", "sourceUrl", "publishedAt", "text", "period", "rules", "days"], n.id);
    check(n.id && !ids.has(n.id), `missing or repeated id "${n.id}"`);
    ids.add(n.id);
    check(URL.canParse(n.sourceUrl) && n.sourceUrl.startsWith("https://"), `${n.id}: sourceUrl`);
    check(isDate(n.publishedAt), `${n.id}: publishedAt`);
    check(n.text.trim(), `${n.id}: text`);
    check(n.period || n.rules?.length || n.days?.length, `${n.id}: no period, rules or days`);
    if (n.period) {
      const { from, until, uncertain, lines } = n.period;
      keys(n.period, ["from", "until", "uncertain", "lines"], `${n.id} period`);
      check(isLisbonDateTime(from) && isLisbonDateTime(until) && from < until, `${n.id}: period`);
      check(uncertain === undefined || uncertain === true, `${n.id}: period.uncertain`);
      check(lines === undefined || (uncertain && lines.length), `${n.id}: period.lines`);
    }
    for (const day of n.days ?? []) {
      const where = `${n.id} ${day.date}`;
      keys(day, ["date", "as", "service"], where);
      check(isDate(day.date) && isDate(day.as) && day.date !== day.as && day.service, `${where}: days`);
    }
    for (const rule of n.rules ?? []) {
      const where = `${n.id} ${rule.from}`;
      keys(rule, ["from", "until", "lines", "exceptLines", "service", ...TIMES], where);
      check(isDate(rule.from) && isDate(rule.until) && rule.from <= rule.until, `${where}: dates`);
      for (const k of TIMES) check(rule[k] === undefined || TIME.test(rule[k]), `${where}.${k} is not HH:mm`);
    }
  }
}

validateNotices(NOTICES);

const DAYS = new Map(NOTICES.flatMap((n) => n.days ?? []).map((d) => [d.date, d]));
/** The day whose timetable was announced for this date, if that is not the date's own. */
export const announcedDay = (date: IsoDate): NoticeDay | undefined => DAYS.get(date);

const rulesFor = (date: IsoDate) => NOTICES.flatMap((n) => n.rules ?? []).filter((r) => date >= r.from && date <= r.until);
const cache = new Map<IsoDate, NoticeRule[]>();
function rulesOn(date: IsoDate): NoticeRule[] {
  let rules = cache.get(date);
  if (!rules) {
    if (cache.size >= 64) cache.clear();
    cache.set(date, (rules = rulesFor(date)));
  }
  return rules;
}

const epoch = (local: string) => lisbonToEpoch(local.slice(0, 10), local.slice(11));
const PERIODS = NOTICES.flatMap((n) => (n.period ? [{ notice: n, ...n.period, fromMs: epoch(n.period.from), untilMs: epoch(n.period.until) }] : []));

/** Whether a period touches a service date, which goes from DAY_START to DAY_START. */
const touches = (p: { fromMs: number; untilMs: number }, date: IsoDate) =>
  p.fromMs < lisbonToEpoch(addDays(date, 1), DAY_START) && p.untilMs > lisbonToEpoch(date, DAY_START);

interface UncertainWindow {
  /** Seconds of the service date, as in the timetable. */
  from: number;
  until: number;
  lines?: readonly string[];
}
const windows = new Map<IsoDate, UncertainWindow[]>();
/** The uncertain periods in a service date's own time. Kept: every trip of the day asks. */
function uncertainOn(date: IsoDate): UncertainWindow[] {
  let found = windows.get(date);
  if (!found) {
    if (windows.size >= 64) windows.clear();
    const day = serviceDayStart(date);
    found = PERIODS.filter((p) => p.uncertain).map((p) => ({ from: (p.fromMs - day) / 1000, until: (p.untilMs - day) / 1000, lines: p.lines }));
    windows.set(date, found);
  }
  return found;
}

/** No notice cancels a trip: they only say what is uncertain. */
export const isRemoved = (_trip: Trip, _serviceDate: IsoDate): boolean => false;

/** The first call of a running trip that is uncertain: 0 for all of it, `stopIds.length` for none. */
export function uncertainFrom(trip: Trip, serviceDate: IsoDate): number {
  let from = trip.stopIds.length;
  const start = trip.departures[0]!;
  for (const r of rulesOn(serviceDate)) {
    if (r.lines && !r.lines.includes(trip.lineId)) continue;
    if (r.exceptLines?.includes(trip.lineId)) continue;
    if (r.service && !trip.serviceId.startsWith(r.service)) continue;
    if (r.startFrom && start < seconds(r.startFrom)) continue;
    if (r.startBefore && start >= seconds(r.startBefore)) continue;
    if (!r.callsAfter) return 0;
    const i = trip.departures.findIndex((t) => t > seconds(r.callsAfter!));
    if (i >= 0 && i < from) from = i;
  }
  for (const p of uncertainOn(serviceDate)) {
    if (p.lines && !p.lines.includes(trip.lineId)) continue;
    const i = trip.departures.findIndex((t) => t >= p.from && t < p.until);
    if (i >= 0 && i < from) from = i;
  }
  return from;
}

/** `{uncertain: true}` when the call at `index` is, else nothing: spread it into a row. */
export const uncertainFlag = (trip: Trip, serviceDate: IsoDate, index: number): { uncertain?: true } =>
  index >= uncertainFrom(trip, serviceDate) ? { uncertain: true } : {};

/** The notices with a rule or a day for any of these service dates, or a period that touches one and is not over at `now`. */
export function noticesFor(dates: Iterable<IsoDate>, now: number): NoticeRef[] {
  const all = [...new Set(dates)];
  const current = new Set(PERIODS.filter((p) => p.untilMs > now && all.some((d) => touches(p, d))).map((p) => p.notice));
  return NOTICES.filter((n) => current.has(n) || n.rules?.some((r) => all.some((d) => d >= r.from && d <= r.until)) || (!n.period && n.days?.some((r) => all.includes(r.date)))).map(({ text, sourceUrl, publishedAt }) => ({ text, sourceUrl, publishedAt }));
}

/** `{notices: [...]}` when there is one, else nothing: spread it into an answer. */
export function noticeField(dates: Iterable<IsoDate>, now: number): { notices?: NoticeRef[] } {
  const notices = noticesFor(dates, now);
  return notices.length ? { notices } : {};
}
