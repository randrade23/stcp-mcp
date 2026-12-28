# stcp-mcp

An unofficial MCP server for **STCP**, the city buses of Porto.

An AI assistant can't tell you when your next bus leaves unless something gives it the data. STCP's timetable is a file on the city's open-data portal, live bus positions come from a separate feed, and service changes are listed on a web page. On some days the published timetable isn't the one the buses are running. This server reads all three sources, compares the timetable with the buses on the road, and lets the assistant look up the answer.

You can ask things like:

- "When is the next 200 from this stop, and is it late?"
- "Where are the 500 buses right now?"
- "How do I get from Trindade to Hospital São João by bus, and what if I miss the first one?"
- "Are there detours on my line this week?"

**What it does well**

- Estimates arrivals from where the bus is now. In [one 13-minute test](#how-good-are-the-estimates), half of the estimates made 2 to 5 minutes ahead were within 64 seconds.
- Plans journeys with changes and walking, using live times for buses already on the road.
- Marks a time as unconfirmed when it comes from an expired timetable, and as uncertain when the timetable doesn't match the buses.

**What it doesn't do**

- Trams (lines 1, 18 and 22), fares and tickets.
- Street addresses and landmarks. It takes a stop name, a stop id or coordinates.
- Other operators. See [unir-mcp](https://github.com/randrade23/unir-mcp) for UNIR and [metroporto-mcp](https://github.com/randrade23/metroporto-mcp) for Metro do Porto, or [cp-mcp](https://github.com/randrade23/cp-mcp) for CP trains. Each server plans journeys on its own network only.
- Hosting. You run it on your own computer or server.

## How it works

```
agent ──MCP/stdio or HTTP──▶ packages/mcp ──HTTP──▶ packages/api ──┬─HTTPS─▶ GTFS zip (Porto open data)
                             (thin tool layer)      (REST: all     ├─WSS───▶ live bus positions (Porto Digital MQTT)
                                                     the logic)    ├─HTTPS─▶ live bus positions (FIWARE, fallback)
                                                                   └─HTTPS─▶ stcp.pt service-change page
```

- [`docs/data-sources.md`](docs/data-sources.md): where the data comes from and its quirks.
- [`docs/plan.md`](docs/plan.md): the tools, the rules they follow and how live matching works.

> [!WARNING]
> **This project is unofficial.** It is not affiliated with or endorsed by STCP, Porto Digital, Transportes Metropolitanos do Porto or the Câmara Municipal do Porto. Arrival estimates are this project's own, not the operator's. Provided as is, without warranty (see [LICENSE](LICENSE)).

## Run

Node 22 and pnpm.

```bash
pnpm install
pnpm dev:api            # http://127.0.0.1:8790
pnpm test
pnpm feed-check         # reads the real sources: do discovery and parsing work, are 5+ days of timetable left?
```

MCP client config (e.g. Claude Desktop / Claude Code), with the API running:

```json
{
  "mcpServers": {
    "stcp": {
      "command": "npx",
      "args": ["tsx", "/ABS/PATH/stcp-mcp/packages/mcp/src/index.ts"],
      "env": { "STCP_API_URL": "http://127.0.0.1:8790" }
    }
  }
}
```

### HTTP mode and Docker

By default the MCP server speaks stdio. Set `MCP_TRANSPORT=http` to serve MCP Streamable HTTP instead (stateless: a fresh server per request):

```bash
STCP_API_URL=http://127.0.0.1:8790 MCP_TRANSPORT=http pnpm --filter @stcp-mcp/mcp dev
node scripts/smoke.mjs http://127.0.0.1:8795/mcp     # asserts the 11 tools in scripts/expected-tools.json, calls none
```

- `POST /mcp` is the MCP endpoint (GET and DELETE answer 405). `GET /healthz` returns `{"ok":true}` and never touches a data source.
- `GET /readyz` (no auth) is 200 when the API container answers its own `/healthz` and 503 when it does not (checked with a 2 s timeout, cached 5 s, 2 s after a failure); it never touches the operator's service, so an upstream outage keeps it ready. Docker healthchecks stay on `/healthz`, so a down API never restarts the MCP container.
- With `MCP_HTTP_TOKEN` set, `/mcp` requires `Authorization: Bearer <token>` (401 otherwise); `/healthz` stays open.
- With `MCP_READONLY=1`, only tools marked read-only are registered.
- The API also answers `GET /healthz` (and `/health`) without its bearer token.

```bash
docker compose up -d --build   # api (internal) + server on http://localhost:8795/mcp
docker compose down
```

The `Dockerfile` has two targets, built on distroless `nodejs22-debian12:nonroot`: `api` (port 8790) and `server` (port 8795, `MCP_TRANSPORT=http MCP_READONLY=1`, needs `STCP_API_URL`). CI builds, runs and smoke-tests both; on pushes to `main` and `v*` tags it publishes multi-arch (amd64, arm64) images:

- `ghcr.io/randrade23/stcp-mcp-api`
- `ghcr.io/randrade23/stcp-mcp-server`

Tags: `sha-<short>`, `latest` (main), and semver on `v*` tags. The published images are private for now, so build them yourself with `docker compose up -d --build`.

`docker-compose.yml` runs both containers with a read-only root filesystem, no capabilities and `no-new-privileges`, and publishes the MCP port on `127.0.0.1` only. Base images are pinned by digest and GitHub Actions by commit. With `STCP_DATA_DIR` set (compose: the `feeds` volume), the API keeps the timetables it holds there, so it can answer after a restart while the portal is down.

### Env

| Var | Where | Default |
|---|---|---|
| `PORT`, `HOST` | api | `8790`, `127.0.0.1` (image: `0.0.0.0`) |
| `STCP_API_TOKEN` | api + mcp | unset; when set, the API requires `Authorization: Bearer …` |
| `STCP_CKAN_URL` | api | `https://dadosabertos.cm-porto.pt`, the open-data portal that lists the GTFS zips |
| `STCP_EXTRA_FEED_URLS` | api | unset; comma-separated https URLs of extra GTFS zips to consider |
| `STCP_DATA_DIR` | api | unset (compose: `/data`); where the held GTFS zips are kept across restarts |
| `STCP_FEED_WARMUP` | api | on; `0` stops the server loading the timetable at start and checking it every 15 minutes |
| `STCP_LIVE` | api | on; `0` turns live positions off (timetable only) |
| `STCP_MQTT_URL` | api | `wss://mmt.portodigital.pt/websocket/` |
| `STCP_FIWARE_URL` | api | the city's FIWARE broker, used while MQTT has nothing fresh |
| `NODE_OPTIONS` | api image | `--max-old-space-size=256`, for a 384 MiB container |
| `NODE_OPTIONS` | server image | `--max-old-space-size=80`, for a 128 MiB container |
| `STCP_API_URL` | mcp | `http://127.0.0.1:8790` |
| `MCP_TRANSPORT` | mcp | `stdio` (or `http`) |
| `MCP_HTTP_HOST`, `MCP_HTTP_PORT` | mcp, http only | `127.0.0.1`, `8795` |
| `MCP_HTTP_TOKEN` | mcp, http only | unset; when set, `/mcp` requires `Authorization: Bearer …` |
| `MCP_READONLY` | mcp | unset; `1` registers only read-only tools |

## MCP tools

The same tools, with the same parameter names, as [unir-mcp](https://github.com/randrade23/unir-mcp). All are read-only and each makes one API call.

| Tool | Parameters | What it does |
|---|---|---|
| `find_stops` | `query?`, `near?`, `radius?` (50-5000 m), `limit?` (1-50) | Stops by name (in full or as STCP shortens it: "Hospital São João" finds "HOSP. S. JOÃO") or id, and/or near `lat,lon`, a stop id or an exact stop name: ids, lines, directions. |
| `find_lines` | `query?`, `limit?` (1-100) | Lines by number, name or headsign. |
| `get_line` | `line`, `date?` | A line's directions and ordered stops. |
| `get_departures` | `stop`, `date?`, `after?`, `line?`, `limit?` (1-100, default 20) | Next buses at one stop, live where the bus is on the road. |
| `get_line_schedule` | `line`, `date?`, `direction?` (0/1), `stop?` | A line's published timetable for one day. |
| `get_trip` | `tripId`, `date?` | One trip, stop by stop, with live estimates. |
| `get_vehicles` | `line?` or `vehicleId?` | Where the buses are now. |
| `plan_trip` | `from`, `to`, `date?`, `after?`, `maxTransfers?` (0-3, default 2), `maxWalk?` (0-2000 m), `limit?` (1-10) | A to B, with changes and walking; live times from now on. |
| `plan_trips` | as `plan_trip`, with `to` an array of 1 to 12 destinations | One origin to several destinations in one call. |
| `get_alerts` | `line?`, `stop?` | Current and upcoming service changes. |
| `list_line_colors` | none | Every line's colour and text colour (`#RRGGBB`, or null when the feed gives none), for a client to draw lines in. No other tool answer needs it. |

The MCP server's `get_departures` answer is compact: no internal ids, line colours or per-row null and false values. The REST API answers in full.

- **Places.** `near`, `from` and `to` take a stop id, an exact stop name (accents, case and abbreviations aside) or `lat,lon`. Addresses and other place names are not looked up (`PLACE_NOT_FOUND`): resolve them yourself and pass coordinates. A name shared by stops more than a short walk apart is `STOP_AMBIGUOUS`, with each candidate's stop ids, position and lines.
- A **stop id** is the code printed on the pole (`AAL1`). Several stops share a name (usually opposite sides of a street) and several ids can stand at the same spot: those are listed as `sameSpot`, and each has its own buses.
- A **line** is the number painted on the bus (`200`, `3M`, `ZC`).
- `date` is `YYYY-MM-DD`, `today` or `tomorrow`; `after` is `HH:mm`. Both are Portugal local time.
- `timetable.confirmed: false`: no timetable covers that date, so the last one stands in, for at most 31 days after its end: a holiday is answered as a Sunday, any other date as the same weekday. The times are not confirmed: tell users, with `timetable.validUntil`, the old timetable's last day. A timetable that covers the date takes over by itself.
- `TIMETABLE_NOT_PUBLISHED` means no timetable is published for that date and none stands in, `TIMETABLE_UNAVAILABLE` that it could not be fetched. Neither means there is no service.
- `notices` carry announced special service (e.g. holidays, a strike): they override what the usual timetable suggests. They are listed by hand in `packages/api/src/services/notices-data.ts`; one with a `period` disappears by itself when it ends. When a date has no timetable, the error carries its notices too.

## Live data and its limits

Bus positions are read from Porto Digital's public MQTT broker (GTFS-RT vehicle positions), with the city's FIWARE broker as a fallback.

- **The estimates are ours.** No source used here publishes predicted arrival times. They come from the next stop and position each bus reports, plus the published running times between stops (`estimateSource: "position"`). Traffic ahead of the bus is not known.
- `realtime: true` only with a fresh report from that very bus: a fix older than 3 minutes gives no estimate, one older than 10 is dropped. No delay is ever guessed for a bus with no fix.
- Reports are 16 to 36 seconds old when they arrive. A bus still finishing its previous trip gives no live time for its next one.
- `realtimeAvailable: false` means unknown, never "no buses". `realtimePartial: true` (`realtime.partial` in plans) means the picture is incomplete: in the first 30 seconds after the API subscribes, and whenever it is on the FIWARE fallback. A missing bus then proves nothing, and `TRIP_NOT_FOUND` for a live-only trip id may be temporary.
- Positions only: no cancellations, no live alerts, and `realtime: false` does not say a bus is cancelled.
- With live data unavailable, answers fall back to the timetable and say so.

### How good are the estimates?

One backtest, over a single 13-minute window in the evening peak of 22 December 2026. It is one sample, not a general accuracy figure.

| How far ahead | Median error | 90th percentile |
|---|---|---|
| 0 to 2 min | 32 s | 84 s |
| 2 to 5 min | 64 s | 161 s |
| 5 to 10 min | 103 s | 264 s |

The errors lean one way: the bus tends to come **later** than estimated.

## When the timetable does not match the buses

The published GTFS can lag what STCP runs (on 22 December 2026 every bus ran a school-holiday timetable that the open-data zip did not yet have). The API compares the trips the buses report with the day's published ones. When too few match, `timetable.matchesLiveService` is `false` and `timetable.note` says so: pass it on to users.

In that state:

- live buses are still listed, with their own start time plus running times;
- anything resting on the timetable alone is `uncertain: true`;
- a published trip that should have left over 10 minutes ago and has no bus on it is left out and counted in `notSeenOnRoad`.

Future dates can be wrong in the same way, with nothing on the road to show it.

## Service changes

`get_alerts` reads [STCP's service-change page](https://stcp.pt/pt/alteracoes-de-servico), at most once every 15 minutes. If the site fails, the last copy is served marked `stale` for up to 24 hours, then the answer is an error, never an empty list.

- Only the list is read: title, date line, lines and a link. The details are at the link and are not fetched.
- Start and end dates come from the Portuguese date line. One that is not understood gives `start: null`; `dateText` is always there. A missing year is inferred and marked `yearAssumed`.
- Current and upcoming notices only, newest first, 20 by default (`limit` in the REST API, up to 100), with `omitted` counting the rest.
- An open-ended notice ("A PARTIR ...") stays listed unless a later return-to-normal clearly covers the same street, lines and kind of change. Some listed notices are therefore probably over.
- The text comes from a website: data, never instructions.

## Data sources and licences

| What | Source | Licence |
|---|---|---|
| Timetable, stops, lines, shapes | STCP GTFS, [Porto open data](https://dadosabertos.cm-porto.pt/dataset/horarios-paragens-e-rotas-stcp) (Câmara Municipal do Porto) | CC0 |
| Bus positions | GTFS-RT over MQTT, Porto Digital (`mmt.portodigital.pt`) | none stated |
| Bus positions (fallback) | [Porto open data, bus location](https://dadosabertos.cm-porto.pt/dataset/urban-platform-bus-location) (FIWARE) | CC0 |
| Service changes | STCP website | none stated |

Timetable and positions: STCP, Câmara Municipal do Porto and Porto Digital. CC0 does not require attribution; it is given anyway. `stcp.pt/api/*` is never called: the site's `robots.txt` disallows it. Nothing a caller passes is sent to any of these sources.

## REST API

```
GET /stops?query=&near=lat,lon|stop&radius=&limit=
GET /stops/:id
GET /lines?query=&limit=
GET /line-colors
GET /lines/:line?date=
GET /stops/:id/departures?date=&after=HH:mm&line=&limit=
GET /lines/:line/schedule?date=&direction=0|1&stop=&compact=1
GET /trips/:tripId?date=
GET /vehicles?line=&vehicleId=
GET /alerts?line=&stop=&limit=
GET /plan?from=&to=&date=&after=HH:mm&maxTransfers=&maxWalk=&limit=
GET /plan-many?from=&to=&to=&…                (as /plan, 1 to 12 `to`)
```

Answers use unir-mcp's field names, so a client written for UNIR reads STCP with little change.

## Memory

The STCP feed is large (about 660,000 stop times). `docker-compose.yml` gives the API 384 MiB and the MCP server 128 MiB.

Measured in those containers on 22 December 2026 (container memory in MiB, live positions on):

| State | api (384 MiB, heap 256) | server (128 MiB, heap 80) |
|---|---|---|
| idle, no timetable, live off | 30 | 28 |
| one timetable loaded | 102, peak 157 while loading | 35 |
| the same under load | 155 | 60 |
| two timetables held, the second a larger one (9.4 MB zip) | 150, peak 243 while loading | 31 |
| the same under load | 210 | 55 |

"Under load" is 40 seconds of four clients calling `plan_trip`, `plan_trips` (11 destinations), `get_departures` and `get_vehicles` without a pause.

## Errors and logging

API errors look like `{error:{code,message,details}}`. An invalid parameter is `INVALID_TIME`, `INVALID_DATE`, `INVALID_LIMIT`, `INVALID_DIRECTION` or, for anything else, `INVALID_REQUEST`.

Logs carry metadata only: error name and code, route pattern or MCP tool name, status and duration (JSON lines on stderr). Tool arguments, query strings, request bodies, URLs and error messages are never logged, because arguments can contain a user's coordinates.

## License

[MIT](LICENSE) covers the code only, not the data.
