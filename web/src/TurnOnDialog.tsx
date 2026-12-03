import { useState } from "react";
import { formatMinutes, type Lock, type Schedule } from "@coldbox/shared";
import { formatTime, messageOf } from "./api";
import { Modal } from "./Modal";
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const action = `Lock ${lockInWords(lock, timeZone)}`;
  const hidden = hiddenText(schedule);

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
    } catch (err) {
      setError(messageOf(err));
      setBusy(false);
      return;
    }
    onClose();
  };

  return (
    <Modal
      title={`${action}?`}
      busy={busy}
      error={error}
      saveLabel={action}
      closeLabel="Cancel"
      onSave={() => void confirm()}
      onClose={onClose}
    >
      <p>You're about to turn on “{name}” with its lock. While it is locked, you cannot:</p>
      <ul className="lock-terms">
        {hidden && <li>{hidden}</li>}
        <li>Turn it off</li>
        <li>Loosen its lock or schedule, or change the lock type</li>
        <li>Delete it</li>
      </ul>
      <p>{howItTurnsOff(lock, timeZone)}</p>
    </Modal>
  );
}

/** The lock after "Lock", as in "Lock with 4 random words". */
function lockInWords(lock: SomeLock, timeZone: string): string {
  switch (lock.type) {
    case "timeRange":
      return "with a time range";
    case "until":
      return `until ${formatTime(lock.until, timeZone)}`;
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

function howItTurnsOff(lock: SomeLock, timeZone: string): string {
  switch (lock.type) {
    case "timeRange":
      return lock.mode === "unlock"
        ? `It can only be turned off ${rangeInWords(lock)}.`
        : `It cannot be turned off ${rangeInWords(lock)}.`;
    case "until":
      return (
        `It turns off by itself on ${formatTime(lock.until, timeZone)}, ` +
        "and cannot be turned off before then."
      );
    case "randomText":
      return (
        `To turn it off, you type ${lock.words} random ${lock.words === 1 ? "word" : "words"} ` +
        "exactly. Pasting is turned off."
      );
    case "delay":
      return (
        `Turning it off starts a wait of ${formatMinutes(lock.minutes)}, ` +
        "and it turns off when the wait ends."
      );
  }
}
