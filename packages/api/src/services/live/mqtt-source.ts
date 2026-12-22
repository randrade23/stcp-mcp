/**
 * Vehicle positions as GTFS-realtime over MQTT over WebSocket, from Porto Digital's broker. One permanent subscription;
 * nothing is retained by the broker, so the fleet fills in over the first seconds.
 */
import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import { errorMeta } from "../../lib/log.js";
import { FixStore, id, plausible, serviceDate, startSeconds } from "./fix.js";
import { decodeVehiclePositions, type RawVehicle } from "./gtfs-rt.js";
import { connectPacket, disconnectPacket, PACKET, PacketReader, pingPacket, publishPayload, subscribePacket } from "./mqtt-protocol.js";
import type { VehicleFix } from "./types.js";

export const DEFAULT_MQTT_URL = "wss://mmt.portodigital.pt/websocket/";
/** Feed 2 is STCP. */
export const TOPIC = "/gtfsrt/vp/2///BUS/#";

const KEEPALIVE_S = 30;
export const SILENCE_MS = 90_000;
/** Each bus is sent about every 13 s and nothing is retained: after this much subscription all have been heard. */
export const WARM_UP_MS = 30_000;
/** A break in the messages this long leaves what is held stale, and the warm-up starts again. */
export const GAP_MS = 60_000;
export const MIN_BACKOFF_MS = 1000;
export const MAX_BACKOFF_MS = 60_000;

/** The part of a WebSocket we use; tests pass a fake. */
export interface Socket {
  send(data: Uint8Array): void;
  close(): void;
}
export interface SocketEvents {
  open(): void;
  data(chunk: Uint8Array): void;
  /** Also after an error. */
  close(err?: unknown): void;
}
export type Connector = (url: string, events: SocketEvents) => Socket;

const webSocket: Connector = (url, events) => {
  // No compression (a small frame could inflate to a huge one) and a bounded message size.
  const ws = new WebSocket(url, "mqtt", { maxPayload: 256 * 1024, perMessageDeflate: false, handshakeTimeout: 10_000 });
  let failure: unknown;
  ws.on("upgrade", (res) => res.socket.unref());
  ws.on("open", () => events.open());
  ws.on("message", (data) => events.data(data as Buffer));
  ws.on("error", (err) => (failure = err));
  ws.on("close", () => events.close(failure));
  return { send: (d) => ws.send(d), close: () => ws.terminate() };
};

export interface MqttSourceOptions {
  url?: string;
  connect?: Connector;
  now?: () => number;
  random?: () => number;
}

export interface MqttCounters {
  messages: number;
  /** Payloads or packets dropped as unreadable or implausible. */
  bad: number;
  connections: number;
}

export function toFix(v: RawVehicle): VehicleFix | null {
  const vehicleId = id(v.vehicleId) ?? id(v.vehicleLabel);
  const routeId = id(v.routeId);
  if (!vehicleId || !routeId || !v.timestamp || !plausible(v.lat, v.lon)) return null;
  // The spec's default for current_status is "in transit to", but only says something if a stop is given.
  const stopId = id(v.stopId);
  const stopSequence = v.stopSequence ?? null;
  const status = v.status ?? (stopId || stopSequence !== null ? 2 : undefined);
  const finite = (n: number | undefined) => (n !== undefined && Number.isFinite(n) && n >= 0 ? n : null);
  const speed = finite(v.speed);
  return {
    vehicleId,
    routeId,
    direction: v.directionId === 0 || v.directionId === 1 ? v.directionId : null,
    tripId: id(v.tripId),
    startDate: serviceDate(v.startDate),
    startSeconds: startSeconds(v.startTime),
    // float32 carries about a metre; do not print more.
    lat: Math.round(v.lat! * 1e6) / 1e6,
    lon: Math.round(v.lon! * 1e6) / 1e6,
    bearing: finite(v.bearing),
    speedKmh: speed === null || speed > 60 ? null : Math.round(speed * 36) / 10,
    stopId,
    stopSequence,
    stopStatus: status === 0 ? "incoming" : status === 1 ? "stopped" : status === 2 ? "in-transit" : null,
    fixAt: v.timestamp * 1000,
    source: "gtfs-rt",
  };
}

export class MqttSource {
  readonly counters: MqttCounters = { messages: 0, bad: 0, connections: 0 };
  readonly store = new FixStore();
  private readonly url: string;
  private readonly connect: Connector;
  private readonly now: () => number;
  private readonly random: () => number;
  private socket: Socket | null = null;
  private running = false;
  /** Since the last message, or since connecting began. */
  private heardAt = 0;
  private lastMessageAt: number | null = null;
  /** When the subscription that is filling the picture was acknowledged; null when there is none. */
  private since: number | null = null;
  /** The picture has been complete, and no gap since has spoilt it. */
  private warmed = false;
  private pingedAt = 0;
  private failures = 0;
  private retry: NodeJS.Timeout | undefined;
  private watchdog: NodeJS.Timeout | undefined;

