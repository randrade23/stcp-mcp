import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { ApiClient } from "./api-client.js";
import { type Register, type RegisterTools, registerTools } from "./tools.js";

/**
 * Every tool this server offers that only reads. Read-only mode (`MCP_READONLY=1`) registers only the tools in this set, so
 * a tool that changes anything must stay out of it.
 */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "find_stops",
  "find_lines",
  "get_line",
  "get_departures",
  "get_line_schedule",
  "get_trip",
  "get_vehicles",
  "plan_trip",
  "plan_trips",
  "get_alerts",
  "list_line_colors",
]);

export interface ServerOptions {
  /** Register only the read-only tools. */
  readOnly?: boolean;
  /** Tools allowed in read-only mode. Defaults to READ_ONLY_TOOLS; overridable for tests. */
  readOnlyTools?: ReadonlySet<string>;
  /** The tools to register. Defaults to registerTools (tools.ts); overridable for tests. */
  tools?: RegisterTools;
}

export function createServer(api: ApiClient, options: ServerOptions = {}): McpServer {
  const server = new McpServer(
    { name: "stcp", version: "0.1.0" },
    {
      instructions:
        "Unofficial tools for STCP, the city buses of Porto (no trams, Metro, UNIR or CP trains). A stop id is the code on the " +
        "pole (\"AAL1\"): get ids with find_stops, as several stops share a name (e.g. opposite sides of a street). Lines are " +
        "the painted number (\"200\", \"3M\", \"ZC\"). Times are Portugal local time. realtime: true is our own estimate from " +
        "the bus's position, not an operator prediction. If timetable.matchesLiveService is false, the buses are not running " +
        "the published timetable: pass timetable.note on to the user. Pass on notices (textEn is the English text) and uncertain too. timetable.confirmed: false means the last timetable has ended and stands " +
        "in for one not published yet: say the times are not confirmed. realtimeAvailable: false " +
        "means unknown, never \"no buses\"; with realtimePartial: true (or realtime.partial in plans) live data is incomplete, " +
        "so a missing bus proves nothing. Errors " +
        "TIMETABLE_NOT_PUBLISHED and TIMETABLE_UNAVAILABLE do not mean there is no service: say it is unknown.",
    },
  );

  let registered = 0;
  const register = ((name: string, ...rest: unknown[]) => {
    if (options.readOnly && !(options.readOnlyTools ?? READ_ONLY_TOOLS).has(name)) return undefined;
    registered++;
    return (server.registerTool as (...a: unknown[]) => unknown).call(server, name, ...rest);
  }) as Register;

  (options.tools ?? registerTools)(register, api);

  // McpServer only answers tools/list once a tool is registered; with none, answer with an empty list.
  if (registered === 0) {
    server.server.registerCapabilities({ tools: {} });
    server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
  }

  return server;
}
