import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { errorMeta } from "../src/lib/log.js";

const LAT = "41.1839";
const LON = "-8.5381";
const NEAR = `/probe?latitude=${LAT}&longitude=${LON}`;

let lines: string[];
beforeEach(() => {
  lines = [];
  const grab = (...args: unknown[]) => void lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a) + String((a as Error)?.stack ?? ""))).join(" "));
  for (const m of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, m).mockImplementation(grab);
  vi.spyOn(process.stdout, "write").mockImplementation((s) => (grab(String(s)), true));
  vi.spyOn(process.stderr, "write").mockImplementation((s) => (grab(String(s)), true));
});
afterEach(() => vi.restoreAllMocks());

/** The app with throwaway routes that fail the way a handler might. */
function appThrowing(err?: unknown) {
  const app = createApp();
  const handle = () => {
    if (err) throw err;
    return new Response("{}");
  };
  app.get("/probe", handle);
  app.get("/probe/:id/board", handle);
  return app;
}
const echoes = (s: string) => /41\.18|8\.53|latitude|longitude/.test(s);

describe("logs carry metadata only", () => {
  it("logs nothing on success or for an unknown path, whatever the arguments", async () => {
    expect((await appThrowing().request(NEAR)).status).toBe(200);
    expect((await appThrowing().request(`/nope?latitude=${LAT}`)).status).toBe(404);
    expect(lines).toEqual([]);
  });

  it("an unexpected error whose message echoes the arguments logs only name, code, route, status and duration", async () => {
    const boom = Object.assign(new Error(`fetch failed: ${NEAR}`), { code: "ECONNRESET", cause: new Error(`${LAT},${LON}`) });
    const res = await appThrowing(boom).request(NEAR);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: { code: "INTERNAL", message: "Internal error." } });
    expect(lines).toHaveLength(1);
    expect(echoes(lines[0]!)).toBe(false);
    const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(entry).toMatchObject({ route: "/probe", method: "GET", status: 500, error: { name: "Error", code: "ECONNRESET" } });
    expect(typeof entry.durationMs).toBe("number");
    expect(Object.keys(entry).sort()).toEqual(["durationMs", "error", "level", "method", "msg", "route", "status"]);
  });

  it("an upstream timeout is logged as metadata", async () => {
    const err = Object.assign(new Error(`timed out ${LAT},${LON}`), { name: "TimeoutError" });
    const res = await appThrowing(err).request(NEAR);
    expect(res.status).toBe(504);
    expect(echoes(lines.join("\n"))).toBe(false);
    expect(JSON.parse(lines[0]!)).toMatchObject({ status: 504, error: { name: "TimeoutError" } });
  });

  it("logs the route pattern, not path parameters", async () => {
    const res = await appThrowing(new Error("x")).request("/probe/5726/board");
    expect(res.status).toBe(500);
    expect(JSON.parse(lines[0]!).route).toBe("/probe/:id/board");
  });

  it("errorMeta drops free-text names and codes", () => {
    expect(errorMeta({ name: `E ${LAT},${LON}`, code: `${LAT},${LON}` })).toEqual({ name: "Error" });
    expect(errorMeta("41.1839,-8.5381")).toEqual({ name: "Error" });
    expect(errorMeta(null)).toEqual({ name: "Error" });
  });
});
