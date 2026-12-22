/** Small hand-made feeds and fake data sources. No real feed is committed: neither source states a licence. */
import { strToU8, zipSync } from "fflate";
import { FeedStore, type FeedStoreOptions } from "../src/services/feed/index.js";

export const PAGE_URL = "https://www.metrodoporto.pt/pages/337";
export const OPERATOR_ZIP = "https://www.metrodoporto.pt/metrodoporto/uploads/document/file/794/google_transit.zip";
export const CKAN_SEARCH = "https://dadosabertos.cm-porto.pt/api/3/action/package_search?fq=name:horarios-paragens-e-rotas-metro-porto";
export const PORTAL = "https://dadosabertos.cm-porto.pt/dataset/x/resource";

/** Monday 2026-12-21, noon in Lisbon. */
export const NOW = Date.parse("2026-12-21T12:00:00Z");
export const HOUR = 3_600_000;

const csv = (...rows: string[]) => `${rows.join("\n")}\n`;

export interface FeedSpec {
  from?: string;
  until?: string;
  /** Timestamp of the files inside the zip. */
  mtime?: string;
  /** Headsign of the first weekday A trip, to tell feeds apart. */
  mark?: string;
  /** Replace or (with null) remove files. */
  files?: Record<string, string | null>;
}

/**
 * Stops S1 "Um", S2 "Dois, Norte" and S3 "Três" (zones Z1, Z1, Z2).
 * Line A: weekdays (06:01 and 23:50 -> 24:10), Saturdays, Sundays. Line Bx (route "Bexp"): weekdays only.
 * 8 December is a holiday: A swaps to the Sunday service; Bx is left running, as in the real feed.
 */
export function feedFiles(spec: FeedSpec = {}): Record<string, string> {
  const from = (spec.from ?? "2026-09-07").replaceAll("-", "");
  const until = (spec.until ?? "2026-12-31").replaceAll("-", "");
  const days = (bits: string) => bits.split("").join(",");
  const files: Record<string, string | null> = {
    // BOM, CRLF, quoted comma and doubled quotes.
    "stops.txt": '﻿stop_id,stop_name,stop_lat,stop_lon,zone_id\r\nS1,Um,41.10,-8.60,Z1\r\nS2,"Dois, ""Norte""",41.11,-8.61,Z1\r\nS3,Três,41.12,-8.62,Z2\r\n',
    "routes.txt": csv("route_id,route_short_name,route_color,route_text_color", "A,A,199fda,FFFFFF", "Bexp,Bx,,"),
    "trips.txt": csv(
      "route_id,service_id,trip_id,trip_headsign,direction_id,shape_id,wheelchair_accessible",
      `A,AU,AU1,${spec.mark ?? "Três"},0,sh,1`,
      "A,AU,AU2,Três,0,sh,1",
      "A,AU,AU3,,1,,",
      "A,AS,AS1,Três,0,sh,1",
      "A,ADF,ADF1,Três,0,sh,1",
      "A,ADF,ADF2,Três,0,sh,1",
      "Bexp,BexpU,BX1,Três,0,sh,1",
    ),
    "stop_times.txt": csv(
      "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
      "AU1,6:01:00,6:01:00,S1,0",
      "AU1,6:03:00,6:03:00,S2,1",
      "AU1,6:05:00,6:06:00,S3,2",
      // Rows out of order on purpose.
      "AU2,24:10:00,24:10:00,S3,2",
      "AU2,23:50:00,23:50:00,S1,0",
      "AU2,24:00:00,24:00:00,S2,1",
      "AU3,7:00:00,7:00:00,S3,0",
      "AU3,7:09:00,7:09:00,S1,1",
      "AS1,8:00:00,8:00:00,S1,0",
      "AS1,8:10:00,8:10:00,S3,1",
      "ADF1,9:00:00,9:00:00,S1,0",
      "ADF1,9:10:00,9:10:00,S3,1",
      "ADF2,25:00:00,25:00:00,S1,0",
      "ADF2,25:41:00,25:41:00,S3,1",
      "BX1,6:30:00,6:30:00,S1,0",
      "BX1,6:38:00,6:38:00,S3,1",
    ),
    "calendar.txt": csv(
      "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date",
      `AU,${days("1111100")},${from},${until}`,
      `BexpU,${days("1111100")},${from},${until}`,
      `AS,${days("0000010")},${from},${until}`,
      `ADF,${days("0000001")},${from},${until}`,
    ),
    "calendar_dates.txt": csv(
      "service_id,date,exception_type",
      ...(from <= "20261208" && until >= "20261208" ? ["ADF,20261208,1", "BexDF,20261208,1", "AU,20261208,2", "AS,20261208,2"] : []),
    ),
    "fare_attributes.txt": csv("fare_id,price,currency_type,payment_method,transfers", "Z3,1.85,EUR,1,", "Z2,1.40,EUR,1,"),
    "fare_rules.txt": "﻿fare_id,route_id,origin_id,destination_id\nZ2,,Z1,Z1\nZ3,,Z1,Z2\nZ2,,Z1,Z2\nZ2,,Z2,Z1\n",
    "transfers.txt": csv("from_stop_id,to_stop_id,transfer_type", "S2,S2,0"),
    "shapes.txt": csv("shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence", "sh,41.12,-8.62,1", "sh,41.10,-8.60,0"),
    ...spec.files,
  };
  return Object.fromEntries(Object.entries(files).filter((e): e is [string, string] => e[1] !== null));
}

