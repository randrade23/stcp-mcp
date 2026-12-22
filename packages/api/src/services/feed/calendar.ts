import { addDays } from "../../lib/time.js";
import type { IsoDate } from "./types.js";

export interface CalendarRow {
  serviceId: string;
  /** Sunday first, as Date#getUTCDay. */
  days: readonly boolean[];
  start: IsoDate;
  end: IsoDate;
}

export interface CalendarException {
  serviceId: string;
  date: IsoDate;
  added: boolean;
}

export const weekday = (date: IsoDate) => new Date(`${date}T00:00:00Z`).getUTCDay();
const isSundayOnly = (r: CalendarRow) => r.days.every((on, d) => on === (d === 0));
const isMondayToFridayOnly = (r: CalendarRow) => !r.days[0] && !r.days[6] && r.days.some(Boolean);

export interface HolidayOverride {
  date: IsoDate;
  serviceId: string;
}

/**
 * Which services run on a date: calendar.txt, then calendar_dates.txt, then one correction.
 *
 * The correction (holiday rule): the operator swaps a weekday holiday to the Sunday timetable in calendar_dates.txt
 * but has left the weekday express running. Its official timetable shows no express on "Sundays & Holidays". So a
 * service is ignored on a date when ALL of these hold, with no dates or ids built in:
 *  1. the date is Monday to Friday;
 *  2. the feed itself treats it as a holiday: it adds a Sunday-only service and removes a Monday-to-Friday one;
 *  3. the service is Monday-to-Friday only and survived the exceptions;
 *  4. none of its lines has any trip in a Sunday-only service (the feed never runs them on Sundays).
 */
export class ServiceCalendar {
  private readonly rows: Map<string, CalendarRow>;
  private readonly exceptions = new Map<IsoDate, CalendarException[]>();
  private readonly sundayLines = new Set<string>();

  constructor(
    rows: CalendarRow[],
    exceptions: CalendarException[],
    /** service -> lines it has trips on. A service not in here has no trips. */
    private readonly serviceLines: ReadonlyMap<string, ReadonlySet<string>>,
  ) {
    this.rows = new Map(rows.map((r) => [r.serviceId, r]));
    for (const e of exceptions) {
      const list = this.exceptions.get(e.date);
      if (list) list.push(e);
      else this.exceptions.set(e.date, [e]);
    }
    for (const r of this.rows.values()) if (isSundayOnly(r)) for (const l of serviceLines.get(r.serviceId) ?? []) this.sundayLines.add(l);
  }

  /** Services with trips running on `date`, plus those the holiday rule removed. */
  on(date: IsoDate): { services: Set<string>; dropped: string[] } {
    const services = new Set<string>();
    const day = weekday(date);
    for (const r of this.rows.values()) if (date >= r.start && date <= r.end && r.days[day]) services.add(r.serviceId);
    let addsSunday = false;
    let removesWeekday = false;
    for (const e of this.exceptions.get(date) ?? []) {
      const row = this.rows.get(e.serviceId);
      if (e.added) services.add(e.serviceId);
      else services.delete(e.serviceId);
      if (row && e.added && isSundayOnly(row)) addsSunday = true;
      if (row && !e.added && isMondayToFridayOnly(row)) removesWeekday = true;
    }
    for (const id of services) if (!this.serviceLines.has(id)) services.delete(id);

    const dropped: string[] = [];
    if (day >= 1 && day <= 5 && addsSunday && removesWeekday) {
      for (const id of services) {
        const row = this.rows.get(id);
        if (!row || !isMondayToFridayOnly(row)) continue;
        if ([...this.serviceLines.get(id)!].some((l) => this.sundayLines.has(l))) continue;
        services.delete(id);
        dropped.push(id);
      }
    }
    return { services, dropped: dropped.sort() };
  }

  /** First and last date any service with trips is scheduled or added; null if there is none. */
  range(): { from: IsoDate; until: IsoDate } | null {
    let from: IsoDate | undefined;
    let until: IsoDate | undefined;
    const see = (a: IsoDate, b: IsoDate) => {
      if (!from || a < from) from = a;
      if (!until || b > until) until = b;
    };
    for (const r of this.rows.values()) if (this.serviceLines.has(r.serviceId) && r.days.some(Boolean)) see(r.start, r.end);
    for (const list of this.exceptions.values()) for (const e of list) if (e.added && this.serviceLines.has(e.serviceId)) see(e.date, e.date);
    return from && until ? { from, until } : null;
  }

  /** Every correction the holiday rule makes between two dates. */
  holidayOverrides(from: IsoDate, until: IsoDate): HolidayOverride[] {
    const out: HolidayOverride[] = [];
    for (const date of [...this.exceptions.keys()].sort()) {
      if (date < from || date > until) continue;
      for (const serviceId of this.on(date).dropped) out.push({ date, serviceId });
    }
    return out;
  }

  /** Services named by calendar_dates.txt that have neither a calendar.txt row nor any trip. */
  undefinedServices(): string[] {
    const out = new Set<string>();
    for (const list of this.exceptions.values()) {
      for (const e of list) if (!this.rows.has(e.serviceId) && !this.serviceLines.has(e.serviceId)) out.add(e.serviceId);
    }
    return [...out].sort();
  }

  /** Services with trips that no calendar entry ever switches on. */
  neverRunServices(): string[] {
    const added = new Set<string>();
    for (const list of this.exceptions.values()) for (const e of list) if (e.added) added.add(e.serviceId);
    return [...this.serviceLines.keys()].filter((id) => !this.rows.has(id) && !added.has(id)).sort();
  }
}

/** All dates from `from` to `until`, inclusive. */
export function* datesBetween(from: IsoDate, until: IsoDate): Generator<IsoDate> {
  for (let d = from; d <= until; d = addDays(d, 1)) yield d;
}
