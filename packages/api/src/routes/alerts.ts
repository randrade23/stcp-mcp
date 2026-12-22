/** Service changes from the operator's page. */
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import { validationHook } from "../lib/validate.js";
import { AlertService } from "../services/alerts.js";
import type { RouteDeps } from "./types.js";

const query = z.object({
  line: z.string().max(200).optional(),
  stop: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export function alertRoutes({ feeds, now }: RouteDeps, alerts = new AlertService(feeds, { now })): Hono {
  const routes = new Hono();
  routes.get("/alerts", zValidator("query", query, validationHook), async (c) => {
    const q = c.req.valid("query");
    return c.json(await alerts.list({ ...q, now: now() }));
  });
  return routes;
}
