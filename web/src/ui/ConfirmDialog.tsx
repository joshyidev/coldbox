import { useState, type ReactNode } from "react";
import { messageOf } from "../api";
import { Modal } from "./Modal";

interface Props {
  title: string;
  /** The words of the button that goes ahead. */
  confirmLabel: string;
  /** Whether going ahead destroys something, which makes its button red. */
  danger?: boolean;
  /** Goes ahead. What it throws is shown, and the dialog stays open. */
  onConfirm: () => Promise<void>;
  onClose: () => void;
  children: ReactNode;
}

/** A dialog that asks before an action: what it will do, then Cancel or go ahead. */
export function ConfirmDialog({
  title,
  confirmLabel,
  danger,
  onConfirm,
  onClose,
  children,
}: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
    } catch (err) {
      setError(messageOf(err));
      setBusy(false);
      return;
    }
    onClose();
  };

  return (
    <Modal
      title={title}
      busy={busy}
      error={error}
      saveLabel={confirmLabel}
      closeLabel="Cancel"
      danger={danger}
      onSave={() => void confirm()}
      onClose={onClose}
    >
      {children}
    </Modal>
  );
}
