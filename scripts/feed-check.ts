/**
 * Daily health check of the timetable source, using the API's own code. Run with `pnpm feed-check`.
 * Exit code 1 with a one-line reason if discovery or parsing breaks, too few days remain or the schema changed.
 */
import { appendFileSync } from "node:fs";
import { checkFeeds, feedOptionsFromEnv } from "../packages/api/src/services/feed/index.js";

const result = await checkFeeds(feedOptionsFromEnv());
console.log(result.summary);
console.log(result.reason);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, result.summary);
if (!result.ok) {
  // The reason can quote the feed: keep it from being read as workflow commands.
  if (process.env.GITHUB_ACTIONS) console.log(`::error title=Feed check::${result.reason.replace(/%/g, "%25").replace(/[\r\n]+/g, " ")}`);
  process.exitCode = 1;
}
