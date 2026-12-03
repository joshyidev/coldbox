import type { MouseEvent } from "react";

const ignore = (event: MouseEvent) => {
  event.preventDefault();
  event.stopPropagation();
};

/**
 * Props that make a button unavailable while `off` holds, for use in place of
 * `disabled`. A button that becomes disabled loses keyboard focus; this one
 * keeps it. It says it is unavailable through aria-disabled, and ignores
 * clicks, including the one a form sends its submit button on Enter.
 */
export function unavailableWhen(off: boolean) {
  return off ? { "aria-disabled": true, onClickCapture: ignore } : {};
}