  constructor(o: MqttSourceOptions = {}) {
    this.url = o.url ?? DEFAULT_MQTT_URL;
    this.connect = o.connect ?? webSocket;
    this.now = o.now ?? Date.now;
    this.random = o.random ?? Math.random;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.watchdog = setInterval(() => this.check(), 5000);
    this.watchdog.unref?.();
    this.open();
  }

  stop(): void {
    this.running = false;
    this.lastMessageAt = this.since = null;
    this.warmed = false;
    clearInterval(this.watchdog);
    clearTimeout(this.retry);
    this.retry = undefined;
    const s = this.socket;
    this.socket = null;
    try {
      s?.send(disconnectPacket());
    } catch {
      // Not open yet: closing is enough.
    }
    s?.close();
  }

  /** Whether every bus on the road should be in `store`. */
  complete(now: number): boolean {
    return this.lastMessageAt !== null && now - this.lastMessageAt < GAP_MS && this.filled(now);
  }

  private filled(now: number): boolean {
    return this.warmed || (this.since !== null && now - this.since >= WARM_UP_MS);
  }

  private gap(now: number): boolean {
    return this.lastMessageAt === null || now - this.lastMessageAt >= GAP_MS;
  }

  /** A new subscription carries on from the last one only if that one was complete and the break was short. */
  private subscribed(): void {
    const now = this.now();
    if (this.warmed && !this.gap(now)) return;
    this.warmed = false;
    this.since = now;
  }

  private open(): void {
    if (!this.running) return;
    this.retry = undefined;
    this.heardAt = this.pingedAt = this.now();
    const reader = new PacketReader();
    let oversized = 0;
    let socket: Socket | null = null;
    /** Events of a socket we have given up on are ignored. */
    const live = () => socket !== null && this.socket === socket;
    try {
      socket = this.connect(this.url, {
        open: () => {
          if (live()) socket!.send(connectPacket(`client-${randomBytes(8).toString("hex")}`, KEEPALIVE_S * 2));
        },
        data: (chunk) => {
          if (!live()) return;
          try {
            for (const p of reader.push(chunk)) {
              if (p.type === PACKET.connack) {
                if (p.body[1] !== 0) return this.drop(new Error("refused"));
                this.counters.connections++;
                socket!.send(subscribePacket(TOPIC));
              } else if (p.type === PACKET.suback) {
                if (p.body[2] === 0x80) return this.drop(new Error("subscription refused"));
                this.subscribed();
              } else if (p.type === PACKET.publish) this.message(p);
            }
            this.counters.bad += reader.oversized - oversized;
            oversized = reader.oversized;
          } catch (err) {
            this.counters.bad++;
            this.drop(err);
          }
        },
        close: (err) => {
          if (live()) this.drop(err);
        },
      });
      this.socket = socket;
    } catch (err) {
      this.drop(err);
    }
  }

  private message(p: Parameters<typeof publishPayload>[0]): void {
    this.counters.messages++;
    try {
      const now = this.now();
      for (const raw of decodeVehiclePositions(publishPayload(p))) {
        const fix = toFix(raw);
        if (fix) {
          this.store.add(fix, now);
          if (this.lastMessageAt !== null && this.gap(now)) {
            this.warmed = false;
            this.since = now;
          }
          this.lastMessageAt = now;
          // Only real data counts as hearing from the broker, and as proof the connection works.
          this.heardAt = now;
          this.failures = 0;
        } else this.counters.bad++;
      }
    } catch {
      this.counters.bad++;
    }
  }

  private check(): void {
    if (!this.socket) return;
    const now = this.now();
    if (now - this.heardAt >= SILENCE_MS) return this.drop(new Error("silent"));
    if (now - this.pingedAt >= KEEPALIVE_S * 1000) {
      this.pingedAt = now;
      try {
        this.socket.send(pingPacket());
      } catch {
        // Still connecting: the silence limit covers a connection that never opens.
      }
    }
  }

  private drop(err?: unknown): void {
    const s = this.socket;
    this.socket = null;
    s?.close();
    if (!this.running || this.retry) return;
    this.warmed = this.filled(this.now());
    this.since = null;
    const wait = Math.min(MIN_BACKOFF_MS * 2 ** this.failures, MAX_BACKOFF_MS);
    this.failures++;
    // Once per outage, not once per attempt.
    if (this.failures === 1) console.error(JSON.stringify({ level: "warn", msg: "live connection lost", source: "gtfs-rt", error: errorMeta(err) }));
    this.retry = setTimeout(() => this.open(), wait * (0.5 + this.random() / 2));
    this.retry.unref?.();
  }
}
