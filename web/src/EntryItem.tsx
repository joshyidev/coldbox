import { useEffect, useState, type FormEvent } from "react";
import {
  ENTRY_NAME_MAX_LENGTH,
  ENTRY_TEXT_MAX_LENGTH,
  type EntrySummary,
} from "@coldbox/shared";
import { api, messageOf } from "./api";

type TextView =
  | { kind: "hidden" }
  | { kind: "shown"; text: string }
  | { kind: "editing"; draft: string };

interface Props {
  entry: EntrySummary;
  /** Called after a change, so the list can reload. */
  onChanged: () => Promise<void>;
}

export function EntryItem({ entry, onChanged }: Props) {
  const [view, setView] = useState<TextView>({ kind: "hidden" });
  const [renameDraft, setRenameDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 2000);
    return () => clearTimeout(timer);
  }, [notice]);

  // Starts `action` synchronously, so a clipboard write inside it still
  // counts as part of the click.
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  const reveal = async () => (await api.revealEntry(entry.id)).text;

  const show = () => run(async () => setView({ kind: "shown", text: await reveal() }));

  const copy = () =>
    run(async () => {
      await copyText(view.kind === "shown" ? view.text : reveal());
      setNotice("Copied");
    });

  const startEdit = () =>
    run(async () => {
      const text = view.kind === "shown" ? view.text : await reveal();
      setView({ kind: "editing", draft: text });
    });

  const saveEdit = (event: FormEvent) => {
    event.preventDefault();
    if (view.kind !== "editing") return;
    const text = view.draft;
    void run(async () => {
      await api.updateEntry(entry.id, { text });
      setView({ kind: "shown", text });
      setNotice("Saved");
      await onChanged();
    });
  };

  const saveRename = (event: FormEvent) => {
    event.preventDefault();
    if (renameDraft === null) return;
    const name = renameDraft;
    void run(async () => {
      await api.updateEntry(entry.id, { name });
      setRenameDraft(null);
      await onChanged();
    });
  };

  const remove = () => {
    if (!window.confirm(`Delete “${entry.name}”? Its text cannot be recovered.`)) return;
    void run(async () => {
      await api.deleteEntry(entry.id);
      await onChanged();
    });
  };

  return (
    <li className="card entry">
      {renameDraft === null ? (
        <div className="entry-header">
          <span className="entry-name">{entry.name}</span>
          <span className="muted">Updated {new Date(entry.updatedAt).toLocaleString()}</span>
        </div>
      ) : (
        <form className="rename" onSubmit={saveRename}>
          <input
            aria-label="New name"
            value={renameDraft}
            onChange={(e) => setRenameDraft(e.target.value)}
            required
            pattern=".*\S.*"
            title="The name cannot be blank."
            maxLength={ENTRY_NAME_MAX_LENGTH}
            autoComplete="off"
            autoFocus
          />
          <button type="submit" disabled={busy}>
            Save name
          </button>
          <button type="button" onClick={() => setRenameDraft(null)}>
            Cancel
          </button>
        </form>
      )}

      {view.kind === "shown" && <pre className="entry-text">{view.text}</pre>}

      {view.kind === "editing" ? (
        <form className="edit" onSubmit={saveEdit}>
          <textarea
            aria-label={`Text of ${entry.name}`}
            value={view.draft}
            onChange={(e) => setView({ kind: "editing", draft: e.target.value })}
            required
            maxLength={ENTRY_TEXT_MAX_LENGTH}
            rows={Math.min(12, Math.max(3, view.draft.split("\n").length + 1))}
            autoComplete="off"
            spellCheck={false}
            autoFocus
          />
          <div className="actions">
            <button type="submit" disabled={busy}>
              Save text
            </button>
            <button type="button" onClick={() => setView({ kind: "hidden" })}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <div className="actions">
          {view.kind === "shown" ? (
            <button type="button" onClick={() => setView({ kind: "hidden" })}>
              Hide
            </button>
          ) : (
            <button type="button" onClick={show} disabled={busy}>
              Show
            </button>
          )}
          <button type="button" onClick={copy} disabled={busy}>
            Copy
          </button>
          <button type="button" onClick={startEdit} disabled={busy}>
            Edit
          </button>
          <button
            type="button"
            onClick={() => setRenameDraft(entry.name)}
            disabled={busy || renameDraft !== null}
          >
            Rename
          </button>
          <button type="button" className="danger" onClick={remove} disabled={busy}>
            Delete
          </button>
          {notice && (
            <span role="status" className="muted">
              {notice}
            </span>
          )}
        </div>
      )}

      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </li>
  );
}

/**
 * Copies text to the clipboard. Text still being fetched is handed to the
 * clipboard as a promise, because some browsers (Safari) refuse a write that
 * starts after the click's handler has awaited something.
 */
async function copyText(text: string | Promise<string>): Promise<void> {
  if (typeof text === "string") return navigator.clipboard.writeText(text);
  if (typeof ClipboardItem === "undefined") return navigator.clipboard.writeText(await text);
  const blob = text.then((t) => new Blob([t], { type: "text/plain" }));
  const write = navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
  // Awaiting both reports a failed fetch as itself, not as a clipboard error.
  await Promise.all([text, write]);
}
