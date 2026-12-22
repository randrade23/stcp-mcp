import { addDays, lisbonNow } from "../../lib/time.js";
import { FeedStore, type FeedStoreOptions } from "./store.js";

/** The check fails when fewer than this many days, today included, have a timetable. */
export const MIN_DAYS = 7;

export interface CheckResult {
  ok: boolean;
  /** One line. */
  reason: string;
  /** Markdown for the job summary. */
  summary: string;
}

/** Loads every source with the API's own code: discovery and parsing must work, with enough days left. */
export async function checkFeeds(options: FeedStoreOptions = {}): Promise<CheckResult> {
  const now = options.now ?? Date.now;
  // Never from a disk copy: the check is about the sources themselves.
  const store = new FeedStore({ ...options, dataDir: undefined });
  const statuses = await store.refresh({ portal: true });
  const today = lisbonNow(now()).date;
  let days = 0;
  while (days < 366 && store.peek(addDays(today, days))) days++;

  // The portal is only a fallback: its failure is reported but does not fail the check by itself.
  const failed = statuses.filter((s) => !s.ok && s.source !== "portal");
  let ok = true;
  let reason = `OK: ${days} days of timetable from ${today}.`;
  if (failed.length) {
    ok = false;
    reason = `FAIL: ${failed.map((s) => `${s.source}: ${s.error}`).join("; ")}`;
  } else if (days < MIN_DAYS) {
    ok = false;
    reason = `FAIL: only ${days} days of timetable remain from ${today} (need ${MIN_DAYS}).`;
  }

  const lines = [`## Feed check ${today}`, "", reason, "", "| source | state |", "|---|---|"];
  for (const s of statuses) lines.push(`| ${s.source} | ${s.ok ? "ok" : s.error} |`);
  lines.push("", "| source | published | valid | stops | lines | trips |", "|---|---|---|---|---|---|");
  const loaded = store.loaded();
  for (const { feed: f, timetable: t } of loaded) {
    lines.push(`| ${f.source} | ${f.publishedAt} | ${f.validFrom} to ${f.validUntil} | ${t.stops.length} | ${t.lines.length} | ${t.trips.length} |`);
  }
  for (const { feed: f } of loaded) if (f.warnings.length) lines.push("", `Warnings (${f.source}):`, ...f.warnings.map((w) => `- ${w}`));
  return { ok, reason, summary: `${lines.join("\n")}\n` };
}
