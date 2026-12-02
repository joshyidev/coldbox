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
import { Countdown, formatAgo, formatWhen, useNow, WaitBar } from "./clock";
import { CheckIcon, LockIcon, PlusIcon, UnlockIcon } from "./icons";
import {
  draftFromLock,
  LOCK_TYPE_LABELS,
  LockEditor,
  lockFromDraft,
  type LockDraft,
} from "./LockEditor";
import { Menu } from "./Menu";
import { WeekStrip } from "./WeekStrip";

/** What a locked entry's lock can be changed to, by lock type. */
const TIGHTENING: Record<LockType, string> = {
  none: "",
  timeRange: "locked hours added",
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
  /** The server's time zone, which time ranges and dates are read in. */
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
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const { on, blocked, locked } = entry.status;
  const waiting = entry.lock.type === "delay" && on && entry.status.lockChangesAt !== undefined;
  // Often enough for "3 minutes ago" and the mark for now on a week strip.
  const now = useNow(30_000);

  // When the entry is blocked (a block starts, or the entry is turned on),
  // the text leaves the screen.
  useEffect(() => {
    if (blocked) setView({ kind: "hidden" });
  }, [blocked]);

  // When it locks, so does a delete that was not confirmed.
  useEffect(() => {
    if (locked) setConfirmingDelete(false);
  }, [locked]);

  // An entry turned off elsewhere (another tab) has no words left to type.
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
    setConfirmingDelete(false);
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

  const switchOnOff = (change: (id: string) => Promise<EntrySummary>) =>
    run(async () => {
      await change(entry.id);
      await onChanged();
    });

  // With no lock or a time range lock the entry turns off at once, and a
  // delay lock starts its wait; a random text lock first shows the words to
  // type.
  const turnOff = () =>
    entry.lock.type === "randomText"
      ? run(async () => setChallenge((await api.startChallenge(entry.id)).words))
      : switchOnOff((id) => api.turnOff(id));

  const submitAnswer = (answer: string) =>
    run(async () => {
      try {
        await api.turnOff(entry.id, answer);
      } catch (err) {
        // The attempt used up the words, so show new ones for the next.
        setChallenge(null);
        const next = await api.startChallenge(entry.id).catch(() => null);
        if (next) setChallenge(next.words);
        throw err;
      }
      setChallenge(null);
      setNotice("Turned off");
      await onChanged();
    });

  const lockType = entry.lock.type;
  const weekly = entry.schedule.type === "weekly";
  // Blue while blocked, amber while an entry that is on lets its text out.
  const state = blocked ? "blocked" : on ? "open" : "off";
  const pill = blocked
    ? "Blocked"
    : on
      ? "Open"
      : lockType === "until" && !entry.status.canTurnOn
        ? "Lock ended"
        : lockType === "none" && !weekly
          ? "No lock"
          : "Off";
  const canTurnOffNow = on && !waiting && entry.status.canTurnOff;
  const hasLockAction = canTurnOffNow || waiting || entry.status.canTurnOn;
  // An entry with no lock and nothing scheduled has nothing to show while it is off.
  const hasLockZone = on || weekly || lockType !== "none";

  const lockForm = lockDraft === null ? null : (
    <form className="lock-form" onSubmit={saveLock}>
      <LockEditor draft={lockDraft} onChange={setLockDraft} timeZone={timeZone} />
      {locked && (
        <p className="hint">
          While the entry is locked, the lock can only be tightened: {TIGHTENING[lockType]}.
          {waiting && " Saving cancels the running wait."}
        </p>
      )}
      <div className="actions">
        <span className="spacer" />
        <button type="button" className="btn ghost" onClick={() => setLockDraft(null)}>
          Cancel
        </button>
        <button type="submit" className="btn primary" disabled={busy}>
          Save lock
        </button>
      </div>
    </form>
  );

  return (
    <li className="card entry" data-state={state}>
      <div className="entry-head">
        {renameDraft === null ? (
          <div className="entry-title">
            <h3 className="entry-name">{entry.name}</h3>
            <p className="meta">
              {lockType !== "none" && (
                <>
                  <span className="tag">{LOCK_TYPE_LABELS[lockType]}</span>
                  {" · "}
                </>
              )}
              <time dateTime={entry.updatedAt} title={new Date(entry.updatedAt).toLocaleString()}>
                Updated {formatAgo(entry.updatedAt, now)}
              </time>
            </p>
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
            <button type="submit" className="btn primary" disabled={busy}>
              Save name
            </button>
            <button type="button" className="btn ghost" onClick={() => setRenameDraft(null)}>
              Cancel
            </button>
          </form>
        )}
        {notice && (
          <span role="status" className="notice">
            <CheckIcon />
            {notice}
          </span>
        )}
        <span className="pill">
          {blocked ? <LockIcon /> : <UnlockIcon />}
          {pill}
        </span>
        <Menu label={`More actions for ${entry.name}`}>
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
            onClick={() => setConfirmingDelete(true)}
            disabled={busy || locked}
            title={locked ? "The entry is locked." : undefined}
          >
            {locked ? "Delete (locked)" : "Delete"}
          </button>
        </Menu>
      </div>

      {challenge !== null ? (
        <ChallengeForm
          key={challenge.join(" ")}
          words={challenge}
          busy={busy}
          onSubmit={(answer) => void submitAnswer(answer)}
          onCancel={() => setChallenge(null)}
        />
      ) : (
        hasLockZone && (
          <div className="lock-zone">
            <ScheduleReadout entry={entry} timeZone={timeZone} now={now} />
            <LockReadout entry={entry} timeZone={timeZone} now={now} />
            {lockDraft === null && (
              <div className="actions">
                {canTurnOffNow && (
                  <button type="button" className="btn" onClick={() => void turnOff()} disabled={busy}>
                    Turn off
                  </button>
                )}
                {waiting && (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => switchOnOff(api.turnOn)}
                    disabled={busy}
                  >
                    Cancel the wait
                  </button>
                )}
                {entry.status.canTurnOn && (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => switchOnOff(api.turnOn)}
                    disabled={busy}
                  >
                    Turn on
                  </button>
                )}
                {lockType !== "none" && (
                  <button
                    type="button"
                    className={hasLockAction ? "btn ghost" : "btn"}
                    onClick={() => setLockDraft(draftFromLock(entry.lock, timeZone))}
                    disabled={busy}
                  >
                    Change lock
                  </button>
                )}
                {lockType === "timeRange" && locked && (
                  <span className="hint">The entry can only be turned off in its unlocked hours.</span>
                )}
              </div>
            )}
          </div>
        )
      )}

      {/* The form to change a lock sits by the lock; a first lock is added below the text. */}
      {lockType !== "none" && lockForm}

      {!blocked &&
        (view.kind === "editing" ? (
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
              <span className="spacer" />
              <button type="button" className="btn ghost" onClick={() => setView({ kind: "hidden" })}>
                Cancel
              </button>
              <button type="submit" className="btn primary" disabled={busy}>
                Save text
              </button>
            </div>
          </form>
        ) : (
          <div className="secret">
            {view.kind === "shown" ? (
              <pre className="entry-text">{view.text}</pre>
            ) : (
              // A fixed run of dots, so it says nothing about the text.
              <pre className="entry-text is-hidden" aria-hidden="true">
                ••••••••••••
              </pre>
            )}
            {view.kind === "shown" ? (
              <button type="button" className="btn" onClick={() => setView({ kind: "hidden" })}>
                Hide
              </button>
            ) : (
              <button type="button" className="btn" onClick={show} disabled={busy}>
                Show
              </button>
            )}
            <button type="button" className="btn" onClick={copy} disabled={busy}>
              Copy
            </button>
            <button type="button" className="btn ghost" onClick={startEdit} disabled={busy}>
              Edit
            </button>
          </div>
        ))}

      {lockType === "none" &&
        (lockForm ?? (
          <div className="actions">
            <button
              type="button"
              className="btn ghost"
              onClick={() => setLockDraft(draftFromLock(entry.lock, timeZone))}
              disabled={busy}
            >
              <PlusIcon />
              Add a lock
            </button>
          </div>
        ))}

      {confirmingDelete && (
        <div className="confirm" role="group" aria-label={`Delete ${entry.name}`}>
          <p>Delete “{entry.name}”? Its text cannot be recovered.</p>
          <div className="actions">
            <span className="spacer" />
            <button
              type="button"
              className="btn ghost"
              onClick={() => setConfirmingDelete(false)}
              autoFocus
            >
              Cancel
            </button>
            <button type="button" className="btn danger" onClick={remove} disabled={busy}>
              Delete entry
            </button>
          </div>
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

interface ReadoutProps {
  entry: EntrySummary;
  timeZone: string;
  now: number;
}

/** A countdown to `at`, the time a state next changes by itself. */
function countdownTo(at: string | undefined, label: string, timeZone: string, now: number) {
  return (
    at !== undefined && (
      <div className="readout">
        <span className="label">{label}</span>
        <Countdown to={Date.parse(at)} />
        <span className="at">{formatWhen(at, timeZone, now)}</span>
      </div>
    )
  );
}

const statement = (text: string) => <p className="statement">{text}</p>;

/** What an entry that is off, with settings still in place, says about itself. */
const OFF = "The entry is off. Turn it back on to block and lock it.";

/** A weekly schedule at a glance: its blocks, and when the text is next blocked or let out. */
function ScheduleReadout({ entry: { schedule, status }, timeZone, now }: ReadoutProps) {
  if (schedule.type !== "weekly") return null;
  return (
    <>
      {status.on &&
        (countdownTo(
          status.blockChangesAt,
          status.blocked ? "This block ends in" : "The next block starts in",
          timeZone,
          now,
        ) ||
          statement(status.blocked ? "Blocked" : "No block starts soon"))}
      <WeekStrip ranges={schedule.blocks} label="Blocked" timeZone={timeZone} now={now} />
    </>
  );
}

/** The lock at a glance: what it is waiting for, and how long that takes. */
function LockReadout({ entry: { lock, status }, timeZone, now }: ReadoutProps) {
  const at = status.lockChangesAt;
  const countdown = (label: string) => countdownTo(at, label, timeZone, now);

  switch (lock.type) {
    case "none":
      return status.on ? statement("No lock: the entry can be turned off at any time.") : null;
    case "timeRange":
      return (
        <>
          {!status.on
            ? statement(OFF)
            : countdown(status.locked ? "Unlocks in" : "Locks again in") ||
              statement(status.locked ? "Locked: no unlocked hours soon" : "Unlocked")}
          <WeekStrip
            ranges={[lock]}
            label={lock.mode === "unlock" ? "Unlocked" : "Locked"}
            timeZone={timeZone}
            now={now}
          />
        </>
      );
    case "until":
      if (status.on) {
        return (
          <>
            {countdown("Turns off in")}
            <p className="hint">The entry turns off by itself then. It cannot be turned off early.</p>
          </>
        );
      }
      return statement(
        status.canTurnOn ? OFF : `The lock ended ${formatTime(lock.until, timeZone)}.`,
      );
    case "randomText":
      return statement(
        status.on
          ? `Typing ${lock.words} random ${lock.words === 1 ? "word" : "words"} turns the entry off.`
          : OFF,
      );
    case "delay":
      if (!status.on) return statement(OFF);
      return at !== undefined ? (
        <>
          {countdown("The wait ends in")}
          <WaitBar endsAt={Date.parse(at)} minutes={lock.minutes} />
          <p className="hint">When the wait ends, the entry turns off.</p>
        </>
      ) : (
        statement(`Turning the entry off takes a wait of ${formatMinutes(lock.minutes)}.`)
      );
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
