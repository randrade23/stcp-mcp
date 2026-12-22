import { describe, expect, it } from "vitest";
import { decodeVehiclePositions } from "../src/services/live/gtfs-rt.js";
import { connectPacket, MAX_PACKET_BYTES, PACKET, PacketReader, publishPayload, subscribePacket } from "../src/services/live/mqtt-protocol.js";
import { toFix } from "../src/services/live/mqtt-source.js";

/** Payloads as recorded from the broker on 2026-12-22; they hold bus ids only. */
const SAMPLES = {
  moving:
    "0a0d0a03312e30100118afebaad9061282010a1576656869636c655f706f736974696f6e3a3333323122690a340a153730305f305f327c3335337c44367c54337c4e3132120831363a35313a30301a08323032363132323220002a03373030300112140d82c7244215fd2108c11d008092432d55550541181320022894ebaad9063a03474352420c0a0433333231120433333231",
  stopped:
    "0a0d0a03312e30100118afebaad9061283010a1576656869636c655f706f736974696f6e3a31333733226a0a340a153730315f305f317c3335337c44367c54317c4e3135120831373a33353a30301a08323032363132323220002a03373031300012140d179c2442157db109c11d000088412d00000000180220012892ebaad9063a0447435254420c0a0431333733120431333733",
  noStop:
    "0a0d0a03312e30100118b5ebaad906127b0a1576656869636c655f706f736974696f6e3a3332353122620a340a153930325f305f327c3335337c44367c54327c4e3137120831373a33303a30301a08323032363132323220002a03393032300112140da08524421530570ac11d0000ec422d1cc7314020022892ebaad906420c0a0433323531120433323531",
  zc: "0a0d0a03312e30100118bcebaad9061284010a1576656869636c655f706f736974696f6e3a31383336226b0a340a153130375f305f317c3335337c44367c54327c4e3230120831373a32353a30301a08323032363132323220002a03313037300012140d28a2244215df3309c11d00001f432d1cc7b1401808200228acebaad9063a054d43414d33420c0a0431383336120431383336",
};
const sample = (k: keyof typeof SAMPLES) => Buffer.from(SAMPLES[k], "hex");

describe("GTFS-RT reader", () => {
  it("reads a moving bus", () => {
    const [v] = decodeVehiclePositions(sample("moving"));
    expect(toFix(v!)).toEqual({
      vehicleId: "3321",
      routeId: "700",
      direction: 1,
      tripId: "700_0_2|353|D6|T3|N12",
      startDate: "2026-12-22",
      startSeconds: 16 * 3600 + 51 * 60,
      lat: 41.194832,
      lon: -8.508298,
      bearing: 293,
      speedKmh: 30,
      stopId: "GCR",
      stopSequence: 19,
      stopStatus: "in-transit",
      fixAt: 1797961108_000,
      source: "gtfs-rt",
    });
  });

  it("reads a standing bus, a bus with no next stop, and a route id that differs from the painted number", () => {
    expect(toFix(decodeVehiclePositions(sample("stopped"))[0]!)).toMatchObject({ stopStatus: "stopped", stopSequence: 2, stopId: "GCRT", speedKmh: 0 });
    expect(toFix(decodeVehiclePositions(sample("noStop"))[0]!)).toMatchObject({ stopId: null, stopSequence: null, startSeconds: 63000 });
    expect(toFix(decodeVehiclePositions(sample("zc"))[0]!)).toMatchObject({ routeId: "107", stopId: "MCAM3" });
  });

  it("skips fields it does not know", () => {
    // Field 1000 (varint), 1001 (bytes), 1002 (fixed64) and 1003 (fixed32) after the message.
    const extra = Buffer.from("c03e05" + "ca3e026869" + "d13e0000000000000000" + "dd3e00000000", "hex");
    expect(decodeVehiclePositions(Buffer.concat([sample("moving"), extra]))).toHaveLength(1);
  });

  it("throws on garbage and nothing else", () => {
    const whole = sample("moving");
    for (let n = 1; n < whole.length; n++) {
      try {
        decodeVehiclePositions(whole.subarray(0, n));
      } catch (e) {
        expect(e).toBeInstanceOf(RangeError);
      }
    }
    for (const bad of ["ff", "12ff01", "0b", "ffffffffffffffffffffff01", "0000"]) expect(() => decodeVehiclePositions(Buffer.from(bad, "hex"))).toThrow(RangeError);
    expect(() => decodeVehiclePositions(new Uint8Array(300 * 1024))).toThrow(RangeError);
    // Deterministic noise.
    let x = 1;
    for (let i = 0; i < 500; i++) {
      const noise = Uint8Array.from({ length: 64 }, () => (x = (x * 48271) % 2147483647) & 0xff);
      try {
        decodeVehiclePositions(noise);
      } catch (e) {
        expect(e).toBeInstanceOf(RangeError);
      }
    }
  });

  it("drops reports without a bus, a time or a plausible place", () => {
    const base = decodeVehiclePositions(sample("moving"))[0]!;
    expect(toFix({ ...base, vehicleId: undefined, vehicleLabel: undefined })).toBeNull();
    expect(toFix({ ...base, timestamp: undefined })).toBeNull();
    expect(toFix({ ...base, lat: 0, lon: 0 })).toBeNull();
    expect(toFix({ ...base, lat: NaN })).toBeNull();
    expect(toFix({ ...base, vehicleId: "a b\n", vehicleLabel: undefined })).toBeNull();
  });
});

describe("MQTT packets", () => {
  const publish = (payload: Uint8Array, topic = "t") => {
    const body = Buffer.concat([Buffer.from([0, topic.length]), Buffer.from(topic), payload]);
    const length: number[] = [];
    let n = body.length;
    do {
      length.push((n % 128) | (n >= 128 ? 0x80 : 0));
      n = Math.floor(n / 128);
    } while (n);
    return Buffer.concat([Buffer.from([0x30, ...length]), body]);
  };

  it("writes CONNECT and SUBSCRIBE without credentials", () => {
    expect(Buffer.from(connectPacket("abc", 60)).toString("hex")).toBe("100f00044d5154540402003c0003616263");
    expect(Buffer.from(subscribePacket("a/#")).toString("hex")).toBe("8208000100" + "03612f2300");
  });

  it("joins split frames and splits joined ones", () => {
    const two = Buffer.concat([publish(sample("moving")), publish(sample("zc"))]);
    const reader = new PacketReader();
    const out = [...two].flatMap((b) => reader.push(Uint8Array.of(b)));
    expect(out.map((p) => p.type)).toEqual([PACKET.publish, PACKET.publish]);
    expect(Buffer.from(publishPayload(out[1]!))).toEqual(sample("zc"));
    expect(new PacketReader().push(two)).toHaveLength(2);
  });

  it("skips an oversized packet and carries on", () => {
    const reader = new PacketReader();
    const stream = Buffer.concat([publish(new Uint8Array(MAX_PACKET_BYTES)), publish(sample("moving"))]);
    const out = [...reader.push(stream.subarray(0, 100)), ...reader.push(stream.subarray(100))];
    expect(out).toHaveLength(1);
    expect(reader.oversized).toBe(1);
  });

  it("gives up on a length it cannot read", () => {
    expect(() => new PacketReader().push(Uint8Array.from([0x30, 0xff, 0xff, 0xff, 0xff, 0x01]))).toThrow(RangeError);
  });
});
