/** Opt-in: `STCP_LIVE=1 pnpm --filter @stcp-mcp/api test feed-live`. Reads the real portal. */
import { describe, expect, it } from "vitest";
import { EXPECTED_SCHEMA, feedOptionsFromEnv, FeedStore, schemaChanges } from "../src/services/feed/index.js";

describe.skipIf(!process.env.STCP_LIVE)("live sources", () => {
  it("discovers and parses the portal's newest feed, with the expected columns", async () => {
    const store = new FeedStore(feedOptionsFromEnv());
    expect(await store.refresh()).toEqual([{ source: "portal", ok: true }]);
    const { timetable: t } = store.loaded()[0]!;
    expect(t.stops.length).toBeGreaterThan(2000);
    expect(t.lines.length).toBeGreaterThan(60);
    expect(t.trips.length).toBeGreaterThan(10_000);
    expect(schemaChanges(t.columns, EXPECTED_SCHEMA)).toEqual([]);
  }, 120_000);
});
