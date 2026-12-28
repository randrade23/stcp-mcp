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
    ["find_lines", {}, "/lines"],
    ["list_line_colors", {}, "/line-colors"],
    ["find_lines", { query: "bolhão", limit: 5 }, "/lines?query=bolh%C3%A3o&limit=5"],
    ["get_line", { line: "ZC", date: "today" }, "/lines/ZC?date=today"],
    ["get_departures", { stop: "AAL1" }, "/stops/AAL1/departures"],
    [
      "get_departures",
      { stop: "AAL1", date: "today", after: "08:05", line: "200", limit: 3 },
      "/stops/AAL1/departures?date=today&after=08%3A05&line=200&limit=3",
    ],
    ["get_line_schedule", { line: "3M" }, "/lines/3M/schedule"],
    ["get_line_schedule", { line: "200", date: "today", direction: 1, stop: "AAL1" }, "/lines/200/schedule?date=today&direction=1&stop=AAL1"],
    ["get_trip", { tripId: "107_0_1|353|D6|T1|N24", date: "today" }, "/trips/107_0_1%7C353%7CD6%7CT1%7CN24?date=today"],
    ["get_trip", { tripId: "a/b?c" }, "/trips/a%2Fb%3Fc"],
    ["get_vehicles", { line: "200" }, "/vehicles?line=200"],
    ["get_vehicles", { vehicleId: "1833" }, "/vehicles?vehicleId=1833"],
    ["plan_trip", { from: "AAL1", to: "Casa da Música", ...all }, `/plan?from=AAL1&to=Casa+da+M%C3%BAsica&${planned}`],
    ["plan_trips", { from: "AAL1", to: ["BCM1", "41.1,-8.6", "TRD1"], ...all }, `/plan-many?from=AAL1&to=BCM1&to=41.1%2C-8.6&to=TRD1&${planned}`],
    ["get_alerts", {}, "/alerts"],
    ["get_alerts", { line: "200", stop: "AAL1" }, "/alerts?line=200&stop=AAL1"],
  ])("%s %o", async (name, args, url) => {
    const res = await call(name, args);
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(text(res))).toEqual({ ok: true });
    expect(requests).toEqual([{ method: "GET", url, authorization: "Bearer shh" }]);
  });

  it("does not let a dot segment reach another route", async () => {
    await call("get_departures", { stop: ".." });
    await call("get_line_schedule", { line: "." });
    expect(requests.map((r) => r.url)).toEqual(["/stops/-/departures", "/lines/-/schedule"]);
  });

  it("refuses arguments outside the limits without calling the API", async () => {
    for (const [name, args] of [
      ["plan_trips", { from: "AAL1", to: [] }],
      ["plan_trips", { from: "AAL1", to: Array(13).fill("BCM1") }],
      ["find_stops", { query: "a", limit: 51 }],
      ["get_line_schedule", { line: "200", direction: 2 }],
      ["plan_trip", { from: "AAL1" }],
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
    const res = await call("plan_trip", { from: "41.1839,-8.5381", to: "BCM1" });
    expect(res.isError).toBe(true);
    expect(text(res)).toBe('TIMETABLE_NOT_PUBLISHED: No timetable.\n{"date":"2027-02-01"}');
    expect(lines).toEqual([]);
  });

  it("names the status when the body is not ours", async () => {
    reply = { status: 503, body: "nope" };
    expect(text(await call("get_alerts", {}))).toMatch(/^HTTP_503: /);
  });

  it("says when the API cannot be reached", async () => {
    const down = await startHttpServer(new ApiClient("http://127.0.0.1:1"), { host: "127.0.0.1", port: 0 });
    const c = new Client({ name: "test", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${down.port}/mcp`)));
    const res = await c.callTool({ name: "get_alerts", arguments: {} });
    expect(res.isError).toBe(true);
    expect((res.content as { text: string }[])[0]!.text).toMatch(/^API_UNREACHABLE: /);
    await c.close();
    await down.close();
  });
});
