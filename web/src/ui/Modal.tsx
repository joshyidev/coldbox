import { useId, useLayoutEffect, useRef, type FormEvent, type ReactNode } from "react";

interface Props {
  title: string;
  /** Wide enough for a week grid. */
  wide?: boolean;
  /** Whether a save is under way, which turns the buttons off. */
  busy: boolean;
  /** Why the last save did not go through, shown by the buttons where it cannot scroll away. */
  error?: string | null;
  onSave: () => void;
  /** The save button's words. */
  saveLabel?: string;
  /** The words of the button that closes the dialog without saving. */
  closeLabel?: string;
  /** Whether saving destroys something, which makes the save button red. */
  danger?: boolean;
  /** Called to close the dialog without saving: by its button, or Escape. */
  onClose: () => void;
  children: ReactNode;
}

/**
 * A dialog over the page for changing one setting: a title, the fields, and
 * buttons to save or to close without saving. Escape closes it. A click
 * outside it does not, so that a slip of the hand cannot lose the changes.
 *
 * It holds a form, so it cannot be drawn inside another form.
 */
export function Modal({
  title,
  wide,
  busy,
  error,
  onSave,
  saveLabel = "Save",
  closeLabel = "Close without saving",
  danger = false,
  onClose,
  children,
}: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  // Shown as a modal, which keeps the rest of the page out of reach, and
  // closed before it leaves the page, which hands the focus back.
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    return () => dialog.close();
  }, []);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSave();
  };

  return (
    <dialog
      ref={ref}
      className={wide ? "modal wide" : "modal"}
      aria-labelledby={titleId}
      onCancel={(event) => {
        // The page decides when the dialog goes, so that it is never closed
        // while still drawn.
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <form className="modal-box" onSubmit={submit}>
        <h2 id={titleId} className="modal-title">
          {title}
        </h2>
        <div className="modal-body">{children}</div>
        <div className="modal-foot">
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
          <div className="actions">
            <span className="spacer" />
            <button type="button" className="btn" onClick={onClose} disabled={busy}>
              {closeLabel}
            </button>
            <button type="submit" className={danger ? "btn danger" : "btn primary"} disabled={busy}>
              {saveLabel}
            </button>
          </div>
        </div>
      </form>
    </dialog>
  );
}
