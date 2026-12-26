/** A small hand-written network. Nothing here reaches the network. */
import { vi } from "vitest";
import { createApp } from "../src/app.js";
import { feedZip, NOW, standard } from "./helpers.js";

const csv = (...rows: string[]) => `${rows.join("\n")}\n`;

export const STOPS = [
  ["TRD1", "TRINDADE", 41.1518, -8.6096, "PRT1"],
  // One pole each side of the avenue, and a second id on one of them.
  ["AAL1", "AV.ALIADOS", 41.1489, -8.6113, "PRT1"],
  ["AAL2", "AV. ALIADOS", 41.14961, -8.61016, "PRT1"],
  ["1AL2", "AV.ALIADOS", 41.14961, -8.61016, "PRT1"],
  ["SBT1", "SÃO BENTO", 41.1455, -8.6105, "PRT1"],
  ["HSJ1", "HOSP. S. JOÃO (METRO)", 41.183, -8.602, "PRT3"],
  ["CMS1", "CASA DA MÚSICA (METRO)", 41.1588, -8.6308, "PRT1"],
  // One name, two places kilometres apart.
  ["IGR1", "IGREJA", 41.188, -8.69, "MTS1"],
  ["IGR2", "IGREJA", 41.26, -8.62, "MAI2"],
  ["ARV1", "ÁRVORE", 41.34, -8.72, "VCD8"],
] as const;

/** route id, service, direction, stop ids. */
const TRIPS: [string, string, 0 | 1, string[]][] = [
  ["200", "WK", 0, ["TRD1", "AAL1", "SBT1"]],
  ["200", "WK", 1, ["SBT1", "AAL2", "TRD1"]],
  ["200", "WK", 0, ["TRD1", "AAL1"]],
  ["107", "WK", 0, ["HSJ1", "CMS1", "IGR1"]],
  ["10M", "SAT", 0, ["IGR2", "ARV1", "1AL2"]],
  ["3M", "SAT", 0, ["TRD1", "IGR2"]],
];

export const FEED = feedZip({
  files: {
    "stops.txt": csv("stop_id,stop_name,stop_lat,stop_lon,zone_id", ...STOPS.map((s) => s.join(","))),
    "routes.txt": csv(
      "route_id,route_short_name,route_long_name,route_color,route_text_color",
      "200,200,BOLHÃO - CASTELO DO QUEIJO,199fda,FFFFFF",
      "107,ZC,ESTÁDIO DO DRAGÃO - AREIAS,187EC2,FFFFFF",
      "10M,10M,AV.ALIADOS - VILA D'ESTE,000000,FFFFFF",
      "3M,3M,,000000,FFFFFF",
    ),
    "trips.txt": csv(
      "route_id,service_id,trip_id,trip_headsign,direction_id",
      ...TRIPS.map(([r, s, d, ids], i) => `${r},${s},t${i},${STOPS.find((x) => x[0] === ids.at(-1))![1]},${d}`),
    ),
    "stop_times.txt": csv(
      "shape_dist_traveled,trip_id,arrival_time,departure_time,stop_id,stop_sequence",
      ...TRIPS.flatMap(([, , , ids], i) => ids.map((id, n) => `${n * 400},t${i},${8 + i}:0${n}:00,${8 + i}:0${n}:00,${id},${n + 1}`)),
    ),
    "calendar.txt": csv(
      "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date",
      "WK,1,1,1,1,1,0,0,20260907,20261231",
      "SAT,0,0,0,0,0,1,0,20260907,20261231",
    ),
    "calendar_dates.txt": "service_id,date,exception_type\n",
    "fare_attributes.txt": null,
    "fare_rules.txt": null,
    "transfers.txt": null,
    "shapes.txt": null,
  },
});

/** The app over the fixture feed, with every outgoing request recorded and refused. */
export function testApp(feed: Uint8Array = FEED, now: () => number = () => NOW) {
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    requests.push(String(input));
    throw new Error("no test reaches the network");
  });
  const feeds = standard(feed);
  feeds.clock.now = now();
  const app = createApp({ feeds: feeds.store(), now });
  const get = async (path: string) => {
    const res = await app.request(path);
    return { status: res.status, body: (await res.json()) as any };
  };
  return { requests, get, app };
}
