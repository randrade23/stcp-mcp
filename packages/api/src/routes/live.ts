/** The buses on the road. */
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import { validationHook } from "../lib/validate.js";
import { vehicleList } from "../services/vehicles.js";
import type { RouteDeps } from "./types.js";

const text = z.string().max(200).optional();

export function liveRoutes({ feeds, now, live }: RouteDeps): Hono {
  const routes = new Hono();
  routes.get("/vehicles", zValidator("query", z.object({ line: text, vehicleId: text }), validationHook), async (c) =>
    c.json(await vehicleList(feeds, live, c.req.valid("query"), now())),
  );
  return routes;
}
