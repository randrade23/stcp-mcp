/** Departure boards by the timetable. See schedule.ts for how service times become instants. */
import { AppError, badRequest } from "../lib/errors.js";
import { cmp } from "../lib/text.js";
import { addDays, DAY_START, epochToLisbonIso, lisbonNow, lisbonToEpoch } from "../lib/time.js";
import { callsOnDay, type DatedCall, type FeedForDate, type FeedStore, serviceDays } from "./feed/index.js";
import { noticeField, noticesFor, uncertainFlag } from "./notices.js";
import {
  dayName,
  departureInstant,
  feedIfPublished,
  feedRef,
  isNotPublished,
  lineAtStop,
  lineNotAtStop,
  notRunningReason,
  requireLine,
  requireStop,
  stopRef,
  TIMETABLE_ONLY,
} from "./schedule.js";

export const DEFAULT_LIMIT = 20;
/** How far ahead to look for the next departure when nothing is left. */
const NEXT_SEARCH_DAYS = 14;

export interface BoardOptions {
  after?: string; // "HH:mm"
  line?: string;
  direction?: 0 | 1;
  /** Only trains that go on to this stop id, with the arrival there. */
  to?: string;
  limit?: number;
  now: number;
}

type Call = DatedCall & { at: number; scheduledTime: string; scheduled: string };

const timed = (c: DatedCall): Call => ({ ...c, ...departureInstant(c.serviceDate, c.trip.departures[c.index]!) });
const order = (a: Call, b: Call) =>
  a.at - b.at || cmp(a.trip.lineId, b.trip.lineId) || a.trip.direction - b.trip.direction || cmp(a.serviceDate, b.serviceDate) || cmp(a.trip.id, b.trip.id) || a.index - b.index;
const departsHere = (c: DatedCall) => c.index < c.trip.stopIds.length - 1;
/** Where the trip calls at `to` after this call; -1 if it does not. */
const indexOfLater = (c: { trip: DatedCall["trip"]; index: number }, to: string) => c.trip.stopIds.indexOf(to, c.index + 1);

/** A departure row; with `to`, also when that train gets there. */
function row(c: Call, to?: string) {
  const j = to === undefined ? -1 : indexOfLater(c, to);
  const arrival = j < 0 ? null : departureInstant(c.serviceDate, c.trip.arrivals[j]!);
  return {
    line: c.trip.lineId,
    headsign: c.trip.headsign,
    direction: c.trip.direction,
    scheduledTime: c.scheduledTime,
    scheduled: c.scheduled,
    realtime: false as const,
    tripId: c.trip.id,
    serviceDate: c.serviceDate,
    ...(arrival ? { arrivalTime: arrival.scheduledTime, arrival: arrival.scheduled } : {}),
    ...uncertainFlag(c.trip, c.serviceDate, j < 0 ? c.index : j),
  };
}

/**
 * The first or last of one service date's departures, per line, direction and headsign (the last train of a direction
 * may turn back early). With `to` every train listed gets there, so there is just one. `calls` are in time order.
 */
function ends(calls: Call[], which: "first" | "last", to?: string) {
  const picked = new Map<string, Call>();
  for (const c of calls) {
    const key = to === undefined ? `${c.trip.lineId}\n${c.trip.direction}\n${c.trip.headsign}` : "";
    if (which === "last" || !picked.has(key)) picked.set(key, c);
  }
  return [...picked.values()]
    .sort((a, b) => cmp(a.trip.lineId, b.trip.lineId) || a.trip.direction - b.trip.direction || order(a, b))
    .map((c) => {
      const { realtime: _, ...r } = row(c, to);
      return r;
    });
}

