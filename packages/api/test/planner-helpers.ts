/** A hand-made network for the planner tests, a feed store holding it, and live snapshots built by hand. */
import { vi } from "vitest";
import { createApp } from "../src/app.js";
import { AppError } from "../src/lib/errors.js";
import { addDays, serviceDayStart } from "../src/lib/time.js";
import { type FeedStore, parseFeed, type Timetable } from "../src/services/feed/index.js";
import { emptySnapshot, type LiveData, liveKey, type LiveRun, type LiveSnapshot } from "../src/services/live/types.js";
import { feedZip, NOW } from "./helpers.js";

/**
 * Stops are about 1.1 km apart, so nobody walks between them, except V1 and V2 (about 250 m).
 *
 *   W1 -- T1 -- T2 -- T3 -- T4 -- E1          corridor T1..T4: lines A and B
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
  /** Added to stops.txt. */
  stops?: Record<string, [number, number]>;
  /** Stop names other than "Stop <id>". */
  names?: Record<string, string>;
}

const minutes = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  return h * 60 + m;
};
const gtfs = (min: number) => `${Math.floor(min / 60)}:${String(min % 60).padStart(2, "0")}:00`;

export function plannerZip({ from = "2026-09-07", until = "2026-12-31", lines = LINES, stops = {}, names = {} }: FeedOptions = {}): Uint8Array {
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
        times.push(`${id},${t},${t},${stop},${seq + 1}`);
      });
    }),
  );
  const csv = (...rows: string[]) => `${rows.join("\n")}\n`;
  const range = `${from.replaceAll("-", "")},${until.replaceAll("-", "")}`;
  return feedZip({
    from,
    until,
    files: {
      "stops.txt": csv("stop_id,stop_name,stop_lat,stop_lon,zone_id", ...Object.entries({ ...STOPS, ...stops }).map(([id, [lat, lon]]) => `${id},${names[id] ?? `Stop ${id}`},${lat},${lon},Z1`)),
      "routes.txt": csv("route_id,route_short_name", ...ids.map((l) => `${l},${l}`)),
      "trips.txt": csv("route_id,service_id,trip_id,trip_headsign,direction_id", ...trips),
      "stop_times.txt": csv("trip_id,arrival_time,departure_time,stop_id,stop_sequence", ...times),
      "calendar.txt": csv(
        "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date",
        `ALL,1,1,1,1,1,1,1,${range}`,
        `WD,1,1,1,1,1,0,0,${range}`,
      ),
      "calendar_dates.txt": null,
      "transfers.txt": null,
      "shapes.txt": null,
    },
  });
}

