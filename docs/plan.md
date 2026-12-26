# stcp-mcp: plan

A rolling plan. What each data source gives, and its quirks, is in [`data-sources.md`](data-sources.md).

## Shape

Same layout as `cp-mcp`, `unir-mcp` and `metroporto-mcp`:

```
agent ──MCP/stdio or HTTP──▶ packages/mcp ──HTTP──▶ packages/api ──┬─HTTPS─▶ GTFS zip (Porto open data, CKAN)
                             (thin tool layer)      (Hono REST: all ├─WSS───▶ GTFS-RT vehicle positions (Porto Digital MQTT)
                                                     the logic)     ├─HTTPS─▶ FIWARE vehicle positions (fallback)
                                                                    ├─HTTPS─▶ stcp.pt service-change page (alerts)
```

Ports: API 8790, MCP over HTTP 8795. Env prefix `STCP_`. Stack: Node 22, pnpm workspace, TypeScript, Hono, zod, vitest.

- The feed layer, planner ends and hardening come from `metroporto-mcp`.
- The live layer, live overlay in the planner, `backups` and the **answer shapes** come from `unir-mcp`, so a client written for UNIR reads STCP with little change.

## Tools (all read-only, one API call each)

The ten of `unir-mcp`, same names and parameters: `find_stops`, `find_lines`, `get_line`, `get_departures`, `get_line_schedule`, `get_trip`, `get_vehicles`, `plan_trip`, `plan_trips`, `get_alerts`.

## Rules

- **Stops** are GTFS `stop_id`s, the code printed on the pole ("AAL1"). Exact, case-insensitive. Names are searched only by `find_stops`. Several ids can stand at the same spot ("AAL2", "0AAL2", "1AL2"): they stay separate stops, and answers list the others as `sameSpot`.
- **`near`, `from` and `to`** take a stop id, an exact stop name or `lat,lon`, and nothing else: no place search. Poles of one name chained within 250 m are one place; a name used in places far apart is `STOP_AMBIGUOUS`, with the candidates.
- **Lines** are what is painted on the bus: `route_short_name` ("200", "3M", "ZC"). `route_id` is accepted too (ZC is `107`).
- Every time carries what it rests on. `realtime: true` only with a fresh fix of that very bus. No delay is ever guessed for a bus with no fix.
- **ETAs are ours.** No source we may use publishes them. They come from the bus's reported next stop and position plus the scheduled running times (below), so `estimateSource` is `"position"`.
- **The published timetable can be the wrong one.** On 2026-12-22 every bus ran `353|D6` (school holidays) while the open-data zip had only versions 349 and 350 and called the day a school day. This is detected and said, never hidden (`timetable.matchesLiveService`, `uncertain`).
- A date no feed covers is an error (`TIMETABLE_NOT_PUBLISHED`, `TIMETABLE_UNAVAILABLE`), never an empty list.
- Logs carry metadata only. Sorting is total, so the same data gives the same answer.
- We never call `stcp.pt/api/*`: its robots.txt disallows it.

## Live layer (`packages/api/src/services/live/`)

`VehicleSource` gives `VehicleFix`es; `LiveService.snapshot(now)` matches them to the timetable and gives `LiveRun`s. The types are in `live/types.ts`, the contract between the live layer and everything that uses it.

1. **Match.** By exact trip id and start date. Else by the id's pattern token (`703_0_2`), start time and service date. Else no `trip`, but a `reference`: the trip of the same token with the nearest start, used only for its running times.
2. **Next stop.** The feed's `stop_id` at (or nearest to) its `current_stop_sequence`. FIWARE has neither: project the position on the pattern.
3. **ETA.** Time left to the next stop is the scheduled running time of that hop times the share of it still ahead; later stops add scheduled running times. A bus waiting at its first stop leaves no earlier than its start time. A passed stop has no ETA.
4. **Delay.** ETA minus (start time + running time from the first stop). Null without a start time.
5. **Freshness.** A fix older than 3 minutes gives no ETA; older than 10 it is dropped.
6. **Does the timetable match the street?** With at least 20 runs that have a start time: the share found in the day's timetable by step 1, true from 80%. Fewer runs: null.

## Phases and who builds what

| Part | Owns | Depends on |
|---|---|---|
| A. Feed and network | `services/feed/`, `stops`, `lines`, `schedule`, `places`, `notices*`, `routes/network.ts`, `scripts/feed-check.ts` | scaffold |
| B. Live layer | `services/live/` | `Timetable`, `live/types.ts` |
| C. Boards, trips, planner | `services/departures.ts`, `trips.ts`, `vehicles.ts`, `planner/`, `routes/{timetables,plan,live}.ts` | `Timetable`, `live/types.ts` |
| D. MCP, alerts, packaging | `packages/mcp/`, `services/alerts.ts`, `routes/alerts.ts`, Docker, CI, README | tool list above |
| E. transportai | provider `stcp` in the transportai repo (a pull request) | answer shapes of `unir-mcp` |

- [x] 0. Sources checked live, plan, scaffold.
- [x] 1. Parts A to D, then integration on live data, memory measured.
- [ ] 2. Part E.

## Not doing

- Fares (the feed has none), trams 1, 18 and 22 (not in the feed), ticketing.
- The city's OpenTripPlanner (`otp.portodigital.pt`): it plans with the same out-of-date zip, and its delays are matched against it.
