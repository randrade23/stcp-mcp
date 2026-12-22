/** What both sources share: turning a report into a `VehicleFix`, and keeping the newest one per bus. */
import { haversineMeters } from "../../lib/geo.js";
import type { IsoDate } from "../feed/index.js";
import type { VehicleFix } from "./types.js";

export const MAX_AGE_MS = 10 * 60_000;
/** A report may not come from further in the future than this: a wrong clock would stay "newest" for ever. */
export const MAX_SKEW_MS = 2 * 60_000;
/** STCP runs some 400 buses; more ids than this is not a fleet. */
const MAX_VEHICLES = 2000;
/** GPS wander of a bus that is not moving. */
const STILL_METRES = 30;

const ID = /^[\w.|:-]{1,64}$/;
export const id = (v: unknown): string | null => (typeof v === "string" && ID.test(v) ? v : null);

/** "20261222" -> "2026-12-22" */
export function serviceDate(v: string | undefined): IsoDate | null {
  const m = v ? /^(\d{4})(\d{2})(\d{2})$/.exec(v) : null;
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/** "25:10:00" -> 90600; hours go past 23 for trips that started before midnight. */
export function startSeconds(v: string | undefined): number | null {
  const m = v ? /^(\d{1,2}):([0-5]\d)(?::([0-5]\d))?$/.exec(v) : null;
  if (!m || Number(m[1]) > 47) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] ?? 0);
}

/** Inside a generous box around mainland Portugal: a receiver with no fix reports 0,0. */
export const plausible = (lat: unknown, lon: unknown): boolean =>
  typeof lat === "number" && typeof lon === "number" && lat > 36 && lat < 43 && lon > -10 && lon < -6;

export class FixStore {
  private readonly byVehicle = new Map<string, VehicleFix>();
  private readonly anchors = new Map<string, VehicleFix>();
  private newest = 0;

  add(fix: VehicleFix, now: number): boolean {
    if (fix.fixAt > now + MAX_SKEW_MS || fix.fixAt < now - MAX_AGE_MS) return false;
    const held = this.byVehicle.get(fix.vehicleId);
    if (held && held.fixAt > fix.fixAt) return false;
    if (!held && this.byVehicle.size >= MAX_VEHICLES) this.prune(now);
    if (!held && this.byVehicle.size >= MAX_VEHICLES) return false;
    // Measured from where the standstill began, so that a slow crawl does not count as standing.
    const anchor = this.anchors.get(fix.vehicleId);
    const still = held && anchor && held.tripId === fix.tripId && held.stopId === fix.stopId && haversineMeters(anchor.lat, anchor.lon, fix.lat, fix.lon) <= STILL_METRES;
    if (!still) this.anchors.set(fix.vehicleId, fix);
    this.byVehicle.set(fix.vehicleId, still ? { ...fix, stillSince: anchor.fixAt } : fix);
    this.newest = Math.max(this.newest, fix.fixAt);
    return true;
  }

  get size(): number {
    return this.byVehicle.size;
  }

  get newestFixAt(): number | null {
    return this.newest || null;
  }

  all(now: number): VehicleFix[] {
    this.prune(now);
    return [...this.byVehicle.values()];
  }

  private prune(now: number): void {
    for (const [vehicle, f] of this.byVehicle) {
      if (f.fixAt >= now - MAX_AGE_MS) continue;
      this.byVehicle.delete(vehicle);
      this.anchors.delete(vehicle);
    }
  }
}
