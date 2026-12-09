/**
 * A setting that this browser keeps for the page, so that each browser has
 * its own. `read` makes the setting of the stored item, or of null when there
 * is none or the browser gives the page no storage. `write` gives the item to
 * store, or null to store none.
 */
export function browserSetting<T>(
  key: string,
  read: (item: string | null) => T,
  write: (value: T) => string | null,
) {
  const stored = (): T => {
    try {
      return read(localStorage.getItem(key));
    } catch {
      return read(null);
    }
  };

  let current = stored();
  const listeners = new Set<() => void>();
  const change = (value: T) => {
    current = value;
    for (const listener of listeners) listener();
  };

  // Another tab changed the setting. A null key is the whole storage being cleared.
  window.addEventListener("storage", (event) => {
    if (event.key === key || event.key === null) change(stored());
  });

  return {
    get: () => current,
    /** Changes the setting, at once and for later visits from this browser. */
    set(value: T) {
      try {
        const item = write(value);
        if (item === null) localStorage.removeItem(key);
        else localStorage.setItem(key, item);
      } catch {
        // Without storage the choice lasts until the page is closed.
      }
      change(value);
    },
    /** Calls `onChange` after each change, made here or in another tab. */
    subscribe(onChange: () => void) {
      listeners.add(onChange);
      return () => {
        listeners.delete(onChange);
      };
    },
  };
}
