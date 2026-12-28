/** Stops and lines. */
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import { badRequest } from "../lib/errors.js";
import { dateParam, validationHook } from "../lib/validate.js";
import { LineService } from "../services/lines.js";
import { StopService } from "../services/stops.js";
import type { RouteDeps } from "./types.js";

const text = z.string().max(200);
const stopsQuery = z.object({
  query: text.optional(),
  // unir-mcp's filter. STCP's data cannot say which municipality a stop is in (its fare zones are not municipalities),
  // so it is refused: ignoring it would pass unfiltered results off as filtered.
  municipality: text.optional(),
  near: text.optional(),
  radius: z.coerce.number().int().min(50).max(5000).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
const dateQuery = z.object({ date: z.string().optional() });
const linesQuery = z.object({
  query: text.optional(),
  municipality: text.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

function noMunicipality(input: string | undefined) {
  if (input !== undefined) throw badRequest("MUNICIPALITY_NOT_SUPPORTED", "STCP's data does not say which municipality a stop is in. Use near (a stop name, stop id or \"lat,lon\") instead.");
}

export function networkRoutes({ feeds, now }: RouteDeps): Hono {
  const stops = new StopService(feeds);
  const lines = new LineService(feeds, now);
  const routes = new Hono();
  routes.get("/stops", zValidator("query", stopsQuery, validationHook), async (c) => {
    const q = c.req.valid("query");
    noMunicipality(q.municipality);
    return c.json(await stops.search({ query: q.query, near: q.near, radiusM: q.radius, limit: q.limit }));
  });
  routes.get("/stops/:id", async (c) => c.json(await stops.get(c.req.param("id"))));
  routes.get("/lines", zValidator("query", linesQuery, validationHook), async (c) => {
    const q = c.req.valid("query");
    noMunicipality(q.municipality);
    return c.json(await lines.list({ query: q.query, limit: q.limit }));
  });
  routes.get("/line-colors", async (c) => c.json(await lines.colors()));
  routes.get("/lines/:line", zValidator("query", dateQuery, validationHook), async (c) =>
    c.json(await lines.get(c.req.param("line"), dateParam(c.req.valid("query").date, now()))),
  );
  return routes;
}
