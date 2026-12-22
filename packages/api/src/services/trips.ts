/** One trip, stop by stop, by the timetable. There are no observed positions. */
import { notFound } from "../lib/errors.js";
import { addDays, epochToLisbonIso, lisbonNow } from "../lib/time.js";
import { DAY_SECONDS, type FeedForDate, type FeedStore, type Trip } from "./feed/index.js";
import { isRemoved, noticeField, noticesFor, uncertainFlag, uncertainFrom } from "./notices.js";
import { departureInstant, feedIfPublished, feedRef, stopRef, TIMETABLE_ONLY } from "./schedule.js";

/** How far ahead TRIP_NOT_RUNNING looks for the next date. */
const NEXT_SEARCH_DAYS = 60;

interface Run {
  day: FeedForDate;
  trip: Trip;
}

async function find(feeds: FeedStore, tripId: string, date: string) {
  const day = await feedIfPublished(feeds, date);
  const trip = day?.timetable.trip(tripId);
  return { day, trip, run: day && trip && day.timetable.runsOn(trip, date) ? { day, trip } : null };
}

const stillRunning = ({ day, trip }: Run, now: number) => departureInstant(day.date, trip.arrivals.at(-1)!).at >= now;

export async function tripDetail(feeds: FeedStore, tripId: string, date: string, opts: { now: number; dateGiven: boolean }) {
  const today = lisbonNow(opts.now).date;
  const asked = await find(feeds, tripId, date);
  const before = await find(feeds, tripId, addDays(date, -1));
  // Yesterday's run counts for `date` only if it crosses midnight; for today it must also not be over.
  const spill = before.run && before.run.trip.arrivals.at(-1)! >= DAY_SECONDS && (date !== today || stillRunning(before.run, opts.now)) ? before.run : null;
  const run = asked.run ?? spill;

  if (!run) {
    // Throws TIMETABLE_NOT_PUBLISHED for an uncovered date.
    const day = asked.day ?? (await feeds.forDate(date));
    if (!asked.trip) {
      throw notFound("TRIP_NOT_FOUND", "No trip has this id in the timetable for this date. Trip ids change between timetable versions.", { tripId, date });
    }
    // Cancelled by a notice: the date's own run, or the after-midnight one of the day before.
    const yesterday = addDays(date, -1);
    const cancelled = [
      ...(day.timetable.servicesOn(date).has(asked.trip.serviceId) && isRemoved(asked.trip, date) ? [date] : []),
      ...(before.trip && before.day!.timetable.servicesOn(yesterday).has(before.trip.serviceId) && isRemoved(before.trip, yesterday) ? [yesterday] : []),
    ];
    const notices = noticesFor([date, ...cancelled]);
    const why = cancelled.length ? ` A service notice cancels it: ${noticesFor(cancelled)[0]!.text}` : "";
    throw notFound("TRIP_NOT_RUNNING", `This trip does not run on ${date}.${why}`, {
      tripId,
      date,
      ...(await nextRun(feeds, day, asked.trip, date)),
      ...(notices.length ? { notices } : {}),
    });
  }

  const { day, trip } = run;
  const t = day.timetable;
  const stops = trip.stopIds.map((id, i) => {
    const dep = departureInstant(day.date, trip.departures[i]!);
    return {
      stopId: id,
      name: stopRef(t, id).name,
      sequence: i,
      scheduledTime: dep.scheduledTime,
      scheduled: dep.scheduled,
      ...uncertainFlag(trip, day.date, i),
      ...(trip.arrivals[i] === trip.departures[i] ? {} : { scheduledArrivalTime: departureInstant(day.date, trip.arrivals[i]!).scheduledTime }),
    };
  });
  const expected = expectedByTimetable(run, opts.now);
  return {
    tripId: trip.id,
    line: trip.lineId,
    direction: trip.direction,
    headsign: trip.headsign,
    date,
    serviceDate: day.date,
    ...TIMETABLE_ONLY,
    feed: feedRef(day.feed),
    ...noticeField([date, day.date]),
    ...(uncertainFrom(trip, day.date) === 0 ? { uncertain: true } : {}),
    from: stopRef(t, trip.stopIds[0]!),
    to: stopRef(t, trip.stopIds.at(-1)!),
    wheelchairAccessible: trip.wheelchairAccessible,
    stops,
    ...(expected ? { expectedByTimetable: expected } : {}),
    // Asked without a date just after midnight, the caller may mean the run that began the evening before.
    ...(!opts.dateGiven && asked.run && spill ? { previousDayRunStillUnderWay: spill.day.date } : {}),
  };
}

/** Where the timetable puts the train now; nothing observed. Only while the run is under way. */
function expectedByTimetable({ day, trip }: Run, now: number) {
  const departures = Array.from(trip.departures, (s) => departureInstant(day.date, s).at);
  const end = departureInstant(day.date, trip.arrivals.at(-1)!).at;
  if (now < departures[0]! || now >= end) return null;
  let i = 0;
  while (i + 2 < departures.length && departures[i + 1]! <= now) i++;
  return {
    asOf: epochToLisbonIso(now),
    betweenStopIds: [trip.stopIds[i]!, trip.stopIds[i + 1]!],
    note: "Worked out from the timetable only. Not a live position: the train may be late, early or cancelled.",
  };
}

/** The next date the trip runs, searching only dates answered by the same timetable (ids are stable only there). */
async function nextRun(feeds: FeedStore, from: FeedForDate, trip: Trip, date: string) {
  let searchedUntil = date;
  for (let i = 1, d = addDays(date, 1); i <= NEXT_SEARCH_DAYS && d <= from.timetable.validUntil; i++, d = addDays(d, 1)) {
    const day = await feedIfPublished(feeds, d);
    if (day?.timetable !== from.timetable) break;
    if (day.timetable.runsOn(trip, d)) return { nextDate: d };
    searchedUntil = d;
  }
  return { nextDate: null, searchedUntil };
}
