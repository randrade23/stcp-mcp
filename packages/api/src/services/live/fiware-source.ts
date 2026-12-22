/**
 * Vehicle positions from the city's FIWARE broker, used only while MQTT is silent. The entity set is emptied and
 * refilled continually, so each read is a part of the fleet and reads are merged. No next stop, no start time.
 */
import { logFeedError } from "../../lib/log.js";
import { FixStore, id, plausible } from "./fix.js";
import type { VehicleFix } from "./types.js";

export const DEFAULT_FIWARE_URL = "https://broker.fiware.urbanplatform.portodigital.pt/v2/entities?q=vehicleType==bus&limit=1000";
export const POLL_MS = 10_000;
const TIMEOUT_MS = 8000;
const MAX_BYTES = 2 * 1024 * 1024;

export interface FiwareSourceOptions {
  url?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const value = (e: Record<string, unknown>, key: string): unknown => (e[key] as { value?: unknown } | undefined)?.value;

/** "stcp:nr_viagem:107_0_1|353|D6|T1|N24" -> "107_0_1|353|D6|T1|N24" */
const annotation = (list: unknown, name: string): string | null => {
  const prefix = `stcp:${name}:`;
  const found = Array.isArray(list) ? list.find((a): a is string => typeof a === "string" && a.startsWith(prefix)) : undefined;
  return found === undefined ? null : id(found.slice(prefix.length));
};

/** One NGSI v2 entity; null when it is not a usable position. */
export function parseEntity(entity: unknown): VehicleFix | null {
  if (!entity || typeof entity !== "object") return null;
  const e = entity as Record<string, unknown>;
  const notes = value(e, "annotations");
  const vehicleId = id(value(e, "fleetVehicleId")) ?? id(typeof e.id === "string" ? e.id.split(":").at(-1) : null);
  const routeId = annotation(notes, "route");
  const coordinates = (value(e, "location") as { coordinates?: unknown } | undefined)?.coordinates;
  const [lon, lat] = Array.isArray(coordinates) ? (coordinates as unknown[]) : [];
  // When the bus said it, never when the broker was asked: the broker has frozen for over a day before.
  const observed = value(e, "observationDateTime");
  const fixAt = typeof observed === "string" ? Date.parse(observed) : NaN;
  if (!vehicleId || !routeId || !plausible(lat, lon) || Number.isNaN(fixAt)) return null;
  const sense = annotation(notes, "sentido");
  const number = (v: unknown, max: number) => (typeof v === "number" && v >= 0 && v <= max ? v : null);
  const speed = number(value(e, "speed"), 60);
  return {
    vehicleId,
    routeId,
    direction: sense === "0" ? 0 : sense === "1" ? 1 : null,
    tripId: annotation(notes, "nr_viagem"),
    startDate: null,
    startSeconds: null,
    lat: lat as number,
    lon: lon as number,
    bearing: number(value(e, "bearing"), 360),
    // m/s, like the GTFS-RT feed (checked against it on 2026-12-22).
    speedKmh: speed === null ? null : Math.round(speed * 36) / 10,
    stopId: null,
    stopSequence: null,
    stopStatus: null,
    fixAt,
    source: "fiware",
  };
}

export class FiwareSource {
  readonly store = new FixStore();
  private readonly url: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private startedAt = -Infinity;
  private inflight: Promise<void> | null = null;

  constructor(o: FiwareSourceOptions = {}) {
    this.url = o.url ?? DEFAULT_FIWARE_URL;
    this.fetchImpl = o.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = o.now ?? Date.now;
  }

  /** Reads if due, one at a time. Resolves when the read in flight (if any) is done; never rejects. */
  poll(): Promise<void> {
    if (this.inflight) return this.inflight;
    if (this.now() - this.startedAt < POLL_MS) return Promise.resolve();
    this.startedAt = this.now();
    this.inflight = this.read()
      .catch((err: unknown) => logFeedError("fiware", err))
      .finally(() => (this.inflight = null));
    return this.inflight;
  }

  private async read(): Promise<void> {
    const res = await this.fetchImpl(this.url, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Error("bad status");
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of res.body) {
      if ((size += chunk.length) > MAX_BYTES) throw new RangeError("answer too large");
      chunks.push(chunk);
    }
    const list: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!Array.isArray(list)) throw new TypeError("not a list");
    const now = this.now();
    for (const e of list) {
      const fix = parseEntity(e);
      if (fix) this.store.add(fix, now);
    }
  }
}
