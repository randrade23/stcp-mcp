#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ApiClient } from "./api-client.js";
import { startHttpServer } from "./http.js";
import { createServer } from "./server.js";

const api = new ApiClient(process.env.STCP_API_URL ?? "http://127.0.0.1:8790", process.env.STCP_API_TOKEN || undefined);
const readOnly = ["1", "true"].includes((process.env.MCP_READONLY ?? "").toLowerCase());
const transport = (process.env.MCP_TRANSPORT || "stdio").toLowerCase();

if (transport === "http") {
  const host = process.env.MCP_HTTP_HOST || "127.0.0.1";
  const port = Number(process.env.MCP_HTTP_PORT || 8795);
  const running = await startHttpServer(api, { host, port, token: process.env.MCP_HTTP_TOKEN || undefined, readOnly });
  console.error(`stcp-mcp: MCP server running on http://${host}:${running.port}/mcp${readOnly ? " (read-only)" : ""}`);
  const shutdown = () => {
    void running.close().then(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
} else if (transport === "stdio") {
  await createServer(api, { readOnly }).connect(new StdioServerTransport());
  console.error("stcp-mcp: MCP server running on stdio");
} else {
  console.error(`stcp-mcp: unknown MCP_TRANSPORT "${transport}" (use stdio or http)`);
  process.exit(1);
}
