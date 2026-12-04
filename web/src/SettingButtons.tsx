import type { Lock, Schedule } from "@coldbox/shared";
import { CalendarIcon, LockIcon } from "./icons";
import { LOCK_TYPE_LABELS } from "./LockEditor";
import { unavailableWhen } from "./unavailable";
import { segmentsOf } from "./week";

interface Props {
  schedule: Schedule;
  lock: Lock;
  disabled?: boolean;
  /** Opens the schedule dialog. */
  onSchedule: () => void;
  /** Opens the lock dialog. */
  onLock: () => void;
}

/** An entry's schedule and lock in a few words, each a button that opens its dialog. */
export function SettingButtons({ schedule, lock, disabled = false, onSchedule, onLock }: Props) {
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
        <b>{lock.type === "none" ? "None" : LOCK_TYPE_LABELS[lock.type]}</b>
      </button>
    </div>
  );
}

function describeSchedule(schedule: Schedule): string {
  if (schedule.type === "always") return "Blocked at all times";
  const minutes = segmentsOf(schedule.blocks).reduce((sum, s) => sum + s.end - s.start, 0);
  if (minutes === 0) return "Never blocked";
  return "Blocked on a schedule";
}
