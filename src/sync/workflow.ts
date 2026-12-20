/**
 * Sync's background work, each piece a workflow started after the write or
 * delivery that calls for it, so no tool or webhook waits on GitHub:
 *
 *   SendReply     one queued reply, retried with backoff up to five attempts
 *   MirrorChange  an edit or delete of a reply already on GitHub, one attempt
 *   SyncRepo      a linked repository's webhook (when it has none) and its
 *                 Vouch list, after `sync.link` or a push touching the list
 *   DropHook      an unlinked repository's webhook at GitHub
 *
 * Every activity reads in one short transaction, calls GitHub with none open,
 * and records in another. The `GitHubSync` service is how tools and the
 * webhook start them; the hourly sweep (sweep.ts) restarts what never ran.
 */
import { Clock, Context, Duration, Effect, Layer, Schema, type Redacted } from "effect";
import { HttpClient } from "effect/http";
import { Activity, DurableClock, Workflow, WorkflowEngine } from "effect/workflow";
import { Db } from "../db.ts";
import { currentGitHub, githubAccountById, NOT_LINKED, type Via } from "./github.ts";
import { deleteHook, setUpHook } from "./hooks.ts";
import { claimFreshSends, FRESH_SQL, MAX_SEND_ATTEMPTS, mirrorChange, mirrorTarget, sendAttempt, sendDelayMs } from "./outbound.ts";
import { hookSecret } from "./settings.ts";
import { refreshVouchList } from "./vouch.ts";

export const SendReply = Workflow.make("SendReply", {
  payload: { id: Schema.String, startedAt: Schema.Finite },
  success: Schema.String,
  idempotencyKey: ({ id, startedAt }) => `${id}:${startedAt}`,
});

export const MirrorChange = Workflow.make("MirrorChange", {
  payload: { id: Schema.String, change: Schema.Literals(["edit", "delete"]), revision: Schema.Finite },
  idempotencyKey: ({ id, change, revision }) => `${id}:${change}:${revision}`,
});

export const SyncRepo = Workflow.make("SyncRepo", {
  payload: { repo: Schema.String, key: Schema.String },
  idempotencyKey: ({ repo, key }) => `${repo}:${key}`,
});

export const DropHook = Workflow.make("DropHook", {
  payload: { repo: Schema.String, hookId: Schema.Finite, accountId: Schema.String },
  idempotencyKey: ({ repo, hookId }) => `${repo}:${hookId}`,
});

type Running = WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance | HttpClient.HttpClient;

const sendStep = (db: Db, id: string, n: number): Effect.Effect<string, never, Running> =>
  Activity.make({ name: "send", success: Schema.String, execute: Effect.flatMap(currentGitHub, (via) => sendAttempt(db, via, id)) }).pipe(
    Effect.provideService(Activity.CurrentAttempt, n),
    Effect.flatMap((status) =>
      status === "pending" && n < MAX_SEND_ATTEMPTS
        ? DurableClock.sleep({ name: `pause-${n}`, duration: Duration.millis(sendDelayMs(n)) }).pipe(Effect.andThen(sendStep(db, id, n + 1)))
        : Effect.succeed(status),
    ),
  );

const SendReplyLive = SendReply.toLayer(({ id }) => Effect.flatMap(Db, (db) => sendStep(db, id, 1)));

const MirrorChangeLive = MirrorChange.toLayer(({ id, change }) =>
  Activity.make({
    name: "mirror",
    execute: Effect.gen(function* () {
      yield* mirrorChange(yield* Db, yield* currentGitHub, id, change);
    }),
  }),
);

const SyncRepoLive = SyncRepo.toLayer(({ repo }) =>
  Effect.gen(function* () {
    const db = yield* Db;
    yield* Activity.make({
      name: "hook",
      execute: Effect.gen(function* () {
        yield* setUpHook(db, yield* currentGitHub, yield* hookSecret, repo);
      }),
    });
    yield* Activity.make({ name: "vouch", execute: Effect.flatMap(currentGitHub, (via) => refreshVouchList(db, via, repo)) });
  }),
);

