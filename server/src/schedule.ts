// Hours of the week on the wall clock of a time zone. A weekly schedule's
// blocks and a time range lock's range are both read this way.
//
// Time ranges are compiled into intervals of a week that starts on Sunday at
// 00:00. Whether an instant is inside a range depends only on its wall-clock
// time, so the result follows daylight-saving changes: a range that falls in
// the hour skipped in spring does not happen that day, and one in the hour
// repeated in autumn happens twice.

import { timeZoneOffset, type TimeRange, type Weekday } from "@coldbox/shared";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const WEEK = 7 * DAY;
/** Wall-clock milliseconds count from 1970-01-01, which was a Thursday. */
const EPOCH_WEEKDAY = 4;

/** How far ahead to look for a change before concluding there is none. */
export const SEARCH_LIMIT_MS = 6 * 7 * DAY;

/** Hours of the week as sorted, merged, half-open intervals of milliseconds into it. */
export interface WeekHours {
  /** Within [0, WEEK]; one that runs past Saturday midnight is split in two. */
  intervals: (readonly [start: number, end: number])[];
  /** Positions in [0, WEEK) where being inside the hours starts or stops. */
  boundaries: number[];
}

/** Every hour of the week. */
export const ALL_WEEK: WeekHours = weekHours([[0, WEEK]]);

/** Minutes after midnight for an "HH:MM" time that has already been validated. */
export function clockMinutes(time: string): number {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
}

export function compileRanges(ranges: readonly TimeRange[]): WeekHours {
  const pieces: [number, number][] = [];
  for (const range of ranges) {
    const start = clockMinutes(range.start) * MINUTE;
    const end = clockMinutes(range.end) * MINUTE;
    // Ending at or before the start means running past midnight; equal
    // times mean a full day.
    const length = end > start ? end - start : end - start + DAY;
    for (const day of range.days) {
      const from = day * DAY + start;
      const to = from + length;
      if (to <= WEEK) pieces.push([from, to]);
      else pieces.push([from, WEEK], [0, to - WEEK]);
    }
  }
  pieces.sort((a, b) => a[0] - b[0]);

  const intervals: [number, number][] = [];
  for (const [from, to] of pieces) {
    const last = intervals.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else intervals.push([from, to]);
  }
  return weekHours(intervals);
}

/** `intervals`, already sorted and merged, with the boundaries between them. */
function weekHours(intervals: (readonly [number, number])[]): WeekHours {
  const boundaries = new Set<number>();
  for (const [from, to] of intervals) {
    boundaries.add(from);
    boundaries.add(to % WEEK);
  }
  // Saturday night running into Sunday morning is one stretch, not two.
  if (intervals[0]?.[0] === 0 && intervals.at(-1)?.[1] === WEEK) boundaries.delete(0);

  return { intervals, boundaries: [...boundaries].sort((a, b) => a - b) };
}

/** Every hour of the week that is not in `hours`. */
export function complement(hours: WeekHours): WeekHours {
  const gaps: [number, number][] = [];
  let from = 0;
  for (const [start, end] of hours.intervals) {
    if (start > from) gaps.push([from, start]);
    from = end;
  }
  if (from < WEEK) gaps.push([from, WEEK]);
  return weekHours(gaps);
}

/** Whether `outer` holds every moment that `inner` does. */
export function isWithin(inner: WeekHours, outer: WeekHours): boolean {
  return inner.intervals.every(([from, to]) =>
    outer.intervals.some(([outerFrom, outerTo]) => outerFrom <= from && to <= outerTo),
  );
}

/**
 * `hours` as time ranges, each within one day. Days with the same times
 * share a range. The hours must fall on whole minutes, as compiled ranges do.
 */
