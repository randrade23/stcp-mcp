/** The fleet as one source: MQTT first, FIWARE only while MQTT has nothing fresh, newest fix per bus. */
import { FiwareSource } from "./fiware-source.js";
import { MAX_AGE_MS } from "./fix.js";
import { type Connector, MqttSource } from "./mqtt-source.js";
import type { LiveSource, LiveStatus, VehicleFix, VehicleSource } from "./types.js";

/** MQTT with nothing newer than this is not working: ask FIWARE. */
const MQTT_STALE_MS = 60_000;
/** A source with a fix this recent is telling us about the street. */
const FRESH_MS = 3 * 60_000;
/** A cold start waits for the fleet to fill in: until this many buses, or this long. */
const COLD_VEHICLES = 150;
const COLD_WAIT_MS = 4000;
const COLD_STEP_MS = 200;

export interface FleetOptions {
  /** False turns live data off (env STCP_LIVE=0). */
  enabled?: boolean;
  /** env STCP_MQTT_URL */
  mqttUrl?: string;
  /** env STCP_FIWARE_URL */
  fiwareUrl?: string;
  connect?: Connector;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export function liveOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): FleetOptions {
  return { enabled: env.STCP_LIVE !== "0", mqttUrl: env.STCP_MQTT_URL || undefined, fiwareUrl: env.STCP_FIWARE_URL || undefined };
}

export class Fleet implements VehicleSource {
  readonly mqtt: MqttSource;
  readonly fiware: FiwareSource;
  private readonly enabled: boolean;
  private readonly now: () => number;
  private started = false;
  /** When start() was called, on the injected clock. */
  private startedAt = 0;
  private warmUp: Promise<void> | null = null;

  constructor(o: FleetOptions = {}) {
    this.enabled = o.enabled ?? true;
    this.now = o.now ?? Date.now;
    this.mqtt = new MqttSource({ url: o.mqttUrl, connect: o.connect, now: this.now });
    this.fiware = new FiwareSource({ url: o.fiwareUrl, fetchImpl: o.fetchImpl, now: this.now });
  }

  start(): void {
    if (!this.enabled || this.started) return;
    this.started = true;
    this.startedAt = this.now();
    this.mqtt.start();
  }

  stop(): void {
    this.started = false;
    this.warmUp = null;
    this.mqtt.stop();
  }

  async fixes(now: number): Promise<{ fixes: readonly VehicleFix[]; status: LiveStatus }> {
    if (!this.started) return { fixes: [], status: this.status([], now, this.enabled ? "Live data has not been started." : "Live data is turned off.") };
    // One wait for everyone who arrives during the cold start; none after it.
    this.warmUp ??= this.warm();
    await this.warmUp;
    if (this.mqttStale()) void this.fiware.poll();

    const merged = new Map<string, VehicleFix>();
    for (const f of [...this.fiware.store.all(now), ...this.mqtt.store.all(now)]) {
      const held = merged.get(f.vehicleId);
      // Ties go to MQTT, which says where on the trip the bus is.
      if (!held || f.fixAt >= held.fixAt) merged.set(f.vehicleId, f);
    }
    const fixes = [...merged.values()].filter((f) => now - f.fixAt <= MAX_AGE_MS);
    return { fixes, status: this.status(fixes, now) };
  }

  private mqttStale(): boolean {
    const newest = this.mqtt.store.newestFixAt;
    return newest === null || this.now() - newest >= MQTT_STALE_MS;
  }

  private async warm(): Promise<void> {
    // Time already spent connected counts: a server up for a while does not wait at all.
    const firstAsk = this.now();
    const deadline = firstAsk - this.startedAt > 5 * COLD_WAIT_MS ? firstAsk : firstAsk + COLD_WAIT_MS;
    while (this.now() < deadline && this.mqtt.store.size < COLD_VEHICLES) await sleep(COLD_STEP_MS);
    // Nothing at all from MQTT: give FIWARE's first answer a moment too.
    if (this.mqttStale()) await Promise.race([this.fiware.poll(), sleep(COLD_WAIT_MS)]);
  }

  private status(fixes: readonly VehicleFix[], now: number, error?: string): LiveStatus {
    const newestFixAt = fixes.reduce<number | null>((n, f) => (n === null || f.fixAt > n ? f.fixAt : n), null);
    const fromMqtt = fixes.filter((f) => f.source === "gtfs-rt").length;
    const source: LiveSource | null = fixes.length ? (fromMqtt * 2 >= fixes.length ? "gtfs-rt" : "fiware") : null;
    const available = newestFixAt !== null && now - newestFixAt < FRESH_MS;
    const message = error ?? (available ? undefined : "Live positions are not reaching us right now.");
    // FIWARE reads are parts of a fleet of unknown size, so only MQTT can say the picture is whole.
    const partial = !this.started || !this.mqtt.complete(now);
    return { available, source, newestFixAt, vehicles: fixes.length, partial, ...(message ? { error: message } : {}) };
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());
