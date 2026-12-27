import { isHoliday } from "../../lib/holidays.js";
import { addDays } from "../../lib/time.js";
import { weekday } from "./calendar.js";
import type { IsoDate } from "./types.js";

/** How far back from a timetable's end a stand-in day is looked for. */
const LOOK_BACK_DAYS = 56;

/** The evenings before Christmas and New Year run a timetable of their own. */
const isEve = (date: IsoDate) => date.endsWith("-12-24") || date.endsWith("-12-31");

/**
 * The day of an ended timetable that says best what would run on a later `date`: the same weekday, or a Sunday for a
 * holiday. Of those in the timetable's last weeks, the latest one with the services most of them have, so that one odd
 * week (school holidays, a strike) does not become the rule. Null if the timetable has no such day.
 */
export function standInDay(date: IsoDate, from: IsoDate, until: IsoDate, servicesOn: (d: IsoDate) => ReadonlySet<string>): IsoDate | null {
  const wanted = isHoliday(date) ? 0 : weekday(date);
  const kinds = new Map<string, { latest: IsoDate; days: number }>();
  for (let i = 0, d = until; i < LOOK_BACK_DAYS && d >= from; i++, d = addDays(d, -1)) {
    if (weekday(d) !== wanted || isEve(d) || (wanted !== 0 && isHoliday(d))) continue;
    const services = servicesOn(d);
    if (!services.size) continue;
    // Some feeds have one service per date and write the date in its id.
    const kind = [...services].map((s) => s.replace(/20\d{6}/g, "")).sort().join("\n");
    const seen = kinds.get(kind);
    if (seen) seen.days++;
    else kinds.set(kind, { latest: d, days: 1 });
  }
  let best: { latest: IsoDate; days: number } | null = null;
  for (const k of kinds.values()) if (!best || k.days > best.days) best = k;
  return best?.latest ?? null;
}
