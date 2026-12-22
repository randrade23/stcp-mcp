/** Every tool against a stub API: the URL it asks for, errors, read-only mode and logging. */
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "../src/api-client.js";
import { type RunningHttpServer, startHttpServer } from "../src/http.js";

let stub: Server;
let mcp: RunningHttpServer;
let client: Client;
let requests: { method: string; url: string; authorization?: string }[] = [];
let reply: { status: number; body: unknown } = { status: 200, body: { ok: true } };

beforeAll(async () => {
  stub = createHttpServer((req, res) => {
    requests.push({ method: req.method!, url: req.url!, authorization: req.headers.authorization });
    res.writeHead(reply.status, { "content-type": "application/json" });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", () => r()));
  const api = new ApiClient(`http://127.0.0.1:${(stub.address() as AddressInfo).port}/`, "shh");
  mcp = await startHttpServer(api, { host: "127.0.0.1", port: 0, readOnly: true });
  client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcp.port}/mcp`)));
});
afterAll(async () => {
  await client.close();
  await mcp.close();
  stub.close();
});
beforeEach(() => {
  requests = [];
  reply = { status: 200, body: { ok: true } };
});

const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
const text = (r: Awaited<ReturnType<typeof call>>) => (r.content as { text: string }[])[0]!.text;

const all = { date: "tomorrow", after: "08:05", maxTransfers: 1, maxWalk: 500, limit: 2 };
const planned = "date=tomorrow&after=08%3A05&maxTransfers=1&maxWalk=500&limit=2";

describe("each tool makes one GET with its parameters", () => {
  it.each<[string, Record<string, unknown>, string]>([
    ["find_stops", { query: "são bento", near: "41.1,-8.6", radius: 300, limit: 4 }, "/stops?query=s%C3%A3o+bento&near=41.1%2C-8.6&radius=300&limit=4"],
    ["find_stops", { query: "a" }, "/stops?query=a"],
    ["get_lines", {}, "/lines?compact=1"],
    ["get_lines", { date: "2026-12-24" }, "/lines?date=2026-12-24&compact=1"],
    ["get_lines", { line: "Bx", date: "today" }, "/lines/Bx?date=today"],
    ["get_departures", { stop: "5726" }, "/stops/5726/departures"],
    [
      "get_departures",
      { stop: "5726", date: "today", after: "08:05", line: "D", direction: 0, to: "5791", limit: 3 },
      "/stops/5726/departures?date=today&after=08%3A05&line=D&direction=0&to=5791&limit=3",
    ],
    ["get_line_schedule", { line: "D" }, "/lines/D/schedule?compact=1"],
    ["get_line_schedule", { line: "D", date: "today", direction: 1, stop: "5726" }, "/lines/D/schedule?date=today&direction=1&stop=5726&compact=1"],
    ["get_trip", { tripId: "DU321", date: "today" }, "/trips/DU321?date=today"],
    ["get_trip", { tripId: "a/b?c" }, "/trips/a%2Fb%3Fc"],
    ["plan_trip", { from: "5726", to: "Casa da Música", ...all }, `/plan?from=5726&to=Casa+da+M%C3%BAsica&${planned}`],
    ["plan_trips", { from: "5726", to: ["5791", "41.1,-8.6", "5782"], ...all }, `/plan-many?from=5726&to=5791&to=41.1%2C-8.6&to=5782&${planned}`],
    ["get_fare", { from: "5726", to: "5782" }, "/fares?from=5726&to=5782"],
    ["get_line_status", {}, "/status"],
  ])("%s %o", async (name, args, url) => {
    const res = await call(name, args);
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(text(res))).toEqual({ ok: true });
    expect(requests).toEqual([{ method: "GET", url, authorization: "Bearer shh" }]);
  });

  it("does not let a dot segment reach another route", async () => {
    await call("get_departures", { stop: ".." });
    await call("get_line_schedule", { line: "." });
    expect(requests.map((r) => r.url)).toEqual(["/stops/-/departures", "/lines/-/schedule?compact=1"]);
  });

  it("refuses arguments outside the limits without calling the API", async () => {
    for (const [name, args] of [
      ["plan_trips", { from: "5726", to: [] }],
      ["plan_trips", { from: "5726", to: Array(13).fill("5791") }],
      ["find_stops", { query: "a", limit: 51 }],
      ["get_departures", { stop: "5726", direction: 2 }],
      ["plan_trip", { from: "5726" }],
    ] as const) {
      expect((await call(name, args)).isError, name).toBe(true);
    }
    expect(requests).toEqual([]);
  });
});

describe("errors", () => {
  afterEach(() => vi.restoreAllMocks());

  it("maps an API error to isError with code, message and details, and logs nothing", async () => {
    const lines: unknown[] = [];
    for (const m of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, m).mockImplementation((...a) => void lines.push(a));
    reply = { status: 422, body: { error: { code: "TIMETABLE_NOT_PUBLISHED", message: "No timetable.", details: { date: "2027-02-01" } } } };
    const res = await call("plan_trip", { from: "41.1839,-8.5381", to: "5791" });
    expect(res.isError).toBe(true);
    expect(text(res)).toBe('TIMETABLE_NOT_PUBLISHED: No timetable.\n{"date":"2027-02-01"}');
    expect(lines).toEqual([]);
  });

  it("names the status when the body is not ours", async () => {
    reply = { status: 503, body: "nope" };
    expect(text(await call("get_line_status", {}))).toMatch(/^HTTP_503: /);
  });

  it("says when the API cannot be reached", async () => {
    const down = await startHttpServer(new ApiClient("http://127.0.0.1:1"), { host: "127.0.0.1", port: 0 });
    const c = new Client({ name: "test", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${down.port}/mcp`)));
    const res = await c.callTool({ name: "get_line_status", arguments: {} });
    expect(res.isError).toBe(true);
    expect((res.content as { text: string }[])[0]!.text).toMatch(/^API_UNREACHABLE: /);
    await c.close();
    await down.close();
  });
});
