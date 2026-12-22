/** Stops and lines. */
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import { dateParam, validationHook } from "../lib/validate.js";
import { LineService } from "../services/lines.js";
import { StopService } from "../services/stops.js";
import type { RouteDeps } from "./types.js";

const text = z.string().max(200);
const stopsQuery = z.object({
  query: text.optional(),
  near: text.optional(),
  radius: z.coerce.number().int().min(50).max(5000).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
const dateQuery = z.object({ date: z.string().optional() });
// "1": lines with their ends and headsigns only, without the stop lists.
const linesQuery = dateQuery.extend({ compact: z.enum(["0", "1"]).optional() });

export function networkRoutes({ feeds, now, places }: RouteDeps): Hono {
  const stops = new StopService(feeds, places);
  const lines = new LineService(feeds, now);
  // Without a date the answer must outlive the timetable, so "no date" is not turned into today here.
  const date = (input: string | undefined) => (input ? dateParam(input, now()) : undefined);

  const routes = new Hono();
  routes.get("/stops", zValidator("query", stopsQuery, validationHook), async (c) => {
    const q = c.req.valid("query");
    return c.json(await stops.search({ query: q.query, near: q.near, radiusM: q.radius, limit: q.limit }));
  });
  routes.get("/stops/:id", async (c) => c.json(await stops.get(c.req.param("id"))));
  routes.get("/lines", zValidator("query", linesQuery, validationHook), async (c) => {
    const q = c.req.valid("query");
    return c.json(await lines.list(date(q.date), { compact: q.compact === "1" }));
  });
  routes.get("/lines/:line", zValidator("query", dateQuery, validationHook), async (c) =>
    c.json(await lines.get(c.req.param("line"), date(c.req.valid("query").date))),
  );
  return routes;
}
