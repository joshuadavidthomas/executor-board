// Dev-only stand-in for `apps/react`'s `useAppQuery`, over the shim client's atoms.
import { useSyncExternalStore } from "react";
import type { QueryAtom } from "./client.ts";

export function useAppQuery(atom: QueryAtom) {
  const snapshot = useSyncExternalStore(atom.subscribe, atom.get);
  return { data: snapshot.data, pending: snapshot.data === undefined && snapshot.error === undefined, error: snapshot.error };
}
