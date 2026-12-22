/**
 * One file per area in this directory, each exporting `(deps: RouteDeps) => Hono` with full paths
 * (e.g. `routes.get("/stops", ...)`), mounted by one line in app.ts below the auth middleware.
 */
import type { FeedStore } from "../services/feed/index.js";
import type { LiveData } from "../services/live/types.js";
import type { PlaceResolver } from "../services/places.js";

export interface RouteDeps {
  feeds: FeedStore;
  /** Injectable clock. */
  now: () => number;
  /** One for all routes, so they share its geocoder cache. */
  places: PlaceResolver;
  /** The buses on the road. */
  live: LiveData;
}
