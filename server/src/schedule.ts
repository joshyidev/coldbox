// Schedule windows on the wall clock of a time zone.
//
// A schedule is compiled into intervals of a week that starts on Sunday at
// 00:00. Whether an instant is inside a window depends only on its wall-clock
// time, so the result follows daylight-saving changes: a window that falls in
// the hour skipped in spring does not open that day, and one in the hour
// repeated in autumn opens twice.

import { timeZoneOffset, type ScheduleWindow } from "@coldbox/shared";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const WEEK = 7 * DAY;
/** Wall-clock milliseconds count from 1970-01-01, which was a Thursday. */
const EPOCH_WEEKDAY = 4;

/** How far ahead to look for a window before concluding there is none. */
export const SEARCH_LIMIT_MS = 6 * 7 * DAY;

/** A schedule as sorted, merged, half-open intervals of milliseconds into the week. */
export interface WeeklySchedule {
  /** Within [0, WEEK]; one that runs past Saturday midnight is split in two. */
  intervals: (readonly [start: number, end: number])[];
  /** Positions in [0, WEEK) where being inside a window starts or stops. */
  boundaries: number[];
}

/** Minutes after midnight for an "HH:MM" time that has already been validated. */
export function clockMinutes(time: string): number {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
}

export function compileSchedule(windows: readonly ScheduleWindow[]): WeeklySchedule {
  const pieces: [number, number][] = [];
  for (const window of windows) {
    const start = clockMinutes(window.start) * MINUTE;
    const end = clockMinutes(window.end) * MINUTE;
    // Ending at or before the start means running past midnight; equal
    // times mean a full day.
    const length = end > start ? end - start : end - start + DAY;
    for (const day of window.days) {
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

  const boundaries = new Set<number>();
  for (const [from, to] of intervals) {
    boundaries.add(from);
    boundaries.add(to % WEEK);
  }
  // Saturday night running into Sunday morning is one stretch, not two.
  if (intervals[0]?.[0] === 0 && intervals.at(-1)?.[1] === WEEK) boundaries.delete(0);

  return { intervals, boundaries: [...boundaries].sort((a, b) => a - b) };
}

/** Whether every moment `inner` is open, `outer` is open too. */
export function isWithin(inner: WeeklySchedule, outer: WeeklySchedule): boolean {
  return inner.intervals.every(([from, to]) =>
    outer.intervals.some(([outerFrom, outerTo]) => outerFrom <= from && to <= outerTo),
  );
}

export interface ScheduleState {
  inside: boolean;
  /**
   * When `inside` next changes: the end of the current window, or the start
   * of the next one. Undefined if that is more than SEARCH_LIMIT_MS away, or
   * never (windows cover the whole week).
   */
  changesAt: number | undefined;
}

/** Whether instant `now` is inside a window, and when that next changes. */
export function scheduleAt(
  schedule: WeeklySchedule,
  now: number,
  timeZone: string,
): ScheduleState {
  const inside = isInsideAtWallTime(schedule, now + timeZoneOffset(now, timeZone));
  return { inside, changesAt: nextChange(schedule, now, timeZone, inside) };
}

function positionInWeek(wallTime: number): number {
  const shifted = wallTime + EPOCH_WEEKDAY * DAY;
  return ((shifted % WEEK) + WEEK) % WEEK;
}

function isInsideAtWallTime(schedule: WeeklySchedule, wallTime: number): boolean {
  const position = positionInWeek(wallTime);
  return schedule.intervals.some(([from, to]) => from <= position && position < to);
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
 * itself move an instant into or out of a window.
 */
function nextChange(
  schedule: WeeklySchedule,
  now: number,
  timeZone: string,
  inside: boolean,
): number | undefined {
  if (schedule.boundaries.length === 0) return undefined;
  const limit = now + SEARCH_LIMIT_MS;
  let t = now;
  let offset = timeZoneOffset(t, timeZone);
  for (;;) {
    const atBoundary = nextBoundary(schedule.boundaries, t + offset) - offset;
    const shift = nextOffsetChange(t, offset, Math.min(atBoundary, limit), timeZone);
    if (shift === undefined) return atBoundary <= limit ? atBoundary : undefined;
    offset = timeZoneOffset(shift, timeZone);
    if (isInsideAtWallTime(schedule, shift + offset) !== inside) return shift;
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
