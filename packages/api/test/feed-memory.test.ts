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

/** A tenth of the real feed: 2,000 trips of 36 calls (72,000 stop_times). */
function largeFeed(): Uint8Array {
  const stops = ["stop_id,stop_name,stop_lat,stop_lon"];
  for (let s = 0; s < 250; s++) stops.push(`S${s},Stop number ${s},41.1,-8.6`);
  const trips = ["route_id,service_id,trip_id,trip_headsign,direction_id"];
  const times = ["shape_dist_traveled,trip_id,arrival_time,departure_time,stop_id,stop_sequence,timepoint"];
  for (let t = 0; t < 2000; t++) {
    trips.push(`A,AU,107_0_1|349|D1|T${t}|N11,Stop number ${t % 6},${t % 2}`);
    for (let c = 0; c < 36; c++) {
      const time = `${6 + (t % 18)}:${String(c).padStart(2, "0")}:00`;
      times.push(`${c * 300}.5,107_0_1|349|D1|T${t}|N11,${time},${time},S${(t % 6) * 40 + c},${c + 1},0`);
    }
  }
  return zipFiles(feedFiles({ files: { "stops.txt": stops.join("\n"), "trips.txt": trips.join("\n"), "stop_times.txt": times.join("\n") } }));
}

describe("memory", () => {
  it("holds two copies (a refresh) in a heap that scales to the real feed", () => {
    const zip = largeFeed();
    gc();
    const before = process.memoryUsage().heapUsed;
    const held = [parseFeed(zip), parseFeed(zip)];
    gc();
    const used = (process.memoryUsage().heapUsed - before) / 1e6;
    expect(held[1]!.trips).toHaveLength(2000);
    // Ten times this is the real feed's: well inside the container.
    expect(used).toBeLessThan(10);
  });
});
