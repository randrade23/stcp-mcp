/** A small hand-written network, a fake geocoder and a fake status page. Nothing here reaches the network. */
import { vi } from "vitest";
import { createApp } from "../src/app.js";
import { feedZip, NOW, standard } from "./helpers.js";

const csv = (...rows: string[]) => `${rows.join("\n")}\n`;

export const STOPS = [
  ["5726", "Trindade", 41.1523, -8.6093, "PRT1"],
  ["5766", "Aliados", 41.1486, -8.6109, "PRT1"],
  ["5778", "São Bento", 41.1455, -8.6105, "PRT1"],
  ["5791", "Hospital São João", 41.183, -8.602, "PRT3"],
  ["5725", "NorteShopping I Sete Bicas", 41.1824, -8.6521, "PRT2"],
  ["5723", "Senhor de Matosinhos", 41.188, -8.69, "MTS1"],
  ["5782", "Aeroporto", 41.237, -8.67, "VCD8"],
  ["5754", "Araújo", 41.21, -8.65, "MAI1"],
  ["5756", "Castêlo da Maia", 41.26, -8.62, "MAI2"],
  ["5731", "Árvore", 41.34, -8.72, "VCD3"],
  ["5746", "Póvoa de Varzim", 41.378, -8.758, "PV_VC"],
] as const;

/** line, service, direction, stop ids. */
const TRIPS: [string, string, 0 | 1, string[]][] = [
  ["A", "WK", 0, ["5726", "5725", "5723"]],
  ["A", "WK", 1, ["5723", "5725", "5726"]],
  ["B", "WK", 0, ["5726", "5725", "5731", "5746"]],
  ["B", "WK", 1, ["5746", "5731", "5725", "5726"]],
  ["Bexp", "WK", 0, ["5726", "5746"]],
  ["D", "WK", 0, ["5791", "5726", "5766", "5778"]],
  ["D", "WK", 0, ["5791", "5726", "5766"]],
  ["D", "WK", 0, ["5791", "5726", "5766"]],
  // A line that does not exist today, on Saturdays only.
  ["G", "SAT", 0, ["5782", "5754", "5756"]],
];

export const FEED = feedZip({
  files: {
    "stops.txt": csv("stop_id,stop_name,stop_lat,stop_lon,zone_id", ...STOPS.map((s) => s.join(","))),
    "routes.txt": csv("route_id,route_short_name,route_color,route_text_color", "A,A,199fda,FFFFFF", "B,B,c63920,FFFFFF", "Bexp,Bx,c63920,FFFFFF", "D,D,ebbc14,", "G,G,ff69b4,000000"),
    "trips.txt": csv("route_id,service_id,trip_id,direction_id", ...TRIPS.map(([r, s, d], i) => `${r},${s},t${i},${d}`)),
    "stop_times.txt": csv(
      "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
      ...TRIPS.flatMap(([, , , ids], i) => ids.map((id, n) => `t${i},${8 + i}:0${n}:00,${8 + i}:0${n}:00,${id},${n}`)),
    ),
    "calendar.txt": csv(
      "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date",
      "WK,1,1,1,1,1,0,0,20260907,20261231",
      "SAT,0,0,0,0,0,1,0,20260907,20261231",
    ),
    "calendar_dates.txt": "service_id,date,exception_type\n",
    "fare_attributes.txt": csv("fare_id,price,currency_type", "Z2,1.40,EUR", "Z3,1.85,EUR", "Z4,2.30,EUR"),
    "fare_rules.txt": csv(
      "fare_id,origin_id,destination_id",
      "Z3,VCD8,MAI1",
      "Z2,VCD8,MAI1",
      "Z2,VCD8,MAI2",
      "Z3,VCD8,MAI2",
      "Z3,VCD3,MAI1",
      "Z4,VCD3,MAI1",
      "Z3,VCD3,MAI2",
      "Z4,VCD3,MAI2",
      "Z2,MAI1,VCD8",
      "Z2,PRT1,PRT1",
    ),
    "transfers.txt": null,
    "shapes.txt": null,
  },
});

export const GEOCODER = "https://go.tmlmobilidade.pt/hub/api/v1/motis/geocode";
export const STATUS_PAGE = "https://www.metrodoporto.pt/";

export const hit = (name: string, lat: number, lon: number, area?: string) => ({ name, lat, lon, areas: area ? [{ name: area, default: true }] : [] });
export const geocoded = (...data: ReturnType<typeof hit>[]) => JSON.stringify({ data, error: null, status_code: "200" });

export const ICONS: Record<string, string> = { A: "lina_a-01_1_38_38.png", B: "linha_b-01_1_38_38.png", D: "lina_d-01_1_38_38.png" };

export type Entry = [title: string, text: string, icon?: string];

export const OK_ENTRIES: Entry[] = [
  ["Trindade - Sr. de Matosinhos", "Ok", ICONS.A],
  ["Trindade - P&oacute;voa de Varzim", "OK", ICONS.B],
  ["Hospital S. Jo&atilde;o - S&atilde;o Bento", "Ok.", ICONS.D],
];

export function statusPage(entries: Entry[] = OK_ENTRIES, { id = "links_list_20", heading = "Estado das Linhas" } = {}): string {
  const li = ([title, text, icon]: Entry) =>
    `<li>${icon ? `<div class="image"><img alt="" src="/imgcrop/x/${icon}" /></div>` : ""}
     <div class="title widget_field"><div class="widget_value"><h4>${title}</h4></div></div>
     <div class="text widget_field"><div class="widget_value"><div class="writer_text"><p>${text}</p><div class="clear"></div></div></div></div></li>`;
  return `<html><body><div id="links_list_1" class="widget links_list"><ul><li><h4>Um - Outro</h4><p>no</p></li></ul></div>
    ${heading ? `<div id="article_63" class="widget article"><div class="writer_text"><h4>${heading}</h4></div></div>` : ""}
    <div id="${id}" class="widget links_list"><script>var s = "<li><h4>x</h4></li>";</script><ul>${entries.map(li).join("")}</ul></div>
    <div id="links_list_19" class="widget links_list"><ul><li><h4>Depois - Fora</h4><p>no</p></li></ul></div></body></html>`;
}

export type Reply = string | number | Error | "hang";

/** A `fetch` that answers by URL (query string ignored) and records what it was asked. */
export function fakeFetch(routes: Record<string, Reply>) {
  const requests: URL[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push(url);
    const reply = routes[url.origin + url.pathname];
    if (reply === "hang") return new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason as Error)));
    if (reply instanceof Error) throw reply;
    if (reply === undefined || typeof reply === "number") return new Response(null, { status: reply ?? 404 });
    return new Response(reply);
  }) as typeof fetch;
  return { routes, requests, fetch: fetchImpl };
}

/** The app over the fixture feed, with the geocoder and status page stubbed as the global `fetch`. */
export function testApp(routes: Record<string, Reply> = {}, feed: Uint8Array = FEED, now: () => number = () => NOW) {
  const web = fakeFetch(routes);
  vi.stubGlobal("fetch", web.fetch);
  const feeds = standard(feed);
  feeds.clock.now = now();
  const app = createApp({ feeds: feeds.store(), now });
  const get = async (path: string) => {
    const res = await app.request(path);
    return { status: res.status, body: (await res.json()) as any };
  };
  return { web, get, app };
}
