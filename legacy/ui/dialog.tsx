import { useEffect, useId, useRef, type ReactNode } from "react";
import { Button, type ButtonKind } from "./buttons.js";
import { describeError } from "./errors.js";

/**
 * Asks before a destructive or weighty action. A native modal <dialog>: it
 * traps focus, closes on Escape, and makes the page behind it inert.
 */
export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel,
  busyLabel,
  dismissLabel = "Cancel",
  kind = "danger-primary",
  busy,
  error,
  disabled,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  children?: ReactNode;
  confirmLabel: string;
  busyLabel?: string;
  /** The button that closes without doing anything. */
  dismissLabel?: string;
  kind?: ButtonKind;
  busy?: boolean;
  /** A failed call's raw error, shown in words inside the dialog. */
  error?: string;
  disabled?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onClose={onClose}
      onClick={(e) => {
        // A click on the backdrop lands on the dialog itself.
        if (e.target === e.currentTarget && !busy) onClose();
      }}
      className="m-auto w-[calc(100%-2rem)] max-w-md rounded-2xl bg-white p-0 text-zinc-950 shadow-xl ring-1 ring-zinc-950/10 backdrop:bg-zinc-950/30 dark:bg-zinc-900 dark:text-white dark:shadow-none dark:ring-white/10 dark:backdrop:bg-black/60"
    >
      {open && (
        <form
          className="grid grid-cols-1 gap-4 p-5 sm:p-6"
          onSubmit={(e) => {
            e.preventDefault();
            onConfirm();
          }}
        >
          <h2 id={titleId} className="text-lg font-semibold text-balance sm:text-base">
            {title}
          </h2>
          {children && <div className="grid grid-cols-1 gap-3 text-base/6 text-pretty text-zinc-600 sm:text-sm/6 dark:text-zinc-400">{children}</div>}
          {error && (
            <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-base/6 text-rose-800 sm:text-sm/6 dark:bg-rose-400/10 dark:text-rose-300">
              {describeError(error)}
            </p>
          )}
          <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end sm:gap-2">
            <Button onClick={onClose} disabled={busy}>
              {dismissLabel}
            </Button>
            <Button type="submit" kind={kind} busy={busy} disabled={disabled}>
              {busy ? (busyLabel ?? `${confirmLabel}…`) : confirmLabel}
            </Button>
          </div>
        </form>
      )}
    </dialog>
  );
}
