import { useCallback, useEffect, useState } from "react";
import type { ListEntriesResponse } from "@coldbox/shared";
import { api, messageOf } from "./api";
import { EntryItem } from "./EntryItem";
import { NewEntryForm } from "./NewEntryForm";

/** Longest delay setTimeout accepts. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export function App() {
  const [data, setData] = useState<ListEntriesResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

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

  // Reload when a lock opens or closes by itself (a window starts or ends, a
  // date passes), so the page never shows a stale state for long.
  useEffect(() => {
    const times = (data?.entries ?? []).flatMap((e) =>
      e.status.changesAt ? [Date.parse(e.status.changesAt)] : [],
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

  return (
    <main>
      <h1>Coldbox</h1>
      <NewEntryForm onCreated={refresh} timeZone={timeZone} />
      <section aria-labelledby="entries-heading">
        <h2 id="entries-heading">Entries</h2>
        {loadError && (
          <p role="alert" className="error">
            {loadError}
          </p>
        )}
        {data === null ? (
          !loadError && <p className="muted">Loading…</p>
        ) : data.entries.length === 0 ? (
          <p className="muted">No entries yet.</p>
        ) : (
          <ul className="entries">
            {data.entries.map((entry) => (
              <EntryItem key={entry.id} entry={entry} timeZone={timeZone} onChanged={refresh} />
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
