/**
 * Backups for the options: the buses leaving before an option that the options hide (they arrive later), each with
 * its best way on. Worth taking if they come first, or the option's bus runs late.
 */
import { cmp } from "../../lib/text.js";
import type { Network, RTrip } from "./network.js";
import { type Endpoint, type Journey, raptor, type SearchOptions } from "./raptor.js";
import { type Option, toOption } from "./search.js";

/** RAPTOR runs spent looking for backups, at most. */
const MAX_BACKUP_SEARCHES = 16;

export interface Main {
  option: Option;
  /** Its index among the itineraries shown. */
  index: number;
}

export interface Backup {
  option: Option;
  backupFor: number;
}

/**
 * `mains` sorted by leave. In the gap before each, from just after the one before (or `t0`), every bus one could board:
 * each search finds the best journeys leaving in it, and the gap is split at their departures and searched again.
 * Kept: those no other option beats on leaving, arriving and buses, besides the one they back up. Backups never hide
 * each other across buses (either may run late), and none rides a main option's first bus: if that one is late, so is
 * the backup, so those buses are left out of the searches.
 */
export function findBackups(
  net: Network,
  origin: Endpoint,
  dest: Endpoint,
  mains: readonly Main[],
  t0: number,
  maxRides: number,
  limit: number,
  o: SearchOptions,
  adjust: (from: number) => (j: Journey) => Journey,
): Backup[] {
  const first = (x: Option): RTrip => {
    const ride = x.journey.rides[0]!;
    return net.routes[ride.route]!.trips[ride.trip]!;
  };
  const banned = new Set(mains.map((m) => first(m.option)));
  const found: Backup[] = [];
  let budget = MAX_BACKUP_SEARCHES;

  const search = (from: number, until: number, backupFor: number) => {
    if (from > until || budget <= 0) return;
    budget--;
    const journeys = raptor(net, origin, [dest], from, maxRides, o, { latestLeave: until, banned })[0]!;
    if (!journeys.length) return;
    const options = journeys.map((j) => toOption(net, j, o, adjust(from)));
    for (const option of options) found.push({ option, backupFor });
    const leaves = [...new Set(options.map((x) => x.searchedLeave))].sort((a, b) => a - b);
    search(from, leaves[0]! - 1, backupFor);
    for (let k = 1; k < leaves.length; k++) search(leaves[k - 1]! + 1, leaves[k]! - 1, backupFor);
    search(leaves.at(-1)! + 1, until, backupFor);
  };
  let previous = t0 - 1;
  for (const m of mains) {
    search(previous + 1, m.option.leave - 1, m.index);
    previous = m.option.leave;
  }

  const beats = (a: Option, b: Option) => a.leave >= b.leave && a.arrive <= b.arrive && a.rides <= b.rides;
  const better = (a: Option, b: Option) => beats(a, b) && (a.leave > b.leave || a.arrive < b.arrive || a.rides < b.rides || cmp(a.signature, b.signature) < 0);
  const unique = [...new Map(found.map((f) => [f.option.signature, f])).values()];
  return (
    unique
      .filter(
        ({ option, backupFor }) =>
          !mains.some((m) => m.index !== backupFor && beats(m.option, option)) &&
          // The same first bus, wherever boarded: only its best ways on.
          !unique.some((d) => d.option !== option && first(d.option) === first(option) && better(d.option, option)),
      )
      .sort((a, b) => a.option.leave - b.option.leave || a.option.arrive - b.option.arrive || a.option.rides - b.option.rides || cmp(a.option.signature, b.option.signature))
      .slice(0, limit)
  );
}
