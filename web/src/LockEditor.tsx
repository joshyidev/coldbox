import { useId } from "react";
import {
  DELAY_MAX_MINUTES,
  instantToZonedDateTime,
  RANDOM_TEXT_MAX_WORDS,
  WEEKDAY_NAMES,
  zonedDateTimeToInstant,
  type Lock,
  type LockType,
  type TimeRangeLock,
} from "@coldbox/shared";
import { WEEK_ORDER, WeekStrip } from "./WeekStrip";

type DelayUnit = "minutes" | "hours" | "days";

const UNIT_MINUTES: Record<DelayUnit, number> = { minutes: 1, hours: 60, days: 24 * 60 };

/**
 * A lock being edited. The until date is kept as the text of a
 * datetime-local input, read in the server's time zone, so that it matches
 * the time ranges and the times shown elsewhere. Numbers are kept as the
 * text of their inputs. A time range is edited as it is stored.
 */
export type LockDraft =
  | { type: "none" }
  | TimeRangeLock
  | { type: "until"; local: string }
  | { type: "randomText"; words: string }
  | { type: "delay"; amount: string; unit: DelayUnit };

export const LOCK_TYPE_LABELS: Record<LockType, string> = {
  none: "No lock",
  timeRange: "Time range",
  until: "Until a date",
  randomText: "Random text",
  delay: "Delay",
};

/** What each lock does, in a line, for choosing between them. */
const TYPE_HINTS: Record<LockType, string> = {
  none: "Always available.",
  timeRange: "Turn off only in set hours.",
  until: "Sealed until then.",
  randomText: "Type random words to open.",
  delay: "Ask, then wait.",
};

export function draftFromLock(lock: Lock, timeZone: string): LockDraft {
  switch (lock.type) {
    case "none":
      return { type: "none" };
    case "timeRange":
      return lock;
    case "until":
      return { type: "until", local: instantToZonedDateTime(Date.parse(lock.until), timeZone) };
    case "randomText":
      return { type: "randomText", words: String(lock.words) };
    case "delay": {
      // The largest unit the wait is a whole number of.
      const unit = lock.minutes % UNIT_MINUTES.days === 0 ? "days" : lock.minutes % 60 === 0 ? "hours" : "minutes";
      return { type: "delay", amount: String(lock.minutes / UNIT_MINUTES[unit]), unit };
    }
  }
}

/** The lock to send. Throws with a message for the person if a field is incomplete. */
export function lockFromDraft(draft: LockDraft, timeZone: string): Lock {
  switch (draft.type) {
    case "none":
      return { type: "none" };
    case "timeRange":
      return draft;
    case "until": {
      const t = zonedDateTimeToInstant(draft.local, timeZone);
      if (Number.isNaN(t)) throw new Error("Choose the date and time the lock lasts until.");
      return { type: "until", until: new Date(t).toISOString() };
    }
    case "randomText": {
      const words = Number(draft.words);
      if (!Number.isInteger(words)) throw new Error("Enter a whole number of words.");
      return { type: "randomText", words };
    }
    case "delay": {
      const amount = Number(draft.amount);
      if (!Number.isInteger(amount)) throw new Error("Enter the wait as a whole number.");
      return { type: "delay", minutes: amount * UNIT_MINUTES[draft.unit] };
    }
  }
}

function emptyDraft(type: LockType, timeZone: string): LockDraft {
  switch (type) {
    case "none":
      return { type: "none" };
    case "timeRange":
      return { type: "timeRange", mode: "unlock", days: [1, 2, 3, 4, 5], start: "09:00", end: "17:00" };
    case "until": {
      // Tomorrow, on the hour.
      const local = instantToZonedDateTime(Date.now() + 24 * 60 * 60_000, timeZone);
      return { type: "until", local: `${local.slice(0, 13)}:00` };
    }
    case "randomText":
      return { type: "randomText", words: "10" };
    case "delay":
      return { type: "delay", amount: "1", unit: "hours" };
  }
}

interface Props {
  draft: LockDraft;
  onChange: (draft: LockDraft) => void;
  /** The server's time zone, which time ranges and dates are read in. */
  timeZone: string;
}

