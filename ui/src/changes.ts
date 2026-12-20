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

const CHANGES_PATH = "/_executor/changes";

export function followChanges(client: QueryClient): () => void {
  if (typeof EventSource === "undefined") return () => {};
  let owed = false;
  const flush = () => {
    if (!owed || client.isFetching() > 0) return;
    owed = false;
    void client.invalidateQueries();
  };
  const changed = () => {
    owed = true;
    flush();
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
    source.close();
    unsubscribe();
  };
}
