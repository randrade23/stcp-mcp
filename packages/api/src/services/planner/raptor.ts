import { arrAt, depAt, type Network, type RTrip } from "./network.js";

/**
 * RAPTOR (Delling, Pajor, Werneck, "Round-Based Public Transit Routing", 2012). Round k finds the earliest arrival
 * with at most k buses, so one search yields the Pareto set of (arrival, number of buses), for any number of
 * destinations at once.
 */

export interface SearchOptions {
  /** Changing buses (at the same stop, or before walking to another) takes at least this. */
  minChangeSeconds: number;
  /** A change never waits longer than this for the next bus (no overnight "changes"). */
  maxChangeWaitSeconds: number;
}

/** stop index -> [walk seconds, walk metres] */
export type Endpoint = Map<number, [number, number]>;

export interface Ride {
  route: number;
  trip: number;
  boardPos: number;
  alightPos: number;
}

export interface Journey {
  /** At least one. A walking change shows as consecutive rides that do not share the stop. */
  rides: Ride[];
  /** Walk from the origin to the first stop, and from the last one to the destination. */
  accessS: number;
  accessM: number;
  egressS: number;
  egressM: number;
  /** Epoch s at the destination. */
  arrival: number;
}

/** What a search for backups adds: the first bus is boarded by `latestLeave` plus the walk, and banned trips never. */
export interface Limits {
  latestLeave?: number;
  banned?: ReadonlySet<RTrip>;
}

/** How a stop became boardable in a round. */
type Ready = { kind: "origin"; walkS: number; walkM: number } | { kind: "change"; from: number };

