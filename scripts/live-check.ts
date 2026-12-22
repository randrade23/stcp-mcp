/**
 * Connects to the live sources for N seconds (default 60) and reports what arrived and how it matched the timetable.
 *   pnpm --filter @stcp-mcp/api exec tsx ../../scripts/live-check.ts [seconds]
 * Prints counts only. Exits 1 when no bus was heard.
 */
import { feedOptionsFromEnv, FeedStore } from "../packages/api/src/services/feed/index.js";
import { Fleet, liveOptionsFromEnv, LiveService } from "../packages/api/src/services/live/index.js";

const seconds = Number(process.argv[2] ?? 60);
if (!(seconds >= 1 && seconds <= 3600)) throw new Error("usage: live-check.ts [seconds, 1 to 3600]");

const feeds = new FeedStore(feedOptionsFromEnv());
const fleet = new Fleet(liveOptionsFromEnv());
const live = new LiveService(fleet, feeds);
// The live layer never holds a process open by itself.
const hold = setInterval(() => {}, 1000);

fleet.start();
await feeds.refresh();
const before = fleet.mqtt.counters.messages;
const began = Date.now();
await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
const rate = (fleet.mqtt.counters.messages - before) / ((Date.now() - began) / 1000);

const now = Date.now();
const snapshot = await live.snapshot(now);
const count = (keys: string[]) => keys.reduce<Record<string, number>>((all, k) => ({ ...all, [k]: (all[k] ?? 0) + 1 }), {});
const delays = snapshot.runs.flatMap((r) => (r.delaySeconds === null ? [] : [r.delaySeconds])).sort((a, b) => a - b);
console.log(
  JSON.stringify(
    {
      seconds,
      messagesPerSecond: Math.round(rate * 10) / 10,
      ...fleet.mqtt.counters,
      status: { ...snapshot.status, newestFixAt: undefined, newestFixAgeSeconds: snapshot.status.newestFixAt === null ? null : Math.round((now - snapshot.status.newestFixAt) / 1000) },
      vehicles: snapshot.runs.length,
      sources: count(snapshot.runs.map((r) => r.fix.source)),
      matches: count(snapshot.runs.map((r) => r.match)),
      withEta: snapshot.runs.filter((r) => r.etas.some((e) => e !== null)).length,
      withoutNextStop: snapshot.runs.filter((r) => r.reference && r.nextIndex === null).length,
      delaySeconds: delays.length ? { runs: delays.length, p10: delays[Math.floor(delays.length * 0.1)], median: delays[Math.floor(delays.length / 2)], p90: delays[Math.floor(delays.length * 0.9)] } : null,
      stopsWithArrivals: snapshot.byStop.size,
      matchesTimetable: snapshot.matchesTimetable,
    },
    null,
    1,
  ),
);
clearInterval(hold);
fleet.stop();
process.exit(snapshot.runs.length ? 0 : 1);
