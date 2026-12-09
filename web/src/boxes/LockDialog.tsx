import { useId, useState, type KeyboardEvent } from "react";
import type { Lock, LockType } from "@coldbox/shared";
import { messageOf } from "../api";
import { Modal } from "../ui/Modal";
import {
  draftFromLock,
  emptyDraft,
  LOCK_TYPE_LABELS,
  LockEditor,
  lockFromDraft,
  type LockDraft,
} from "./LockEditor";

const LOCK_TYPES = Object.keys(LOCK_TYPE_LABELS) as LockType[];

/** What a locked entry's lock can be changed to, by lock type. */
const TIGHTENING: Record<LockType, string> = {
  none: "",
  timeRange: "locked hours added",
  until: "the date moved later",
  randomText: "more words",
  delay: "a longer wait",
};

interface Props {
  title: string;
  /** The lock as it is now. */
  lock: Lock;
  /** Whether the entry is locked, when its lock can only be tightened. */
  locked: boolean;
  /** Whether the entry is on. One with no lock gets another lock type only once it is off. */
  on?: boolean;
  /** Whether a delay lock's wait is running, which saving cancels. */
  waiting?: boolean;
  /** The server's time zone, which time ranges and dates are read in. */
  timeZone: string;
  /** Saves the lock. What it throws is shown, and the dialog stays open. */
  onSave: (lock: Lock) => Promise<void> | void;
  onClose: () => void;
}

/** The dialog to choose an entry's lock: a tab for each lock type, with that type's settings. */
export function LockDialog({
  title,
  lock,
  locked,
  on = false,
  waiting,
  timeZone,
  onSave,
  onClose,
}: Props) {
  const [type, setType] = useState<LockType>(lock.type);
  // Each type keeps what was entered for it, so looking at another tab loses nothing.
  const [drafts, setDrafts] = useState<Partial<Record<LockType, LockDraft>>>(() => ({
    [lock.type]: draftFromLock(lock, timeZone),
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const id = useId();

  const draft = drafts[type] ?? emptyDraft(type, timeZone);
  // A locked entry's lock keeps its type, and so does an entry with no lock
  // that is on: a new lock starts when the entry is turned on, which asks first.
  const noLockOn = on && lock.type === "none";
  const canChoose = (t: LockType) => !(locked || noLockOn) || t === lock.type;

  const choose = (next: LockType) => {
    setType(next);
    setDrafts((all) => (all[next] ? all : { ...all, [next]: emptyDraft(next, timeZone) }));
    setError(null);
  };

  const chooseByArrow = (event: KeyboardEvent) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;
    const choices = LOCK_TYPES.filter(canChoose);
    const next = choices[(choices.indexOf(type) + step + choices.length) % choices.length];
    if (next === undefined) return;
    event.preventDefault();
    choose(next);
    document.getElementById(`${id}-tab-${next}`)?.focus();
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSave(lockFromDraft(draft, timeZone));
    } catch (err) {
      setError(messageOf(err));
      setBusy(false);
      return;
    }
    onClose();
  };

  return (
    <Modal title={title} busy={busy} error={error} onSave={() => void save()} onClose={onClose}>
      <div className="tabs" role="tablist" aria-label="Lock type" onKeyDown={chooseByArrow}>
        {LOCK_TYPES.map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            className="tab"
            id={`${id}-tab-${t}`}
            aria-selected={t === type}
            aria-controls={`${id}-panel`}
            tabIndex={t === type ? 0 : -1}
            disabled={!canChoose(t)}
            onClick={() => choose(t)}
          >
            {LOCK_TYPE_LABELS[t]}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-tab-${type}`}>
        <LockEditor
          draft={draft}
          onChange={(next) => {
            setDrafts((all) => ({ ...all, [next.type]: next }));
            setError(null);
          }}
          timeZone={timeZone}
        />
      </div>
      {locked && (
        <p className="hint">
          The entry is locked, so its lock can only be tightened: {TIGHTENING[lock.type]}. The type
          can be changed once the entry unlocks.
          {waiting && " Saving cancels the running wait."}
        </p>
      )}
      {noLockOn && (
        <p className="hint">The entry is on, so it can only be given a lock once it is turned off.</p>
      )}
    </Modal>
  );
}
