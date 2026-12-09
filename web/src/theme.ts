import { useSyncExternalStore } from "react";
import { browserSetting } from "./stored";

/** The App theme setting: the system's own colours, or one of the two whatever the system has. */
export type Theme = "system" | "light" | "dark";

// "system" is kept as no item at all. The script in index.html reads the
// same key before the first paint.
const setting = browserSetting<Theme>(
  "coldbox.theme",
  (item) => (item === "light" || item === "dark" ? item : "system"),
  (theme) => (theme === "system" ? null : theme),
);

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

/** Shows the stored theme, and each one the setting changes to. */
export function startTheme() {
  show(setting.get());
  setting.subscribe(() => show(setting.get()));
}

export const setTheme = setting.set;

/** The App theme setting, kept current when it changes here or in another tab. */
export function useTheme(): Theme {
  return useSyncExternalStore(setting.subscribe, setting.get);
}
