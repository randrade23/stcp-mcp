/** One trip, stop by stop: a published one, with its bus if one is on it, or a bus the timetable does not have. */
import { notFound } from "../lib/errors.js";
import { addDays, lisbonNow, lisbonToEpoch, serviceDayStart } from "../lib/time.js";
import { lineNameOf, liveAt, liveOnlyRuns, positionIn, realtimeFields, sequenceAt, timing } from "./departures.js";
import { DAY_SECONDS, type FeedForDate, type FeedStore, type Trip } from "./feed/index.js";
import { type LiveData, liveKey, type LiveRun, type LiveSnapshot } from "./live/types.js";
import { noticeField, noticesFor, uncertainFrom } from "./notices.js";
import { feedIfPublished, stopRef, timetableRef } from "./schedule.js";
import { describeVehicle } from "./vehicles.js";

/** How far ahead TRIP_NOT_RUNNING looks for the next date. */
const NEXT_SEARCH_DAYS = 60;

async function find(feeds: FeedStore, tripId: string, date: string) {
  const day = await feedIfPublished(feeds, date);
  const trip = day?.timetable.trip(tripId);
  return { day, trip, run: day && trip && day.timetable.runsOn(trip, date) ? { day, trip } : null };
}

export async function tripDetail(feeds: FeedStore, live: LiveData, tripId: string, date: string, opts: { now: number; dateGiven: boolean }) {
  const today = lisbonNow(opts.now).date;
  const yesterday = addDays(date, -1);
  const asked = await find(feeds, tripId, date);
  const before = await find(feeds, tripId, yesterday);
  // Live data is about today's buses, and last night's still on the road.
  const snap = date === today || date === addDays(today, -1) ? await liveAt(live, opts.now) : null;

  // Yesterday's run counts for `date` if it crosses midnight; for today it must also not be over, by the clock or by its bus.
  const overMidnight = before.run && before.run.trip.arrivals.at(-1)! >= DAY_SECONDS;
  const stillOut =
    before.run &&
    (serviceDayStart(yesterday) + before.run.trip.arrivals.at(-1)! * 1000 >= opts.now || snap?.byTrip.has(liveKey(yesterday, tripId)));
  const spill = before.run && ((overMidnight && date !== today) || (date === today && overMidnight && stillOut)) ? before.run : null;
  const run = asked.run ?? spill;

  if (run) {
    const previous = !opts.dateGiven && asked.run && spill ? { previousDayRunStillUnderWay: spill.day.date } : {};
    return { ...published(run.day, run.trip, date, snap, opts.now), ...previous };
  }

  // The feed's own id of a bus on the road.
  if (snap && !asked.trip && !before.trip) {
    const onRoad = snap.runs
      .filter((r) => r.fix.tripId === tripId && (!opts.dateGiven || r.serviceDate === date))
      .sort((a, b) => Number(b.serviceDate === date) - Number(a.serviceDate === date) || b.fix.fixAt - a.fix.fixAt)[0];
    const day = onRoad && (await feedIfPublished(feeds, onRoad.serviceDate));
    if (onRoad?.trip && day) return published(day, onRoad.trip, date, snap, opts.now);
    const only = day && liveOnlyRuns(snap).find((r) => r.fix.tripId === tripId && r.serviceDate === onRoad!.serviceDate);
    if (only) return liveOnly(day!, only, date, snap, opts.now);
  }

  // Throws TIMETABLE_NOT_PUBLISHED for an uncovered date.
  const day = asked.day ?? (await feeds.forDate(date));
  if (!asked.trip) {
    throw notFound(
      "TRIP_NOT_FOUND",
      "No trip has this id in the timetable for this date, nor on the road now. Trip ids change between timetable versions.",
      { tripId, date },
    );
  }
  const notices = noticesFor([date], opts.now);
  throw notFound("TRIP_NOT_RUNNING", `This trip does not run on ${date}.`, {
    tripId,
    date,
    ...(await nextRun(feeds, day, asked.trip, date)),
    ...(notices.length ? { notices } : {}),
  });
}

interface Source {
  tripId: string;
  /** The published trip, or the one whose stops and running times a live-only bus borrows. */
  trip: Trip;
  /** Epoch ms per position. */
  scheduled: number[];
  run: LiveRun | null;
  vehicles: LiveRun[];
  /** The first position a notice makes doubtful. */
  uncertainFrom: number;
}

