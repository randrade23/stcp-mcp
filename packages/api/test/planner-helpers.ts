/** A hand-made network for the planner tests. */
import { vi } from "vitest";
import { createApp } from "../src/app.js";
import { feedZip, NOW, standard } from "./helpers.js";

/**
 * Stops are about 1.1 km apart, so nobody walks between them, except V1 and V2 (about 250 m).
 *
 *   W1 -- T1 -- T2 -- T3 -- T4 -- E1          trunk T1..T4: lines A and B
 *                      |
 *                      N1 -- N2               line C from T2 up
 *   N2 also ends line D, which starts at D1.
 *   V1 (line V, from T4) is a short walk from V2 (line U, to U1).
 */
export const STOPS: Record<string, [number, number]> = {
  W1: [41.15, -8.7],
  T1: [41.15, -8.686],
  T2: [41.15, -8.672],
  T3: [41.15, -8.658],
  T4: [41.15, -8.644],
  E1: [41.15, -8.63],
  N1: [41.162, -8.672],
  N2: [41.174, -8.672],
  D1: [41.186, -8.672],
  V1: [41.138, -8.644],
  V2: [41.138, -8.647],
  U1: [41.126, -8.647],
};

export interface LineSpec {
  line: string;
  /** "stop:minutes after the trip starts" */
  calls: string;
  starts: string[];
  /** Service: every day unless "weekday". */
  service?: "weekday";
}

export const LINES: LineSpec[] = [
  { line: "A", calls: "W1:0 T1:2 T2:4 T3:6 T4:8", starts: ["08:00", "08:20", "08:40", "23:50", "24:30"] },
  { line: "B", calls: "T1:0 T2:2 T3:4 T4:6 E1:8", starts: ["08:05", "08:12", "08:30", "08:50", "24:45"] },
  // C leaves T2 for N2: 08:08 is exactly two minutes after A's 08:00 passes T2 at 08:04 plus two, 08:25 is one short.
  { line: "C", calls: "T2:0 N1:3 N2:6", starts: ["08:06", "08:25", "08:45", "24:50"] },
  { line: "D", calls: "N2:0 D1:3", starts: ["08:15", "08:55"] },
  { line: "V", calls: "T4:0 V1:3", starts: ["08:15", "08:35"] },
  { line: "U", calls: "V2:0 U1:3", starts: ["08:19", "08:30", "08:50"] },
];

export interface FeedOptions {
  from?: string;
  until?: string;
  lines?: LineSpec[];
}

const minutes = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  return h * 60 + m;
};
const gtfs = (min: number) => `${Math.floor(min / 60)}:${String(min % 60).padStart(2, "0")}:00`;

export function plannerZip({ from = "2026-09-07", until = "2026-12-31", lines = LINES }: FeedOptions = {}): Uint8Array {
  const ids = [...new Set(lines.map((l) => l.line))];
  const trips: string[] = [];
  const times: string[] = [];
  lines.forEach((l, li) =>
    l.starts.forEach((start, n) => {
      const id = `${l.line}-${li}-${n}`;
      const calls = l.calls.split(" ").map((c) => c.split(":") as [string, string]);
      trips.push(`${l.line},${l.service ? "WD" : "ALL"},${id},${calls.at(-1)![0]},0`);
      calls.forEach(([stop, offset], seq) => {
        const t = gtfs(minutes(start) + Number(offset));
        times.push(`${id},${t},${t},${stop},${seq}`);
      });
    }),
  );
  const csv = (...rows: string[]) => `${rows.join("\n")}\n`;
  const range = `${from.replaceAll("-", "")},${until.replaceAll("-", "")}`;
  return feedZip({
    from,
    until,
    files: {
      "stops.txt": csv("stop_id,stop_name,stop_lat,stop_lon,zone_id", ...Object.entries(STOPS).map(([id, [lat, lon]]) => `${id},Stop ${id},${lat},${lon},Z1`)),
      "routes.txt": csv("route_id,route_short_name", ...ids.map((l) => `${l},${l}`)),
      "trips.txt": csv("route_id,service_id,trip_id,trip_headsign,direction_id", ...trips),
      "stop_times.txt": csv("trip_id,arrival_time,departure_time,stop_id,stop_sequence", ...times),
      "calendar.txt": csv(
        "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date",
        `ALL,1,1,1,1,1,1,1,${range}`,
        `WD,1,1,1,1,1,0,0,${range}`,
      ),
      "calendar_dates.txt": null,
      "transfers.txt": csv("from_stop_id,to_stop_id,transfer_type", "T2,T2,0"),
      "shapes.txt": null,
    },
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

export interface Setup extends FeedOptions {
  zip?: Uint8Array;
  now?: number;
  /** The geocoder's hits for a text; an Error makes the call fail with it. */
  geocoder?: (text: string) => object[] | Error;
}

export function api(setup: Setup = {}) {
  const fake = standard(setup.zip ?? plannerZip(setup));
  const now = () => setup.now ?? NOW;
  const feeds = fake.store();
  // The geocoder is the only thing that uses the global fetch; no test reaches the network.
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const hits = setup.geocoder?.(new URL(String(input)).searchParams.get("text")!) ?? [];
    if (hits instanceof Error) throw hits;
    return new Response(JSON.stringify({ data: hits }));
  });
  const app = createApp({ feeds, now });
  return async (path: string): Promise<{ status: number; body: Json; text: string }> => {
    const res = await app.request(path);
    const text = await res.text();
    return { status: res.status, body: JSON.parse(text), text };
  };
}

/** "A W1>T2 08:00-08:04", walks as "walk 325m" */
export const legs = (it: Json): string[] =>
  it.legs.map((l: Json) => (l.mode === "metro" ? `${l.line} ${l.from.id}>${l.to.id} ${l.departureTime}-${l.arrivalTime}` : `walk ${l.distanceM}m`));
export const times = (body: Json): string[] => body.itineraries.map((i: Json) => `${i.leaveTime}-${i.arriveTime}/${i.transfers}`);
