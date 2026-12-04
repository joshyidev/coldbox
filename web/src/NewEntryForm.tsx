import { useState, type FormEvent } from "react";
import {
  ENTRY_NAME_MAX_LENGTH,
  ENTRY_TEXT_MAX_LENGTH,
  type Lock,
  type Schedule,
} from "@coldbox/shared";
import { api, messageOf } from "./api";
import { LockDialog } from "./LockDialog";
import { ScheduleDialog } from "./ScheduleDialog";
import { SettingButtons } from "./SettingButtons";

const NO_LOCK: Lock = { type: "none" };
const ALWAYS: Schedule = { type: "always" };

interface Props {
  onCreated: () => Promise<void>;
  /** Closes the form. Left out, the form cannot be closed. */
  onCancel?: () => void;
  /** The server's time zone, which time ranges and dates are read in. */
  timeZone: string;
}

export function NewEntryForm({ onCreated, onCancel, timeZone }: Props) {
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [lock, setLock] = useState(NO_LOCK);
  const [schedule, setSchedule] = useState(ALWAYS);
  /** The dialog that is open, if one is. */
  const [dialog, setDialog] = useState<"schedule" | "lock" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.createEntry({ name, text, lock, schedule });
      setName("");
      setText("");
      setLock(NO_LOCK);
      setSchedule(ALWAYS);
      await onCreated();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  // What the dialogs' titles call the entry, which may not have its name yet.
  const called = name.trim() ? `“${name.trim()}”` : "the new entry";

  return (
    // The dialogs hold forms of their own, so they sit beside this form, not in it.
    <>
      <form className="card new-entry" onSubmit={submit}>
        <h2>New entry</h2>
        <label className="field">
          <span>Name</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            pattern=".*\S.*"
            title="The name cannot be blank."
            maxLength={ENTRY_NAME_MAX_LENGTH}
            autoComplete="off"
            autoFocus
          />
        </label>
        <label className="field">
          <span>Text</span>
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            required
            maxLength={ENTRY_TEXT_MAX_LENGTH}
            rows={4}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <SettingButtons
          schedule={schedule}
          lock={lock}
          disabled={busy}
          onSchedule={() => setDialog("schedule")}
          onLock={() => setDialog("lock")}
        />
        <p className="hint">The entry starts off. Its switch turns it on.</p>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        <div className="actions">
          <span className="spacer" />
          {onCancel && (
            <button type="button" className="btn ghost" onClick={onCancel}>
              Cancel
            </button>
          )}
          <button type="submit" className="btn primary" disabled={busy}>
            Add entry
          </button>
        </div>
      </form>

      {dialog === "schedule" && (
        <ScheduleDialog
          title={`When is ${called} blocked?`}
          schedule={schedule}
          locked={false}
          timeZone={timeZone}
          onSave={setSchedule}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "lock" && (
        <LockDialog
          title={`Choose a lock for ${called}`}
          lock={lock}
          locked={false}
          timeZone={timeZone}
          onSave={setLock}
          onClose={() => setDialog(null)}
        />
      )}
    </>
  );
}
