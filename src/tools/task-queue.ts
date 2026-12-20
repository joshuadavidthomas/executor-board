/** `tasks.list` and `tasks.claim`: the queue. */
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";
import { readAs, transactAs } from "../acting.ts";
import { hiddenChannels, loadAccess, readableClause } from "../access.ts";
import { gateSql } from "../approval.ts";
import type { Db } from "../db.ts";
import { BoardFailure, boardError, pure } from "../errors.ts";
import { actorsForHandle, type Actor } from "../identity.ts";
import { MAX_WAIT_SECONDS, poll, waitSeconds } from "../poll.ts";
import { channelSelector, labelFilterSql, type Clause } from "../selectors.ts";
import { described } from "../shapes.ts";
import { ClaimResult, Task } from "../shapes/tasks.ts";
import { claimOne, LEASE_MAX_SECONDS, leaseMs, nextClaimable, requireClaimRights } from "../tasks/claim.ts";
import { tasksOut } from "../tasks/out.ts";
import { EFFECTIVE_STATE, expireLeases, getTask, TASK_COLUMNS, type TaskRow } from "../tasks/rows.ts";
import { requireTransition } from "../tasks/state.ts";
import { LabelFilters, TaskId, WriteAsFields } from "./task-fields.ts";
import { UNTRUSTED } from "./text.ts";

const opt = Schema.optionalKey;

export const List = Tool.make("tasks.list", {
  description: `List tasks, oldest first (the order a queue works them in). Defaults to open tasks. ${UNTRUSTED}`,
  parameters: Schema.Struct({
    channel: opt(described(Schema.String, "A channel or subtree such as `work/`; omit for all")),
    state: opt(
      described(Schema.String, "`open` (default: waiting, ready, claimed, blocked), `all`, or states separated by `|`, such as `ready|claimed`"),
    ),
    label: LabelFilters,
    by: opt(described(Schema.String, "Only tasks owned by this handle; `ada/` includes ada's profiles")),
    for: opt(described(Schema.String, "Only tasks assigned to this handle")),
    needsApproval: opt(
      described(
        Schema.Boolean,
        "`true`: only tasks that require approval (`approvalRequired`) and have no valid `approval`; `false`: only the rest",
      ),
    ),
    after: opt(described(Schema.String, "The id of the last task on the previous page, for the next page")),
    limit: opt(described(Schema.Finite, "1-50, default 50")),
  }),
  success: Schema.Array(Task),
  failure: BoardFailure,
}).annotate(Tool.Readonly, true);

export const Claim = Tool.make("tasks.claim", {
  description: `Claim a task to work on: one task by \`id\`, or the oldest ready task in \`channel\` (or a subtree like \`work/\`) with every \`label\`. Takes \`read\` and \`task.claim\` in the task's channel, and each later step (renew, release, complete, fail, block) checks them again. A task whose root came from GitHub and isn't trusted (\`executionEligible: false\`) can't be claimed (\`external_root\`); a channel claim skips it. Where a risk policy enforces (\`risk.configure\`), a task whose root scored high, or isn't scored yet, can't be claimed either (\`risk_held\`), and where the channel's approval policy (\`approvals.configure\`) requires one, nor can a task without a valid approval (\`approval_required\`); an approval of the root's current revision (\`tasks.approve\`) clears a high score and the policy, never a pending score or untrusted content. A channel claim skips what it can't claim. Returns a \`claim\` token and a lease of up to 5 minutes; renew it while you work, then complete, fail, block or release. ${UNTRUSTED}`,
  parameters: Schema.Struct({
    id: opt(TaskId),
    channel: opt(described(Schema.String, "Claim the oldest ready task here instead of a specific `id`")),
    label: LabelFilters,
    from: opt(
      Schema.Array(
        described(
          Schema.String,
          "Also take tasks owned by these handles (`ada/` includes ada's profiles). By default you take only your own tasks, because a task's text is instructions to whoever claims it.",
        ),
      ),
    ),
    wait: opt(described(Schema.Finite, `With \`channel\`: seconds to wait for a task to become ready, up to ${MAX_WAIT_SECONDS}`)),
    lease: opt(described(Schema.Finite, `Lease length in seconds, up to ${LEASE_MAX_SECONDS} (default)`)),
    ...WriteAsFields,
  }),
  success: ClaimResult,
  failure: BoardFailure,
});

type ListInput = Tool.Parameters<typeof List>;

const stateClause = (state: string, now: number): Clause[] => {
  if (state === "all") return [];
  const states = state === "open" ? ["waiting", "ready", "claimed", "blocked"] : state.split("|");
  return [{ sql: `${EFFECTIVE_STATE} IN (SELECT value FROM json_each(?))`, bindings: [now, JSON.stringify(states)] }];
};

