import { useCallback, useEffect, useState } from "react";
import type { EntrySummary } from "@coldbox/shared";
import { api, messageOf } from "./api";
import { EntryItem } from "./EntryItem";
import { NewEntryForm } from "./NewEntryForm";

export function App() {
  const [entries, setEntries] = useState<EntrySummary[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setEntries(await api.listEntries());
      setLoadError(null);
    } catch (err) {
      setLoadError(messageOf(err));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return (
    <main>
      <h1>Coldbox</h1>
      <NewEntryForm onCreated={refresh} />
      <section aria-labelledby="entries-heading">
        <h2 id="entries-heading">Entries</h2>
        {loadError && (
          <p role="alert" className="error">
            {loadError}
          </p>
        )}
        {entries === null ? (
          !loadError && <p className="muted">Loading…</p>
        ) : entries.length === 0 ? (
          <p className="muted">No entries yet.</p>
        ) : (
          <ul className="entries">
            {entries.map((entry) => (
              <EntryItem key={entry.id} entry={entry} onChanged={refresh} />
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
