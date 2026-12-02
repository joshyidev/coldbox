import { useState, type FormEvent } from "react";
import { ENTRY_NAME_MAX_LENGTH, ENTRY_TEXT_MAX_LENGTH } from "@coldbox/shared";
import { api, messageOf } from "./api";
import { LockEditor, lockFromDraft, type LockDraft } from "./LockEditor";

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
  const [lock, setLock] = useState<LockDraft>({ type: "none" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.createEntry({ name, text, lock: lockFromDraft(lock, timeZone) });
      setName("");
      setText("");
      setLock({ type: "none" });
      await onCreated();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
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
      <LockEditor draft={lock} onChange={setLock} timeZone={timeZone} />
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
  );
}
