import { useEffect, useRef, type ReactNode } from "react";
import { MoreIcon } from "./icons";

interface Props {
  /** What the button opens, for those who cannot see its icon. */
  label: string;
  children: ReactNode;
}

/**
 * A small menu behind a "more" button. It closes on a click on one of its
 * buttons, a click outside it, and Escape.
 */
export function Menu({ label, children }: Props) {
  const ref = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    const close = (event: Event) => {
      if (!menu.open) return;
      if (event instanceof KeyboardEvent) {
        if (event.key !== "Escape") return;
        menu.open = false;
        menu.querySelector("summary")?.focus();
      } else if (!menu.contains(event.target as Node)) {
        menu.open = false;
      }
    };
    document.addEventListener("click", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("click", close);
      document.removeEventListener("keydown", close);
    };
  }, []);

  return (
    <details ref={ref} className="menu">
      <summary aria-label={label} title={label}>
        <MoreIcon />
      </summary>
      <div
        className="menu-items"
        onClick={(event) => {
          if (event.target instanceof Element && event.target.closest("button") && ref.current) {
            ref.current.open = false;
          }
        }}
      >
        {children}
      </div>
    </details>
  );
}