const DropHookLive = DropHook.toLayer(({ repo, hookId, accountId }) =>
  Activity.make({
    name: "drop",
    execute: Effect.gen(function* () {
      // The account that registered it; another linked one can delete it too.
      const via: Via = (yield* githubAccountById(accountId)) ?? (yield* currentGitHub);
      yield* deleteHook(via, repo, hookId).pipe(
        Effect.catch((error) => Effect.logWarning(`Couldn't delete the webhook of ${repo} at GitHub: ${error.message}`)),
      );
    }),
  }),
);

export const SyncWorkflowsLive = Layer.mergeAll(SendReplyLive, MirrorChangeLive, SyncRepoLive, DropHookLive);

/** How tools and the webhook reach GitHub and start sync's workflows. */
export interface Syncer {
  /** The account to call GitHub through now, or why there's none. */
  readonly via: Effect.Effect<Via>;
  /** The secret the board signs its repository webhooks with. */
  readonly secret: Effect.Effect<Redacted.Redacted<string> | undefined>;
  /** Start sending the replies a write queued, after its transaction. */
  readonly send: (db: Db) => Effect.Effect<void>;
  /** Change a reply's copy on GitHub after an edit or delete, when it has one there. */
  readonly mirror: (db: Db, id: string, change: "edit" | "delete") => Effect.Effect<void>;
  /** Make sure a repository's webhook exists, then reread its Vouch list. */
  readonly syncRepo: (repo: string, key: string) => Effect.Effect<void>;
  /** Delete an unlinked repository's webhook. */
  readonly dropHook: (repo: string, hookId: number, accountId: string) => Effect.Effect<void>;
}

/** No GitHub at all: what a board gets without the app's service. */
export const NO_SYNC: Syncer = {
  via: Effect.succeed(NOT_LINKED),
  secret: Effect.succeed(undefined),
  send: () => Effect.void,
  mirror: () => Effect.void,
  syncRepo: () => Effect.void,
  dropHook: () => Effect.void,
};

export const GitHubSync = Context.Reference<Syncer>("board/GitHubSync", { defaultValue: () => NO_SYNC });

/** Whether a `via` is an account, or Executor couldn't say (which counts as linked, as for risk). */
export const isLinked = (via: Via) => typeof via !== "string" || via !== NOT_LINKED;

const started = (what: string) => <R>(effect: Effect.Effect<unknown, unknown, R>) =>
  effect.pipe(
    Effect.asVoid,
    Effect.catchCause((cause) => Effect.logWarning(`Couldn't start ${what}; the hourly sweep will`, cause)),
  );

export const GitHubSyncLive = Layer.effect(GitHubSync)(
  Effect.gen(function* () {
    const services = yield* Effect.context<WorkflowEngine.WorkflowEngine | HttpClient.HttpClient>();
    const run = <A, E>(effect: Effect.Effect<A, E, WorkflowEngine.WorkflowEngine | HttpClient.HttpClient>) => Effect.provide(effect, services);
    const syncer: Syncer = {
      via: run(currentGitHub),
      secret: hookSecret,
      send: (db) =>
        run(
          Effect.gen(function* () {
            // Most writes queue nothing: look before opening a transaction.
            if (!(yield* db.first(`SELECT 1 FROM sync_outbox WHERE ${FRESH_SQL} LIMIT 1`))) return;
            const rows = yield* db.transaction(Effect.flatMap(Clock.currentTimeMillis, (now) => claimFreshSends(db, now)));
            yield* Effect.forEach(rows, (row) => started(`sending ${row.id}`)(SendReply.execute(row, { discard: true })), { discard: true });
          }).pipe(Effect.orDie),
        ),
      mirror: (db, id, change) =>
        run(
          Effect.gen(function* () {
            const target = yield* mirrorTarget(db, id);
            if (!target) return;
            yield* started(`mirroring ${id}`)(MirrorChange.execute({ id, change, revision: target.revision }, { discard: true }));
          }).pipe(Effect.orDie),
        ),
      syncRepo: (repo, key) => run(started(`syncing ${repo}`)(SyncRepo.execute({ repo, key }, { discard: true }))),
      dropHook: (repo, hookId, accountId) => run(started(`dropping ${repo}'s webhook`)(DropHook.execute({ repo, hookId, accountId }, { discard: true }))),
    };
    return syncer;
  }),
);
