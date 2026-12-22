/** Departures, line schedules and trips, all by the timetable. */
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import { isTime } from "../lib/time.js";
import { dateParam, validationHook } from "../lib/validate.js";
import { departureBoard } from "../services/departures.js";
import { compactSchedule, lineSchedule } from "../services/schedule.js";
import { tripDetail } from "../services/trips.js";
import type { RouteDeps } from "./types.js";

const date = z.string().optional();
const direction = z
  .enum(["0", "1"], "direction must be 0 or 1")
  .transform((v) => Number(v) as 0 | 1)
  .optional();
const after = z.string().refine(isTime, "after must be HH:mm").optional();
const limit = z
  .string()
  .regex(/^([1-9]\d?|100)$/, "limit must be an integer from 1 to 100")
  .transform(Number)
  .optional();

export function timetableRoutes({ feeds, now }: RouteDeps) {
  const routes = new Hono();

  routes.get("/stops/:id/departures", zValidator("query", z.object({ date, after, line: z.string().optional(), direction, to: z.string().optional(), limit }), validationHook), async (c) => {
    const q = c.req.valid("query");
    const t = now();
    return c.json(
      await departureBoard(feeds, c.req.param("id"), dateParam(q.date, t), { after: q.after, line: q.line, direction: q.direction, to: q.to, limit: q.limit, now: t }),
    );
  });

  routes.get("/lines/:line/schedule", zValidator("query", z.object({ date, direction, stop: z.string().optional(), compact: z.enum(["0", "1"]).optional() }), validationHook), async (c) => {
    const q = c.req.valid("query");
    const schedule = await lineSchedule(feeds, c.req.param("line"), dateParam(q.date, now()), { direction: q.direction, stop: q.stop });
    return c.json(q.compact === "1" ? compactSchedule(schedule) : schedule);
  });

  routes.get("/trips/:tripId", zValidator("query", z.object({ date }), validationHook), async (c) => {
    const q = c.req.valid("query");
    const t = now();
    return c.json(await tripDetail(feeds, c.req.param("tripId"), dateParam(q.date, t), { now: t, dateGiven: !!q.date }));
  });

  return routes;
}
