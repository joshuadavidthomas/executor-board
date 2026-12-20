/**
 * The hourly GitHub sweep: what sync's workflows and webhooks didn't finish.
 * It rereads Vouch lists not read in the last hour, retries webhooks that
 * failed to register, and restarts replies whose workflow never ran. With
 * nothing linked it reads a few rows and stops.
 */
import { Clock, Effect } from "effect";
import type { Db } from "../db.ts";
import { reposWithoutHook, setUpHook } from "./hooks.ts";
import { releaseStaleSends } from "./outbound.ts";
import { dueVouchLists, refreshVouchList } from "./vouch.ts";
import type { Syncer } from "./workflow.ts";

export const sweepGitHub = (db: Db, sync: Syncer) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const via = yield* sync.via;
    const lists = yield* dueVouchLists(db, now);
    for (const repo of lists) yield* refreshVouchList(db, via, repo);
    const hooks = yield* reposWithoutHook(db);
    if (hooks.length) {
      const secret = yield* sync.secret;
      for (const repo of hooks) yield* setUpHook(db, via, secret, repo);
    }
    yield* db.transaction(releaseStaleSends(db, now));
    yield* sync.send(db);
    return { lists: lists.length, hooks: hooks.length };
  });
