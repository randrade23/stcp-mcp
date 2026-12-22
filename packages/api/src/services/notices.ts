/**
 * Service notices: what the operator has announced for special days. A notice informs, and marks as uncertain the
 * timetable times that the announced service contradicts. It never removes a trip or invents one, and a feed whose
 * service for a date already agrees with the announcement is not flagged.
 */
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

export interface Notice {
  id: string;
  sourceUrl: string;
  publishedAt: IsoDate;
  /** Portuguese, in our own words. */
  text: string;
  rules: readonly NoticeRule[];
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
    keys(n, ["id", "sourceUrl", "publishedAt", "text", "rules"], n.id);
    check(n.id && !ids.has(n.id), `missing or repeated id "${n.id}"`);
    ids.add(n.id);
    check(URL.canParse(n.sourceUrl) && n.sourceUrl.startsWith("https://"), `${n.id}: sourceUrl`);
    check(isDate(n.publishedAt), `${n.id}: publishedAt`);
    check(n.text.trim(), `${n.id}: text`);
    check(n.rules.length, `${n.id}: no rules`);
    for (const rule of n.rules) {
      const where = `${n.id} ${rule.from}`;
      keys(rule, ["from", "until", "lines", "exceptLines", "service", ...TIMES], where);
      check(isDate(rule.from) && isDate(rule.until) && rule.from <= rule.until, `${where}: dates`);
      for (const k of TIMES) check(rule[k] === undefined || TIME.test(rule[k]), `${where}.${k} is not HH:mm`);
    }
  }
}

validateNotices(NOTICES);

const rulesFor = (date: IsoDate) => NOTICES.flatMap((n) => n.rules).filter((r) => date >= r.from && date <= r.until);
const cache = new Map<IsoDate, NoticeRule[]>();
function rulesOn(date: IsoDate): NoticeRule[] {
  let rules = cache.get(date);
  if (!rules) {
    if (cache.size >= 64) cache.clear();
    cache.set(date, (rules = rulesFor(date)));
  }
  return rules;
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
  return from;
}

/** `{uncertain: true}` when the call at `index` is, else nothing: spread it into a row. */
export const uncertainFlag = (trip: Trip, serviceDate: IsoDate, index: number): { uncertain?: true } =>
  index >= uncertainFrom(trip, serviceDate) ? { uncertain: true } : {};

/** The notices with a rule for any of these service dates. */
export function noticesFor(dates: Iterable<IsoDate>): NoticeRef[] {
  const all = [...dates];
  return NOTICES.filter((n) => n.rules.some((r) => all.some((d) => d >= r.from && d <= r.until))).map(({ text, sourceUrl, publishedAt }) => ({ text, sourceUrl, publishedAt }));
}

/** `{notices: [...]}` when there is one, else nothing: spread it into an answer. */
export function noticeField(dates: Iterable<IsoDate>): { notices?: NoticeRef[] } {
  const notices = noticesFor(dates);
  return notices.length ? { notices } : {};
}
