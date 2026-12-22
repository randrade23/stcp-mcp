import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { parseFeed } from "../src/services/feed/index.js";
import { feedFiles, zipFiles } from "./helpers.js";

/** A gc() without --expose-gc. */
function gc(): void {
  setFlagsFromString("--expose-gc");
  (runInNewContext("gc") as () => void)();
}

/** The size of the real feed: 3,000 trips of 22 calls (66,000 stop_times). */
function largeFeed(): Uint8Array {
  const stops = ["stop_id,stop_name,stop_lat,stop_lon"];
  for (let s = 0; s < 85; s++) stops.push(`${5700 + s},Stop number ${s},41.1,-8.6`);
  const trips = ["route_id,service_id,trip_id,trip_headsign,direction_id"];
  const times = ["trip_id,arrival_time,departure_time,stop_id,stop_sequence,stop_headsign,pickup_type,drop_off_type,shape_dist_traveled"];
  for (let t = 0; t < 3000; t++) {
    trips.push(`A,AU,AU${t},Stop number ${t % 6},${t % 2}`);
    for (let c = 0; c < 22; c++) {
      const time = `${6 + (t % 18)}:${String(c * 2).padStart(2, "0")}:00`;
      times.push(`AU${t},${time},${time},${5700 + ((t % 6) * 10 + c)},${c},,,,`);
    }
  }
  return zipFiles(feedFiles({ files: { "stops.txt": stops.join("\n"), "trips.txt": trips.join("\n"), "stop_times.txt": times.join("\n") } }));
}

describe("memory", () => {
  it("holds two copies of a full-size timetable (a refresh) well inside a 160 MB heap", () => {
    const zip = largeFeed();
    gc();
    const before = process.memoryUsage().heapUsed;
    const held = [parseFeed(zip), parseFeed(zip)];
    gc();
    const used = (process.memoryUsage().heapUsed - before) / 1e6;
    expect(held[1]!.trips).toHaveLength(3000);
    expect(used).toBeLessThan(40);
  });
});
