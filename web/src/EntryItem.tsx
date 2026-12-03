import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  ENTRY_NAME_MAX_LENGTH,
  ENTRY_TEXT_MAX_LENGTH,
  type EntrySummary,
  type Lock,
  type Schedule,
} from "@coldbox/shared";
import { api, formatTime, messageOf } from "./api";
import { ChallengeForm } from "./ChallengeForm";
import { Countdown, useNow, WaitBar } from "./clock";
import { CheckIcon, CopyIcon, EditIcon, EyeIcon, EyeOffIcon, LockIcon, UnlockIcon } from "./icons";
import { LockDialog } from "./LockDialog";
import { Menu } from "./Menu";
import { ScheduleDialog } from "./ScheduleDialog";
import { SettingButtons } from "./Settings";
import { TurnOnDialog } from "./TurnOnDialog";
import { unavailableWhen } from "./unavailable";
import { WeekStrip } from "./WeekStrip";

/** How long an action runs before the card's controls show it is busy. */
const BUSY_DELAY_MS = 300;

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
  /** The dialog that is open, if one is. */
  const [dialog, setDialog] = useState<"schedule" | "lock" | "turnOn" | null>(null);
  /** A random text lock's challenge, while it is on screen. */
  const [challenge, setChallenge] = useState<string[] | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  /** Whether an action has run long enough to dim and disable the controls. */
  const [busy, setBusy] = useState(false);
  /** Whether an action is running. Another one cannot start until it ends. */
  const running = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const { on, blocked, locked } = entry.status;
  const waiting = entry.lock.type === "delay" && on && entry.status.lockChangesAt !== undefined;
  // Often enough for the mark for now on a time range's week strip.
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
  // counts as part of the click. A click while it runs does nothing. The
  // controls dim and disable only once it has run for BUSY_DELAY_MS, so a
  // quick action does not make the card blink or drop keyboard focus.
  async function run(action: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    const showBusy = setTimeout(() => setBusy(true), BUSY_DELAY_MS);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      clearTimeout(showBusy);
      running.current = false;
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

  // The dialogs show what these throw, and stay open.
  const saveLock = async (lock: Lock) => {
    await api.setLock(entry.id, lock);
    setNotice("Lock saved");
    await onChanged();
  };

  const saveSchedule = async (schedule: Schedule) => {
    await api.setSchedule(entry.id, schedule);
    setNotice("Schedule saved");
    await onChanged();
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
  const pill = locked
    ? "Locked"
    : blocked
      ? "Blocked"
      : on
      ? "Open"
      : lockType === "until" && !entry.status.canTurnOn
        ? "Lock ended"
        : lockType === "none" && !weekly
          ? "No lock"
          : "Off";
  // The switch works whenever the server would take the change. Turning off
  // a random text lock shows its words first, and a delay lock starts its wait.
  const canSwitch = on ? !waiting && entry.status.canTurnOff : entry.status.canTurnOn;
  const switchTitle = canSwitch
    ? on
      ? "Turn off"
      : "Turn on"
    : !on
      ? "The lock's date has passed. Set a new date, then turn the entry back on."
      : waiting
        ? "The entry turns off when the wait ends."
        : lockType === "until"
          ? "The entry turns off by itself when its date passes."
          : "The entry can only be turned off in its unlocked hours.";
  const lockNow = lockReadout(entry, timeZone, now);

  return (
    <li className="card entry" data-state={state}>
      <div className="entry-head">
        {renameDraft === null ? (
          <div className="entry-title">
            <h3 className="entry-name">{entry.name}</h3>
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
            <button type="submit" className="btn primary" {...unavailableWhen(busy)}>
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
          {locked || blocked ? <LockIcon /> : <UnlockIcon />}
          {pill}
        </span>
        <button
          type="button"
          role="switch"
          className="switch"
          aria-checked={on}
          aria-label={`Turn ${entry.name} on`}
          title={switchTitle}
          {...unavailableWhen(busy || !canSwitch || challenge !== null)}
          onClick={() =>
            void (on
              ? turnOff()
              : lockType === "none"
                ? switchOnOff(api.turnOn)
                : setDialog("turnOn"))
          }
        />
        <Menu label={`More actions for ${entry.name}`}>
          <button
            type="button"
            onClick={() => setRenameDraft(entry.name)}
            {...unavailableWhen(busy || renameDraft !== null)}
          >
            Rename
          </button>
          <button
            type="button"
            className="danger"
            onClick={() => setConfirmingDelete(true)}
            {...unavailableWhen(busy || locked)}
            title={locked ? "The entry is locked." : undefined}
          >
            {locked ? "Delete (locked)" : "Delete"}
          </button>
        </Menu>
      </div>

      <SettingButtons
        schedule={entry.schedule}
        lock={entry.lock}
        disabled={busy}
        onSchedule={() => setDialog("schedule")}
        onLock={() => setDialog("lock")}
      />

      {challenge !== null ? (
        <ChallengeForm
          key={challenge.join(" ")}
          words={challenge}
          busy={busy}
          onSubmit={(answer) => void submitAnswer(answer)}
          onCancel={() => setChallenge(null)}
        />
      ) : (
        (lockNow || waiting) && (
          <div className="lock-zone">
            {lockNow}
            {waiting && (
              <div className="actions">
                <button
                  type="button"
                  className="btn"
                  onClick={() => switchOnOff(api.turnOn)}
                  {...unavailableWhen(busy)}
                >
                  Cancel the wait
                </button>
              </div>
            )}
          </div>
        )
      )}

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
              <button type="submit" className="btn primary" {...unavailableWhen(busy)}>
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
              <button
                type="button"
                className="btn icon-only"
                onClick={() => setView({ kind: "hidden" })}
                aria-label="Hide text"
                title="Hide text"
              >
                <EyeOffIcon />
              </button>
            ) : (
              <button
                type="button"
                className="btn icon-only"
                onClick={show}
                {...unavailableWhen(busy)}
                aria-label="Show text"
                title="Show text"
              >
                <EyeIcon />
              </button>
            )}
            <button
              type="button"
              className="btn icon-only"
              onClick={copy}
              {...unavailableWhen(busy)}
              aria-label="Copy text"
              title="Copy text"
            >
              <CopyIcon />
            </button>
            <button
              type="button"
              className="btn icon-only"
              onClick={startEdit}
              {...unavailableWhen(busy)}
              aria-label="Edit text"
              title="Edit text"
            >
              <EditIcon />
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
            <button
              type="button"
              className="btn danger"
              onClick={remove}
              {...unavailableWhen(busy)}
            >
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

      {dialog === "schedule" && (
        <ScheduleDialog
          title={`When is “${entry.name}” blocked?`}
          schedule={entry.schedule}
          locked={locked}
          timeZone={timeZone}
          onSave={saveSchedule}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "lock" && (
        <LockDialog
          title={`Choose a lock for “${entry.name}”`}
          lock={entry.lock}
          locked={locked}
          waiting={waiting}
          timeZone={timeZone}
          onSave={saveLock}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "turnOn" && entry.lock.type !== "none" && (
        <TurnOnDialog
          name={entry.name}
          lock={entry.lock}
          schedule={entry.schedule}
          timeZone={timeZone}
          onConfirm={async () => {
            await api.turnOn(entry.id);
            await onChanged();
          }}
          onClose={() => setDialog(null)}
        />
      )}
    </li>
  );
}

/** A countdown to `at`, the time a state next changes by itself. */
function countdownTo(at: string | undefined, label: string) {
  return (
    at !== undefined && (
      <div className="readout">
        <span className="label">{label}</span>
        <Countdown to={Date.parse(at)} />
      </div>
    )
  );
}

const statement = (text: string) => <p className="statement">{text}</p>;

/** The lock at a glance: what it is waiting for, and how long that takes. */
function lockReadout({ lock, status }: EntrySummary, timeZone: string, now: number): ReactNode {
  const at = status.lockChangesAt;
  const countdown = (what: string) => countdownTo(at, `${what} in`);

  switch (lock.type) {
    case "none":
      return null;
    case "timeRange":
      if (!status.on) return null;
      return (
        <>
          {countdown(status.locked ? "Unlocks" : "Locks again") ||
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
      if (status.on) return countdown("Turns off");
      return status.canTurnOn
        ? null
        : statement(`The lock ended ${formatTime(lock.until, timeZone)}.`);
    case "randomText":
      return null;
    case "delay":
      if (!status.on || at === undefined) return null;
      return (
        <>
          {countdown("The wait ends")}
          <WaitBar endsAt={Date.parse(at)} minutes={lock.minutes} />
        </>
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
