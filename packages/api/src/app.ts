import { createHash, timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { routePath } from "hono/route";
import { AppError, UpstreamError } from "./lib/errors.js";
import { logRequestError } from "./lib/log.js";
import type { RouteDeps } from "./routes/types.js";
import { feedOptionsFromEnv, FeedStore } from "./services/feed/index.js";
import { emptySnapshot, type LiveData } from "./services/live/types.js";
import { PlaceService } from "./services/places.js";

// Route modules, one import each (see routes/types.ts). Keep each under its own heading to avoid merge conflicts.
// Stops and lines:
import { networkRoutes } from "./routes/network.js";

// Departures, schedules, trips:
import { timetableRoutes } from "./routes/timetables.js";

// Planner:
import { planRoutes } from "./routes/plan.js";

// Vehicles:
import { liveRoutes } from "./routes/live.js";

// Service changes:
import { alertRoutes } from "./routes/alerts.js";

export interface AppDeps {
  /** Optional shared secret; when set, requests must send `Authorization: Bearer <token>`. */
  apiToken?: string;
  /** Defaults to a store configured from the environment. It fetches nothing until a request needs it. */
  feeds?: FeedStore;
  /** The buses on the road; without it, answers come from the timetable alone. */
  live?: LiveData;
  now?: () => number;
}

export function createApp(deps: AppDeps = {}) {
  const app = new Hono();

  const started = new WeakMap<Request, number>();
  app.use("*", async (c, next) => {
    started.set(c.req.raw, Date.now());
    await next();
  });
  // Server-side failures are logged as metadata only (see lib/log.ts); never the error object or the URL.
  const fail = (err: unknown, c: Context, status: number) => {
    logRequestError({ route: routePath(c), method: c.req.method, status, durationMs: Date.now() - (started.get(c.req.raw) ?? Date.now()), err });
  };

  app.onError((err, c) => {
    if (err instanceof AppError) {
      if (err.status >= 500) fail(err, c, err.status);
      return c.json({ error: { code: err.code, message: err.message, details: err.details } }, err.status);
    }
    if (err instanceof UpstreamError) {
      fail(err, c, 502);
      return c.json({ error: { code: "UPSTREAM_ERROR", message: err.message, details: { upstreamStatus: err.upstreamStatus } } }, 502);
    }
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      fail(err, c, 504);
      return c.json({ error: { code: "UPSTREAM_TIMEOUT", message: "A data source did not answer in time." } }, 504);
    }
    fail(err, c, 500);
    return c.json({ error: { code: "INTERNAL", message: "Internal error." } }, 500);
  });

  app.notFound((c) => c.json({ error: { code: "NOT_FOUND", message: "No such endpoint." } }, 404));

  app.get("/health", (c) => c.json({ ok: true }));
  // Liveness only: never touches a data source, so it answers before any timetable is loaded.
  app.get("/healthz", (c) => c.json({ ok: true }));

  if (deps.apiToken) {
    // Compared as digests: equal lengths, and the time taken says nothing about the token.
    const digest = (s: string) => createHash("sha256").update(s).digest();
    const want = digest(`Bearer ${deps.apiToken}`);
    app.use("*", async (c, next) => {
      if (!timingSafeEqual(digest(c.req.header("authorization") ?? ""), want)) {
        return c.json({ error: { code: "UNAUTHORIZED", message: "Missing or invalid bearer token." } }, 401);
      }
      await next();
    });
  }

  const now = deps.now ?? Date.now;
  const feeds = deps.feeds ?? new FeedStore({ ...feedOptionsFromEnv(), now });
  const live = deps.live ?? { snapshot: async (at: number) => emptySnapshot(at) };
  const routeDeps: RouteDeps = { feeds, now, places: new PlaceService(feeds, { now }), live };

  // Domain routes, one `app.route("/", xRoutes(routeDeps))` each, under its heading (see docs/plan.md).
  // Stops and lines:
  app.route("/", networkRoutes(routeDeps));

  // Departures, schedules, trips:
  app.route("/", timetableRoutes(routeDeps));

  // Planner:
  app.route("/", planRoutes(routeDeps));

  // Vehicles:
  app.route("/", liveRoutes(routeDeps));

  // Service changes:
  app.route("/", alertRoutes(routeDeps));

  return app;
}
