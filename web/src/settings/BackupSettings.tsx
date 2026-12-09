import { useRef, useState, type ChangeEvent } from "react";
import {
  BACKUP_FILE_EXTENSION,
  BACKUP_MAX_BYTES,
  type RestoreCheckResponse,
  type RestoreResponse,
} from "@coldbox/shared";
import { api, entryCount, messageOf, saveFile } from "../api";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { unavailableWhen } from "../ui/unavailable";
import { useHour24 } from "./hour24";

/** A backup file the owner chose: its text, and what restoring it would do. */
interface Chosen {
  file: string;
  check: RestoreCheckResponse;
}

/**
 * The Settings page's card for backups: a button that downloads one, and a
 * button that restores from one. A restore asks first, with how many entries
 * will come in and how many of them will arrive on.
 */
export function BackupSettings() {
  const hour24 = useHour24();
  /** Whether a backup is being made or a chosen file is being checked. */
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** What the last restore did. */
  const [restored, setRestored] = useState<RestoreResponse | null>(null);
  /** The file the dialog is asking about. */
  const [chosen, setChosen] = useState<Chosen | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const running = useRef(false);

  /** Does one thing at a time, and shows what it throws. */
  const run = async (work: () => Promise<void>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      running.current = false;
      setBusy(false);
    }
  };

  const download = () =>
    void run(async () => {
      const { name, contents } = await api.makeBackup();
      saveFile(name, contents);
    });

  const choose = (event: ChangeEvent<HTMLInputElement>) => {
    const picked = event.target.files?.[0];
    // Emptied, so that choosing the same file again is a change too.
    event.target.value = "";
    if (!picked) return;
    void run(async () => {
      setRestored(null);
      if (picked.size > BACKUP_MAX_BYTES) {
        throw new Error("This file is too large to be a Coldbox backup.");
      }
      const file = await picked.text();
      const check = await api.checkRestore(file);
      if (check.incoming === 0) throw new Error(nothingToRestore(check.unreadable));
      setChosen({ file, check });
    });
  };

  return (
    <div className="card pref">
      <div className="field">
        <span>Backup</span>
        <button type="button" className="btn" onClick={download} {...unavailableWhen(busy)}>
          Download backup
        </button>
      </div>
      <div className="field">
        <span>Restore</span>
        <button
          type="button"
          className="btn"
          aria-describedby="restore-hint"
          aria-haspopup="dialog"
          onClick={() => picker.current?.click()}
          {...unavailableWhen(busy)}
        >
          Choose backup file…
        </button>
        <input
          ref={picker}
          type="file"
          accept={BACKUP_FILE_EXTENSION}
          hidden
          aria-label="Backup file to restore from"
          onChange={choose}
        />
        <p id="restore-hint" className="hint">
          Existing entries will stay as they are. Imported entries will arrive on or off, as
          they were when the backup was made.
        </p>
        {restored && (
          <p role="status" className="restored">
            {whatCameIn(restored)}
          </p>
        )}
      </div>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {chosen && (
        <ConfirmDialog
          title="Restore this backup?"
          confirmLabel="Restore"
          onConfirm={async () => setRestored(await api.restore(chosen.file))}
          onClose={() => setChosen(null)}
        >
          <RestoreTerms check={chosen.check} hour24={hour24} />
        </ConfirmDialog>
      )}
    </div>
  );
}

/** What a restore will do, for the dialog that asks before it. */
function RestoreTerms({ check, hour24 }: { check: RestoreCheckResponse; hour24: boolean }) {
  const { madeAt, incoming, on, unreadable, timeZone } = check;
  const made = new Date(madeAt).toLocaleString(undefined, {
    timeZone,
    dateStyle: "medium",
    timeStyle: "short",
    hourCycle: hour24 ? "h23" : "h12",
  });
  return (
    <>
      <p>
        The backup was made on {made}. <b>{entryCount(incoming)}</b> will come in from it, as{" "}
        {incoming === 1 ? "a new entry" : "new entries"}.
      </p>
      <p>
        {incoming === 1 ? "It keeps" : "Each one keeps"} its schedule and lock, and arrives{" "}
        {on === 0 ? "off, as it was" : on === incoming ? "on, as it was" : "on or off as it was"}{" "}
        when the backup was made. The entries in Coldbox now stay as they are.
      </p>
      {on > 0 && (
        <p>
          <b>{arrivingOn(incoming, on)} will arrive on.</b>{" "}
          {on === 1 ? "Its schedule and lock apply" : "Their schedules and locks apply"} at once. A
          schedule blocks the text, and a lock keeps the entry from being turned off until its
          condition is met.
        </p>
      )}
      {unreadable > 0 && (
        <p className="error">
          {entryCount(unreadable)} in the backup cannot be read, because the file or the{" "}
          {unreadable === 1 ? "entry was" : "entries were"} changed outside Coldbox.{" "}
          {unreadable === 1 ? "It" : "They"} will be left out.
        </p>
      )}
    </>
  );
}

/** Which of the `incoming` entries arrive on, as the start of a sentence: "3 of them". */
function arrivingOn(incoming: number, on: number): string {
  if (incoming === 1) return "It";
  return on === incoming ? `All ${on}` : `${on} of them`;
}

/** Why a backup with no entry to bring in is not restored. */
function nothingToRestore(unreadable: number): string {
  if (unreadable === 0) return "This backup holds no entries, so there is nothing to restore.";
  const none =
    unreadable === 1
      ? "The one entry in this backup cannot be read"
      : `None of the ${unreadable} entries in this backup can be read`;
  return `${none}, so there is nothing to restore.`;
}

/** What a restore did, in a sentence or two. */
function whatCameIn({ added, on, unreadable }: RestoreResponse): string {
  const each = on === 0 ? "each one off" : on === added ? "each one on" : `${on} of them on`;
  const came =
    added === 1
      ? `Restored 1 entry, which is ${on === 1 ? "on" : "off"}. It is listed on the Boxes page.`
      : `Restored ${entryCount(added)}, ${each}. They are listed on the Boxes page.`;
  if (unreadable === 0) return came;
  return `${came} ${entryCount(unreadable)} could not be read and ${unreadable === 1 ? "was" : "were"} left out.`;
}
