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

/** Which services run on a date: calendar.txt (only a header in STCP's feed), then calendar_dates.txt, which does it all. */
export class ServiceCalendar {
  private readonly rows: Map<string, CalendarRow>;
  private readonly exceptions = new Map<IsoDate, CalendarException[]>();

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
  }

  /** Services with trips running on `date`. */
  on(date: IsoDate): Set<string> {
    const services = new Set<string>();
    const day = weekday(date);
    for (const r of this.rows.values()) if (date >= r.start && date <= r.end && r.days[day]) services.add(r.serviceId);
    for (const e of this.exceptions.get(date) ?? []) {
      if (e.added) services.add(e.serviceId);
      else services.delete(e.serviceId);
    }
    for (const id of services) if (!this.serviceLines.has(id)) services.delete(id);
    return services;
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
