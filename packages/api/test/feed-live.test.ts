/** Opt-in: `STCP_LIVE=1 pnpm --filter @stcp-mcp/api test feed-live`. Reads the real sources. */
import { describe, expect, it } from "vitest";
import { feedOptionsFromEnv, FeedStore } from "../src/services/feed/index.js";

describe.skipIf(!process.env.STCP_LIVE)("live sources", () => {
  it("discovers and parses the operator's and the portal's feeds", async () => {
    const store = new FeedStore(feedOptionsFromEnv());
    expect(await store.refresh({ portal: true })).toEqual([
      { source: "operator", ok: true },
      { source: "portal", ok: true },
    ]);
    const { timetable: t, feed } = store.loaded().find((l) => l.feed.source === "operator")!;
    expect(t.stops.length).toBeGreaterThanOrEqual(85);
    // The counts of docs/data-sources.md, for as long as the feed checked there is the one served.
    if (feed.validFrom === "2026-09-07" && feed.validUntil === "2026-12-31") {
      expect([t.stops.length, t.lines.length, t.trips.length, t.shapes.size > 0]).toEqual([85, 7, 2941, true]);
      expect(t.trips.reduce((n, x) => n + x.stopIds.length, 0)).toBe(64_317);
      expect([...t.shapes.values()].reduce((n, s) => n + s.length, 0)).toBe(366);
      expect(t.trips.filter((x) => x.departures.at(-1)! >= 86_400)).toHaveLength(168);
      expect(t.tripsOn("2026-12-25")).toHaveLength(924 - 54);
      expect(t.tripsOn("2026-12-24").some((x) => x.lineId === "Bx")).toBe(true);
      expect(t.fares("VCD8", "MAI1").map((f) => f.id)).toEqual(["Z2", "Z3"]);
    }
  }, 120_000);
});
