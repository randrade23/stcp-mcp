import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import { isTime } from "../lib/time.js";
import { dateParam, validationHook } from "../lib/validate.js";
import { PlannerService } from "../services/planner/service.js";
import type { RouteDeps } from "./types.js";

const end = z.string().min(1).max(200);
const options = {
  from: end,
  date: z.string().optional(),
  after: z.string().refine(isTime, "Expected HH:mm").optional(),
  maxTransfers: z.coerce.number().int().min(0).max(3).optional(),
  maxWalk: z.coerce.number().int().min(0).max(2000).optional(),
  limit: z.coerce.number().int().min(1).max(10).optional(),
};

export function planRoutes({ feeds, now, places, live }: RouteDeps): Hono {
  const planner = new PlannerService(feeds, now, places, live);
  const routes = new Hono();

  routes.get("/plan", zValidator("query", z.object({ ...options, to: end }), validationHook), async (c) => {
    const { date, maxWalk, ...q } = c.req.valid("query");
    return c.json(await planner.plan({ ...q, date: dateParam(date, now()), maxWalkM: maxWalk }));
  });

  routes.get(
    "/plan-many",
    zValidator(
      "query",
      // Repeated `to` parameters, one per destination.
      z.object({ ...options, to: z.union([end, z.array(end)]).transform((v) => (Array.isArray(v) ? v : [v])) }),
      validationHook,
    ),
    async (c) => {
      const { date, maxWalk, ...q } = c.req.valid("query");
      return c.json(await planner.planMany({ ...q, date: dateParam(date, now()), maxWalkM: maxWalk }));
    },
  );

  return routes;
}
