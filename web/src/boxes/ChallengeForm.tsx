import { useEffect, useRef, useState, type FormEvent, type SyntheticEvent } from "react";
import { CHALLENGE_ANSWER_MAX_LENGTH } from "@coldbox/shared";
import { unavailableWhen } from "../ui/unavailable";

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
    <form className="challenge" onSubmit={submit}>
      <p>
        Type these {words.length} {words.length === 1 ? "word" : "words"} to turn the entry off.
        Pasting is turned off, and a wrong answer brings new words.
      </p>
      <ol className="challenge-words" role="list" translate="no">
        {words.map((word, index) => (
          <li key={index} className={progress.states[index]}>
            {word}
          </li>
        ))}
      </ol>
      <textarea
        ref={fieldRef}
        aria-label="The words, typed"
        value={typed}
        onChange={(e) => setTyped(e.target.value)}
        onPaste={block}
        onDrop={block}
        onKeyDown={(e) => {
          // Enter turns the entry off; Shift+Enter is a line break.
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
      <div className="actions">
        <p className={progress.wrong ? "hint challenge-wrong" : "hint"} aria-live="polite">
          {progress.message}
        </p>
        <span className="spacer" />
        <button type="button" className="btn ghost" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="btn primary" {...unavailableWhen(busy)}>
          Turn off
        </button>
      </div>
    </form>
  );
}

/** How a word of the challenge stands: typed, being typed, mistyped, or still to come. */
type WordState = "is-typed" | "is-current" | "is-wrong" | undefined;

interface Progress {
  message: string;
  wrong: boolean;
  /** One for each word of the challenge. */
  states: WordState[];
}

/**
 * How far the typing has got, checked word by word as the server checks the
 * answer: spaces between words do not count, but case does.
 */
function progressOf(typed: string, words: readonly string[]): Progress {
  const parts = typed.trim() === "" ? [] : typed.trim().split(/\s+/);
  // Without a space after it, the last word may still be being typed.
  const lastIsPartial = !/\s$/.test(typed);
  const states: WordState[] = words.map(() => undefined);
  for (const [i, part] of parts.entries()) {
    const expected = words[i];
    if (expected === undefined) {
      return { message: `There are only ${words.length} words.`, wrong: true, states };
    }
    const partial = lastIsPartial && i === parts.length - 1;
    if (partial ? !expected.startsWith(part) : part !== expected) {
      states[i] = "is-wrong";
      return { message: `Word ${i + 1} does not match.`, wrong: true, states };
    }
    states[i] = part === expected ? "is-typed" : "is-current";
  }
  // The word to type next, unless one is already under way.
  const next = states.indexOf(undefined);
  if (next !== -1 && !states.includes("is-current")) states[next] = "is-current";
  const done = states.filter((state) => state === "is-typed").length;
  return { message: `${done} of ${words.length} words typed`, wrong: false, states };
}
