// A week as the page draws it: each day's stretches of time, in minutes after
// midnight. Only for drawing and editing; the server decides what the hours
// mean (server/src/schedule.ts).

import { WEEKDAY_NAMES, type TimeRange, type Weekday } from "@coldbox/shared";

/** Minutes in a day. */
export const DAY = 24 * 60;

/** Monday first, as most weeks are read. */
export const WEEK_ORDER: Weekday[] = [1, 2, 3, 4, 5, 6, 0];

/** A stretch of one day, in minutes after midnight: 0 ≤ start < end ≤ DAY. */
export interface Segment {
  day: Weekday;
  start: number;
  end: number;
}

/** Minutes after midnight for an "HH:MM" time, or NaN for anything else. */
export function minutesOf(time: string): number {
  const match = /^(\d{2}):(\d{2})$/.exec(time);
  return match ? Number(match[1]) * 60 + Number(match[2]) : NaN;
}

/** "HH:MM" for minutes after midnight. The end of the day is written 00:00. */
export function timeOf(minutes: number): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(minutes / 60) % 24)}:${pad(minutes % 60)}`;
}

/**
 * An "HH:MM" time as the page writes it: as it is on the 24-hour clock, and
 * in a few characters on the 12-hour one ("9 AM", "5:30 PM").
 */
export function clockTime(time: string, hour24: boolean): string {
  if (hour24) return time;
  const minutes = minutesOf(time);
  const hour = Math.floor(minutes / 60);
  const past = minutes % 60 === 0 ? "" : `:${String(minutes % 60).padStart(2, "0")}`;
  return `${hour % 12 || 12}${past} ${hour < 12 ? "AM" : "PM"}`;
}

/** From one "HH:MM" time to another: "09:00–17:00", or "9 AM – 5 PM". */
export function timeSpan(start: string, end: string, hour24: boolean): string {
  // Times with a space in them need room around the dash.
  return `${clockTime(start, hour24)}${hour24 ? "–" : " – "}${clockTime(end, hour24)}`;
}

export function sameSegment(a: Segment, b: Segment): boolean {
  return a.day === b.day && a.start === b.start && a.end === b.end;
}

/** The segments by day and start, with those that touch or overlap joined into one. */
export function joinSegments(segments: readonly Segment[]): Segment[] {
  const sorted = segments
    .filter((s) => s.end > s.start)
    .sort((a, b) => a.day - b.day || a.start - b.start);
  const joined: Segment[] = [];
  for (const segment of sorted) {
    const last = joined.at(-1);
    if (last && last.day === segment.day && segment.start <= last.end) {
      last.end = Math.max(last.end, segment.end);
    } else {
      joined.push({ ...segment });
    }
  }
  return joined;
}

/**
 * The time ranges as joined segments. A range that ends at or before its
 * start runs past midnight into the next day, and one with equal times lasts
 * 24 hours. A range with a time still being typed is left out.
 */
export function segmentsOf(ranges: readonly TimeRange[]): Segment[] {
  const pieces: Segment[] = [];
  for (const range of ranges) {
    const start = minutesOf(range.start);
    const end = minutesOf(range.end);
    if (Number.isNaN(start) || Number.isNaN(end)) continue;
    for (const day of range.days) {
      if (end > start) {
        pieces.push({ day, start, end });
      } else {
        pieces.push({ day, start, end: DAY });
        pieces.push({ day: ((day + 1) % 7) as Weekday, start: 0, end });
      }
    }
  }
  return joinSegments(pieces);
}

/** The segments as time ranges, with days that have the same times sharing one. */
export function rangesOf(segments: readonly Segment[]): TimeRange[] {
  const byTimes = new Map<string, TimeRange>();
  for (const { day, start, end } of joinSegments(segments)) {
    const times = `${start}-${end}`;
    const range = byTimes.get(times);
    if (range) range.days.push(day);
    else byTimes.set(times, { days: [day], start: timeOf(start), end: timeOf(end) });
  }
  return [...byTimes.values()];
}

/** Days in a few words: "Mon–Fri", "Sat, Sun", "every day". */
export function daysInWords(days: readonly Weekday[]): string {
  const chosen = WEEK_ORDER.map((day, at) => ({ day, at })).filter(({ day }) => days.includes(day));
  if (chosen.length === WEEK_ORDER.length) return "every day";
  // Days in a row, three or more of which are named by their ends.
  const runs: Weekday[][] = [];
  let last = -2;
  for (const { day, at } of chosen) {
    if (at === last + 1) runs.at(-1)?.push(day);
    else runs.push([day]);
    last = at;
  }
  const name = (day: Weekday | undefined) =>
    day === undefined ? "" : WEEKDAY_NAMES[day].slice(0, 3);
  return runs
    .map((run) =>
      run.length < 3 ? run.map(name).join(", ") : `${name(run[0])}–${name(run.at(-1))}`,
    )
    .join(", ");
}

/** A time range in words: "Mon–Fri 09:00–17:00", or "Mon–Fri 9 AM – 5 PM". */
export function rangeInWords({ days, start, end }: TimeRange, hour24: boolean): string {
  // One that ends where it starts runs a whole day.
  const hours =
    start !== end
      ? timeSpan(start, end, hour24)
      : start === "00:00"
        ? "all day"
        : `${timeSpan(start, end, hour24)} the next day`;
  return `${daysInWords(days)} ${hours}`;
}