export async function departureBoard(feeds: FeedStore, stopId: string, date: string, opts: BoardOptions) {
  const today = lisbonNow(opts.now).date;
  // "Now" is floored to the minute, so a train due this minute is still listed.
  const afterEpoch = opts.after ? lisbonToEpoch(date, opts.after) : date === today ? opts.now - (opts.now % 60_000) : lisbonToEpoch(date, DAY_START);

  const days = await serviceDays(feeds, date).catch(async (e: unknown) => {
    throw await withStillRunning(feeds, e, stopId, date, afterEpoch);
  });
  const t = days.current.timetable;
  const p = days.previous?.timetable;
  const stop = requireStop(stopId, t, p);
  const line = opts.line === undefined ? undefined : requireLine(opts.line, t, p);
  if (line && ![t, p].some((x) => x && lineAtStop(x, line.id, stop.id))) throw lineNotAtStop(line, stop);
  const destination = opts.to === undefined ? undefined : requireStop(opts.to, t, p);
  if (destination?.id === stop.id) throw badRequest("SAME_STOP", "Origin and destination are the same stop.");
  const to = destination?.id;

  const wanted = (c: { trip: DatedCall["trip"] }) => (!line || c.trip.lineId === line.id) && (opts.direction === undefined || c.trip.direction === opts.direction);
  /** A departure the question is about. */
  const asked = (c: DatedCall) => departsHere(c) && wanted(c) && (to === undefined || indexOfLater(c, to) >= 0);
  const serviceDate = (day: FeedForDate) => callsOnDay({ date: day.date, current: day, previous: null }, stop.id).filter(asked).map(timed).sort(order);

  const upcoming = callsOnDay(days, stop.id).filter(wanted).map(timed).sort(order).filter((c) => c.at >= afterEpoch);
  const departures = upcoming.filter(asked);
  const limit = opts.limit ?? DEFAULT_LIMIT;

  // "Last metro": of the date asked for, unless the question is in the small hours while last night's trips still run.
  const nightBefore = (opts.after !== undefined || date === today) && departures.some((c) => c.serviceDate !== date);
  const lastDay = nightBefore ? days.previous! : days.current;

  // No train ever makes this ride, whatever the day: say so instead of looking for the next one.
  const direct =
    to === undefined ||
    [t, p].some((x) => x?.callsAt(stop.id).some((c) => wanted(c) && indexOfLater(c, to) >= 0));
  const left =
    departures.length || !direct
      ? undefined
      : await nothingLeft(feeds, days.current, stop.id, date, { line: line?.id, direction: opts.direction, to, asked });

  const involved = [date, lastDay.date, ...departures.slice(0, limit).map((c) => c.serviceDate)];
  // A board from the small hours is also about the evening before, even when a notice left none of its trains.
  if (afterEpoch < lisbonToEpoch(date, DAY_START)) involved.push(addDays(date, -1));
  if (left?.nextDeparture) involved.push(left.nextDeparture.serviceDate);

  const name = (id: string) => stopRef(t.stop(id) ? t : p!, id);
  return {
    stop: { ...name(stop.id), zone: stop.zone },
    ...(to === undefined ? {} : { to: name(to) }),
    date,
    after: epochToLisbonIso(afterEpoch),
    ...TIMETABLE_ONLY,
    feed: feedRef(days.current.feed),
    ...(days.previous && days.previous.timetable !== t ? { previousFeed: feedRef(days.previous.feed) } : {}),
    ...noticeField(involved),
    earlyDeparturesMayBeMissing: days.previous === null,
    departures: departures.slice(0, limit).map((c) => row(c, to)),
    truncated: departures.length > limit,
    arrivalsOnly: upcoming.filter((c) => !departsHere(c)).length,
    firstDepartures: ends(serviceDate(days.current), "first", to),
    lastDepartures: ends(serviceDate(lastDay), "last", to),
    ...(left ? { nothingLeft: left } : {}),
    ...(direct
      ? {}
      : {
          noDirectTrain: `No train goes from ${name(stop.id).name} to ${name(to!).name} without a change${line || opts.direction !== undefined ? " with these filters" : ""}. Use the journey planner (plan_trip, GET /plan).`,
        }),
  };
}

async function nothingLeft(
  feeds: FeedStore,
  current: FeedForDate,
  stopId: string,
  date: string,
  f: { line?: string; direction?: 0 | 1; to?: string; asked: (c: DatedCall) => boolean },
): Promise<{ message: string; nextDeparture: ReturnType<typeof row> | null; noTimetableDate?: string }> {
  const t = current.timetable;
  const everDeparts = t.callsAt(stopId).some(
    ({ trip, index }) =>
      index < trip.stopIds.length - 1 &&
      (!f.line || trip.lineId === f.line) &&
      (f.direction === undefined || trip.direction === f.direction) &&
      (f.to === undefined || indexOfLater({ trip, index }, f.to) >= 0),
  );
  if (!everDeparts) return { message: "No trip leaves this stop with these filters: trips only end here.", nextDeparture: null };

  const lineIdle = f.line && !t.tripsOn(date).some((x) => x.lineId === f.line) ? ` ${notRunningReason(t, f.line, date).reason}` : "";
  const why = noticesFor([date]).map((n) => ` ${n.text}`).join("");
  const message = `No departures are left on ${dayName(date)} ${date} for this request.${lineIdle}${why}`;

  for (let i = 1, d = addDays(date, 1); i <= NEXT_SEARCH_DAYS; i++, d = addDays(d, 1)) {
    const day = await feedIfPublished(feeds, d);
    if (!day) {
      return {
        message: `${message} No timetable for ${d} is available, so the next departure is unknown. This does not mean there is no service.`,
        nextDeparture: null,
        noTimetableDate: d,
      };
    }
    const first = callsOnDay({ date: d, current: day, previous: null }, stopId).filter(f.asked).map(timed).sort(order)[0];
    if (first) return { message, nextDeparture: row(first, f.to) };
  }
  return { message: `${message} None in the following ${NEXT_SEARCH_DAYS} days either.`, nextDeparture: null };
}

/**
 * An uncovered date stays an error. But if the night before still has trips to come (1 January, 00:20), say where to
 * find them.
 */
async function withStillRunning(feeds: FeedStore, error: unknown, stopId: string, date: string, afterEpoch: number): Promise<unknown> {
  if (!isNotPublished(error)) return error;
  const e = error as AppError;
  const yesterday = addDays(date, -1);
  const day = await feedIfPublished(feeds, yesterday);
  const running = day && callsOnDay({ date: yesterday, current: day, previous: null }, stopId).some((c) => departsHere(c) && timed(c).at >= afterEpoch);
  if (!running) return e;
  return new AppError(e.status, e.code, `${e.message} Trips of ${yesterday} are still running: ask for date ${yesterday} with after=23:59.`, {
    ...e.details,
    stillRunningServiceDate: yesterday,
  });
}
