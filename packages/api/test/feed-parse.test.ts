import { describe, expect, it } from "vitest";
import { csvRecords } from "../src/services/feed/csv.js";
import { parseFeed, parseFeedAsync } from "../src/services/feed/index.js";
import { parseGtfsTime } from "../src/services/feed/parse.js";
import { zipContentDate } from "../src/services/feed/zip.js";
import { feedFiles, feedZip, zipFiles } from "./helpers.js";

const parse = (files: Record<string, string | null> = {}) => parseFeed(zipFiles(feedFiles({ files })));

describe("csv", () => {
  const rows = (s: string) => [...csvRecords(s)];
  it("handles BOM, CRLF, quotes, embedded newlines, blank lines and no final newline", () => {
    expect(rows('﻿a,b\r\n\r\n1,"x, ""y""\nz"\r\n2,')).toEqual([["a", "b"], ["1", 'x, "y"\nz'], ["2", ""]]);
  });
  it("rejects an unterminated quote", () => {
    expect(() => rows('a\n"b\n')).toThrow(/unterminated/);
  });
});

describe("parseGtfsTime", () => {
  it("takes unpadded and past-midnight times", () => {
    expect(parseGtfsTime("6:01:00")).toBe(21_660);
    expect(parseGtfsTime("25:41:00")).toBe(92_460);
    for (const bad of ["", "6:01", "6:61:00", "x"]) expect(parseGtfsTime(bad)).toBeNull();
  });
});

