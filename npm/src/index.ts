#!/usr/bin/env node
import { createApp } from "../../packages/api/src/app.js";
import { FeedStore, feedOptionsFromEnv } from "../../packages/api/src/services/feed/index.js";
import { Fleet, LiveService, liveOptionsFromEnv } from "../../packages/api/src/services/live/index.js";
import { ApiClient } from "../../packages/mcp/src/api-client.js";
import { runMcp } from "../../packages/mcp/src/run.js";

async function embeddedClient(): Promise<ApiClient> {
  const feeds = new FeedStore(feedOptionsFromEnv());
  const fleet = new Fleet(liveOptionsFromEnv());
  await feeds.ready();
  fleet.start();
  process.stdin.once("end", () => fleet.stop());
  const app = createApp({ feeds, live: new LiveService(fleet, feeds) });
  if (process.env.STCP_FEED_WARMUP !== "0") {
    void feeds.refresh();
    setInterval(() => void feeds.refresh(), 15 * 60 * 1000).unref();
  }
  return new ApiClient("http://in-process", undefined, async (url, init) => {
    const signal = init?.signal;
    if (!signal) return app.request(url, init);

    // In-process routing receives the signal, but a handler may not honor it.
    signal.throwIfAborted();
    let abort: (() => void) | undefined;
    const timeout = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      return await Promise.race([app.request(url, init), timeout]);
    } finally {
      if (abort) signal.removeEventListener("abort", abort);
    }
  });
}

const url = process.env.STCP_API_URL;
const api = url ? new ApiClient(url, process.env.STCP_API_TOKEN || undefined) : await embeddedClient();
await runMcp(api);
