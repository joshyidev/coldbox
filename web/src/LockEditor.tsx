import {
  instantToZonedDateTime,
  SCHEDULE_MAX_WINDOWS,
  WEEKDAY_NAMES,
  zonedDateTimeToInstant,
  type Lock,
  type LockType,
  type ScheduleWindow,
  type Weekday,
} from "@coldbox/shared";

/**
 * A lock being edited. The until date is kept as the text of a
 * datetime-local input, read in the server's time zone, so that it matches
 * the schedule windows and the times shown elsewhere.
 */
export type LockDraft =
  | { type: "none" }
  | { type: "schedule"; windows: ScheduleWindow[] }
  | { type: "until"; local: string };

const TYPE_LABELS: Record<LockType, string> = {
  none: "No lock",
  schedule: "Schedule",
  until: "Until a date",
};

/** Monday first, as most weeks are read. */
const WEEK_ORDER: Weekday[] = [1, 2, 3, 4, 5, 6, 0];

const newWindow = (): ScheduleWindow => ({ days: [1, 2, 3, 4, 5], start: "09:00", end: "17:00" });

export function draftFromLock(lock: Lock, timeZone: string): LockDraft {
  switch (lock.type) {
    case "none":
      return { type: "none" };
    case "schedule":
      return { type: "schedule", windows: lock.windows.map((w) => ({ ...w, days: [...w.days] })) };
    case "until":
      return { type: "until", local: instantToZonedDateTime(Date.parse(lock.until), timeZone) };
  }
}

/** The lock to send. Throws with a message for the person if a field is incomplete. */
export function lockFromDraft(draft: LockDraft, timeZone: string): Lock {
  switch (draft.type) {
    case "none":
      return { type: "none" };
    case "schedule":
      return { type: "schedule", windows: draft.windows };
    case "until": {
      const t = zonedDateTimeToInstant(draft.local, timeZone);
      if (Number.isNaN(t)) throw new Error("Choose the date and time the lock lasts until.");
      return { type: "until", until: new Date(t).toISOString() };
    }
  }
}

function emptyDraft(type: LockType, timeZone: string): LockDraft {
  switch (type) {
    case "none":
      return { type: "none" };
    case "schedule":
      return { type: "schedule", windows: [newWindow()] };
    case "until": {
      // Tomorrow, on the hour.
      const local = instantToZonedDateTime(Date.now() + 24 * 60 * 60_000, timeZone);
      return { type: "until", local: `${local.slice(0, 13)}:00` };
    }
  }
}

interface Props {
  draft: LockDraft;
  onChange: (draft: LockDraft) => void;
  /** The server's time zone, which schedule windows and dates are read in. */
  timeZone: string;
}

export function LockEditor({ draft, onChange, timeZone }: Props) {
  const setWindow = (index: number, window: ScheduleWindow) => {
    if (draft.type !== "schedule") return;
    onChange({ ...draft, windows: draft.windows.map((w, i) => (i === index ? window : w)) });
  };

  return (
    <div className="lock-editor">
      <label>
        <span>Lock</span>
        <select
          value={draft.type}
          onChange={(e) => onChange(emptyDraft(e.target.value as LockType, timeZone))}
        >
          {(Object.keys(TYPE_LABELS) as LockType[]).map((type) => (
            <option key={type} value={type}>
              {TYPE_LABELS[type]}
            </option>
          ))}
        </select>
      </label>

      {draft.type === "schedule" && (
        <>
          <p className="muted">
            Unlocked only inside these windows, in {timeZone}. A window that ends at or before its
            start runs past midnight.
          </p>
          {draft.windows.map((window, index) => (
            <fieldset key={index} className="window">
              <legend>Window {index + 1}</legend>
              <div className="days">
                {WEEK_ORDER.map((day) => (
                  <label key={day} className="day">
                    <input
                      type="checkbox"
                      checked={window.days.includes(day)}
                      onChange={(e) =>
                        setWindow(index, {
                          ...window,
                          days: e.target.checked
                            ? [...window.days, day].sort((a, b) => a - b)
                            : window.days.filter((d) => d !== day),
                        })
                      }
                    />
                    <span title={WEEKDAY_NAMES[day]}>{WEEKDAY_NAMES[day].slice(0, 3)}</span>
                  </label>
                ))}
              </div>
              <div className="times">
                <label>
                  <span>From</span>
                  <input
                    type="time"
                    required
                    value={window.start}
                    onChange={(e) => setWindow(index, { ...window, start: e.target.value })}
                  />
                </label>
                <label>
                  <span>To</span>
                  <input
                    type="time"
                    required
                    value={window.end}
                    onChange={(e) => setWindow(index, { ...window, end: e.target.value })}
                  />
                </label>
                {draft.windows.length > 1 && (
                  <button
                    type="button"
                    onClick={() =>
                      onChange({ ...draft, windows: draft.windows.filter((_, i) => i !== index) })
                    }
                  >
                    Remove
                  </button>
                )}
              </div>
            </fieldset>
          ))}
          {draft.windows.length < SCHEDULE_MAX_WINDOWS && (
            <div className="actions">
              <button
                type="button"
                onClick={() => onChange({ ...draft, windows: [...draft.windows, newWindow()] })}
              >
                Add window
              </button>
            </div>
          )}
        </>
      )}

      {draft.type === "until" && (
        <label>
          <span>Locked until ({timeZone})</span>
          <input
            type="datetime-local"
            required
            value={draft.local}
            onChange={(e) => onChange({ type: "until", local: e.target.value })}
          />
        </label>
      )}
    </div>
  );
}
