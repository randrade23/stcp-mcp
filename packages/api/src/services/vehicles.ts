/** Buses on the road: where they reported being, and the stop they are heading for. */
import { badRequest } from "../lib/errors.js";
import { cmp, cmpLineNumber } from "../lib/text.js";
import { epochToLisbonIso, lisbonNow, serviceDayStart } from "../lib/time.js";
import { liveAt, positionIn, realtimeFields, sequenceAt, timing } from "./departures.js";
import type { FeedStore, Timetable } from "./feed/index.js";
import type { LiveData, LiveRun } from "./live/types.js";
import { noticeField } from "./notices.js";
import { requireLine, stopRef, timetableRef } from "./schedule.js";

export function describeVehicle(t: Timetable, run: LiveRun, now: number) {
  const { fix, trip, reference } = run;
  const stops = (trip ?? reference)?.stopIds;
  let nextStop = null;
  if (stops && run.nextIndex !== null) {
    // Positions are the reference's; a published trip calls at the same stops.
    const i = !trip || positionIn(run, stops, run.nextIndex) === run.nextIndex ? run.nextIndex : stops.findIndex((_, k) => positionIn(run, stops, k) === run.nextIndex);
    const eta = run.etas[run.nextIndex] ?? null;
    if (eta !== null && i >= 0 && stops[i] !== undefined) {
      const scheduled = trip ? serviceDayStart(run.serviceDate) + trip.departures[i]! * 1000 : (run.scheduled?.[i] ?? null);
      const { estimated, estimatedTime } = timing(eta, eta);
      const s = scheduled === null ? null : timing(scheduled, eta);
      nextStop = {
        sequence: sequenceAt(t, (trip ?? reference)!, i),
        stop: stopRef(t, stops[i]!),
        scheduledTime: s?.scheduledTime ?? null,
        estimatedTime: estimatedTime!,
        estimated: estimated!,
        delayMinutes: s?.delayMinutes ?? null,
        estimateSource: "position" as const,
      };
    }
  }
  return {
    vehicleId: fix.vehicleId,
    line: trip?.lineId ?? t.line(fix.routeId)?.id ?? fix.routeId,
    tripId: trip?.id ?? fix.tripId,
    direction: trip?.direction ?? fix.direction,
    headsign: (trip ?? reference)?.headsign ?? null,
    serviceDate: run.serviceDate,
    latitude: fix.lat,
    longitude: fix.lon,
    bearing: fix.bearing,
    speedKmh: fix.speedKmh,
    fixAt: epochToLisbonIso(fix.fixAt),
    fixAgeSeconds: Math.max(0, Math.round((now - fix.fixAt) / 1000)),
    reportedStop: fix.stopId && t.stop(fix.stopId) ? stopRef(t, fix.stopId) : null,
    nextStop,
  };
}

/** Live vehicles by line or vehicle id (one is required). */
export async function vehicleList(feeds: FeedStore, live: LiveData, opts: { line?: string; vehicleId?: string }, now: number) {
  if (!opts.line && !opts.vehicleId) throw badRequest("MISSING_FILTER", "Pass a line or a vehicleId.");
  const { timetable: t, feed } = await feeds.current();
  const line = opts.line === undefined ? undefined : requireLine(opts.line, t);
  const snap = await liveAt(live, now);
  const wanted = opts.vehicleId?.trim().toLowerCase();

  const selected = snap.runs.filter(
    (r) =>
      (!wanted || r.fix.vehicleId.toLowerCase() === wanted) &&
      (!line || (r.trip?.lineId ?? t.line(r.fix.routeId)?.id ?? r.reference?.lineId) === line.id),
  );
  const vehicles = selected
    .map((r) => describeVehicle(t, r, now))
    .sort((a, b) => cmpLineNumber(a.line, b.line) || (a.direction ?? -1) - (b.direction ?? -1) || cmp(a.tripId ?? "", b.tripId ?? "") || cmp(a.vehicleId, b.vehicleId));
  return {
    vehicles,
    unknownStops: selected.filter((r) => r.fix.stopId && !t.stop(r.fix.stopId)).length,
    ...realtimeFields(snap),
    timetable: timetableRef(feed, snap.matchesTimetable),
    ...noticeField([lisbonNow(now).date], now),
  };
}
