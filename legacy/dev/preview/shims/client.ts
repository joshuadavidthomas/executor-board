// Dev-only stand-in for `apps/client`: the same surface ui/api.ts uses, over
// the preview server's middleware instead of Executor's host.
type Schema<T> = { parse(input: unknown): T };

export type OperationReference<Input, Output, Kind extends "query" | "mutation"> = {
  readonly name: string;
  readonly kind: Kind;
  readonly _types?: { readonly input: Input; readonly output: Output };
};

export const queryReference = (name: string) => ({ name, kind: "query" as const }) as OperationReference<any, any, "query">;
export const mutationReference = (name: string) => ({ name, kind: "mutation" as const }) as OperationReference<any, any, "mutation">;

/** Who the preview acts as: `?user=mara` on first load, kept for the tab. */
function user(): string {
  const fromUrl = new URLSearchParams(location.search).get("user");
  if (fromUrl) sessionStorage.setItem("preview-user", fromUrl);
  return sessionStorage.getItem("preview-user") ?? "josh";
}

async function send(kind: "query" | "mutate", name: string, input: unknown): Promise<unknown> {
  const response = await fetch(`/__preview/${kind}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-preview-user": user() },
    body: JSON.stringify({ name, input }),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error);
  return body.value;
}

// Live queries: each atom refetches after any write, the way the host's stream pushes new values.
type Snapshot = { data?: unknown; error?: string };
export type QueryAtom = {
  key: string;
  get(): Snapshot;
  subscribe(listener: () => void): () => void;
};

const atoms = new Map<string, QueryAtom>();
const refreshers = new Set<() => void>();
const refreshAll = () => refreshers.forEach((r) => r());

export function createAppClient() {
  const query = async <O>(reference: { name: string }, input: unknown, output: Schema<O>) =>
    output.parse(await send("query", reference.name, input));
  const mutate = async <O>(reference: { name: string }, input: unknown, output: Schema<O>) => {
    try {
      return output.parse(await send("mutate", reference.name, input));
    } finally {
      refreshAll();
    }
  };
  const queryAtom = (reference: { name: string }, input: unknown, output: Schema<unknown>): QueryAtom => {
    const key = JSON.stringify([reference.name, input]);
    const existing = atoms.get(key);
    if (existing) return existing;
    let snapshot: Snapshot = {};
    const listeners = new Set<() => void>();
    const load = () =>
      query(reference, input, output).then(
        (data) => {
          snapshot = { data };
          listeners.forEach((l) => l());
        },
        (error: Error) => {
          snapshot = { ...snapshot, error: error.message };
          listeners.forEach((l) => l());
        },
      );
    const atom: QueryAtom = {
      key,
      get: () => snapshot,
      subscribe(listener) {
        listeners.add(listener);
        if (listeners.size === 1) {
          refreshers.add(load);
          void load();
        }
        return () => {
          listeners.delete(listener);
          if (listeners.size === 0) refreshers.delete(load);
        };
      },
    };
    atoms.set(key, atom);
    return atom;
  };
  return { query, mutate, queryAtom, dispose: async () => {} };
}
