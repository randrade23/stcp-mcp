# stcp-mcp

An unofficial MCP server for **STCP**, the city buses of Porto.

An AI assistant can't tell you when your next bus leaves unless something gives it the data. STCP's timetable is a file on the city's open-data portal, live bus positions come from a separate feed, and service changes are listed on a web page. On some days the published timetable isn't the one the buses are running. This server reads all three sources, compares the timetable with the buses on the road, and lets the assistant look up the answer.

You can ask things like:

- "When is the next 200 from this stop, and is it late?"
- "Where are the 500 buses right now?"
- "How do I get from Trindade to Hospital São João by bus, and what if I miss the first one?"
- "Are there detours on my line this week?"

**What it does well**

- Estimates arrivals from where the bus is now. In [one 13-minute test](https://github.com/randrade23/stcp-mcp/wiki/Live-data-and-accuracy), half of the estimates made 2 to 5 minutes ahead were within 64 seconds.
- Plans journeys with changes and walking, using live times for buses already on the road.
- Marks a time as unconfirmed when it comes from an expired timetable, and as uncertain when the timetable doesn't match the buses.

**What it doesn't do**

- Trams (lines 1, 18 and 22), fares and tickets.
- Street addresses and landmarks. It takes a stop name, a stop id or coordinates.
- Other operators. See [unir-mcp](https://github.com/randrade23/unir-mcp) for UNIR and [metroporto-mcp](https://github.com/randrade23/metroporto-mcp) for Metro do Porto, or [cp-mcp](https://github.com/randrade23/cp-mcp) for CP trains. Each server plans journeys on its own network only.
- Hosting. You run it on your own computer or server.

> [!WARNING]
> **This project is unofficial.** It is not affiliated with or endorsed by STCP, Porto Digital, Transportes Metropolitanos do Porto or the Câmara Municipal do Porto. It comes as is, without warranty.

## How it works

The MCP server gives your assistant the tools. A custom-built API behind it fetches the data, applies the rules and plans the journeys. The same question on the same data always gets the same answer, and the model doesn't spend tokens working out timetables.

The [wiki](https://github.com/randrade23/stcp-mcp/wiki) has the architecture, every setting and the details of each tool.

## Run

You need Git and [Docker](https://docs.docker.com/get-started/get-docker/).

```bash
git clone https://github.com/randrade23/stcp-mcp
cd stcp-mcp
docker compose up -d --build
```

The MCP server is now at `http://localhost:8795/mcp`. To stop it, run `docker compose down`.

You can also [run it with Node](https://github.com/randrade23/stcp-mcp/wiki/Running-and-configuration), without Docker.

## Connect your assistant

**Claude Code**

```bash
claude mcp add --transport http stcp http://localhost:8795/mcp
```

**Codex**

```bash
codex mcp add stcp --url http://localhost:8795/mcp
```

**Cursor**, in `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "stcp": { "url": "http://localhost:8795/mcp" }
  }
}
```

**Claude Desktop** starts the MCP server itself, so it needs [the Node setup](https://github.com/randrade23/stcp-mcp/wiki/Running-and-configuration#claude-desktop).

For any other assistant that supports MCP over HTTP, use the same address.

## Tools

All the tools only read data.

| Tool | What it does |
|---|---|
| `find_stops` | Finds stops by name or id, or near a point. |
| `find_lines` | Finds lines by number, name or destination. |
| `get_line` | Lists a line's directions and stops in order. |
| `get_departures` | Lists the next buses at a stop, with live estimates when the bus is on the road. |
| `get_line_schedule` | Gives a line's timetable for one day. |
| `get_trip` | Follows one trip stop by stop. |
| `get_vehicles` | Shows where a line's buses are now. |
| `plan_trip` | Plans a journey on STCP buses, with changes and walking. |
| `plan_trips` | Plans journeys from one place to as many as 12 destinations. |
| `get_alerts` | Lists current and upcoming service changes. |
| `list_line_colors` | Gives each line's colours, for apps that draw them. |

## Data sources

| Data | Source | Licence |
|---|---|---|
| Timetable, stops and lines | [STCP timetable on Porto's open-data portal](https://dadosabertos.cm-porto.pt/dataset/horarios-paragens-e-rotas-stcp) | CC0 |
| Live bus positions, from two Porto Digital feeds | [Bus locations on Porto's open-data portal](https://dadosabertos.cm-porto.pt/dataset/urban-platform-bus-location) | CC0, as listed on the portal for the backup feed |
| Service changes | [STCP's website](https://stcp.pt/pt/alteracoes-de-servico) | None stated |

Arrival estimates are this project's own, not STCP's. Thanks to STCP, the Câmara Municipal do Porto and Porto Digital for the timetable and position data.

**EU open data rules.** [Regulation (EU) 2017/1926](https://eur-lex.europa.eu/eli/reg_del/2017/1926/oj/eng), [updated in 2024](https://eur-lex.europa.eu/eli/reg_del/2024/490/oj/eng), requires transport operators to share timetables and fares, and in stages live delays and cancellations, for others to reuse. Licence terms may restrict that reuse as little as possible. In Portugal, this data is shared through the [National Access Point](https://nap-portugal.imt-ip.pt/nap/home). STCP's timetable and live bus positions are on Porto's open-data portal, under CC0.

## Licence

The code is under the [MIT licence](LICENSE). The data keeps the licences listed above.
