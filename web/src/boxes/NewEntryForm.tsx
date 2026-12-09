import { useState } from "react";
import { ENTRY_NAME_MAX_LENGTH } from "@coldbox/shared";
import { api, messageOf } from "../api";
import { Modal } from "../ui/Modal";
import { EntryTextField } from "./EntryTextField";

interface Props {
  /** Called once the entry is added, so the list can reload. */
  onCreated: () => Promise<void>;
  /** Closes the dialog: once the entry is added, or without adding one. */
  onClose: () => void;
}

/**
 * The dialog to add an entry: its name and text. The entry starts with no
 * lock and blocked at all times, which its own buttons change afterwards.
 */
export function NewEntryForm({ onCreated, onClose }: Props) {
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const add = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.createEntry({ name, text });
      await onCreated();
    } catch (err) {
      setError(messageOf(err));
      setBusy(false);
      return;
    }
    onClose();
  };

  return (
    <Modal
      title="New entry"
      busy={busy}
      error={error}
      saveLabel="Add entry"
      closeLabel="Cancel"
      onSave={() => void add()}
      onClose={onClose}
    >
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
        />
      </label>
      <EntryTextField label="Text" value={text} onChange={setText} rows={4} />
    </Modal>
  );
}
