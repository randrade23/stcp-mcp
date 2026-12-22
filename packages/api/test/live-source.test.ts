import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FiwareSource, parseEntity } from "../src/services/live/fiware-source.js";
import { FixStore } from "../src/services/live/fix.js";
import { Fleet, liveOptionsFromEnv } from "../src/services/live/fleet.js";
import { MAX_BACKOFF_MS, type Connector, MqttSource, SILENCE_MS, type SocketEvents } from "../src/services/live/mqtt-source.js";
import type { VehicleFix } from "../src/services/live/types.js";

const T0 = Date.parse("2026-12-22T17:00:00Z");

/** A protobuf field: varint, string/bytes or float. */
function field(n: number, v: number | string | Buffer | { float: number }): Buffer {
  const varint = (x: number) => {
    const out: number[] = [];
    do {
      out.push((x % 128) | (x >= 128 ? 0x80 : 0));
      x = Math.floor(x / 128);
    } while (x);
    return Buffer.from(out);
  };
  if (typeof v === "number") return Buffer.concat([varint(n * 8), varint(v)]);
  if (typeof v === "object" && !Buffer.isBuffer(v)) {
    const b = Buffer.alloc(4);
    b.writeFloatLE(v.float);
    return Buffer.concat([varint(n * 8 + 5), b]);
  }
  const b = Buffer.from(v);
  return Buffer.concat([varint(n * 8 + 2), varint(b.length), b]);
}