describe("parseFeed", () => {
  const t = parse();

  it("indexes stops, lines, patterns, trips and calls in a total order", () => {
    expect(t.stops.map((s) => s.name)).toEqual(['Dois, "Norte"', "Três", "Um"]);
    expect(t.lines).toMatchObject([
      { id: "A", routeIds: ["A"], color: "#199FDA", textColor: "#FFFFFF" },
      { id: "Bx", routeIds: ["Bexp"], color: null },
    ]);
    expect(t.line("bexp")).toBe(t.line("BX"));
    expect(t.patterns.map((p) => [p.id, p.stopIds.join(" "), p.trips.length])).toEqual([
      ["A:0:1", "S1 S2 S3", 2],
      ["A:0:2", "S1 S3", 3],
      ["A:1:1", "S3 S1", 1],
      ["Bx:0:1", "S1 S3", 1],
    ]);
    expect(t.trips.map((x) => x.id)).toEqual(["AU1", "AS1", "ADF1", "AU2", "ADF2", "AU3", "BX1"]);
    expect(t.callsAt("S2").map((c) => [c.trip.id, c.index])).toEqual([["AU1", 1], ["AU2", 1]]);
    expect(t.callsAt("nope")).toEqual([]);
  });

  it("keeps times in seconds, sorted by stop_sequence, with a headsign for every trip", () => {
    expect([...t.trip("AU2")!.departures]).toEqual([85_800, 86_400, 87_000]);
    expect(t.trip("AU1")!.arrivals[2]).toBe(21_900);
    expect(t.trip("AU1")!.departures[2]).toBe(21_960);
    expect(t.trip("AU2")!.arrivals).toBe(t.trip("AU2")!.departures);
    expect(t.trip("AU3")).toMatchObject({ headsign: "Um", direction: 1, shapeId: null, wheelchairAccessible: null });
    expect(t.trip("AU1")!.stopIds).toBe(t.pattern("A:0:1")!.stopIds);
  });

  it("reads fares (all of them for a pair) and transfers, and leaves shapes alone", () => {
    expect(t.fares("Z1", "Z2").map((f) => f.id)).toEqual(["Z2", "Z3"]);
    expect(t.fares("Z2", "Z1")).toEqual([{ id: "Z2", price: 1.4, currency: "EUR" }]);
    expect(t.fares("Z2", "Z2")).toEqual([]);
    expect(t.transfers).toEqual([{ fromStopId: "S2", toStopId: "S2", type: 0, minSeconds: null }]);
    expect(t.trip("AU1")!.shapeId).toBe("sh");
    expect(t.columns["shapes.txt"]).toBeUndefined();
  });

  it("finds spots, tokens, sequences and distances, ids in any case", () => {
    const f = parse({
      "stops.txt": "stop_id,stop_name,stop_lat,stop_lon\nS1,Um,41.1,-8.6\nS2,Dois,41.10001,-8.6\nS3,Três,41.2,-8.6\n",
      "trips.txt": "route_id,service_id,trip_id\nA,AU,7_0_1|1\nA,AU,7_0_1|2\n",
      "stop_times.txt":
        "shape_dist_traveled,trip_id,arrival_time,departure_time,stop_id,stop_sequence\n" +
        "0.0,7_0_1|1,6:00:00,6:00:00,S1,3\n0.0,7_0_1|2,7:00:00,7:00:00,S1,3\n500.5,7_0_1|1,6:05:00,6:05:00,S3,9\n,7_0_1|2,7:05:00,7:05:00,S3,9\n",
    });
    expect(f.stop("s1")!.id).toBe("S1");
    expect(f.sameSpot("s1")).toEqual(["S2"]);
    expect(f.sameSpot("S3")).toEqual([]);
    expect(f.tripsByToken("7_0_1").map((x) => x.id)).toEqual(["7_0_1|1", "7_0_1|2"]);
    expect(f.tripsByToken("7_0")).toEqual([]);
    expect(f.patterns[0]).toMatchObject({ sequences: [3, 9], distances: [0, 500.5] });
    expect(f.callsAt("s3")).toHaveLength(2);
  });

  it("parses the same off the event loop, in pieces, with quoted newlines across them", async () => {
    const rows = Array.from({ length: 20_000 }, (_, i) => `t${i},6:00:00,6:00:00,S1,1,"a\nb"\nt${i},6:01:00,6:01:00,S2,2,x`);
    const files = feedFiles({
      files: {
        "trips.txt": `route_id,service_id,trip_id\n${rows.map((_, i) => `A,AU,t${i}`).join("\n")}\n`,
        "stop_times.txt": `trip_id,arrival_time,departure_time,stop_id,stop_sequence,stop_headsign\n${rows.join("\n")}\n`,
      },
    });
    const zip = zipFiles(files);
    const [a, b] = [parseFeed(zip), await parseFeedAsync(zip)];
    expect([a.trips.length, b.trips.length]).toEqual([20_000, 20_000]);
    expect(b.trips.every((x) => x.stopIds.join() === "S1,S2")).toBe(true);
    await expect(parseFeedAsync(zip, 100)).rejects.toThrow(/too large/);
    await expect(parseFeedAsync(zipFiles(feedFiles({ files: { "routes.txt": 'route_id,route_short_name\n"A' } })))).rejects.toThrow(/not well-formed/);
  });

  it("works without the optional files and columns", () => {
    const bare = parse({
      "fare_attributes.txt": null,
      "fare_rules.txt": null,
      "transfers.txt": null,
      "shapes.txt": null,
      "calendar_dates.txt": null,
      "trips.txt": "route_id,service_id,trip_id\nA,AU,AU1\n",
      "stop_times.txt": "trip_id,arrival_time,departure_time,stop_id,stop_sequence\nAU1,6:00:00,,S1,1\nAU1,,6:05:00,S3,2\n",
    });
    expect(bare.trips).toHaveLength(1);
    expect(bare.warnings).toEqual([]);
  });

  it("works from calendar_dates.txt alone", () => {
    const only = parse({ "calendar.txt": null, "calendar_dates.txt": "service_id,date,exception_type\nAU,20261201,1\nAU,20261203,1\n" });
    expect([only.validFrom, only.validUntil]).toEqual(["2026-12-01", "2026-12-03"]);
    expect(only.servicesOn("2026-12-02").size).toBe(0);
    expect(only.warnings.join()).toMatch(/never run: ADF, AS, BexpU/);
  });

  it("narrows the validity range to feed_info", () => {
    const f = parse({ "feed_info.txt": "feed_publisher_name,feed_start_date,feed_end_date,feed_version\nM,20261001,20261130,v2\n" });
    expect([f.validFrom, f.validUntil, f.version]).toEqual(["2026-10-01", "2026-11-30", "v2"]);
    expect([t.validFrom, t.validUntil]).toEqual(["2026-09-07", "2026-12-31"]);
  });

  it("folds platforms into their parent stop", () => {
    const f = parse({
      "stops.txt": "stop_id,stop_name,stop_lat,stop_lon,location_type,parent_stop\nP,Um,1,2,1,\nS1,Um (cais),1,2,0,P\nS2,Dois,1,2,,\nS3,Três,1,2,,\nE,Entrada,1,2,2,P\n",
    });
    expect(f.stops.map((s) => s.id)).toEqual(["S2", "S3", "P"]);
    expect(f.trip("AU1")!.stopIds).toEqual(["P", "S2", "S3"]);
  });

  it.each([
    ["a required file is missing", { "stops.txt": null }, /stops\.txt is missing/],
    ["both calendars are missing", { "calendar.txt": null, "calendar_dates.txt": null }, /both calendar/],
    ["a required column is missing", { "stop_times.txt": "trip_id,arrival_time,stop_id,stop_sequence\n" }, /no "departure_time" column/],
    ["a date is invalid", { "calendar_dates.txt": "service_id,date,exception_type\nAU,20260230,1\n" }, /calendar_dates\.txt has an invalid row/],
    ["a stop has no coordinates", { "stops.txt": "stop_id,stop_name,stop_lat,stop_lon\nS1,Um,,\n" }, /coordinates/],
    ["every trip is unusable", { "stop_times.txt": "trip_id,arrival_time,departure_time,stop_id,stop_sequence\nAU1,x,x,S1,1\n" }, /no usable trips/],
    ["a file is not CSV", { "routes.txt": 'route_id,route_short_name\n"A' }, /not well-formed/],
  ])("fails clearly when %s", (_name, files, message) => {
    expect(() => parse(files)).toThrow(message);
  });

  it("drops a few bad trips with a warning, but fails when many are bad", () => {
    const good = Array.from({ length: 200 }, (_, i) => i);
    const trips = `route_id,service_id,trip_id\n${good.map((i) => `A,AU,t${i}`).join("\n")}\nA,AU,orphan\n`;
    const times = `trip_id,arrival_time,departure_time,stop_id,stop_sequence\n${good.map((i) => `t${i},6:00:00,6:00:00,S1,1\nt${i},6:01:00,6:01:00,S2,2`).join("\n")}\n`;
    const f = parse({ "trips.txt": trips, "stop_times.txt": times });
    expect(f.trips).toHaveLength(200);
    expect(f.warnings.join()).toMatch(/1 unusable trips dropped/);
    expect(() => parse({ "trips.txt": "route_id,service_id,trip_id\nA,AU,AU1\nZ,AU,AU2\n" })).toThrow(/1 of 2 trips are unusable/);
  });

  it("refuses a zip that is too large unpacked, and a non-zip", () => {
    expect(() => parseFeed(feedZip(), 100)).toThrow(/too large when unpacked/);
    expect(() => parseFeed(new TextEncoder().encode("<html>"))).toThrow(/not a readable zip/);
  });

  it("reads the newest file timestamp of a zip", () => {
    expect(zipContentDate(feedZip({ mtime: "2026-10-20T15:58:00" }))).toBe("2026-10-20T15:58:00");
    expect(zipContentDate(new Uint8Array(4))).toBeNull();
  });
});
