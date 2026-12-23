import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { type ApiClient } from "../src/api-client.js";
import { type HttpOptions, type RunningHttpServer, startHttpServer } from "../src/http.js";
import { createServer, READ_ONLY_TOOLS } from "../src/server.js";
import { type RegisterTools, run } from "../src/tools.js";

const TOOLS = JSON.parse(readFileSync(new URL("../../../scripts/expected-tools.json", import.meta.url), "utf8")) as string[];

const calls: string[] = [];
const api = {
  get: async (path: string) => {
    calls.push(path);
    return { ok: true };
  },
} as unknown as ApiClient;

/** Two stand-in tools, to exercise the registration mechanism. */
const fakeTools: RegisterTools = (register, api) => {
  for (const name of ["read_thing", "change_thing"]) {
    register(name, { description: name, annotations: { readOnlyHint: name === "read_thing" } }, () => run(() => api.get(`/${name}`)));
  }
};
const readOnlyFake = new Set(["read_thing"]);

const running: RunningHttpServer[] = [];
const clients: Client[] = [];

async function start(opts: Partial<HttpOptions> = {}) {
  const s = await startHttpServer(api, { host: "127.0.0.1", port: 0, ...opts });
  running.push(s);
  return `http://127.0.0.1:${s.port}`;
}

async function connect(url: string, token?: string) {
  const client = new Client({ name: "test", version: "0" });
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : undefined),
  );
  return client;
}

const names = async (client: Client) => (await client.listTools()).tools.map((t) => t.name).sort();

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close().catch(() => {})));
  await Promise.all(running.splice(0).map((s) => s.close()));
  calls.length = 0;
});

describe("HTTP transport", () => {
  it("serves /healthz without auth", async () => {
    const base = await start({ token: "secret" });
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("initializes and lists the expected tools, each annotated read-only", async () => {
    const client = await connect(`${await start()}/mcp`);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOLS].sort());
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
  });

  it("serves /readyz without auth: 200 while the API answers, 503 when it does not", async () => {
    for (const [up, status] of [[true, 200], [false, 503]] as const) {
      const fake = { ping: async () => { if (!up) throw new Error("ECONNREFUSED"); } } as unknown as ApiClient;
      const s = await startHttpServer(fake, { host: "127.0.0.1", port: 0, token: "secret" });
      running.push(s);
      const res = await fetch(`http://127.0.0.1:${s.port}/readyz`);
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual(up ? { ready: true } : { ready: false, error: "API unreachable" });
      expect((await fetch(`http://127.0.0.1:${s.port}/healthz`)).status).toBe(200);
    }
  });

  it("calls a tool through the mocked API client", async () => {
    const client = await connect(`${await start({ tools: fakeTools })}/mcp`);
    const res = await client.callTool({ name: "read_thing", arguments: {} });
    expect(res.isError).toBeFalsy();
    expect(calls).toEqual(["/read_thing"]);
  });

  it("rejects GET and DELETE on /mcp (stateless) and unknown paths", async () => {
    const base = await start();
    for (const method of ["GET", "DELETE"]) {
      const res = await fetch(`${base}/mcp`, { method });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
    }
    expect((await fetch(`${base}/nope`)).status).toBe(404);
    const bad = await fetch(`${base}/mcp`, { method: "POST", body: "{", headers: { "content-type": "application/json" } });
    expect(bad.status).toBe(400);
  });

  it("enforces the bearer token on /mcp when set", async () => {
    const base = await start({ token: "secret" });
    const init = { method: "POST", body: "{}", headers: { "content-type": "application/json" } };
    expect((await fetch(`${base}/mcp`, init)).status).toBe(401);
    expect((await fetch(`${base}/mcp`, { ...init, headers: { ...init.headers, authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await fetch(`${base}/mcp`, { method: "GET" })).status).toBe(401);
    const client = await connect(`${base}/mcp`, "secret");
    expect(await names(client)).toEqual([...TOOLS].sort());
  });
});

describe("read-only flag", () => {
  it("covers every current tool, since all are read-only", async () => {
    expect([...READ_ONLY_TOOLS].sort()).toEqual([...TOOLS].sort());
    const client = await connect(`${await start({ readOnly: true })}/mcp`);
    expect(await names(client)).toEqual([...TOOLS].sort());
  });

  it("skips tools outside the read-only set, and only in read-only mode", async () => {
    const ro = await connect(`${await start({ tools: fakeTools, readOnly: true, readOnlyTools: readOnlyFake })}/mcp`);
    expect(await names(ro)).toEqual(["read_thing"]);
    const full = await connect(`${await start({ tools: fakeTools, readOnlyTools: readOnlyFake })}/mcp`);
    expect(await names(full)).toEqual(["change_thing", "read_thing"]);
  });

  it("stays a valid server when read-only mode leaves no tools", async () => {
    const client = await connect(`${await start({ tools: fakeTools, readOnly: true, readOnlyTools: new Set() })}/mcp`);
    expect(await names(client)).toEqual([]);
    expect(createServer(api)).toBeDefined();
  });
});

describe("stdio entry", () => {
  it("is still the default transport", async () => {
    const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
    const client = new Client({ name: "test", version: "0" });
    clients.push(client);
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", entry], env: { PATH: process.env.PATH ?? "" } }),
    );
    expect(await names(client)).toEqual([...TOOLS].sort());
  });

  it("rejects an unknown MCP_TRANSPORT", async () => {
    const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
    const code = await new Promise<number | null>((resolve) => {
      const p = spawn(process.execPath, ["--import", "tsx", entry], { env: { PATH: process.env.PATH ?? "", MCP_TRANSPORT: "ws" }, stdio: "ignore" });
      p.on("exit", resolve);
    });
    expect(code).toBe(1);
  });
});
