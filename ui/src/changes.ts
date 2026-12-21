/**
 * Executor's change stream (`/_executor/changes`, server-sent events; see
 * apps/page): a `change` each time a call wrote to the app's tables, from
 * this page, another member's, or an agent over MCP, and a `deployed` when a
 * new version takes traffic. A change marks every query stale, so whatever is
 * shown fetches again. A change that arrives while a fetch is in flight waits
 * for it to finish and refreshes once more, so a read that started before the
 * write can't leave the page behind, and a burst of changes costs one refresh.
 */
import type { QueryClient } from "@tanstack/react-query";
import { refreshes } from "./cache.ts";

const CHANGES_PATH = "/_executor/changes";

/** How long a write patched into the cache waits for its change notice before refetching anyway. */
const NOTICE_GRACE_MS = 3000;

/** Ends a write: says whether its result was applied to the cache. */
export type EndWrite = (applied: boolean) => void;

let tracker: { begin: () => EndWrite } | undefined;

/**
 * Start one of this tab's writes. Change notices that arrive while it's in
 * flight wait for it: its notice can come before its response, and a refetch
 * then would race the patch its result makes. When it ends, a result applied
 * to the cache (`cache.ts`) refetches once, at its notice (or after a moment
 * if none comes); one that wasn't refetches at once.
 */
export function beginWrite(client: QueryClient): EndWrite {
  return tracker?.begin() ?? (() => void client.invalidateQueries({ predicate: refreshes }));
}

export function followChanges(client: QueryClient): () => void {
  if (typeof EventSource === "undefined") return () => {};
  let owed = false;
  let writing = 0;
  let heard = false;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    if (!owed || client.isFetching() > 0) return;
    owed = false;
    void client.invalidateQueries({ predicate: refreshes });
  };
  const settle = () => {
    clearTimeout(waiting);
    waiting = undefined;
    owed = true;
    flush();
  };
  const changed = () => {
    if (writing > 0) heard = true;
    else settle();
  };
  tracker = {
    begin: () => {
      writing++;
      return (applied) => {
        writing--;
        const noticed = heard;
        if (writing === 0) heard = false;
        if (!applied || noticed) settle();
        else waiting ??= setTimeout(settle, NOTICE_GRACE_MS);
      };
    },
  };
  const unsubscribe = client.getQueryCache().subscribe((event) => {
    if (event.type === "updated") flush();
  });
  const source = new EventSource(CHANGES_PATH);
  let opened = false;
  // After a reconnect the page may have missed a change.
  source.addEventListener("open", () => {
    if (opened) changed();
    opened = true;
  });
  source.addEventListener("change", changed);
  source.addEventListener("deployed", () => location.reload());
  return () => {
    clearTimeout(waiting);
    tracker = undefined;
    source.close();
    unsubscribe();
  };
}