/** A feed store holding these zips, newest first: what the API asks of the real one, without sources. */
export function feedStore(...zips: Uint8Array[]): FeedStore {
  const held = zips.map((zip) => {
    const timetable = parseFeed(zip);
    const { validFrom, validUntil, version } = timetable;
    return { timetable, feed: { source: "portal" as const, publishedAt: null, validFrom, validUntil, version, warnings: [] } };
  });
  const peek = (date: string) => {
    const f = held.find((h) => h.timetable.covers(date));
    return f ? { ...f, date } : null;
  };
  return {
    peek,
    forDate: async (date: string) => {
      const f = peek(date);
      if (f) return f;
      throw new AppError(422, "TIMETABLE_NOT_PUBLISHED", `No timetable is published for ${date}.`, { date });
    },
    current: async () => held[0]!,
    loaded: () => held,
  } as unknown as FeedStore;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

export interface RunSpec {
  /** A published trip it is matched to; absent for a bus the timetable does not have. */
  trip?: string;
  /** The feed's own trip id; defaults to `trip`. */
  feedId?: string;
  /** A live-only bus: the trip whose stops and running times it borrows. */
  like?: string;
  /** Its own start time (live-only); null for a fix that gives none. */
  start?: string | null;
  serviceDate?: string;
  vehicle?: string;
  /** Index of the next stop. */
  next: number | null;
  /** Minutes behind its schedule from the next stop on; null for a fix too old for estimates. */
  delay: number | null;
  /** Seconds since the fix. */
  age?: number;
}

export interface SnapshotSpec {
  runs?: RunSpec[];
  matches?: boolean | null;
  available?: boolean;
  partial?: boolean;
}

/** A snapshot as the live layer would give it, from runs written by hand. */
export function snapshot(t: Timetable, spec: SnapshotSpec, at: number): LiveSnapshot {
  const runs = (spec.runs ?? []).map((r, i): LiveRun => {
    const trip = r.trip ? t.trip(r.trip)! : null;
    const reference = trip ?? t.trip(r.like!)!;
    const serviceDate = r.serviceDate ?? "2026-12-21";
    const day = serviceDayStart(serviceDate);
    const shift = r.start ? minutes(r.start) * 60 - reference.departures[0]! : 0;
    const scheduled = trip || r.start ? Array.from(reference.departures, (s) => day + (s + shift) * 1000) : null;
    const base = scheduled ?? Array.from(reference.departures, (s) => day + s * 1000);
    const etas = base.map((ms, p) => (r.delay === null || r.next === null || p < r.next ? null : ms + r.delay * 60_000));
    const next = r.next === null ? null : (reference.stopIds[r.next] ?? null);
    return {
      fix: {
        vehicleId: r.vehicle ?? `${1000 + i}`,
        routeId: reference.routeId,
        direction: reference.direction,
        tripId: r.feedId ?? r.trip ?? null,
        startDate: serviceDate,
        startSeconds: r.start === null ? null : reference.departures[0]! + shift,
        lat: 41.15,
        lon: -8.66,
        bearing: 90,
        speedKmh: 20,
        stopId: next,
        stopSequence: r.next === null ? null : r.next + 1,
        stopStatus: "in-transit",
        fixAt: at - (r.age ?? 10) * 1000,
        source: "gtfs-rt",
      },
      match: trip ? "trip-id" : "profile",
      trip,
      serviceDate,
      reference,
      pattern: t.pattern(reference.patternId) ?? null,
      nextIndex: r.next,
      etas,
      scheduled,
      delaySeconds: r.delay === null || !scheduled ? null : r.delay * 60,
    };
  });
  const byTrip = new Map(runs.filter((r) => r.trip).map((r) => [liveKey(r.serviceDate, r.trip!.id), r]));
  const byStop = new Map<string, { run: LiveRun; index: number; eta: number }[]>();
  for (const run of runs) {
    run.etas.forEach((eta, index) => {
      if (eta === null || eta < at) return;
      const id = run.reference!.stopIds[index]!;
      byStop.set(id, [...(byStop.get(id) ?? []), { run, index, eta }].sort((a, b) => a.eta - b.eta));
    });
  }
  const available = spec.available ?? true;
  return {
    ...emptySnapshot(at),
    status: { available, source: available ? "gtfs-rt" : null, newestFixAt: at, vehicles: runs.length, ...(spec.partial ? { partial: true } : {}), ...(available ? {} : { error: "Live positions are not reaching us right now." }) },
    runs,
    byTrip,
    byStop,
    matchesTimetable: spec.matches ?? null,
  };
}

export interface Setup extends FeedOptions {
  zip?: Uint8Array;
  now?: number;
  /** The geocoder's hits for a text; an Error makes the call fail with it. */
  geocoder?: (text: string) => object[] | Error;
  live?: SnapshotSpec;
}

export function api(setup: Setup = {}) {
  const now = () => setup.now ?? NOW;
  const feeds = feedStore(setup.zip ?? plannerZip(setup));
  // The geocoder is the only thing that uses the global fetch; no test reaches the network.
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const hits = setup.geocoder?.(new URL(String(input)).searchParams.get("text")!) ?? [];
    if (hits instanceof Error) throw hits;
    return new Response(JSON.stringify({ data: hits }));
  });
  const live: LiveData | undefined = setup.live && { snapshot: async (at) => snapshot((await feeds.current()).timetable, setup.live!, at) };
  const app = createApp({ feeds, now, live });
  return async (path: string): Promise<{ status: number; body: Json; text: string }> => {
    const res = await app.request(path);
    const text = await res.text();
    return { status: res.status, body: JSON.parse(text), text };
  };
}

/** "A W1>T2 08:00-08:04", walks as "walk 325m" */
export const legs = (it: Json): string[] =>
  it.legs.map((l: Json) => (l.mode === "bus" ? `${l.line} ${l.from.stopId}>${l.to.stopId} ${l.departureTime}-${l.arrivalTime}` : `walk ${l.distanceM}m`));
export const times = (body: Json): string[] => body.itineraries.map((i: Json) => `${i.leaveTime}-${i.arriveTime}/${i.transfers}`);
