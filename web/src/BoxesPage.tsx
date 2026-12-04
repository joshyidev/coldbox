import { useCallback, useEffect, useState } from "react";
import type { ListEntriesResponse } from "@coldbox/shared";
import { api, messageOf } from "./api";
import { EntryItem } from "./EntryItem";
import { PlusIcon } from "./icons";
import { NewEntryForm } from "./NewEntryForm";

/** Longest delay setTimeout accepts. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/** The entries: the list, the form to add one, and each entry's own controls. */
export function BoxesPage() {
  const [data, setData] = useState<ListEntriesResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Whether the new entry form was opened or closed by hand. */
  const [creating, setCreating] = useState<boolean | null>(null);

  const refresh = useCallback(async () => {
    try {
      setData(await api.listEntries());
      setLoadError(null);
    } catch (err) {
      setLoadError(messageOf(err));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Reload when an entry's state changes by itself (a block or a lock's hours
  // start or end, a date passes), so the page never shows a stale state for long.
  // An until-date lock ends on its date even while the entry is off, when
  // the status has no change to report.
  useEffect(() => {
    const times = (data?.entries ?? []).flatMap(({ status, lock }) =>
      [status.blockChangesAt, status.lockChangesAt, lock.type === "until" && lock.until].flatMap(
        (at) => (at ? [Date.parse(at)] : []),
      ),
    );
    if (times.length === 0) return;
    const delay = Math.max(Math.min(...times) - Date.now() + 500, 1000);
    const timer = setTimeout(() => void refresh(), Math.min(delay, MAX_TIMEOUT_MS));
    return () => clearTimeout(timer);
  }, [data, refresh]);

  // Timers are slowed down in background tabs, so reload on coming back.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [refresh]);

  const timeZone = data?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const entries = data?.entries ?? [];
  const isEmpty = data !== null && entries.length === 0;
  // With nothing in the box yet, the form is the page.
  const formOpen = isEmpty || creating === true;
  const blocked = entries.filter((e) => e.status.blocked).length;

  return (
    <>
      <div className="page-bar">
        <p className="summary">
          {data === null
            ? " "
            : [
                `${entries.length} ${entries.length === 1 ? "entry" : "entries"}`,
                ...(blocked > 0 ? [`${blocked} blocked`] : []),
              ].join(" · ")}
        </p>
        {!isEmpty && (
          <button
            type="button"
            className="btn primary"
            aria-expanded={formOpen}
            onClick={() => setCreating(!formOpen)}
          >
            <PlusIcon />
            New entry
          </button>
        )}
      </div>

      {formOpen && (
        <NewEntryForm
          onCreated={async () => {
            setCreating(false);
            await refresh();
          }}
          onCancel={isEmpty ? undefined : () => setCreating(false)}
          timeZone={timeZone}
        />
      )}

      <section aria-labelledby="entries-heading">
        <h2 id="entries-heading" className="sr-only">
          Entries
        </h2>
        {loadError && (
          <p role="alert" className="error">
            {loadError}
          </p>
        )}
        {data === null ? (
          !loadError && <p className="muted">Loading…</p>
        ) : isEmpty ? (
          <p className="muted">No entries yet. The first one you add shows up here.</p>
        ) : (
          <ul className="entries">
            {entries.map((entry) => (
              <EntryItem key={entry.id} entry={entry} timeZone={timeZone} onChanged={refresh} />
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
