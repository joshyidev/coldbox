import { timeZoneOffset, WEEKDAY_NAMES, type TimeRange } from "@coldbox/shared";
import { useHour24 } from "../settings/hour24";
import { clockTime, DAY, segmentsOf, WEEK_ORDER } from "./week";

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
  const hour24 = useHour24();
  const segments = segmentsOf(ranges);
  const wall = now === undefined ? undefined : new Date(now + timeZoneOffset(now, timeZone));
  const today = wall?.getUTCDay();
  const minuteNow = wall ? wall.getUTCHours() * 60 + wall.getUTCMinutes() : 0;

  return (
    <div className="week" role="img" aria-label={describeRanges(ranges, label, hour24)}>
      {WEEK_ORDER.map((day) => (
        <div key={day} className={day === today ? "week-day is-today" : "week-day"}>
          <div className="week-track">
            {segments
              .filter((segment) => segment.day === day)
              .map(({ start, end }) => (
                <i
                  key={start}
                  style={{
                    left: `${(start / DAY) * 100}%`,
                    width: `${((end - start) / DAY) * 100}%`,
                  }}
                />
              ))}
            {day === today && <b style={{ left: `${(minuteNow / DAY) * 100}%` }} />}
          </div>
          {WEEKDAY_NAMES[day].slice(0, 1)}
        </div>
      ))}
    </div>
  );
}

/** The ranges in words, for those who cannot see the strip. */
function describeRanges(ranges: readonly TimeRange[], label: string, hour24: boolean): string {
  const parts = ranges
    .filter((range) => range.days.length > 0)
    .map((range) => {
      const days = WEEK_ORDER.filter((day) => range.days.includes(day))
        .map((day) => WEEKDAY_NAMES[day].slice(0, 3))
        .join(", ");
      return `${days} ${clockTime(range.start, hour24)} to ${clockTime(range.end, hour24)}`;
    });
  return `${label}: ${parts.length > 0 ? parts.join("; ") : "never"}`;
}
