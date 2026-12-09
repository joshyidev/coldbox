import { useEffect, useId, useRef, type TextareaHTMLAttributes } from "react";
import { ENTRY_TEXT_MAX_LENGTH } from "@coldbox/shared";

interface Props
  extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange" | "maxLength"> {
  /** A label shown above the field. Left out, the field needs an aria-label. */
  label?: string;
  value: string;
  onChange: (text: string) => void;
}

/**
 * The field for an entry's text, with a count of its characters under it.
 * The field itself takes more than an entry holds, so that a long paste is
 * never cut short without a word. The count turns red instead, and the form
 * around the field is not sent until the text fits.
 */
export function EntryTextField({ label, value, onChange, autoFocus, ...rest }: Props) {
  const field = useRef<HTMLTextAreaElement>(null);
  const id = useId();

  // A field that opens focused on text already there starts with the caret
  // after the text, as a one-line field does. A multi-line field would
  // otherwise put it before the first character.
  useEffect(() => {
    const opened = field.current;
    if (autoFocus && opened) opened.setSelectionRange(opened.value.length, opened.value.length);
    // Only as the field opens: later the caret is wherever it was put.
  }, []);
  const count = characterCount(value);
  const over = count - ENTRY_TEXT_MAX_LENGTH;

  // The browser shows this at the field when the form is sent, as it does
  // for a field left empty.
  useEffect(() => {
    field.current?.setCustomValidity(
      over > 0
        ? `The text is ${format(over)} ${over === 1 ? "character" : "characters"} too long. ` +
            `An entry holds up to ${format(ENTRY_TEXT_MAX_LENGTH)}.`
        : "",
    );
  }, [over]);

  return (
    <div className="field">
      {label && <label htmlFor={`${id}-text`}>{label}</label>}
      <textarea
        ref={field}
        id={`${id}-text`}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        required
        autoComplete="off"
        spellCheck={false}
        autoFocus={autoFocus}
        aria-describedby={`${id}-count`}
        aria-invalid={over > 0 || undefined}
        {...rest}
      />
      <p id={`${id}-count`} className={over > 0 ? "char-count over" : "char-count"}>
        {format(count)} / {format(ENTRY_TEXT_MAX_LENGTH)}
        <span className="sr-only"> characters</span>
      </p>
    </div>
  );
}

/** Characters as the server counts them: an emoji is one, not the two units a string holds. */
export function characterCount(text: string): number {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

function format(n: number): string {
  return n.toLocaleString("en-US");
}