export function raptor(net: Network, origin: Endpoint, dests: readonly Endpoint[], t0: number, maxRides: number, o: SearchOptions, { latestLeave = Infinity, banned }: Limits = {}): Journey[][] {
  const n = net.stops.length;
  /** Earliest time one can board at a stop, and the earliest arrival there by bus. */
  const ready = new Float64Array(n).fill(Infinity);
  const arrived = new Float64Array(n).fill(Infinity);
  const readyLab: (Ready | undefined)[][] = [new Array<Ready | undefined>(n)];
  const rideLab: (Ride | undefined)[][] = [new Array<Ride | undefined>(n)];
  const targets = dests.map(() => Infinity);
  /** Arrivals at or after this help no destination. */
  let target = Infinity;
  const out: Journey[][] = dests.map(() => []);

  const queuePos = new Int32Array(net.routes.length).fill(-1);
  const queued: number[] = [];
  /** Each destination's stops in stop order, so that ties go the same way. */
  const ends = dests.map((d) => [...d].sort((a, b) => a[0] - b[0]));
  let marked: number[] = [];
  for (const [s, [ws, wm]] of [...origin].sort((a, b) => a[0] - b[0])) {
    ready[s] = t0 + ws;
    readyLab[0]![s] = { kind: "origin", walkS: ws, walkM: wm };
    marked.push(s);
  }

  /** The label one boards on at s using at most `k` buses. */
  const labelAt = (k: number, s: number): { round: number; lab: Ready } => {
    for (let r = k; r >= 0; r--) {
      const lab = readyLab[r]![s];
      if (lab) return { round: r, lab };
    }
    throw new Error("planner: broken label chain");
  };

  const reconstruct = (k: number, s: number): Pick<Journey, "rides" | "accessS" | "accessM"> => {
    const rides: Ride[] = [];
    for (let round = k, stop = s; ; ) {
      const ride = rideLab[round]![stop]!;
      rides.push(ride);
      const board = net.routes[ride.route]!.stops[ride.boardPos]!;
      const { round: r, lab } = labelAt(round - 1, board);
      if (lab.kind === "origin") return { rides: rides.reverse(), accessS: lab.walkS, accessM: lab.walkM };
      round = r;
      stop = lab.from;
    }
  };

  for (let k = 1; k <= maxRides && marked.length > 0; k++) {
    // Boarding in this round uses the labels of the rounds before it.
    const readyBefore = Float64Array.from(ready);
    const rides = new Array<Ride | undefined>(n);
    rideLab.push(rides);

    // The first marked position of every route through a marked stop, scanned in route order.
    queued.length = 0;
    for (const s of marked) {
      for (const [r, pos] of net.stopRoutes[s]!) {
        const q = queuePos[r]!;
        if (q < 0) queued.push(r);
        if (q < 0 || pos < q) queuePos[r] = pos;
      }
    }
    queued.sort((a, b) => a - b);

    const improved = new Set<number>();
    for (const r of queued) {
      const route = net.routes[r]!;
      const first = queuePos[r]!;
      queuePos[r] = -1;
      let trip = -1;
      let boardPos = -1;
      /** When boarded straight from the origin: when one leaves it (bus time - walk). Else null. */
      let boardLeave: number | null = null;
      for (let pos = first; pos < route.stops.length; pos++) {
        const s = route.stops[pos]!;
        if (trip >= 0) {
          const a = arrAt(route.trips[trip]!, pos);
          if (a < Math.min(arrived[s]!, target)) {
            arrived[s] = a;
            rides[s] = { route: r, trip, boardPos, alightPos: pos };
            improved.add(s);
          }
        }
        const from = readyBefore[s]!;
        if (pos === route.stops.length - 1 || from === Infinity) continue;
        const { lab } = labelAt(k - 1, s);
        const accessWalk = lab.kind === "origin" ? lab.walkS : null;
        const latest = accessWalk === null ? from + o.maxChangeWaitSeconds : latestLeave + accessWalk;
        if (trip >= 0) {
          const tt = depAt(route.trips[trip]!, pos);
          // The same bus, also boardable here straight from the origin, leaving it later: wait for it here rather
          // than walk further to catch it earlier along the line.
          if (boardLeave !== null && accessWalk !== null && tt >= from && tt <= latest && tt - accessWalk > boardLeave) {
            boardPos = pos;
            boardLeave = tt - accessWalk;
          }
          if (tt <= from) continue; // can't catch anything earlier here
        }
        let lo = 0;
        let hi = route.trips.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (depAt(route.trips[mid]!, pos) >= from) hi = mid;
          else lo = mid + 1;
        }
        if (banned) while (lo < route.trips.length && banned.has(route.trips[lo]!)) lo++;
        if (lo < route.trips.length && depAt(route.trips[lo]!, pos) <= latest && (trip < 0 || lo < trip)) {
          trip = lo;
          boardPos = pos;
          boardLeave = accessWalk !== null ? depAt(route.trips[lo]!, pos) - accessWalk : null;
        }
      }
    }

    // Changes: at the stop one got off, or after one walk to another.
    const labels = new Array<Ready | undefined>(n);
    readyLab.push(labels);
    const next = new Set<number>();
    const offer = (s: number, at: number, from: number) => {
      if (at >= Math.min(ready[s]!, target)) return;
      ready[s] = at;
      labels[s] = { kind: "change", from };
      next.add(s);
    };
    for (const s of [...improved].sort((a, b) => a - b)) {
      const at = arrived[s]! + o.minChangeSeconds;
      offer(s, at, s);
      for (const w of net.footpaths[s]!) offer(w.to, at + w.seconds, s);
    }

    ends.forEach((dest, d) => {
      let found: { s: number; v: number; e: [number, number] } | null = null;
      for (const [s, e] of dest) {
        if (!rides[s]) continue;
        const v = arrived[s]! + e[0];
        if (v < targets[d]! && (!found || v < found.v)) found = { s, v, e };
      }
      if (found) {
        targets[d] = found.v;
        out[d]!.push({ ...reconstruct(k, found.s), egressS: found.e[0], egressM: found.e[1], arrival: found.v });
      }
    });
    target = Math.max(...targets);
    marked = [...next];
  }
  return out;
}
