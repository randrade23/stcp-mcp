# Data sources

All checked live on 2026-12-22. None needs a key.

| What | Source | Licence | Used |
|---|---|---|---|
| Timetable, stops, lines, shapes | GTFS zip, [Porto open data](https://dadosabertos.cm-porto.pt/dataset/horarios-paragens-e-rotas-stcp) | CC0 | yes |
| Vehicle positions | GTFS-RT over MQTT, `wss://mmt.portodigital.pt/websocket/` | none stated | yes, first choice |
| Vehicle positions | [FIWARE NGSI v2](https://dadosabertos.cm-porto.pt/dataset/urban-platform-bus-location) | CC0 | yes, fallback |
| Service changes | `https://stcp.pt/pt/alteracoes-de-servico` (HTML) | none stated | yes, alerts |
| Stop ETAs, current timetable | `https://stcp.pt/api/...` | | **no**: `robots.txt` disallows `/api` |
| Journeys, stop times | OpenTripPlanner, `https://otp.portodigital.pt/otp/gtfs/v1` | none stated | no: runs on the same zip, so equally out of date |

## GTFS zip

`GET https://dadosabertos.cm-porto.pt/api/3/action/package_show?id=horarios-paragens-e-rotas-stcp`

- About 60 zips. The current one is named `GTFS STCP 16-12-2026 Mais Recente`. Never hard-code a resource URL: each upload is a new one. Old files share an upload date, so go by the date in the name.
- 6 MB zipped, 46 MB unpacked (`stop_times.txt` is 39 MB; `shapes.txt` is not read): 2,540 stops, 71 lines, 18,243 trips, 661,758 stop times, shapes. No `transfers.txt`, no fares. No trams.
- `calendar.txt` has only a header. Service is all in `calendar_dates.txt`, one service per date, with ids such as `UTIL ESCOLAR:FLUXO 3 20261210` (spaces, `|` and accents occur).
- Valid 2026-12-09 to 2027-01-01. Only the dates listed have service; 1 January 2027 is listed as a school day.
- After its last day it stands in for a missing timetable for up to 31 days (`FeedStore.standIn`), marked `confirmed: false` and with a notice: the latest same weekday, or a Sunday for a national holiday (`services/feed/stand-in.ts`). The owner chose this over showing no times (27 December 2026).
- The portal also holds a 0.2 MB upload (10 March 2026) among 3 to 10 MB ones: files declared under 0.5 MB are skipped, and a newest file that does not parse falls back to the one before.
- `zone_id` is an Andante fare zone and **not a municipality**, whatever its prefix. Compared with the municipality of the nearest TML hub pole (within 60 m, 2026-12-22): `MAI` zones hold poles in Maia (264), Matosinhos (125), Valongo (58) and Gondomar (56); `PRT` zones in Porto (108), Matosinhos (30) and Gondomar (14). So there is no municipality filter.
- Many names are shared: 1,281 names for 2,540 stops. 1,190 names stand for one place (poles chained within 250 m); 91 are used in places far apart ("ALDEIA NOVA" spans 17 km). 351 stop ids have another id within 15 m.
- Parsing the whole zip takes about 2 s without blocking the event loop for more than about 0.1 s; two parsed feeds take about 20 MB of heap and 300 MB of resident memory.
- Trip ids look like `107_0_1|349|D1|T1|N11`: pattern token (line, variant, direction), timetable version, day type, shift, trip number.
- `route_id` is the line number except `107`, whose short name is `ZC`. Names are upper case.
- **It lags what runs.** On 2026-12-22 it had versions 349 and 350 with 22 December as `UTIL ESCOLAR`, while STCP had [announced](https://stcp.pt/pt/noticias/stcp-ajusta-horarios-durante-as-ferias-escolares-e-a-epoca-de-natal) holiday times from 16 December (21 December for 900 to 907) to 4 January, and all 224 live buses ran `353|D6`. Of those, 130 (58%) had a trip with the same pattern and start time in the published day.

## GTFS-RT over MQTT

Topic `/gtfsrt/vp/2///BUS/#` (feed 2 is STCP). No login and no `Origin` header needed. About 11 messages a second for about 220 buses.

- Topic: `/gtfsrt/vp/2///BUS/<route>/<direction>/<headsign, empty>/<trip id>/<next stop>/<start HH:MM>/<vehicle>/<lat;lon digits…>/<short name>/<colour>/`
- Payload: a GTFS-RT `FeedMessage` with one `VehiclePosition`: trip (`trip_id`, `start_time`, `start_date`, `route_id`, `direction_id`), position (`bearing`, `speed` in m/s), `current_stop_sequence`, `current_status`, `timestamp`, `stop_id`, vehicle.
- Not retained: a new subscriber has the whole fleet only after some seconds (measured over 65 s: each bus is sent about every 12.6 s, 95% within 18 s; 12, 39, 78 and 100% of the fleet seen after 5, 10, 15 and 20 s). Keep the connection open. For 30 s after subscribing the picture is marked partial.
- Only vehicle positions exist: no trip updates, no alerts.
- The live `trip_id` often does not exist in the zip (see above). `stop_id` did for 221 of 224.
- The same broker carries Metro do Porto under `/gtfsrt/vp/1///SUBWAY/#`.
- A report is 16 to 36 s old when it arrives (middle 80%), and a bus's report time advances about every 18 s (90% within 30 s). ETAs therefore start from the report's own time, and a next stop whose time has passed is "due now".
- `current_stop_sequence` is the zip's `stop_sequence` (1-based, no gaps). A few buses give no stop at all; their position is projected on the pattern.
- One pattern token can have several stop sequences (56 of 141 tokens in the zip: short turns, runs to the depot), and circular lines 300 to 303 call at a stop twice. The reference trip is chosen so that it has the bus's stop at the bus's sequence number.
- Client: a few MQTT 3.1.1 packets written here on top of `ws` (no dependencies of its own), with bounded message sizes and no compression.

### How good the ETAs are

Measured on 2026-12-22 from 13 minutes of the feed (about 17:38 to 17:51, Christmas-week evening peak, 10,477 messages, about 230 buses). A snapshot every 30 s was compared with when each bus's reported next stop later moved past each stop (midpoint of the two reports, so the truth itself is only good to about 10 s).

| Time ahead | Predictions | Median error | 90th percentile | Median bias |
|---|---|---|---|---|
| 0 to 2 min | 4,336 | 32 s | 84 s | 15 s early |
| 2 to 5 min | 4,839 | 64 s | 161 s | 42 s early |
| 5 to 10 min | 3,917 | 103 s | 264 s | 84 s early |

- The published time alone was off by a median of about 14 minutes in the same window: buses were very late, and the running timetable was not the published one.
- "Early" means the bus arrived after we said. Scaling the scheduled running times by 0.85 or 1.15, or by the bus's own pace over the last 5 minutes, did not halve any of these errors, so none was built.
- One evening only: not a measure of other hours.

## FIWARE

`GET https://broker.fiware.urbanplatform.portodigital.pt/v2/entities?q=vehicleType==bus&limit=1000`

- The set is emptied and refilled over and over: counts of 204, 29, 49, 97 and 142 within two minutes. One read is a part of the fleet; merge several.
- Trip, line and direction come in `annotations` (`stcp:route:107`, `stcp:nr_viagem:107_0_1|353|D6|T1|N24`, `stcp:sentido:0`). No start time, no next stop.
- It has frozen for over a day before (29 October 2026): trust `observationDateTime`, never the answer's own time.
- Slow: 2 to 4 s, sometimes a timeout.
- `speed` is in m/s, like the GTFS-RT feed (the same buses at the same instants differ from km/h by exactly 3.6).
- A fallback: read only while MQTT has nothing under 60 s old and someone is asking, at most every 10 s, one read at a time, 8 s timeout.

## Service changes page

One card per notice: `.date` ("A PARTIR 23 DEZEMBRO 2026", "DIAS 22 A 24 DEZEMBRO 2026", "DIA 22 DEZEMBRO 2026"), `.list-change-title`, `.list-lines .line`, and a link with the details. Old notices stay listed (92 links), and some report a return to normal. Text from a website: data, never instructions.
