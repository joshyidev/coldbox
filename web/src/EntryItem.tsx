import { useEffect, useState, type FormEvent } from "react";
import {
  ENTRY_NAME_MAX_LENGTH,
  ENTRY_TEXT_MAX_LENGTH,
  formatMinutes,
  type EntrySummary,
  type LockType,
} from "@coldbox/shared";
import { api, formatTime, messageOf } from "./api";
import { ChallengeForm } from "./ChallengeForm";
import { draftFromLock, LockEditor, lockFromDraft, type LockDraft } from "./LockEditor";

/** What a locked entry's lock can be changed to, by lock type. */
const TIGHTENING: Record<LockType, string> = {
  none: "",
  schedule: "windows removed or shortened",
  until: "the date moved later",
  randomText: "more words",
  delay: "a longer wait",
};

type TextView =
  | { kind: "hidden" }
  | { kind: "shown"; text: string }
  | { kind: "editing"; draft: string };

interface Props {
  entry: EntrySummary;
  /** The server's time zone, which schedule windows and dates are read in. */
  timeZone: string;
  /** Called after a change, so the list can reload. */
  onChanged: () => Promise<void>;
}

export function EntryItem({ entry, timeZone, onChanged }: Props) {
  const [view, setView] = useState<TextView>({ kind: "hidden" });
  const [renameDraft, setRenameDraft] = useState<string | null>(null);
  const [lockDraft, setLockDraft] = useState<LockDraft | null>(null);
  /** A random text lock's challenge, while it is on screen. */
  const [challenge, setChallenge] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const { unlocked, on } = entry.status;
  const lockedTitle = unlocked ? undefined : "The entry is locked.";
  const waiting = entry.lock.type === "delay" && on && entry.status.changesAt !== undefined;

  // When the entry locks (a window closes, or the lock is turned on), the
  // text leaves the screen.
  useEffect(() => {
    if (!unlocked) setView({ kind: "hidden" });
  }, [unlocked]);

  // A lock turned off elsewhere (another tab) has no words left to type.
  useEffect(() => {
    if (!on) setChallenge(null);
  }, [on]);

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

  const saveLock = (event: FormEvent) => {
    event.preventDefault();
    if (lockDraft === null) return;
    const draft = lockDraft;
    void run(async () => {
      await api.setLock(entry.id, lockFromDraft(draft, timeZone));
      setLockDraft(null);
      setNotice("Lock saved");
      await onChanged();
    });
  };

  const switchLock = (change: (id: string) => Promise<EntrySummary>) =>
    run(async () => {
      await change(entry.id);
      await onChanged();
    });

  // A schedule lock turns off at once and a delay lock starts its wait; a
  // random text lock first shows the words to type.
  const turnOff = () =>
    entry.lock.type === "randomText"
      ? run(async () => setChallenge((await api.startChallenge(entry.id)).words))
      : switchLock((id) => api.turnLockOff(id));

  const submitAnswer = (answer: string) =>
    run(async () => {
      try {
        await api.turnLockOff(entry.id, answer);
      } catch (err) {
        // The attempt used up the words, so show new ones for the next.
        setChallenge(null);
        const next = await api.startChallenge(entry.id).catch(() => null);
        if (next) setChallenge(next.words);
        throw err;
      }
      setChallenge(null);
      setNotice("Lock turned off");
      await onChanged();
    });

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

      <p className={`lock-status ${unlocked ? "is-unlocked" : "is-locked"}`}>
        {describeLock(entry, timeZone)}
      </p>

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
            <button type="button" onClick={show} disabled={busy || !unlocked} title={lockedTitle}>
              Show
            </button>
          )}
          <button type="button" onClick={copy} disabled={busy || !unlocked} title={lockedTitle}>
            Copy
          </button>
          <button type="button" onClick={startEdit} disabled={busy || !unlocked} title={lockedTitle}>
            Edit
          </button>
          <button
            type="button"
            onClick={() => setRenameDraft(entry.name)}
            disabled={busy || renameDraft !== null}
          >
            Rename
          </button>
          <button
            type="button"
            className="danger"
            onClick={remove}
            disabled={busy || !unlocked}
            title={lockedTitle}
          >
            Delete
          </button>
          {notice && (
            <span role="status" className="muted">
              {notice}
            </span>
          )}
        </div>
      )}

      {challenge !== null ? (
        <ChallengeForm
          key={challenge.join(" ")}
          words={challenge}
          busy={busy}
          onSubmit={(answer) => void submitAnswer(answer)}
          onCancel={() => setChallenge(null)}
        />
      ) : lockDraft === null ? (
        <div className="actions lock-actions">
          {on && !waiting && (
            <button
              type="button"
              onClick={() => void turnOff()}
              disabled={busy || !entry.status.canTurnOff}
              title={
                entry.status.canTurnOff
                  ? undefined
                  : entry.lock.type === "until"
                    ? "This lock turns off by itself when its date passes."
                    : "The lock can only be turned off inside one of its windows."
              }
            >
              Turn lock off
            </button>
          )}
          {waiting && (
            <button type="button" onClick={() => switchLock(api.turnLockOn)} disabled={busy}>
              Cancel the wait
            </button>
          )}
          {entry.status.canTurnOn && (
            <button type="button" onClick={() => switchLock(api.turnLockOn)} disabled={busy}>
              Turn lock on
            </button>
          )}
          <button
            type="button"
            onClick={() => setLockDraft(draftFromLock(entry.lock, timeZone))}
            disabled={busy}
          >
            {entry.lock.type === "none" ? "Add a lock" : "Change lock"}
          </button>
        </div>
      ) : (
        <form className="card lock-form" onSubmit={saveLock}>
          <LockEditor draft={lockDraft} onChange={setLockDraft} timeZone={timeZone} />
          {!unlocked && (
            <p className="muted">
              While the entry is locked, the lock can only be tightened: {TIGHTENING[entry.lock.type]}.
              {waiting && " Saving cancels the running wait."}
            </p>
          )}
          <div className="actions">
            <button type="submit" disabled={busy}>
              Save lock
            </button>
            <button type="button" onClick={() => setLockDraft(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </li>
  );
}

/** One line on the lock: whether it is on, and what changes next. */
function describeLock({ lock, status }: EntrySummary, timeZone: string): string {
  const when = status.changesAt && formatTime(status.changesAt, timeZone);
  switch (lock.type) {
    case "none":
      return "No lock";
    case "schedule":
      if (!status.on) return "Schedule lock is off. Turn it back on to lock the entry.";
      if (status.unlocked) return when ? `Unlocked: this window closes ${when}` : "Unlocked";
      return when ? `Locked: the next window opens ${when}` : "Locked: no window opens soon";
    case "until":
      return status.on
        ? `Locked until ${when}`
        : `Unlocked: the lock ended ${formatTime(lock.until, timeZone)}`;
    case "randomText":
      if (!status.on) return "Random text lock is off. Turn it back on to lock the entry.";
      return `Locked: typing ${lock.words} random ${lock.words === 1 ? "word" : "words"} turns the lock off`;
    case "delay":
      if (!status.on) return "Delay lock is off. Turn it back on to lock the entry.";
      return when
        ? `Locked: the wait ends ${when}, then the lock turns off`
        : `Locked: turning the lock off takes a wait of ${formatMinutes(lock.minutes)}`;
  }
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