export const zipFiles = (files: Record<string, string>, mtime = "2026-10-20T15:00:00"): Uint8Array =>
  zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])), { mtime: new Date(mtime) });

export const feedZip = (spec: FeedSpec = {}) => zipFiles(feedFiles(spec), spec.mtime);

export const page = (...links: [href: string, label: string][]) =>
  `<html><ul class='documents'>${links
    .map(([href, label]) => `<li><a target="blank" data-ignore="true" href="${href}">\n  <span>${label}</span>\n</a></li>`)
    .join("")}</ul></html>`;

export const OPERATOR_PAGE = page(
  ["/metrodoporto/uploads/document/file/807/horarios.pdf", "Horários"],
  [new URL(OPERATOR_ZIP).pathname, "GTFS Horários  (para aplicações)"],
);

export const ckan = (...resources: [url: string, name: string, format?: string][]) =>
  JSON.stringify({
    result: {
      results: [
        { name: "something-else", resources: [] },
        {
          name: "horarios-paragens-e-rotas-metro-porto",
          resources: resources.map(([url, name, format = "ZIP"]) => ({ url, name, format, last_modified: "2026-09-04T12:00:00" })),
        },
      ],
    },
  });

type Reply = string | Uint8Array | number | Error | { body: Uint8Array | string; etag?: string; lastModified?: string } | { redirect: string };

export interface Fake {
  /** URL -> what it serves now; change it between calls. Unlisted URLs answer 404. */
  routes: Record<string, Reply>;
  requests: { url: string; headers: Record<string, string> }[];
  count: (url: string) => number;
  fetch: typeof fetch;
  clock: { now: number };
  store: (options?: FeedStoreOptions) => FeedStore;
}

export function fakeSources(routes: Record<string, Reply> = {}, now = NOW): Fake {
  const fake: Fake = {
    routes,
    requests: [],
    clock: { now },
    count: (url) => fake.requests.filter((r) => r.url === url).length,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      fake.requests.push({ url, headers });
      const reply = fake.routes[url];
      if (reply === undefined) return new Response("no", { status: 404 });
      if (reply instanceof Error) throw reply;
      if (typeof reply === "number") return new Response(null, { status: reply });
      if (typeof reply === "string" || reply instanceof Uint8Array) return new Response(reply as ConstructorParameters<typeof Response>[0]);
      if ("redirect" in reply) return new Response(null, { status: 302, headers: { location: reply.redirect } });
      if (reply.etag && headers["if-none-match"] === reply.etag) return new Response(null, { status: 304 });
      const h: Record<string, string> = {};
      if (reply.etag) h.etag = reply.etag;
      if (reply.lastModified) h["last-modified"] = reply.lastModified;
      return new Response(reply.body as ConstructorParameters<typeof Response>[0], { headers: h });
    }) as typeof fetch,
    store: (options = {}) => new FeedStore({ fetchImpl: fake.fetch, now: () => fake.clock.now, ...options }),
  };
  return fake;
}

/** An operator serving `zip`, and a portal serving the given files, newest first by name. */
export function standard(zip: Uint8Array = feedZip(), portal: Uint8Array[] = []): Fake {
  const routes: Record<string, Reply> = { [PAGE_URL]: OPERATOR_PAGE, [OPERATOR_ZIP]: zip };
  routes[CKAN_SEARCH] = portal.length
    ? ckan(...portal.map((_, i): [string, string] => [`${PORTAL}/${i}/___`, `GTFS STCP ${String(28 - i).padStart(2, "0")}-09-2026`]))
    : 503;
  portal.forEach((z, i) => (routes[`${PORTAL}/${i}/___`] = z));
  return fakeSources(routes);
}
