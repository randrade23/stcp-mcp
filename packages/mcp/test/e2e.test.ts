/**
 * MCP client -> MCP HTTP server -> the real API app over fixture feeds. Nothing reaches the network: `fetch` answers the
 * API in process and the geocoder and status page from fixtures, and refuses anything else.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../api/src/app.js";
import { NOW, standard } from "../../api/test/helpers.js";
import { FEED, fakeFetch, GEOCODER, geocoded, hit, STATUS_PAGE, statusPage } from "../../api/test/network-fixtures.js";
import { ApiClient } from "../src/api-client.js";
import { type RunningHttpServer, startHttpServer } from "../src/http.js";

const API = "http://api.test";
const web = fakeFetch({ [GEOCODER]: geocoded(hit("Praça", 41.148, -8.611, "Porto")), [STATUS_PAGE]: statusPage() });
let mcp: RunningHttpServer;
let client: Client;

beforeAll(async () => {
  const feeds = standard(FEED);
  const app = createApp({ feeds: feeds.store(), now: () => NOW, apiToken: "shh" });
  const real = fetch;
  vi.stubGlobal("fetch", (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === API) return app.request(url.pathname + url.search, init);
    if (url.hostname === "127.0.0.1") return real(input, init);
    return web.fetch(input, init);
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

async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as { text: string }[])[0]!.text;
  expect(res.isError, `${name}: ${text}`).toBeFalsy();
  return JSON.parse(text);
}

const timetable = { realtime: false, source: "timetable", feed: { source: "operator", validFrom: "2026-09-07", validUntil: "2026-12-31" } };

describe("the nine tools end to end", () => {
  it("stops, lines and fares", async () => {
    expect(await call("find_stops", { near: "praça" })).toMatchObject({ ...timetable, place: { name: "Praça" } });
    expect((await call("find_stops", { query: "trindade" })).stops[0].id).toBe("5726");
    const lines = await call("get_lines");
    expect(lines).toMatchObject(timetable);
    expect(lines.lines[0].directions[0]).not.toHaveProperty("patterns");
    expect((await call("get_lines", { line: "D" })).line.directions[0].patterns[0].stops).toHaveLength(4);
    expect(await call("get_fare", { from: "5782", to: "5754" })).toMatchObject({ ...timetable, ambiguous: true });
  });

  it("an exact stop name is that stop, in find_stops and in a plan", async () => {
    const found = await call("find_stops", { near: "sao bento" });
    expect(found.place).toMatchObject({ source: "stop", stopId: "5778", name: "São Bento" });
    expect(found.stops[0]).toMatchObject({ id: "5778", distanceM: 0 });
    const plan = await call("plan_trip", { from: "Trindade", to: "São Bento", after: "12:30" });
    expect(plan).toMatchObject({ from: { type: "stop", id: "5726" }, to: { type: "stop", id: "5778" } });
    expect(web.requests.map((u) => u.searchParams.get("text"))).not.toContain("sao bento");
  });

  it("departures, schedule and trip", async () => {
    const board = await call("get_departures", { stop: "5726", after: "08:00" });
    expect(board).toMatchObject(timetable);
    const { tripId } = board.departures[0];
    expect((await call("get_trip", { tripId })).stops.length).toBeGreaterThan(1);
    const schedule = await call("get_line_schedule", { line: "D" });
    expect(schedule).toMatchObject({ ...timetable, runs: true });
    expect(schedule.directions[0].patterns.map((p: any) => p.times)).toEqual([["13:00"], ["14:00", "15:00"]]);
    expect(schedule.directions[0]).not.toHaveProperty("departures");
  });

  it("plans, sharing the geocoder cache with find_stops", async () => {
    const plan = await call("plan_trip", { from: "praça", to: "5791", after: "07:00" });
    expect(plan).toMatchObject({ ...timetable, from: { name: "Praça" } });
    const many = await call("plan_trips", { from: "5791", to: ["5778", "5723", "nowhere-at-all-99999"], after: "12:30" });
    expect(many).toMatchObject(timetable);
    expect(many.results.map((r: any) => r.to)).toEqual(["5778", "5723", "nowhere-at-all-99999"]);
    const itinerary = many.results[0].itineraries[0];
    expect(itinerary).toMatchObject({ leaveTime: "13:00", legs: [{ mode: "metro", line: "D", from: { id: "5791", name: "Hospital São João" } }] });
    // The shape plan_trip gives, ISO instants and stop ids included.
    expect(itinerary).toMatchObject({ leave: "2026-12-21T13:00:00+00:00", legs: [{ serviceDate: "2026-12-21", from: { stopId: "5791" } }] });
    expect(web.requests.filter((u) => u.searchParams.get("text") === "praça")).toHaveLength(1);
  });

  it("status", async () => {
    expect(await call("get_line_status")).toMatchObject({ realtime: false, source: "operator status page", lines: expect.any(Array) });
  });

  it("an uncovered date is an error that says so", async () => {
    const res = await client.callTool({ name: "get_departures", arguments: { stop: "5726", date: "2027-03-01" } });
    expect(res.isError).toBe(true);
    expect((res.content as { text: string }[])[0]!.text).toMatch(/^TIMETABLE_NOT_PUBLISHED: /);
  });
});