export function toRanges(hours: WeekHours): TimeRange[] {
  const daysByTimes = new Map<string, Weekday[]>();
  for (const [from, to] of hours.intervals) {
    for (let day = Math.floor(from / DAY); day * DAY < to; day++) {
      const start = Math.max(from, day * DAY) - day * DAY;
      // Up to midnight is written as ending at 00:00, which is at or before
      // any start, so it reads back as the end of the same day.
      const end = (Math.min(to, (day + 1) * DAY) - day * DAY) % DAY;
      const times = `${clockTime(start)}-${clockTime(end)}`;
      const days = daysByTimes.get(times);
      if (days) days.push(day as Weekday);
      else daysByTimes.set(times, [day as Weekday]);
    }
  }
  return [...daysByTimes].map(([times, days]) => ({
    days,
    start: times.slice(0, 5),
    end: times.slice(6),
  }));
}

/** "HH:MM" for a whole number of minutes after midnight, given in milliseconds. */
function clockTime(ms: number): string {
  const minutes = ms / MINUTE;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

export interface HoursState {
  inside: boolean;
  /**
   * When `inside` next changes: the end of the current stretch, or the start
   * of the next one. Undefined if that is more than SEARCH_LIMIT_MS away, or
   * never (the hours cover the whole week, or none of it).
   */
  changesAt: number | undefined;
}

/** Whether instant `now` is inside `hours`, and when that next changes. */
export function hoursAt(hours: WeekHours, now: number, timeZone: string): HoursState {
  const inside = isInsideAtWallTime(hours, now + timeZoneOffset(now, timeZone));
  return { inside, changesAt: nextChange(hours, now, timeZone, inside) };
}

function positionInWeek(wallTime: number): number {
  const shifted = wallTime + EPOCH_WEEKDAY * DAY;
  return ((shifted % WEEK) + WEEK) % WEEK;
}

function isInsideAtWallTime(hours: WeekHours, wallTime: number): boolean {
  const position = positionInWeek(wallTime);
  return hours.intervals.some(([from, to]) => from <= position && position < to);
}

/** The first wall time strictly after `wallTime` that is a boundary. */
function nextBoundary(boundaries: readonly number[], wallTime: number): number {
  const position = positionInWeek(wallTime);
  const weekStart = wallTime - position;
  const later = boundaries.find((b) => b > position);
  return later !== undefined ? weekStart + later : weekStart + WEEK + boundaries[0]!;
}

/**
 * Walks forward from `now` one stretch of constant UTC offset at a time.
 * Within a stretch the wall clock runs evenly, so `inside` changes exactly at
 * the next boundary. At an offset change the wall clock jumps, which can
 * itself move an instant into or out of the hours.
 */
function nextChange(
  hours: WeekHours,
  now: number,
  timeZone: string,
  inside: boolean,
): number | undefined {
  if (hours.boundaries.length === 0) return undefined;
  const limit = now + SEARCH_LIMIT_MS;
  let t = now;
  let offset = timeZoneOffset(t, timeZone);
  for (;;) {
    const atBoundary = nextBoundary(hours.boundaries, t + offset) - offset;
    const shift = nextOffsetChange(t, offset, Math.min(atBoundary, limit), timeZone);
    if (shift === undefined) return atBoundary <= limit ? atBoundary : undefined;
    offset = timeZoneOffset(shift, timeZone);
    if (isInsideAtWallTime(hours, shift + offset) !== inside) return shift;
    t = shift;
  }
}

/**
 * The first instant in (from, to] whose UTC offset is not `offset`, or
 * undefined if there is none. Probes a day at a time, since offsets change at
 * most a few times a year, then narrows down to the millisecond.
 */
function nextOffsetChange(
  from: number,
  offset: number,
  to: number,
  timeZone: string,
): number | undefined {
  for (let low = from; low < to; ) {
    const high = Math.min(low + DAY, to);
    if (timeZoneOffset(high, timeZone) !== offset) {
      let same = low;
      let changed = high;
      while (changed - same > 1) {
        const mid = Math.floor((same + changed) / 2);
        if (timeZoneOffset(mid, timeZone) === offset) same = mid;
        else changed = mid;
      }
      return changed;
    }
    low = high;
  }
  return undefined;
}
