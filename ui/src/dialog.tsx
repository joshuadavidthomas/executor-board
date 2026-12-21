import { createContext, useContext, useId, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Button, type ButtonKind } from "./buttons.tsx";

type DialogState = { id: string; open: boolean; close: () => void };

const DialogContext = createContext<DialogState | null>(null);

/** The dialog this component is inside: its id, whether it's open, and how to close it. */
export function useDialog(): DialogState {
  const state = useContext(DialogContext);
  if (!state) throw new Error("useDialog outside a Modal");
  return state;
}

/**
 * A native modal <dialog>, opened by a button with `opens={id}` (the
 * `show-modal` invoker command): the browser puts it in the top layer, traps
 * focus, makes the page behind it inert, and closes it on Escape or a click on
 * the backdrop (`closedby`, with a click handler for Safari, which lacks it).
 * The browser owns whether it's open; React follows its `beforetoggle` and
 * renders the contents only while it's open, so their queries run then.
 */
export function Modal({
  id,
  label,
  ariaLabel,
  busy,
  onClose,
  children,
  wide = false,
  className,
}: {
  id: string;
  /** The id of the dialog's title, or failing that `ariaLabel`. */
  label?: string | undefined;
  ariaLabel?: string | undefined;
  /** While busy it won't close. */
  busy?: boolean | undefined;
  /** After it closes, however it closed. */
  onClose?: (() => void) | undefined;
  /** Room for a form or a table, not just a question. */
  wide?: boolean | undefined;
  children: ReactNode;
  className?: string | undefined;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const close = () => ref.current?.close();
  return (
    <dialog
      ref={ref}
      id={id}
      aria-labelledby={label}
      aria-label={label ? undefined : ariaLabel}
      closedby={busy ? "none" : "any"}
      // Before it shows, so its contents are there when it does.
      // React passes these up from a dialog or popover inside this one; only this dialog's own count.
      onBeforeToggle={(e) => e.target === e.currentTarget && flushSync(() => setOpen(e.newState === "open"))}
      onCancel={(e) => e.target === e.currentTarget && busy && e.preventDefault()}
      onClose={(e) => e.target === e.currentTarget && onClose?.()}
      onClick={(e) => {
        // A click on the backdrop lands on the dialog itself (Safari has no `closedby`).
        if (e.target === e.currentTarget && !busy) close();
      }}
      className={
        className ??
        `m-auto w-[calc(100%-2rem)] ${wide ? "max-w-2xl" : "max-w-md"} rounded-2xl bg-white p-0 text-zinc-950 shadow-xl ring-1 ring-zinc-950/10 backdrop:bg-zinc-950/30 dark:bg-zinc-900 dark:text-white dark:shadow-none dark:ring-white/10 dark:backdrop:bg-black/60`
      }
    >
      <DialogContext value={{ id, open, close }}>{open && children}</DialogContext>
    </dialog>
  );
}

/**
 * The body of a confirm dialog: a title, what it does, why it failed, and
 * Cancel and confirm. `onConfirm` resolving to something (a write's result) closes it.
 */
export function ConfirmForm({
  titleId,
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
}: {
  titleId: string;
  title: string;
  children?: ReactNode;
  confirmLabel: string;
  busyLabel?: string | undefined;
  /** The button that closes without doing anything. */
  dismissLabel?: string | undefined;
  kind?: ButtonKind;
  busy?: boolean | undefined;
  /** Why the action failed, in words, shown inside the dialog. */
  error?: string | undefined;
  disabled?: boolean | undefined;
  onConfirm: () => unknown;
}) {
  const dialog = useDialog();
  return (
    <form
      className="grid grid-cols-1 gap-4 p-5 sm:p-6"
      onSubmit={async (e) => {
        e.preventDefault();
        if (await onConfirm()) dialog.close();
      }}
    >
      <h2 id={titleId} className="text-lg font-semibold text-balance sm:text-base">
        {title}
      </h2>
      {children && <div className="grid grid-cols-1 gap-3 text-base/6 text-pretty text-zinc-600 sm:text-sm/6 dark:text-zinc-400">{children}</div>}
      {error && (
        <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-base/6 text-rose-800 sm:text-sm/6 dark:bg-rose-400/10 dark:text-rose-300">
          {error}
        </p>
      )}
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end sm:gap-2">
        <Button onClick={dialog.close} disabled={busy}>
          {dismissLabel}
        </Button>
        <Button type="submit" kind={kind} busy={busy} disabled={disabled}>
          {busy ? (busyLabel ?? `${confirmLabel}…`) : confirmLabel}
        </Button>
      </div>
    </form>
  );
}

/**
 * Asks before a destructive or weighty action: a `Modal` with a `ConfirmForm`.
 * Open it with a button that has `opens={id}`, or a menu item with `opens: id`.
 */
export function ConfirmDialog({
  id,
  onClose,
  ...form
}: Omit<Parameters<typeof ConfirmForm>[0], "titleId"> & { id: string; onClose?: (() => void) | undefined }) {
  const titleId = useId();
  return (
    <Modal id={id} label={titleId} busy={form.busy} onClose={onClose}>
      <ConfirmForm titleId={titleId} {...form} />
    </Modal>
  );
}
