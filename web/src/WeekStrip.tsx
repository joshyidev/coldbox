import { timeZoneOffset, WEEKDAY_NAMES, type TimeRange, type Weekday } from "@coldbox/shared";

const DAY = 24 * 60;
const WEEK = 7 * DAY;

/** Monday first, as most weeks are read. */
export const WEEK_ORDER: Weekday[] = [1, 2, 3, 4, 5, 6, 0];

interface Props {
  ranges: readonly TimeRange[];
  /** What the entry is inside the ranges: "Blocked", "Locked" or "Unlocked". */
  label: string;
  /** The server's time zone, which the ranges are read in. */
  timeZone: string;
  /** Marks this instant on its day, when given. */
  now?: number;
}

/**
 * Time ranges drawn as a week: one track per day, midnight to midnight, with
 * a segment for each stretch inside a range. It only draws the ranges; the
 * server decides what they mean.
 */
export function WeekStrip({ ranges, label, timeZone, now }: Props) {
  const pieces = weekPieces(ranges);
  const wall = now === undefined ? undefined : new Date(now + timeZoneOffset(now, timeZone));
  const today = wall?.getUTCDay();
  const minuteNow = wall ? wall.getUTCHours() * 60 + wall.getUTCMinutes() : 0;

  return (
    <div className="week" role="img" aria-label={describeRanges(ranges, label)}>
      {WEEK_ORDER.map((day) => {
        const from = day * DAY;
        return (
          <div key={day} className={day === today ? "week-day is-today" : "week-day"}>
            <div className="week-track">
              {pieces.map(([start, end], index) => {
                const left = Math.max(start, from);
                const right = Math.min(end, from + DAY);
                if (right <= left) return null;
                return (
                  <i
                    key={index}
                    style={{
                      left: `${((left - from) / DAY) * 100}%`,
                      width: `${((right - left) / DAY) * 100}%`,
                    }}
                  />
                );
              })}
              {day === today && <b style={{ left: `${(minuteNow / DAY) * 100}%` }} />}
            </div>
            {WEEKDAY_NAMES[day].slice(0, 1)}
          </div>
        );
      })}
    </div>
  );
}

/**
 * The ranges as stretches of minutes into a week that starts on Sunday. A
 * range that ends at or before its start runs past midnight, and one that
 * runs past Saturday midnight comes back in on Sunday.
 */
function weekPieces(ranges: readonly TimeRange[]): [number, number][] {
  const pieces: [number, number][] = [];
  for (const range of ranges) {
    const start = minutesOf(range.start);
    const end = minutesOf(range.end);
    // A time field that is being edited can be empty.
    if (Number.isNaN(start) || Number.isNaN(end)) continue;
    const length = end > start ? end - start : end - start + DAY;
    for (const day of range.days) {
      const from = day * DAY + start;
      const to = from + length;
      if (to <= WEEK) pieces.push([from, to]);
      else pieces.push([from, WEEK], [0, to - WEEK]);
    }
  }
  return pieces;
}

function minutesOf(time: string): number {
  const match = /^(\d{2}):(\d{2})$/.exec(time);
  return match ? Number(match[1]) * 60 + Number(match[2]) : NaN;
}

/** The ranges in words, for those who cannot see the strip. */
function describeRanges(ranges: readonly TimeRange[], label: string): string {
  const parts = ranges
    .filter((range) => range.days.length > 0)
    .map((range) => {
      const days = WEEK_ORDER.filter((day) => range.days.includes(day))
        .map((day) => WEEKDAY_NAMES[day].slice(0, 3))
        .join(", ");
      return `${days} ${range.start} to ${range.end}`;
    });
  return `${label}: ${parts.length > 0 ? parts.join("; ") : "never"}`;
}
