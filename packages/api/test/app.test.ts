import { zValidator } from "@hono/zod-validator";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createApp } from "../src/app.js";
import { notFound, UpstreamError } from "../src/lib/errors.js";
import { dateParam, validationHook } from "../src/lib/validate.js";

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

describe("auth", () => {
  const app = () => createApp({ apiToken: "s3cret" });

  it("requires the bearer token outside the health endpoints", async () => {
    for (const headers of [undefined, { authorization: "Bearer wrong" }]) {
      const res = await app().request("/anything", { headers });
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error: { code: "UNAUTHORIZED" } });
    }
  });

  it("lets a request with the token through", async () => {
    const res = await app().request("/anything", { headers: { authorization: "Bearer s3cret" } });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
  });
});

describe("error shape", () => {
  const app = () => {
    const a = createApp();
    a.get("/missing", () => {
      throw notFound("STOP_NOT_FOUND", "No such stop.", { id: "x" });
    });
    a.get("/upstream", () => {
      throw new UpstreamError("The feed could not be read.", 500);
    });
    a.get("/q", zValidator("query", z.object({ n: z.coerce.number().int() }), validationHook), (c) => c.json(c.req.valid("query")));
    a.get("/date", (c) => c.json({ date: dateParam(c.req.query("date"), Date.parse("2026-12-07T08:00:00Z")) }));
    return a;
  };
  const get = async (path: string) => {
    const res = await app().request(path);
    return { status: res.status, body: await res.json() };
  };

  it("maps errors to {error:{code,message,details}}", async () => {
    expect(await get("/missing")).toEqual({ status: 404, body: { error: { code: "STOP_NOT_FOUND", message: "No such stop.", details: { id: "x" } } } });
    expect(await get("/upstream")).toMatchObject({ status: 502, body: { error: { code: "UPSTREAM_ERROR", details: { upstreamStatus: 500 } } } });
    expect(await get("/q?n=a")).toMatchObject({ status: 400, body: { error: { code: "INVALID_REQUEST" } } });
    expect(await get("/date?date=2026-02-30")).toMatchObject({ status: 400, body: { error: { code: "INVALID_DATE" } } });
    expect(await get("/date?date=tomorrow")).toEqual({ status: 200, body: { date: "2026-12-08" } });
  });
});
