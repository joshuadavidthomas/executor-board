/** A tiny toast store for failed writes, and the helpers that report a failure in words. Up to three show at once. */
import { useState, useSyncExternalStore } from "react";
import { describeError } from "./errors.ts";

type Toast = { id: number; text: string };
let toasts: Toast[] = [];
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function dismissToast(id: number) {
  toasts = toasts.filter((t) => t.id !== id);
  emit();
}

export function toast(text: string) {
  const id = Date.now() + Math.random();
  toasts = [...toasts.slice(-2), { id, text }];
  emit();
  setTimeout(() => dismissToast(id), 8000);
}

export function useToasts() {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => toasts,
  );
}

/** Run a write; show a readable error instead of throwing. */
export async function attempt<T>(work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work();
  } catch (error) {
    toast(describeError(error));
    return undefined;
  }
}

/**
 * A write with its pending state, for a button that says "Approving…" while
 * it runs. Failures show as a toast, or with `inline`, in `error` (a
 * sentence) instead.
 */
export function useAction(inline = false) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function run<T>(work: () => Promise<T>): Promise<T | undefined> {
    setBusy(true);
    setError(undefined);
    try {
      return await work();
    } catch (e) {
      if (inline) setError(describeError(e));
      else toast(describeError(e));
      return undefined;
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, run, reset: () => setError(undefined) };
}
