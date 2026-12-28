/**
 * MCP client -> MCP HTTP server -> the real API app over a fixture feed. Nothing reaches the network: `fetch` answers the
 * API in process and the service-change page from a fixture, and refuses anything else. No live source is attached.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../api/src/app.js";
import { NOW, standard } from "../../api/test/helpers.js";
import { ApiClient } from "../src/api-client.js";
import { type RunningHttpServer, startHttpServer } from "../src/http.js";

const API = "http://api.test";
const PAGE = "https://stcp.pt/pt/alteracoes-de-servico";
const NOTICE =
  '<div class="date">A PARTIR 21 DEZEMBRO 2026</div><span class="list-change-title">ALTERAÇÃO DE PERCURSO - OBRAS - R. UM - PORTO</span>' +
  '<div class="line">A</div><a href="/pt/viajar/alteracoes-de-servico/um" class="view-details">Ver detalhes</a>';
let mcp: RunningHttpServer;
let client: Client;

beforeAll(async () => {
  const app = createApp({ feeds: standard().store(), now: () => NOW, apiToken: "shh" });
  const real = fetch;
  vi.stubGlobal("fetch", (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === API) return app.request(url.pathname + url.search, init);
    if (url.hostname === "127.0.0.1") return real(input, init);
    if (url.href === PAGE) return new Response(NOTICE);
    throw new Error("no network in tests");
  }) as typeof fetch);
  mcp = await startHttpServer(new ApiClient(API, "shh"), { host: "127.0.0.1", port: 0, readOnly: true });
  client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcp.port}/mcp`)));
});
afterAll(async () => {
  await client.close();
  await mcp.close();
  vi.unstubAllGlobals();
});

const raw = async (name: string, args: Record<string, unknown> = {}) => {
  const res = await client.callTool({ name, arguments: args });
  return { isError: res.isError, text: (res.content as { text: string }[])[0]!.text };
};
async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const res = await raw(name, args);
  expect(res.isError, `${name}: ${res.text}`).toBeFalsy();
  return JSON.parse(res.text);
}

describe("the tools end to end", () => {
  it("stops and lines", async () => {
    expect((await call("find_stops", { query: "um" })).stops[0].id).toBe("S1");
    expect((await call("find_lines", { query: "bx" })).lines.map((l: any) => l.id)).toContain("Bx");
    expect((await call("get_line", { line: "Bexp" })).line.id).toBe("Bx");
    expect((await call("list_line_colors")).lines.map((l: any) => l.line)).toContain("Bx");
  });

  it("departures, schedule, trip and vehicles without live data", async () => {
    const board = await call("get_departures", { stop: "S1", after: "05:00" });
    const { tripId } = board.departures[0];
    expect(board.departures[0]).not.toHaveProperty("realtime"); // a timetable row says nothing
    expect(board.realtimeAvailable).toBe(false);
    expect((await call("get_trip", { tripId })).stops.length).toBeGreaterThan(1);
    expect((await call("get_line_schedule", { line: "A", direction: 0 })).directions.length).toBe(1);
    expect(await call("get_vehicles", { line: "A" })).toMatchObject({ vehicles: [] });
  });

  it("plans", async () => {
    expect((await call("plan_trip", { from: "S1", to: "S3", after: "05:00" })).itineraries.length).toBeGreaterThan(0);
    const many = await call("plan_trips", { from: "S1", to: ["S3", "S2"], after: "05:00" });
    expect(many.results.map((r: any) => r.to)).toEqual(["S3", "S2"]);
  });

  it("alerts", async () => {
    expect(await call("get_alerts", { stop: "S1" })).toMatchObject({ alerts: [{ lines: ["A"], activeNow: true }] });
  });

  it("an uncovered date is an error that says so", async () => {
    const res = await raw("get_departures", { stop: "S1", date: "2027-03-01" });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/^TIMETABLE_NOT_PUBLISHED: /);
  });
});
