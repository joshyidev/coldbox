import { useEffect, type MouseEvent } from "react";
import { AboutPage } from "./AboutPage";
import { ActivityPage } from "./ActivityPage";
import { BoxesPage } from "./BoxesPage";
import { BoxIcon } from "./icons";
import { navigate, PAGES, usePath, type Page } from "./router";
import { SettingsPage } from "./SettingsPage";

/** The header with its tabs, and under it the page the address names. */
export function App() {
  const path = usePath();
  const known = PAGES.find((page) => page.path === path);
  // An address that names no page opens Boxes.
  const current: Page = known ?? PAGES[0];

  useEffect(() => {
    if (!known) navigate(PAGES[0].path, { replace: true });
  }, [known]);

  useEffect(() => {
    document.title = current.path === "/" ? "Coldbox" : `${current.label} · Coldbox`;
  }, [current]);

  return (
    <div className="shell">
      <header className="top">
        <h1 className="brand">
          <BoxIcon />
          coldbox
        </h1>
        <nav className="nav" aria-label="Pages">
          {PAGES.map((page) => (
            <a
              key={page.path}
              href={page.path}
              className="nav-link"
              aria-current={page === current ? "page" : undefined}
              onClick={(event) => follow(event, page.path)}
            >
              {page.label}
            </a>
          ))}
        </nav>
      </header>
      <main>
        {current.path === "/" ? (
          <BoxesPage />
        ) : current.path === "/activity" ? (
          <ActivityPage />
        ) : current.path === "/settings" ? (
          <SettingsPage />
        ) : (
          <AboutPage />
        )}
      </main>
    </div>
  );
}

/**
 * Opens a tab in place. A click that asks for a new tab or window (a
 * modifier key, the middle button) is left to the browser.
 */
function follow(event: MouseEvent<HTMLAnchorElement>, path: string) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return;
  }
  event.preventDefault();
  navigate(path);
}
