import { formatMinutes, type Lock, type Schedule } from "@coldbox/shared";
import { formatTime } from "../api";
import { useHour24 } from "../settings/hour24";
import { CalendarIcon, LockIcon } from "../ui/icons";
import { unavailableWhen } from "../ui/unavailable";
import { daysInWords, segmentsOf, timeSpan, WEEK_ORDER } from "./week";

interface Props {
  schedule: Schedule;
  lock: Lock;
  /** The server's time zone, which a lock's date is read in. */
  timeZone: string;
  disabled?: boolean;
  /** Opens the schedule dialog. */
  onSchedule: () => void;
  /** Opens the lock dialog. */
  onLock: () => void;
}

/** An entry's schedule and lock in a few words, each a button that opens its dialog. */
export function SettingButtons({
  schedule,
  lock,
  timeZone,
  disabled = false,
  onSchedule,
  onLock,
}: Props) {
  const hour24 = useHour24();

  return (
    <div className="settings">
      <button type="button" className="setting" onClick={onSchedule} {...unavailableWhen(disabled)}>
        <CalendarIcon />
        <span className="tag">Schedule</span>
        <b>{describeSchedule(schedule)}</b>
      </button>
      <button type="button" className="setting" onClick={onLock} {...unavailableWhen(disabled)}>
        <LockIcon />
        <span className="tag">Lock</span>
        <b>{describeLock(lock, timeZone, hour24)}</b>
      </button>
    </div>
  );
}

function describeSchedule(schedule: Schedule): string {
  if (schedule.type === "always") return "Blocked at all times";
  // The blocks as the week grid draws them: one for each stretch of a day.
  const blocks = segmentsOf(schedule.blocks).length;
  if (blocks === 0) return "Never blocked";
  return `Scheduled blocks (${blocks})`;
}

/** The lock by its setting: its hours, its date, its words or its wait. */
export function describeLock(lock: Lock, timeZone: string, hour24: boolean): string {
  switch (lock.type) {
    case "none":
      return "None";
    case "timeRange": {
      // Every day goes without saying, and so does a whole day's end.
      const days = WEEK_ORDER.every((day) => lock.days.includes(day))
        ? ""
        : `${daysInWords(lock.days)} `;
      const hours =
        lock.start !== lock.end
          ? timeSpan(lock.start, lock.end, hour24)
          : lock.start === "00:00"
            ? "all day"
            : `${timeSpan(lock.start, lock.end, hour24)} the next day`;
      return `${lock.mode === "unlock" ? "Unlocked" : "Locked"} ${days}${hours}`;
    }
    case "until":
      return `Until ${formatTime(lock.until, timeZone, { short: true, hour24 })}`;
    case "randomText":
      return `${lock.words} random ${lock.words === 1 ? "word" : "words"}`;
    case "delay":
      return `Delay of ${formatMinutes(lock.minutes)}`;
  }
}
