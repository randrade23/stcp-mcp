/**
 * Service notices: rules that correct the timetable for dates the operator has announced as special. A rule only ever
 * REMOVES trips or marks calls as uncertain, never adds or moves one, so it stays harmless if the feed is later fixed.
 *
 * The rules are applied in `Timetable.runsOn`, which every answer goes through.
 */
import { NOTICES } from "./notices-data.js";
import type { IsoDate, Trip } from "./feed/types.js";

/** Times are "HH:mm" of the service date ("24:30" is 00:30 the next day). "Start" is a trip leaving its first stop. */
export interface NoticeRule {
  serviceDate: IsoDate;
  /** Trips starting after this do not run. */
  lastStart?: string;
  /** Trips starting before this do not run. */
  firstStart?: string;
  /** Replaces the two above for trips starting at that stop id. */
  stops?: Readonly<Record<string, { firstStart?: string; lastStart?: string }>>;
  uncertain?: {
    /** Trips that do run but start at or after this may not. */
    startFrom?: string;
    /** Trips that do run but start before this may not. */
    startBefore?: string;
    /** Calls later than this may not happen. */
    callsAfter?: string;
  };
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
const seconds = (hhmm: string) => Number(hhmm.slice(0, 2)) * 3600 + Number(hhmm.slice(3)) * 60;

/** Throws on anything malformed, unknown keys included: a typo must not silently switch a rule off. */
export function validateNotices(list: readonly Notice[]): void {
  const ids = new Set<string>();
  const check = (ok: unknown, what: string) => {
    if (!ok) throw new Error(`Invalid service notice: ${what}`);
  };
  const keys = (o: object, allowed: string[], where: string) => {
    for (const k of Object.keys(o)) check(allowed.includes(k), `unknown key "${k}" in ${where}`);
  };
  const isDate = (d: string) => DATE.test(d) && new Date(`${d}T00:00:00Z`).toJSON()?.startsWith(d);
  const times = (o: object, where: string) => {
    for (const [k, v] of Object.entries(o)) check(typeof v === "string" && TIME.test(v), `${where}.${k} is not HH:mm`);
  };
  for (const n of list) {
    keys(n, ["id", "sourceUrl", "publishedAt", "text", "rules"], n.id);
    check(n.id && !ids.has(n.id), `missing or repeated id "${n.id}"`);
    ids.add(n.id);
    check(URL.canParse(n.sourceUrl) && n.sourceUrl.startsWith("https://"), `${n.id}: sourceUrl`);
    check(isDate(n.publishedAt), `${n.id}: publishedAt`);
    check(n.text.trim(), `${n.id}: text`);
    check(n.rules.length, `${n.id}: no rules`);
    for (const { serviceDate, stops, uncertain, ...bounds } of n.rules) {
      const where = `${n.id} ${serviceDate}`;
      check(isDate(serviceDate), `${where}: serviceDate`);
      keys(bounds, ["firstStart", "lastStart"], where);
      times(bounds, where);
      for (const [stop, o] of Object.entries(stops ?? {})) {
        keys(o, ["firstStart", "lastStart"], `${where} stop ${stop}`);
        times(o, `${where} stop ${stop}`);
      }
      keys(uncertain ?? {}, ["startFrom", "startBefore", "callsAfter"], `${where} uncertain`);
      times(uncertain ?? {}, `${where} uncertain`);
    }
  }
}

validateNotices(NOTICES);

const rulesByDate = new Map<IsoDate, NoticeRule[]>();
for (const n of NOTICES) for (const r of n.rules) rulesByDate.set(r.serviceDate, [...(rulesByDate.get(r.serviceDate) ?? []), r]);

/** Whether a notice cancels this trip on this service date. */
export function isRemoved(trip: Trip, serviceDate: IsoDate): boolean {
  const rules = rulesByDate.get(serviceDate);
  if (!rules) return false;
  const start = trip.departures[0]!;
  return rules.some((r) => {
    const own = r.stops?.[trip.stopIds[0]!];
    const first = own?.firstStart ?? r.firstStart;
    const last = own?.lastStart ?? r.lastStart;
    return (first !== undefined && start < seconds(first)) || (last !== undefined && start > seconds(last));
  });
}

/** The first call of a running trip that is uncertain: 0 for all of it, `stopIds.length` for none. */
export function uncertainFrom(trip: Trip, serviceDate: IsoDate): number {
  let from = trip.stopIds.length;
  const start = trip.departures[0]!;
  for (const { uncertain: u } of rulesByDate.get(serviceDate) ?? []) {
    if (!u) continue;
    if ((u.startFrom && start >= seconds(u.startFrom)) || (u.startBefore && start < seconds(u.startBefore))) return 0;
    if (u.callsAfter) {
      const i = trip.departures.findIndex((t) => t > seconds(u.callsAfter!));
      if (i >= 0 && i < from) from = i;
    }
  }
  return from;
}

/** `{uncertain: true}` when the call at `index` is, else nothing: spread it into a row. */
export const uncertainFlag = (trip: Trip, serviceDate: IsoDate, index: number): { uncertain?: true } =>
  index >= uncertainFrom(trip, serviceDate) ? { uncertain: true } : {};

/** The notices with a rule for any of these service dates. */
export function noticesFor(dates: Iterable<IsoDate>): NoticeRef[] {
  const set = new Set(dates);
  return NOTICES.filter((n) => n.rules.some((r) => set.has(r.serviceDate))).map(({ text, sourceUrl, publishedAt }) => ({ text, sourceUrl, publishedAt }));
}

/** `{notices: [...]}` when there is one, else nothing: spread it into an answer. */
export function noticeField(dates: Iterable<IsoDate>): { notices?: NoticeRef[] } {
  const notices = noticesFor(dates);
  return notices.length ? { notices } : {};
}
