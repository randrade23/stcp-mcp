import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { feedOptionsFromEnv, FeedStore } from "./services/feed/index.js";
import { Fleet, liveOptionsFromEnv, LiveService } from "./services/live/index.js";

const port = Number(process.env.PORT ?? 8790);
const hostname = process.env.HOST ?? "127.0.0.1";
const feeds = new FeedStore(feedOptionsFromEnv());
// Connected from the start, so the fleet has filled in by the first question. STCP_LIVE=0 leaves it off.
const fleet = new Fleet(liveOptionsFromEnv());
fleet.start();
const app = createApp({ apiToken: process.env.STCP_API_TOKEN || undefined, feeds, live: new LiveService(fleet, feeds) });

// A feed kept on disk is read back before the first question.
await feeds.ready();

// Load early and keep checking, so the current timetable is already held if the portal replaces it with one that
// starts later. `refresh` never throws and does nothing for a source that is not due.
if (process.env.STCP_FEED_WARMUP !== "0") {
  void feeds.refresh();
  setInterval(() => void feeds.refresh(), 15 * 60 * 1000).unref();
}

const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
  console.log(`stcp api listening on http://${info.address}:${info.port}`);
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    fleet.stop();
    server.close(() => process.exit(0));
    // A client holding a connection open must not keep the process alive.
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
