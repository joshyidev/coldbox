import { useSyncExternalStore } from "react";

/** The app's pages in tab order, each at its own address. */
export const PAGES = [
  { path: "/", label: "Boxes" },
  { path: "/activity", label: "Activity" },
  { path: "/settings", label: "Settings" },
  { path: "/about", label: "About" },
] as const;

export type Page = (typeof PAGES)[number];

// history.pushState tells nobody, so navigate() calls these itself.
const listeners = new Set<() => void>();

function subscribe(onChange: () => void) {
  listeners.add(onChange);
  window.addEventListener("popstate", onChange);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener("popstate", onChange);
  };
}

/** The path in the address bar, kept current through navigate() and the back button. */
export function usePath(): string {
  return useSyncExternalStore(subscribe, () => window.location.pathname);
}

/** Goes to a path without loading the page again. */
export function navigate(path: string, { replace = false } = {}) {
  if (path === window.location.pathname) return;
  if (replace) window.history.replaceState(null, "", path);
  else window.history.pushState(null, "", path);
  for (const listener of listeners) listener();
}