function published(day: FeedForDate, trip: Trip, date: string, snap: LiveSnapshot | null, now: number) {
  const serviceDate = day.date;
  const start = serviceDayStart(serviceDate);
  return detail(day, date, snap, now, {
    tripId: trip.id,
    trip,
    scheduled: Array.from(trip.departures, (s) => start + s * 1000),
    run: snap?.byTrip.get(liveKey(serviceDate, trip.id)) ?? null,
    vehicles: snap?.runs.filter((r) => r.trip?.id === trip.id && r.serviceDate === serviceDate) ?? [],
    uncertainFrom: uncertainFrom(trip, serviceDate),
  });
}

function liveOnly(day: FeedForDate, run: LiveRun, date: string, snap: LiveSnapshot, now: number) {
  return detail(day, date, snap, now, {
    tripId: run.fix.tripId!,
    trip: run.reference!,
    scheduled: [...run.scheduled!],
    run,
    vehicles: snap.runs.filter((r) => r.fix.tripId === run.fix.tripId && r.serviceDate === run.serviceDate),
    uncertainFrom: run.reference!.stopIds.length,
  });
}

function detail(day: FeedForDate, date: string, snap: LiveSnapshot | null, now: number, s: Source) {
  const t = day.timetable;
  const serviceDate = s.run?.serviceDate ?? day.date;
  const matches = serviceDate >= addDays(lisbonNow(now).date, -1) && snap ? snap.matchesTimetable : null;
  const next = s.run?.nextIndex ?? null;
  const stops = s.trip.stopIds.map((id, i) => {
    const at = s.run ? positionIn(s.run, s.trip.stopIds, i) : -1;
    const status = next === null || at < 0 ? null : at < next ? ("passed" as const) : at === next ? ("next" as const) : ("upcoming" as const);
    const eta = status === "passed" || at < 0 ? null : (s.run!.etas[at] ?? null);
    return {
      sequence: sequenceAt(t, s.trip, i),
      stopId: id,
      name: stopRef(t, id).name,
      ...timing(s.scheduled[i]!, eta),
      status,
      ...(eta === null && (matches === false || i >= s.uncertainFrom) ? { uncertain: true as const } : {}),
    };
  });
  const vehicles = s.vehicles.map((r) => describeVehicle(t, r, now)).sort((a, b) => (a.vehicleId < b.vehicleId ? -1 : a.vehicleId > b.vehicleId ? 1 : 0));
  return {
    tripId: s.tripId,
    line: s.trip.lineId,
    lineName: lineNameOf(t, s.trip.lineId),
    headsign: s.trip.headsign,
    direction: s.trip.direction,
    patternId: s.trip.patternId,
    serviceDate,
    live: snap !== null && (date === lisbonNow(now).date || s.run !== null),
    ...(snap ? realtimeFields(snap) : {}),
    vehicles,
    assignedVehicleId: vehicles.length === 1 ? vehicles[0]!.vehicleId : null,
    assignedVehicleCurrentTripId: null,
    statusSource: next === null ? ("none" as const) : ("eta" as const),
    stops,
    unreliableEtasIgnored: 0,
    timetable: timetableRef(day.feed, matches),
    ...noticeField([...new Set([serviceDate, ...(now < lisbonToEpoch(serviceDate, "04:00") ? [addDays(serviceDate, -1)] : [])])], now, [day]),
  };
}

/** The next date the trip runs, searching only dates answered by the same timetable (ids are stable only there). */
async function nextRun(feeds: FeedStore, from: FeedForDate, trip: Trip, date: string) {
  let searchedUntil = date;
  for (let i = 1, d = addDays(date, 1); i <= NEXT_SEARCH_DAYS && (d <= from.timetable.validUntil || from.feed.confirmed === false); i++, d = addDays(d, 1)) {
    const day = await feedIfPublished(feeds, d);
    if (day?.timetable !== from.timetable) break;
    if (day.timetable.runsOn(trip, d)) return { nextDate: d };
    searchedUntil = d;
  }
  return { nextDate: null, searchedUntil };
}
