import { useState, type FormEvent } from "react";
import { ENTRY_NAME_MAX_LENGTH, ENTRY_TEXT_MAX_LENGTH } from "@coldbox/shared";
import { api, messageOf } from "./api";

export function NewEntryForm({ onCreated }: { onCreated: () => Promise<void> }) {
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.createEntry({ name, text });
      setName("");
      setText("");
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
      <label>
        <span>Name</span>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
          pattern=".*\S.*"
          title="The name cannot be blank."
          maxLength={ENTRY_NAME_MAX_LENGTH}
          autoComplete="off"
        />
      </label>
      <label>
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
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy}>
          Add entry
        </button>
      </div>
    </form>
  );
}