function publish(vehicle: string, at: number): Buffer {
  const position = Buffer.concat([
    field(1, Buffer.concat([field(1, "200_0_1|353|D6|T1|N1"), field(5, "200")])),
    field(2, Buffer.concat([field(1, { float: 41.15 }), field(2, { float: -8.6 })])),
    field(5, at / 1000),
    field(8, field(1, vehicle)),
  ]);
  const message = field(2, Buffer.concat([field(1, "e"), field(4, position)]));
  const body = Buffer.concat([Buffer.from([0, 1, 0x74]), message]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

const CONNACK = Buffer.from([0x20, 2, 0, 0]);
const SUBACK = Buffer.from([0x90, 3, 0, 1, 0]);

/** Records connections; the test plays the broker. */
function broker() {
  const sockets: { events: SocketEvents; sent: Buffer[]; closed: boolean; url: string }[] = [];
  const connect: Connector = (url, events) => {
    const s = { events, sent: [] as Buffer[], closed: false, url };
    sockets.push(s);
    return { send: (d) => void s.sent.push(Buffer.from(d)), close: () => void (s.closed = true) };
  };
  const accept = (i = sockets.length - 1) => {
    sockets[i]!.events.open();
    sockets[i]!.events.data(CONNACK);
  };
  const say = (vehicle: string, at = Date.now()) => sockets.at(-1)!.events.data(publish(vehicle, at));
  const ack = () => sockets.at(-1)!.events.data(SUBACK);
  return { sockets, connect, accept, ack, say };
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("MqttSource", () => {
  const start = () => {
    const b = broker();
    const source = new MqttSource({ connect: b.connect, random: () => 1 });
    source.start();
    source.start();
    return { b, source };
  };

  it("connects once, subscribes to the bus positions and keeps each bus's newest fix", () => {
    const { b, source } = start();
    expect(b.sockets).toHaveLength(1);
    expect(b.sockets[0]!.url).toBe("wss://mmt.portodigital.pt/websocket/");
    b.accept();
    expect(b.sockets[0]!.sent[0]![0]).toBe(0x10);
    expect(b.sockets[0]!.sent[1]!.toString("utf8")).toContain("/gtfsrt/vp/2///BUS/#");
    b.say("1", T0 - 10_000);
    b.say("1", T0 - 30_000);
    b.say("2", T0);
    expect(source.store.all(T0).map((f) => [f.vehicleId, T0 - f.fixAt])).toEqual([["1", 10_000], ["2", 0]]);
    source.stop();
    expect(b.sockets[0]!.closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("counts and drops bad messages and carries on", () => {
    const { b, source } = start();
    b.accept();
    b.sockets[0]!.events.data(Buffer.from([0x30, 4, 0, 1, 0x74, 0xff]));
    b.sockets[0]!.events.data(Buffer.from([0x30, 1, 0]));
    b.say("1", T0 + 10 * 60_000); // a clock ten minutes fast
    b.say("2");
    expect(source.counters.bad).toBe(2);
    expect(source.store.all(T0).map((f) => f.vehicleId)).toEqual(["2"]);
    expect(b.sockets).toHaveLength(1);
  });

  it("reconnects with a doubling, capped wait, reset by data", () => {
    const { b, source } = start();
    const waits: number[] = [];
    for (let i = 0; i < 9; i++) {
      const before = Date.now();
      b.sockets.at(-1)!.events.close(new Error("down"));
      vi.advanceTimersToNextTimer();
      while (b.sockets.length < i + 2) vi.advanceTimersToNextTimer();
      waits.push(Date.now() - before);
    }
    expect(waits[0]).toBeGreaterThanOrEqual(1000);
    expect(Math.max(...waits)).toBeLessThanOrEqual(MAX_BACKOFF_MS);
    expect(waits.at(-1)).toBeGreaterThanOrEqual(MAX_BACKOFF_MS - 5000);
    // Late events of an abandoned socket change nothing.
    b.sockets[0]!.events.close();
    b.accept();
    b.say("1");
    b.sockets.at(-1)!.events.close();
    vi.advanceTimersByTime(1000);
    expect(b.sockets).toHaveLength(11);
    source.stop();
  });

  it("pings, and reconnects after 90 s of silence", () => {
    const { b, source } = start();
    b.accept();
    b.say("1");
    vi.advanceTimersByTime(60_000);
    expect(b.sockets[0]!.sent.filter((p) => p[0] === 0xc0)).toHaveLength(2);
    b.say("1");
    vi.advanceTimersByTime(SILENCE_MS - 5000);
    expect(b.sockets).toHaveLength(1);
    vi.advanceTimersByTime(15_000);
    expect(b.sockets[0]!.closed).toBe(true);
    expect(b.sockets).toHaveLength(2);
    source.stop();
    vi.advanceTimersByTime(600_000);
    expect(b.sockets).toHaveLength(2);
  });
});

const entity = (vehicle: string, observed: number) => ({
  id: `urn:ngsi-ld:Vehicle:porto:stcp:bus:${vehicle}`,
  annotations: { value: ["stcp:route:107", "stcp:nr_viagem:107_0_1|353|D6|T1|N24", "stcp:sentido:0"] },
  location: { value: { type: "Point", coordinates: [-8.6, 41.15] } },
  observationDateTime: { value: new Date(observed).toISOString().replace("000Z", "00Z") },
  bearing: { value: 90 },
  speed: { value: 12 },
  fleetVehicleId: { value: vehicle },
});

const answers = (...lists: unknown[]) => {
  let i = 0;
  return vi.fn(async () => new Response(JSON.stringify(lists[Math.min(i++, lists.length - 1)])));
};

describe("FIWARE", () => {
  it("reads an entity and its annotations", () => {
    expect(parseEntity(entity("1833", T0))).toEqual({
      vehicleId: "1833",
      routeId: "107",
      direction: 0,
      tripId: "107_0_1|353|D6|T1|N24",
      startDate: null,
      startSeconds: null,
      lat: 41.15,
      lon: -8.6,
      bearing: 90,
      speedKmh: 43.2,
      stopId: null,
      stopSequence: null,
      stopStatus: null,
      fixAt: T0,
      source: "fiware",
    });
    for (const bad of [null, "x", {}, { ...entity("1", T0), observationDateTime: undefined }, { ...entity("1", T0), location: {} }]) expect(parseEntity(bad)).toBeNull();
  });

  it("merges partial reads, one in flight, at most every 10 s", async () => {
    const fetchImpl = answers([entity("1", T0)], [entity("2", T0)]);
    const source = new FiwareSource({ fetchImpl });
    await Promise.all([source.poll(), source.poll()]);
    await source.poll();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(10_000);
    await source.poll();
    expect(source.store.all(Date.now()).map((f) => f.vehicleId)).toEqual(["1", "2"]);
  });

  it("survives errors and bad answers", async () => {
    for (const res of [new Response("nope", { status: 500 }), new Response("<html>"), new Response("{}")]) {
      await expect(new FiwareSource({ fetchImpl: async () => res }).poll()).resolves.toBeUndefined();
    }
  });
});

describe("Fleet", () => {
  const fleet = (lists: unknown[][] = [[]]) => {
    const b = broker();
    const fetchImpl = answers(...lists);
    const f = new Fleet({ connect: b.connect, fetchImpl });
    f.start();
    b.accept();
    return { b, f, fetchImpl };
  };

  it("waits on a cold start only until it has a fleet or 4 s have passed", async () => {
    const { b, f, fetchImpl } = fleet();
    let done = false;
    const first = f.fixes(Date.now()).then((r) => ((done = true), r));
    await vi.advanceTimersByTimeAsync(1000);
    expect(done).toBe(false);
    b.say("1");
    await vi.advanceTimersByTimeAsync(3200);
    expect((await first).fixes).toHaveLength(1);
    // Later calls answer without any timer advancing.
    expect((await f.fixes(Date.now())).fixes).toHaveLength(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("asks FIWARE only while MQTT has nothing under 60 s old, and keeps the newest fix per bus", async () => {
    const { b, f, fetchImpl } = fleet([[entity("1", T0 + 30_000), entity("2", T0 + 30_000)]]);
    b.say("1", T0);
    await vi.advanceTimersByTimeAsync(30_000);
    await f.fixes(Date.now());
    expect(fetchImpl).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(31_000);
    await f.fixes(Date.now());
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const { fixes, status } = await f.fixes(Date.now());
    expect(fixes.map((x) => [x.vehicleId, x.source]).sort()).toEqual([["1", "fiware"], ["2", "fiware"]]);
    expect(status).toMatchObject({ available: true, source: "fiware", vehicles: 2 });
  });

  it("uses FIWARE's first answer on a cold start with MQTT down", async () => {
    const { f } = fleet([[entity("7", T0)]]);
    const first = f.fixes(Date.now());
    await vi.advanceTimersByTimeAsync(5000);
    expect((await first).fixes.map((x) => x.vehicleId)).toEqual(["7"]);
  });

  it("says it does not know, rather than that there are no buses", async () => {
    const { b, f } = fleet();
    b.say("1", T0);
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    const later = await f.fixes(Date.now());
    expect(later.status).toMatchObject({ available: false, vehicles: 1 });
    expect(later.status.error).toBeTruthy();
    await vi.advanceTimersByTimeAsync(7 * 60_000);
    expect((await f.fixes(Date.now())).fixes).toEqual([]);
  });

  /** Lets time pass with a bus heard every 10 s. */
  const chatter = async (b: ReturnType<typeof broker>, ms: number) => {
    for (let t = 0; t < ms; t += 10_000) {
      await vi.advanceTimersByTimeAsync(Math.min(10_000, ms - t));
      b.say("1");
    }
  };
  const partial = async (f: Fleet) => (await f.fixes(Date.now())).status.partial;

  it("is partial until 30 s after the subscription is acknowledged", async () => {
    const { b, f } = fleet();
    await vi.advanceTimersByTimeAsync(25_000);
    b.ack();
    b.say("1");
    await chatter(b, 20_000);
    expect(await partial(f)).toBe(true);
    await chatter(b, 10_000);
    expect(await partial(f)).toBe(false);
  });

  it("stays whole over a short reconnect, and is partial again after a long gap", async () => {
    const { b, f } = fleet();
    b.ack();
    b.say("1");
    await chatter(b, 40_000);
    const reconnect = async (downMs: number) => {
      const before = b.sockets.length;
      b.sockets.at(-1)!.events.close();
      await vi.advanceTimersByTimeAsync(2000);
      expect(b.sockets.length).toBeGreaterThan(before);
      await vi.advanceTimersByTimeAsync(downMs);
      b.accept();
      b.ack();
      b.say("1");
    };
    await reconnect(5000);
    expect(await partial(f)).toBe(false);
    await reconnect(70_000);
    expect(await partial(f)).toBe(true);
    await chatter(b, 30_000);
    expect(await partial(f)).toBe(false);
  });

  it("starts the 30 s again when the link drops before they are up, and is partial while silent", async () => {
    const { b, f } = fleet();
    b.ack();
    b.say("1");
    await chatter(b, 20_000);
    b.sockets.at(-1)!.events.close();
    await vi.advanceTimersByTimeAsync(2000);
    b.accept();
    b.ack();
    b.say("1");
    await chatter(b, 20_000);
    expect(await partial(f)).toBe(true);
    await chatter(b, 10_000);
    expect(await partial(f)).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await partial(f)).toBe(true);
  });

  it("is partial when it rests on FIWARE", async () => {
    const { f } = fleet([[entity("7", T0)]]);
    const first = f.fixes(Date.now());
    await vi.advanceTimersByTimeAsync(5000);
    expect((await first).status).toMatchObject({ source: "fiware", partial: true });
  });

  it("can be turned off", async () => {
    const b = broker();
    const off = new Fleet({ ...liveOptionsFromEnv({ STCP_LIVE: "0" }), connect: b.connect });
    off.start();
    expect((await off.fixes(T0)).status).toMatchObject({ available: false, error: "Live data is turned off." });
    expect(b.sockets).toHaveLength(0);
    expect(liveOptionsFromEnv({ STCP_MQTT_URL: "wss://a/", STCP_FIWARE_URL: "" })).toEqual({ enabled: true, mqttUrl: "wss://a/", fiwareUrl: undefined });
  });
});

describe("FixStore", () => {
  const fix = (over: Partial<VehicleFix>) => ({ vehicleId: "1", tripId: "t", stopId: "S", lat: 41.15, lon: -8.6, fixAt: T0, ...over }) as VehicleFix;

  it("remembers since when a bus has stood still", () => {
    const store = new FixStore();
    store.add(fix({}), T0);
    store.add(fix({ fixAt: T0 + 20_000, lat: 41.1501 }), T0 + 20_000);
    store.add(fix({ fixAt: T0 + 40_000 }), T0 + 40_000);
    expect(store.all(T0 + 40_000)[0]!.stillSince).toBe(T0);
    store.add(fix({ fixAt: T0 + 60_000, lat: 41.151 }), T0 + 60_000);
    expect(store.all(T0 + 60_000)[0]!.stillSince).toBeUndefined();
  });
});
