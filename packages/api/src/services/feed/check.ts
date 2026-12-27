import { cmp } from "../../lib/text.js";
import { addDays, lisbonNow } from "../../lib/time.js";
import { FeedStore, type FeedStoreOptions } from "./store.js";

/** The check fails when fewer than this many days, today included, have a timetable. */
export const MIN_DAYS = 5;

/** The columns of each file we read, as STCP publishes them (checked live 2026-12-22). */
export const EXPECTED_SCHEMA: Readonly<Record<string, string>> = {
  "calendar.txt": "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date",
  "calendar_dates.txt": "service_id,date,exception_type",
  "feed_info.txt": "feed_publisher_name,feed_publisher_url,feed_lang,feed_start_date,feed_end_date,feed_contact_email,feed_contact_url,feed_version",
  "routes.txt": "agency_id,route_id,route_short_name,route_type,route_long_name,route_url,route_color,route_text_color,route_sort_order",
  "stop_times.txt": "shape_dist_traveled,trip_id,arrival_time,departure_time,stop_id,stop_sequence,timepoint",
  "stops.txt": "stop_lat,stop_lon,stop_id,stop_code,stop_name,zone_id,stop_url",
  "trips.txt": "route_id,service_id,trip_id,trip_headsign,wheelchair_accessible,block_id,direction_id,shape_id",
};

/** What changed against the expected files and columns, in any order; empty if nothing did. */
export function schemaChanges(columns: Readonly<Record<string, string>>, expected: Readonly<Record<string, string>>): string[] {
  const names = (s: string | undefined) => (s ? s.split(",").map((c) => c.trim().replace(/^"|"$/g, "")) : []);
  return [...new Set([...Object.keys(expected), ...Object.keys(columns)])].sort(cmp).flatMap((file) => {
    if (!(file in columns)) return [`${file} is gone`];
    if (!(file in expected)) return [`${file} is new`];
    const now = names(columns[file]);
    const then = names(expected[file]);
    const gone = then.filter((c) => !now.includes(c));
    const added = now.filter((c) => !then.includes(c));
    return [...(gone.length ? [`${file} lost ${gone.join(", ")}`] : []), ...(added.length ? [`${file} gained ${added.join(", ")}`] : [])];
  });
}

export interface CheckResult {
  ok: boolean;
  /** One line. */
  reason: string;
  /** Markdown for the job summary. */
  summary: string;
}

/** Uncovered days listed with the old day that stands in for them. */
const STAND_INS_LISTED = 7;

/** Loads every source with the API's own code: discovery and parsing must work, with enough days left and the same schema. */
export async function checkFeeds(options: FeedStoreOptions = {}, expected = EXPECTED_SCHEMA): Promise<CheckResult> {
  const now = options.now ?? Date.now;
  // Never from a disk copy: the check is about the sources themselves.
  const store = new FeedStore({ ...options, dataDir: undefined });
  const statuses = await store.refresh();
  const today = lisbonNow(now()).date;
  let days = 0;
  while (days < 366 && store.peek(addDays(today, days))) days++;

  const failed = statuses.filter((s) => !s.ok);
  const loaded = store.loaded();
  // The newest portal file is the one whose shape tells what is to come.
  const portal = loaded.find((l) => l.feed.source === "portal");
  const changes = portal ? schemaChanges(portal.timetable.columns, expected) : [];
  let ok = true;
  let reason = `OK: ${days} days of timetable from ${today}.`;
  if (failed.length) {
    ok = false;
    reason = `FAIL: ${failed.map((s) => `${s.source}: ${s.error}`).join("; ")}`;
  } else if (days < MIN_DAYS) {
    ok = false;
    reason = `FAIL: only ${days} days of timetable remain from ${today} (need ${MIN_DAYS}).`;
  } else if (changes.length) {
    ok = false;
    reason = `FAIL: the feed's schema changed: ${changes.join("; ")}.`;
  }

  const lines = [`## Feed check ${today}`, "", reason, "", "| source | state |", "|---|---|"];
  for (const s of statuses) lines.push(`| ${s.source} | ${s.ok ? "ok" : s.error} |`);
  lines.push("", "| source | published | valid | stops | lines | trips |", "|---|---|---|---|---|---|");
  for (const { feed: f, timetable: t } of loaded) {
    lines.push(`| ${f.source} | ${f.publishedAt} | ${f.validFrom} to ${f.validUntil} | ${t.stops.length} | ${t.lines.length} | ${t.trips.length} |`);
  }
  // For a person to judge: these days do not count above.
  lines.push("", "First days with no timetable, and what stands in:", "", "| date | answered as | services | trips |", "|---|---|---|---|");
  for (let i = 0; i < STAND_INS_LISTED; i++) {
    const date = addDays(today, days + i);
    const t = store.standIn(date)?.timetable;
    const services = t ? [...t.servicesOn(date)].sort().join(", ").replaceAll("|", "\\|") : "";
    lines.push(t ? `| ${date} | ${t.standInFor(date)} | ${services} | ${t.tripsOn(date).length} |` : `| ${date} | nothing | | |`);
  }
  for (const { feed: f } of loaded) if (f.warnings.length) lines.push("", `Warnings (${f.source}):`, ...f.warnings.map((w) => `- ${w}`));
  return { ok, reason, summary: `${lines.join("\n")}\n` };
}