export function LockEditor({ draft, onChange, timeZone }: Props) {
  // Several editors can be on the page, and each needs its own radio group.
  const typeName = useId();

  return (
    <div className="lock-editor">
      <fieldset>
        <legend>Lock</legend>
        <div className="lock-types">
          {(Object.keys(LOCK_TYPE_LABELS) as LockType[]).map((type) => (
            <label key={type} className="lock-type">
              <input
                type="radio"
                name={typeName}
                value={type}
                checked={draft.type === type}
                onChange={() => onChange(emptyDraft(type, timeZone))}
              />
              <b>{LOCK_TYPE_LABELS[type]}</b>
              <small>{TYPE_HINTS[type]}</small>
            </label>
          ))}
        </div>
      </fieldset>

      {draft.type === "timeRange" && (
        <div className="lock-settings">
          <div className="times">
            <label className="field">
              <span>In this range</span>
              <select
                value={draft.mode}
                onChange={(e) => onChange({ ...draft, mode: e.target.value as TimeRangeLock["mode"] })}
              >
                <option value="unlock">Unlock</option>
                <option value="lock">Lock</option>
              </select>
            </label>
            <label className="field">
              <span>From</span>
              <input
                type="time"
                required
                value={draft.start}
                onChange={(e) => onChange({ ...draft, start: e.target.value })}
              />
            </label>
            <label className="field">
              <span>To</span>
              <input
                type="time"
                required
                value={draft.end}
                onChange={(e) => onChange({ ...draft, end: e.target.value })}
              />
            </label>
          </div>
          <div className="days">
            {WEEK_ORDER.map((day) => (
              <label key={day} className="day" title={WEEKDAY_NAMES[day]}>
                <input
                  type="checkbox"
                  checked={draft.days.includes(day)}
                  onChange={(e) =>
                    onChange({
                      ...draft,
                      days: e.target.checked
                        ? [...draft.days, day].sort((a, b) => a - b)
                        : draft.days.filter((d) => d !== day),
                    })
                  }
                />
                <span>{WEEKDAY_NAMES[day].slice(0, 3)}</span>
              </label>
            ))}
          </div>
          <WeekStrip
            ranges={[draft]}
            label={draft.mode === "unlock" ? "Unlocked" : "Locked"}
            timeZone={timeZone}
          />
          <p className="hint">
            {draft.mode === "unlock"
              ? `The entry can only be turned off inside this range, in ${timeZone}.`
              : `The entry cannot be turned off inside this range, in ${timeZone}.`}
            {draft.start !== "" &&
              draft.end !== "" &&
              draft.end <= draft.start &&
              (draft.end === draft.start
                ? " The range runs for a full 24 hours."
                : ` The range runs past midnight, to ${draft.end} the next day.`)}
          </p>
        </div>
      )}

      {draft.type === "until" && (
        <div className="lock-settings">
          <div className="times">
            <label className="field wide">
              <span>Locked until ({timeZone})</span>
              <input
                type="datetime-local"
                required
                value={draft.local}
                onChange={(e) => onChange({ type: "until", local: e.target.value })}
              />
            </label>
          </div>
          <p className="hint">The entry turns off by itself then. It cannot be turned off early.</p>
        </div>
      )}

      {draft.type === "randomText" && (
        <div className="lock-settings">
          <div className="times">
            <label className="field">
              <span>Number of words</span>
              <input
                type="number"
                required
                min={1}
                max={RANDOM_TEXT_MAX_WORDS}
                step={1}
                value={draft.words}
                onChange={(e) => onChange({ type: "randomText", words: e.target.value })}
              />
            </label>
          </div>
          <p className="hint">
            Turning the entry off means typing this many random words exactly, without pasting.
            Every attempt shows new words.
          </p>
        </div>
      )}

      {draft.type === "delay" && (
        <div className="lock-settings">
          <div className="times">
            <label className="field">
              <span>Wait</span>
              <input
                type="number"
                required
                min={1}
                max={Math.floor(DELAY_MAX_MINUTES / UNIT_MINUTES[draft.unit])}
                step={1}
                value={draft.amount}
                onChange={(e) => onChange({ ...draft, amount: e.target.value })}
              />
            </label>
            <label className="field">
              <span>Unit</span>
              <select
                value={draft.unit}
                onChange={(e) => onChange({ ...draft, unit: e.target.value as DelayUnit })}
              >
                {(Object.keys(UNIT_MINUTES) as DelayUnit[]).map((unit) => (
                  <option key={unit} value={unit}>
                    {unit}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <p className="hint">
            Asking to turn the entry off starts a wait of this length, and the entry turns off when
            it ends. Changing the computer's clock does not shorten the wait; restarting Coldbox
            cancels it.
          </p>
        </div>
      )}
    </div>
  );
}