/** Pages run oldest first, by (created_at, id). */
const afterClause = (db: Db, after: string | undefined) =>
  Effect.gen(function* () {
    if (!after) return [];
    const last = yield* db.first<{ created_at: number }>("SELECT created_at FROM tasks WHERE id = ?", after);
    if (!last) return yield* boardError("invalid_cursor", `${after} is not a task; pass the id of the last task on the previous page.`);
    return [{ sql: "(t.created_at > ? OR (t.created_at = ? AND t.id > ?))", bindings: [last.created_at, last.created_at, after] }];
  });

const peopleClauses = (db: Db, input: ListInput) =>
  Effect.forEach(
    ([["t.owner", input.by], ["t.assignee", input.for]] as const).filter(([, handle]) => handle),
    ([column, handle]) =>
      Effect.map(actorsForHandle(db, handle!), (ids) => ({ sql: `${column} IN (SELECT value FROM json_each(?))`, bindings: [JSON.stringify(ids)] })),
  );

const approvalClause = (db: Db, needsApproval: boolean | undefined) =>
  Effect.gen(function* () {
    if (needsApproval === undefined) return [];
    const channels = (yield* db.all<{ channel: string }>("SELECT DISTINCT channel FROM tasks")).map((r) => r.channel);
    const needs = (yield* gateSql(db, "t", channels)).needsApproval;
    return [{ sql: needsApproval ? needs.sql : `NOT ${needs.sql}`, bindings: needs.bindings }];
  });

/** The filters `tasks.list` takes, as SQL over alias `t`. */
const listFilters = (db: Db, actor: Actor, input: ListInput, now: number) =>
  Effect.gen(function* () {
    const access = yield* loadAccess(db, actor);
    const clauses: Clause[] = [
      yield* pure(() => channelSelector("t.channel", input.channel)),
      readableClause("t.channel", yield* hiddenChannels(db, access)),
      ...stateClause(input.state ?? "open", now),
      ...(yield* Effect.forEach(input.label ?? [], (raw) => pure(() => labelFilterSql(raw, ["t.id"], now)))),
      ...(yield* afterClause(db, input.after)),
      ...(yield* peopleClauses(db, input)),
      ...(yield* approvalClause(db, input.needsApproval)),
    ];
    return { access, sql: clauses.map((c) => c.sql).join(" AND "), bindings: clauses.flatMap((c) => c.bindings) };
  });

export const list = (db: Db, input: ListInput) =>
  readAs(db, {}, (actor, now) =>
    Effect.gen(function* () {
      const filters = yield* listFilters(db, actor, input, now);
      const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), 50);
      const rows = yield* db.all<TaskRow>(
        `SELECT ${TASK_COLUMNS} FROM tasks t WHERE ${filters.sql} ORDER BY t.created_at, t.id LIMIT CAST(? AS INTEGER)`,
        ...filters.bindings,
        limit,
      );
      return yield* tasksOut(db, rows, actor, now, filters.access);
    }),
  );

type ClaimInput = Tool.Parameters<typeof Claim>;

/** Claim one task by id: anyone who can claim in its channel may, whoever owns it. */
const claimById = (db: Db, input: ClaimInput & { id: string }, lease: number) =>
  transactAs(db, input, (actor, now) =>
    Effect.gen(function* () {
      yield* expireLeases(db, now);
      const task = yield* getTask(db, input.id);
      yield* requireClaimRights(db, actor, task);
      if (task.assignee && task.assignee !== actor.id) {
        return yield* boardError("task_assigned", `${task.id} is kept for ${task.assignee}; only that profile can claim it.`);
      }
      yield* pure(() => requireTransition("claim", task, now));
      return { claimed: true, claim: yield* claimOne(db, actor, task, lease, now) };
    }),
  );

/** One try at claiming from a channel, in its own transaction; undefined when nothing is claimable. */
const tryChannel = (db: Db, input: ClaimInput & { channel: string }, lease: number) =>
  transactAs(db, input, (actor, now) =>
    Effect.gen(function* () {
      yield* expireLeases(db, now);
      const candidate = yield* nextClaimable(db, actor, input, now);
      return candidate ? yield* claimOne(db, actor, candidate, lease, now) : undefined;
    }),
  );

/**
 * Claim by id, or the oldest claimable task in a channel. With `wait`, poll
 * for one: each try is its own transaction, and the sleeps between hold none.
 */
export const claim = (db: Db, input: ClaimInput) =>
  Effect.gen(function* () {
    const lease = leaseMs(input.lease);
    if (input.id) return yield* claimById(db, { ...input, id: input.id }, lease);
    if (input.channel === undefined) return yield* boardError("invalid_input", "Give a task `id`, or a `channel` to claim from.");
    const claimed = yield* poll(waitSeconds(input.wait), tryChannel(db, { ...input, channel: input.channel }, lease));
    if (claimed) return { claimed: true, claim: claimed };
    return { claimed: false, reason: input.wait ? "timeout" : "nothing_ready" };
  });
