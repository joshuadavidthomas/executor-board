/** Pieces the approval and risk policy forms share. */
import { useState, type ReactNode } from "react";
import { useAction } from "./toasts.ts";
import { Button } from "./buttons.tsx";
import { ErrorLine } from "./layout.tsx";

export const scopeName = (scope: string) => (scope === "/" ? "the whole board" : `#${scope}`);

/** Where a policy comes from: this scope's own, a wider one's, or the default. */
export function Inherited({ scope, from }: { scope: string; from: string | undefined }) {
  if (from === scope) return <>Set on {scopeName(scope)}.</>;
  if (from) return <>From the policy on {scopeName(from)}; saving here sets one for {scopeName(scope)}.</>;
  return <>The default; saving sets a policy for {scopeName(scope)}.</>;
}

/** A panel for one policy, with its form. */
export function PolicyCard({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="grid max-w-xl grid-cols-1 gap-4 rounded-xl bg-zinc-50 p-4 ring-1 ring-zinc-950/5 sm:p-5 dark:bg-white/2.5 dark:ring-white/10">
      <h3 id={id} className="text-base/7 font-semibold text-zinc-950 sm:text-sm/6 dark:text-white">
        {title}
      </h3>
      {children}
    </section>
  );
}

/** A radio or checkbox with its label, the whole row clickable. */
export function Choice({
  type,
  name,
  checked,
  disabled,
  onChange,
  label,
  hint,
}: {
  type: "radio" | "checkbox";
  name: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  hint?: string | undefined;
}) {
  return (
    <label data-inline-target className="flex cursor-pointer gap-3 py-1.5 has-disabled:cursor-default pointer-coarse:py-2.5">
      <input
        type={type}
        name={name}
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-1 size-4 shrink-0 accent-zinc-950 disabled:opacity-60 dark:accent-white"
      />
      <span className="min-w-0 text-base/6 sm:text-sm/6">
        <span className="font-medium text-zinc-950 dark:text-white">{label}</span>
        {hint && <span className="block text-zinc-500 dark:text-zinc-400">{hint}</span>}
      </span>
    </label>
  );
}

/** A form's draft over its loaded value: edits stay until saved, then the loaded value shows again. */
export function useDraft<T extends object>(loaded: T | undefined) {
  const [draft, setDraft] = useState<Partial<T>>({});
  const value = loaded ? { ...loaded, ...draft } : undefined;
  const changed = Object.keys(draft).some((k) => loaded && draft[k as keyof T] !== loaded[k as keyof T]);
  return { value, changed, set: (patch: Partial<T>) => setDraft((d) => ({ ...d, ...patch })), clear: () => setDraft({}) };
}

/** A policy's form: saves through `save` and clears the draft, with the error and a Save button where you manage. */
export function PolicyForm({
  manages,
  changed,
  label,
  save,
  onSaved,
  onCancel,
  children,
}: {
  manages: boolean;
  changed: boolean;
  label: string;
  save: () => Promise<unknown>;
  onSaved: () => void;
  /** Shows a Cancel button beside Save. */
  onCancel?: (() => void) | undefined;
  children: ReactNode;
}) {
  const action = useAction(true);
  return (
    <form
      className="grid grid-cols-1 gap-4"
      onSubmit={async (e) => {
        e.preventDefault();
        if (await action.run(save)) onSaved();
      }}
    >
      {children}
      <ErrorLine error={action.error} className="mt-0" />
      {manages && (
        <div className="flex justify-end gap-2">
          {onCancel && (
            <Button kind="ghost" onClick={onCancel}>
              Cancel
            </Button>
          )}
          <Button type="submit" kind="primary" busy={action.busy} disabled={!changed}>
            {action.busy ? "Saving…" : label}
          </Button>
        </div>
      )}
    </form>
  );
}

/** A card's facts as term and value pairs, side by side from small screens up. */
export function Details({ children }: { children: ReactNode }) {
  return <dl className="grid grid-cols-1 gap-x-4 gap-y-2 text-base/6 sm:grid-cols-[auto_1fr] sm:text-sm/6">{children}</dl>;
}

export function Row({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div className="contents">
      <dt className="text-zinc-500 dark:text-zinc-400">{term}</dt>
      <dd className="min-w-0 text-zinc-950 dark:text-white">{children}</dd>
    </div>
  );
}
