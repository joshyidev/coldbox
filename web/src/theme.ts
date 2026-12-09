import { useSyncExternalStore } from "react";

/** The Theme setting: the system's own colours, or one of the two whatever the system has. */
export type Theme = "system" | "light" | "dark";

/**
 * Where the browser keeps the setting. "system" is kept as no item at all.
 * The script in index.html reads the same key before the first paint.
 */
const KEY = "coldbox.theme";

function stored(): Theme {
  try {
    const value = localStorage.getItem(KEY);
    return value === "light" || value === "dark" ? value : "system";
  } catch {
    // The browser gives the page no storage.
    return "system";
  }
}

let current = stored();
const listeners = new Set<() => void>();

/** Puts a theme on the page. The stylesheet does the rest from the attribute. */
function show(theme: Theme) {
  const root = document.documentElement;
  if (theme === "system") delete root.dataset.theme;
  else root.dataset.theme = theme;

  // The colour a phone's browser gives its own bars. Each scheme has one, and
  // the one that counts is the page's, not the system's.
  for (const scheme of ["light", "dark"] as const) {
    const meta = document.querySelector<HTMLMetaElement>(
      `meta[name="theme-color"][data-scheme="${scheme}"]`,
    );
    if (!meta) continue;
    meta.media =
      theme === "system" ? `(prefers-color-scheme: ${scheme})` : theme === scheme ? "all" : "not all";
  }
}

function change(theme: Theme) {
  current = theme;
  show(theme);
  for (const listener of listeners) listener();
}

/** Shows the stored theme, and follows the setting when another tab changes it. */
export function startTheme() {
  show(current);
  window.addEventListener("storage", (event) => {
    // A null key is the whole storage being cleared.
    if (event.key === KEY || event.key === null) change(stored());
  });
}

/** Changes the setting, at once and for later visits from this browser. */
export function setTheme(theme: Theme) {
  try {
    if (theme === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, theme);
  } catch {
    // Without storage the choice lasts until the page is closed.
  }
  change(theme);
}

function subscribe(onChange: () => void) {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

/** The Theme setting, kept current when it changes here or in another tab. */
export function useTheme(): Theme {
  return useSyncExternalStore(subscribe, () => current);
}
