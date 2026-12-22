/**
 * Daily health check of the data sources, using the API's own code. Run with `pnpm feed-check`.
 * Two checks, both always run; exit code 1 with a one-line reason if either fails:
 *  - the timetable: discovery or parsing breaks, or too few days remain;
 *  - the news: an unreviewed notice about service, or a news page that cannot be understood.
 */
import { appendFileSync } from "node:fs";
import { checkFeeds, feedOptionsFromEnv } from "../packages/api/src/services/feed/index.js";
import { checkNews } from "../packages/api/src/services/news.js";
import reviewed from "./reviewed-news.json" with { type: "json" };

const checks = [
  ["Feed check", () => checkFeeds(feedOptionsFromEnv())],
  ["News check", () => checkNews({ reviewed: reviewed.map((r) => r.id) })],
] as const;

for (const [name, run] of checks) {
  const result = await run();
  console.log(result.summary);
  console.log(result.reason);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, result.summary);
  if (!result.ok) {
    // The operator's titles are in the reason: keep them from being read as workflow commands.
    if (process.env.GITHUB_ACTIONS) console.log(`::error title=${name}::${result.reason.replace(/%/g, "%25").replace(/[\r\n]+/g, " ")}`);
    process.exitCode = 1;
  }
}
