import { useEffect, useRef, useState, type FormEvent, type SyntheticEvent } from "react";
import { CHALLENGE_ANSWER_MAX_LENGTH } from "@coldbox/shared";

interface Props {
  /** The words to type, as the server sent them. */
  words: string[];
  busy: boolean;
  onSubmit: (answer: string) => void;
  onCancel: () => void;
}

/**
 * The typing challenge of a random text lock. Text can only be typed into the
 * field: pasting, dropping and other ways of inserting text are blocked.
 * Render it with a new `key` for new words, so the field starts empty.
 */
export function ChallengeForm({ words, busy, onSubmit, onCancel }: Props) {
  const [typed, setTyped] = useState("");
  const fieldRef = useRef<HTMLTextAreaElement>(null);

  // `beforeinput` names how text is about to go in, and covers every kind of
  // paste and drop, including the context menu's.
  useEffect(() => {
    const field = fieldRef.current;
    if (!field) return;
    const blockInserted = (event: InputEvent) => {
      if (event.inputType.startsWith("insertFrom")) event.preventDefault();
    };
    field.addEventListener("beforeinput", blockInserted);
    return () => field.removeEventListener("beforeinput", blockInserted);
  }, []);

  const block = (event: SyntheticEvent) => event.preventDefault();

  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSubmit(typed);
  };

  const progress = progressOf(typed, words);

  return (
    <form className="card challenge" onSubmit={submit}>
      <p>
        Type these {words.length} {words.length === 1 ? "word" : "words"} to turn the lock off.
        Pasting is turned off, and a wrong answer brings new words.
      </p>
      <p className="challenge-words" translate="no">
        {words.join(" ")}
      </p>
      <textarea
        ref={fieldRef}
        aria-label="The words, typed"
        value={typed}
        onChange={(e) => setTyped(e.target.value)}
        onPaste={block}
        onDrop={block}
        onKeyDown={(e) => {
          // Enter turns the lock off; Shift+Enter is a line break.
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.currentTarget.form?.requestSubmit();
          }
        }}
        required
        maxLength={CHALLENGE_ANSWER_MAX_LENGTH}
        rows={Math.min(6, Math.max(2, Math.ceil(words.length / 8)))}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        autoFocus
      />
      <p className={`muted ${progress.wrong ? "challenge-wrong" : ""}`} aria-live="polite">
        {progress.message}
      </p>
      <div className="actions">
        <button type="submit" disabled={busy}>
          Turn lock off
        </button>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/**
 * How far the typing has got, checked word by word as the server checks the
 * answer: spaces between words do not count, but case does.
 */
function progressOf(typed: string, words: readonly string[]): { message: string; wrong: boolean } {
  const parts = typed.trim() === "" ? [] : typed.trim().split(/\s+/);
  // Without a space after it, the last word may still be being typed.
  const lastIsPartial = !/\s$/.test(typed);
  for (const [i, part] of parts.entries()) {
    const expected = words[i];
    if (expected === undefined) {
      return { message: `There are only ${words.length} words.`, wrong: true };
    }
    const partial = lastIsPartial && i === parts.length - 1;
    if (partial ? !expected.startsWith(part) : part !== expected) {
      return { message: `Word ${i + 1} does not match.`, wrong: true };
    }
  }
  const done = parts.filter((part, i) => part === words[i]).length;
  return { message: `${done} of ${words.length} words typed`, wrong: false };
}
