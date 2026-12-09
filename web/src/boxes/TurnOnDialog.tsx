import { formatMinutes, type Lock, type Schedule } from "@coldbox/shared";
import { formatTime } from "../api";
import { useHour24 } from "../settings/hour24";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { rangeInWords } from "./week";

type SomeLock = Exclude<Lock, { type: "none" }>;

interface Props {
  name: string;
  lock: SomeLock;
  schedule: Schedule;
  /** The server's time zone, which time ranges and dates are read in. */
  timeZone: string;
  /** Turns the entry on. What it throws is shown, and the dialog stays open. */
  onConfirm: () => Promise<void>;
  onClose: () => void;
}

/** Asks before an entry with a lock is turned on, and says what the lock will hold it to. */
export function TurnOnDialog({ name, lock, schedule, timeZone, onConfirm, onClose }: Props) {
  const hour24 = useHour24();
  const action = `Lock ${lockInWords(lock, timeZone, hour24)}`;
  const hidden = hiddenText(schedule);
  return (
    <ConfirmDialog
      title={`${action}?`}
      confirmLabel={action}
      onConfirm={onConfirm}
      onClose={onClose}
    >
      <p>You're about to turn on “{name}” with its lock. While it is locked, you cannot:</p>
      <ul className="lock-terms">
        {hidden && <li>{hidden}</li>}
        <li>Turn it off</li>
        <li>Loosen its lock or schedule, or change the lock type</li>
      </ul>
      <p>{howItTurnsOff(lock, timeZone, hour24)}</p>
    </ConfirmDialog>
  );
}

/** The lock after "Lock", as in "Lock with 4 random words". */
function lockInWords(lock: SomeLock, timeZone: string, hour24: boolean): string {
  switch (lock.type) {
    case "timeRange":
      return "with a time range";
    case "until":
      return `until ${formatTime(lock.until, timeZone, { hour24 })}`;
    case "randomText":
      return `with ${lock.words} random ${lock.words === 1 ? "word" : "words"}`;
    case "delay":
      return `with a wait of ${formatMinutes(lock.minutes)}`;
  }
}

/** What the schedule keeps out of sight, if anything. */
function hiddenText(schedule: Schedule): string | null {
  if (schedule.type === "always") return "See its text";
  return schedule.blocks.length > 0 ? "See its text during its blocked hours" : null;
}

function howItTurnsOff(lock: SomeLock, timeZone: string, hour24: boolean): string {
  switch (lock.type) {
    case "timeRange":
      return lock.mode === "unlock"
        ? `It can only be turned off ${rangeInWords(lock, hour24)}.`
        : `It cannot be turned off ${rangeInWords(lock, hour24)}.`;
    case "until":
      return (
        `It turns off by itself on ${formatTime(lock.until, timeZone, { hour24 })}, ` +
        "and cannot be turned off before then."
      );
    case "randomText":
      return (
        `To turn it off, type ${lock.words} random ${lock.words === 1 ? "word" : "words"} ` +
        "exactly. Pasting is turned off."
      );
    case "delay":
      return (
        `Turning it off starts a wait of ${formatMinutes(lock.minutes)}, ` +
        "and it turns off when the wait ends."
      );
  }
}
