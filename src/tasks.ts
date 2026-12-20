import {
  array,
  boolean,
  mutation,
  number,
  object,
  query,
  record,
  router,
  string,
  type MutationContext,
  type SqlReader,
} from "apps";
import {
  appendEvent,
  channelSelector,
  getMessageRow,
  hydrate,
  hydrateOne,
  labelFilterSql,
  messageRows,
  validateChannel,
  type ActorRef,
  type Message,
} from "./board.js";
import { account, As, transactAs, BOARD_ACTOR, LabelFilters, sleep, UNTRUSTED, type M, type Q } from "./common.js";
import { BoardError } from "./errors.js";
import {
  can,
  canClaimIn,
  hiddenChannels,
  loadAccess,
  principalOf,
  readableClause,
  requireAccess,
  requireClaimRights,
  type Access,
} from "./access.js";
import { approvalPolicyFor, gate, gateSql, taskGate, validApprovals } from "./approval.js";
import { actorsForHandle, canModify, describeActor, normalizeProfile, type Actor } from "./identity.js";
import { deliverTask } from "./inbox.js";
import { emitPosted, insertMessage, startThread, type WriteInput } from "./messages.js";
import { requireTrustedRoot } from "./trust.js";
import { policyFor, queueRisk } from "./risk.js";
import { startScoring } from "./risk-tools.js";
import type { requirements } from "./requirements.js";
import * as S from "./schema.js";
import {
  claimLost,
  effectiveState,
  effectiveStateSql,
  leaseLapsed,
  leaseLapsedSql,
  permits,
  requireTransition,
  targetState,
  TRANSITIONS,
  type TaskAction,
  type TaskState,
} from "./task-state.js";

const LEASE_MAX_SECONDS = 300;
const MAX_WAIT_SECONDS = 240;
/** One write creates at most this much: each task, label, file and prerequisite counts one. */
const MAX_WRITE = 15;

type TaskRow = {
  id: string;
  channel: string;
  owner: string;
  assignee: string | null;
  state: string;
  holder: string | null;
  claim_id: string | null;
  lease_until: number | null;
  result: string | null;
  reason: string | null;
  block_kind: string | null;
  created_at: number;
  updated_at: number;
};

const TASK_COLUMNS =
  "id, channel, owner, assignee, state, holder, claim_id, lease_until, result, reason, block_kind, created_at, updated_at";

/** Over the alias `t`, with now bound as `?`. */
const EFFECTIVE_STATE = effectiveStateSql("t", "?");

/** Count tasks by effective state; a lapsed claim counts as ready. */
export function taskCounts(sql: SqlReader, hidden: string[] = []): Record<string, number> {
  const counts: Record<string, number> = {};
  const readable = readableClause("t.channel", hidden);
  for (const r of sql
    .exec<{ state: string; n: number }>(
      `SELECT ${EFFECTIVE_STATE} AS state, COUNT(*) AS n FROM tasks t WHERE ${readable.sql} GROUP BY 1`,
      Date.now(),
      ...readable.bindings,
    )
    .toArray())
    counts[r.state] = (counts[r.state] ?? 0) + r.n;
  return counts;
}

function findTask(sql: SqlReader, id: string): TaskRow | undefined {
  const row = getMessageRow(sql, id);
  return sql.exec<TaskRow>(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = ?`, row.re ?? row.id).toArray()[0];
}

function getTask(sql: SqlReader, id: string): TaskRow {
  const task = findTask(sql, id);
  if (!task) throw new BoardError("not_a_task", `${id} is not in a task's thread. Make one with tasks.create.`);
  return task;
}

function incompleteNeeds(sql: SqlReader, id: string): number {
  return sql
    .exec<{ n: number }>(
      `SELECT COUNT(*) AS n FROM task_needs n LEFT JOIN tasks t ON t.id = n.needs_id
       WHERE n.task_id = ? AND (t.state IS NULL OR t.state != 'completed')`,
      id,
    )
    .one().n;
}

/**
 * Move a task by `action` to the state its transition names, keep its
 * board.task label in step, and log the change. The only writer of task state;
 * callers check the action is allowed first (see `requireTransition`).
 */
function transition(
  sql: SqlReader,
  task: TaskRow,
  action: TaskAction,
  patch: Partial<Omit<TaskRow, "state">>,
  actor: Actor,
  payload: Record<string, unknown> = {},
): TaskRow {
  const type = TRANSITIONS[action].event;
  const state = targetState(action, task.state, () => resumeState(sql, task));
  const next: TaskRow = { ...task, ...patch, state, updated_at: Date.now() };
  sql.exec(
    `UPDATE tasks SET assignee = ?, state = ?, holder = ?, claim_id = ?, lease_until = ?, result = ?, reason = ?,
       block_kind = ?, updated_at = ? WHERE id = ?`,
    next.assignee,
    next.state,
    next.holder,
    next.claim_id,
    next.lease_until,
    next.result,
    next.reason,
    next.block_kind,
    next.updated_at,
    next.id,
  );
  setStateLabel(sql, next.id, next.state);
  appendEvent(sql, {
    type,
    actor,
    channel: next.channel,
    messageId: next.id,
    threadId: next.id,
    // `from` lets a `board.task=…` filter match the state a task left.
    payload: { state: next.state, ...(task.state !== next.state && type !== "task.created" ? { from: task.state } : {}), ...payload },
    // A renewed lease is bookkeeping, not activity in the thread.
    bump: type !== "task.renewed",
  });
  return next;
}

/** Keep the root's board.task label in step; a deleted root keeps no labels. */
function setStateLabel(sql: SqlReader, id: string, state: string) {
  sql.exec(
    `INSERT INTO labels (message_id, key, value)
     SELECT ?, 'board.task', ? WHERE EXISTS (SELECT 1 FROM messages WHERE id = ? AND deleted_at IS NULL)
     ON CONFLICT (message_id, key) DO UPDATE SET value = excluded.value`,
    id,
    state,
    id,
  );
}

const CLAIM_CLEARED = { holder: null, claim_id: null, lease_until: null } as const;

/** Record lapsed leases as ready again. Returns how many lapsed. */
function expireLeases(sql: SqlReader, now: number): number {
  const lapsed = sql
    .exec<TaskRow>(`SELECT ${TASK_COLUMNS} FROM tasks WHERE ${leaseLapsedSql("tasks", "?")}`, now)
    .toArray();
  for (const task of lapsed) expire(sql, task);
  return lapsed.length;
}

/** Record one lapsed claim as ready. */
const expire = (sql: SqlReader, task: TaskRow) =>
  transition(sql, task, "expire", CLAIM_CLEARED, BOARD_ACTOR, { holder: task.holder });

/** Back to ready, or waiting while a prerequisite hasn't completed. */
const resumeState = (sql: SqlReader, task: TaskRow): TaskState => (incompleteNeeds(sql, task.id) > 0 ? "waiting" : "ready");

/** Completing a task readies the tasks that waited only for it. */
function readyDependents(sql: SqlReader, completedId: string, actor: Actor) {
  const waiting = sql
    .exec<TaskRow>(
      `SELECT ${TASK_COLUMNS} FROM tasks WHERE state = 'waiting'
       AND id IN (SELECT task_id FROM task_needs WHERE needs_id = ?)`,
      completedId,
    )
    .toArray();
  for (const task of waiting) {
    if (incompleteNeeds(sql, task.id) === 0) {
      transition(sql, task, "ready", {}, actor, { after: completedId });
      deliverTask(sql, task, "ready", actor);
    }
  }
}

/** A task's owner manages it, and so does anyone with `manage` in its channel. */
function requireOwner(sql: SqlReader, actor: Actor, task: TaskRow) {
  if (canModify(actor, task.owner) || can(loadAccess(sql, actor), task.channel, "manage")) return;
  throw new BoardError(
    "task_not_owned",
    `Only the task's owner (${task.owner}), its principal, or someone with manage in #${task.channel} can do that.`,
  );
}

type ClaimAction = "renew" | "release" | "complete" | "fail" | "block";
type OwnerAction = "hold" | "unblock" | "reopen" | "cancel" | "assign" | "needs";

/**
 * A claim that is over can't change the task: `action` takes a live claim, and
 * this one. Each step checks the holder may still claim in the task's channel,
 * so revoking `read` or `task.claim` stops a claim at its next step.
 */
function requireClaim(sql: SqlReader, action: ClaimAction, actor: Actor, task: TaskRow, claim: string, now: number) {
  requireTransition(action, task, now);
  if (task.claim_id !== claim) throw new BoardError(...claimLost(task));
  if (task.holder !== actor.id) {
    throw new BoardError("claim_not_held", `${task.id} is held by ${task.holder}, not ${actor.id}. Use the same \`as\` you claimed with.`);
  }
  requireClaimRights(sql, actor, task);
}

function leaseMs(seconds: number | undefined): number {
  return Math.min(Math.max(Math.trunc(seconds ?? LEASE_MAX_SECONDS), 10), LEASE_MAX_SECONDS) * 1000;
}

/** The actor id for one of the owner's profiles. */
function profileOf(sql: SqlReader, owner: string, rawProfile: string): string {
  const ownerRow = sql
    .exec<{ principal: string }>("SELECT principal FROM actors WHERE id = ?", owner)
    .one();
  const principal = sql
    .exec<{ handle: string }>("SELECT handle FROM actors WHERE id = ?", ownerRow.principal)
    .one();
  const profile = normalizeProfile(rawProfile);
  const id = `${ownerRow.principal}+${profile}`;
  const now = Date.now();
  // Introduce the profile so its handle shows and mentions of it resolve.
  sql.exec(
    `INSERT INTO actors (id, principal, profile, handle, handle_lower, display_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?) ON CONFLICT (id) DO NOTHING`,
    id,
    ownerRow.principal,
    profile,
    `${principal.handle}/${profile}`,
    `${principal.handle}/${profile}`,
    now,
    now,
  );
  return id;
}

/** Replace what a task waits for. A prerequisite is any task the actor can read. */
function setNeeds(sql: SqlReader, actor: Actor, taskId: string, needs: readonly string[]) {
  sql.exec("DELETE FROM task_needs WHERE task_id = ?", taskId);
  const access = loadAccess(sql, actor);
  for (const raw of needs) {
    const needed = getTask(sql, raw);
    requireAccess(sql, actor, needed.channel, "read", access);
    if (needed.id === taskId) throw new BoardError("invalid_needs", "A task can't wait for itself.");
    if (dependsOn(sql, needed.id, taskId)) {
      throw new BoardError("invalid_needs", `${needed.id} already waits for ${taskId}; that would be a cycle.`);
    }
    sql.exec("INSERT OR IGNORE INTO task_needs (task_id, needs_id) VALUES (?, ?)", taskId, needed.id);
  }
}

function dependsOn(sql: SqlReader, from: string, target: string): boolean {
  return (
    sql
      .exec(
        `WITH RECURSIVE up(id) AS (
           SELECT needs_id FROM task_needs WHERE task_id = ?
           UNION SELECT n.needs_id FROM task_needs n JOIN up ON n.task_id = up.id)
         SELECT 1 FROM up WHERE id = ? LIMIT 1`,
        from,
        target,
      )
      .toArray().length > 0
  );
}

/** Make the thread rooted at `id` a task. */
function createTaskRow(
  sql: SqlReader,
  actor: Actor,
  id: string,
  channel: string,
  needs: readonly string[],
  forProfile: string | undefined,
): TaskRow {
  const now = Date.now();
  requireAccess(sql, actor, channel, "task.create");
  if (forProfile) requireAccess(sql, actor, channel, "task.assign");
  const assignee = forProfile ? profileOf(sql, actor.id, forProfile) : null;
  sql.exec(
    `INSERT INTO tasks (id, channel, owner, assignee, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'ready', ?, ?)`,
    id,
    channel,
    actor.id,
    assignee,
    now,
    now,
  );
  setNeeds(sql, actor, id, needs);
  // A task's root is scored for risk, whether it's new or an existing thread made a task.
  queueRisk(sql, id, { task: true });
  const task = sql.exec<TaskRow>(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = ?`, id).one();
  const created = transition(sql, task, "create", {}, actor, {
    ...(needs.length ? { needs: [...needs] } : {}),
    ...(assignee ? { assignee } : {}),
  });
  if (assignee) deliverTask(sql, created, "assigned", actor);
  return created;
}

// ---------------------------------------------------------------------------
// Output

function actorRefs(sql: SqlReader, ids: string[]): Map<string, ActorRef> {
  const refs = new Map<string, ActorRef>();
  for (const a of sql
    .exec<{ id: string; handle: string; display_name: string | null }>(
      "SELECT id, handle, display_name FROM actors WHERE id IN (SELECT value FROM json_each(?))",
      JSON.stringify(ids),
    )
    .toArray()) {
    refs.set(a.id, { id: a.id, handle: a.handle, ...(a.display_name ? { displayName: a.display_name } : {}) });
  }
  return refs;
}

/** A prerequisite's state as `access` may see it; a lapsed claim reads as ready. */
function needState(n: { state: string | null; lease_until: number | null; channel: string | null }, access: Access, now: number): string {
  if (n.channel !== null && !can(access, n.channel, "read")) return "hidden";
  return effectiveState(n, now) ?? "missing";
}

function leaseOut(leaseUntil: number, now: number) {
  return {
    leaseUntil: new Date(leaseUntil).toISOString(),
    leaseSecondsLeft: Math.max(0, Math.round((leaseUntil - now) / 1000)),
  };
}

/** Tasks as `viewer` may see them: a prerequisite in a channel it can't read shows as `hidden`. */
export function tasksOut(sql: SqlReader, tasks: TaskRow[], viewer: Actor, access = loadAccess(sql, viewer)) {
  if (tasks.length === 0) return [];
  const now = Date.now();
  const ids = JSON.stringify(tasks.map((t) => t.id));
  const messages = new Map<string, Message>(
    hydrate(sql, messageRows(sql, "id IN (SELECT value FROM json_each(?))", ids), viewer.id).map((m) => [m.id, m]),
  );
  const needs = new Map<string, { id: string; state: string }[]>();
  for (const n of sql
    .exec<{ task_id: string; needs_id: string; state: string | null; lease_until: number | null; channel: string | null }>(
      `SELECT n.task_id, n.needs_id, t.state, t.lease_until, t.channel FROM task_needs n LEFT JOIN tasks t ON t.id = n.needs_id
       WHERE n.task_id IN (SELECT value FROM json_each(?))`,
      ids,
    )
    .toArray()) {
    needs.set(n.task_id, [...(needs.get(n.task_id) ?? []), { id: n.needs_id, state: needState(n, access, now) }]);
  }
  const approvals = validApprovals(sql, tasks.map((t) => t.id));
  const refs = actorRefs(sql, [
    ...tasks.flatMap((t) => [t.owner, ...(t.assignee ? [t.assignee] : []), ...(t.holder ? [t.holder] : [])]),
    ...[...approvals.values()].map((a) => a.approvedBy),
  ]);
  const ref = (id: string): ActorRef => refs.get(id) ?? { id, handle: id };
  return tasks.map((t) => {
    const state = effectiveState(t, now);
    const held = state === "claimed";
    const message = messages.get(t.id)!;
    const approval = approvals.get(t.id);
    return {
      id: t.id,
      channel: t.channel,
      state,
      owner: ref(t.owner),
      ...(t.assignee ? { assignee: ref(t.assignee) } : {}),
      ...(held && t.holder ? { holder: ref(t.holder) } : {}),
      ...(held && t.lease_until ? leaseOut(t.lease_until, now) : {}),
      ...(t.result !== null ? { result: t.result } : {}),
      ...(t.reason !== null ? { reason: t.reason } : {}),
      ...(t.block_kind !== null ? { blockKind: t.block_kind } : {}),
      needs: needs.get(t.id) ?? [],
      createdAt: new Date(t.created_at).toISOString(),
      updatedAt: new Date(t.updated_at).toISOString(),
      message,
      ...(message.labels[PROMOTED_FROM] ? { promotedFrom: message.labels[PROMOTED_FROM] } : {}),
      ...(message.risk ? { risk: message.risk } : {}),
      ...eligibility(sql, t, message, approval !== undefined),
      approval: approval
        ? { by: { ...ref(approval.approvedBy) }, at: new Date(approval.approvedAt).toISOString(), revision: approval.revision }
        : null,
    };
  });
}

/**
 * Whether a task's root may be executed (approval.ts's `gate`): board content
 * and trusted GitHub content may, unless risk or the channel's approval
 * policy holds it; claims refuse the same (`requireClaimRights`). Trusted
 * means trusted: approval is required for untrusted roots, roots an enforced
 * risk policy scored high (or couldn't score), and where the channel's policy
 * asks. Risk only adds holds: a low score never clears one.
 */
function eligibility(sql: SqlReader, task: TaskRow, message: Message, approved: boolean) {
  const { provenance } = message;
  const { blockedBy, approvalRequired } = gate({
    owner: task.owner,
    untrusted: provenance.origin === "github" && provenance.trust !== "trusted",
    risk: message.risk,
    revision: message.revision,
    riskPolicy: policyFor(sql, task.channel),
    require: approvalPolicyFor(sql, task.channel).require,
    approved,
  });
  return {
    provenance,
    executionEligible: blockedBy.length === 0,
    ...(blockedBy.length ? { blockedBy } : {}),
    approvalRequired,
  };
}

/** The label, and block schema, linking a promoted task's root to the synced thread it came from. */
const PROMOTED_FROM = "board.promoted_from";

const taskOut = (sql: SqlReader, task: TaskRow, viewer: Actor) => tasksOut(sql, [task], viewer)[0]!;

/** The task rooted at this thread, for `read`, or undefined. */
export function taskForThread(sql: SqlReader, root: string, viewer: Actor, access: Access) {
  const task = sql.exec<TaskRow>(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = ?`, root).toArray()[0];
  return task ? tasksOut(sql, [task], viewer, access)[0] : undefined;
}

// ---------------------------------------------------------------------------
// Hooks for message writes

/**
 * Deleting a task's root cancels the task, unless it completed (a failed task
 * is canceled too). Runs after the root's labels are gone, and adds none.
 */
export function onRootDeleted(sql: SqlReader, root: string, actor: Actor) {
  const task = sql.exec<TaskRow>(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = ?`, root).toArray()[0];
  if (!task || !permits("rootDeleted", task, Date.now())) return;
  transition(sql, task, "rootDeleted", { ...CLAIM_CLEARED, reason: "root message deleted" }, actor);
}

/** When someone other than the owner edits the root, hold the task so the owner can review it. */
export function onRootEdited(sql: SqlReader, root: string, actor: Actor) {
  const task = sql.exec<TaskRow>(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = ?`, root).toArray()[0];
  if (!task || !permits("rootEdited", task, Date.now()) || canModify(actor, task.owner)) return;
  transition(sql, task, "rootEdited", { ...CLAIM_CLEARED, reason: `root edited by ${actor.handle}`, block_kind: "edited" }, actor);
}

// ---------------------------------------------------------------------------
// Tools

const TaskId = string({ description: "The task's id (its root message id), or any message id in its thread" });
const ClaimToken = string({ description: "The `claim` token that `tasks.claim` returned" });
const Needs = array(string({ description: "A task id that must complete first, in a channel you can read" })).optional();
const TaskFiles = array(string({ description: "Ids of complete uploads from `files.upload` to attach" })).optional();
const TaskNoSync = boolean({ description: "Keep the task's thread off every synced platform" }).optional();
const For = string({
  description: "Keep the task for one of your profiles, such as `deployer`; only that profile can claim it",
}).optional();
/** What a new task thread takes beyond its place, text and labels. */
const NewTaskFields = { needs: Needs, for: For, noSync: TaskNoSync, idempotencyKey: string().optional(), as: As };

type Made = { actor: Actor; posted: string | null; task: TaskRow };

/**
 * Start a new thread in `channel` and make it a task. A retry with the same
 * idempotency key returns the task the key made, when `same` accepts it; a key
 * that made something else fails. `link` runs on the new root before it
 * becomes a task.
 */
function startTask(
  sql: SqlReader,
  actor: Actor,
  channel: string,
  write: WriteInput,
  spec: { needs?: readonly string[] | undefined; for?: string | undefined },
  same: (task: TaskRow) => boolean = () => true,
  link?: (id: string) => void,
): Made {
  const written = startThread(sql, actor, channel, { ...write, task: true });
  if (!written.created) {
    const existing = findTask(sql, written.id);
    if (existing && same(existing)) return { actor, posted: null, task: existing };
    throw new BoardError(
      "idempotency_key_reused",
      existing
        ? `The idempotency key "${write.idempotencyKey}" already made the task ${written.id}, from another thread; use a new key.`
        : `The idempotency key "${write.idempotencyKey}" already posted ${written.id}, which isn't a task; use a new key, or make it a task with \`id\`.`,
    );
  }
  link?.(written.id);
  return { actor, posted: written.id, task: createTaskRow(sql, actor, written.id, channel, spec.needs ?? [], spec.for) };
}

/**
 * Make a task in one transaction as the caller, after recording lapsed
 * leases; return it as its maker sees it, announcing a new root.
 */
async function makeTask(ctx: M, as: string | undefined, work: (sql: SqlReader, actor: Actor) => Made) {
  const made = transactAs(ctx, as, (sql, actor) => {
    expireLeases(sql, Date.now());
    return work(sql, actor);
  });
  const out = ctx.sql.transaction((sql) => taskOut(sql, made.task, made.actor));
  if (made.posted) emitPosted(ctx, made.actor, out.message);
  await startScoring(ctx);
  return out;
}

export const create = mutation(
  {
    description:
      "Create a task agents can claim: a new thread in `channel` with `text`, or make the existing thread `id` a task. Takes `task.create` in the channel (whoever created a channel has it there), and `task.assign` for `for`. A thread synced from GitHub becomes a task only if its root is trusted (`provenance.trust`); otherwise this fails with `external_root`: use `tasks.promote`.",
    input: object({
      channel: string({ description: "Channel for a new task thread" }).optional(),
      text: string({ description: "The work, as instructions for whoever claims it (Markdown)" }).optional(),
      id: string({
        description: "Instead of channel/text: make this existing thread a task, as it is (no labels, files, noSync or idempotencyKey)",
      }).optional(),
      labels: record(
        string({ description: "Route work: a worker can claim only tasks with given labels. Takes the `label` permission." }),
      ).optional(),
      files: TaskFiles,
      ...NewTaskFields,
    }),
    output: S.Task,
  },
  async (ctx: M, input) =>
    makeTask(ctx, input.as, (sql, actor) => {
      if (input.id) {
        const extra = (["channel", "text", "labels", "files", "noSync", "idempotencyKey"] as const).filter((k) => input[k] !== undefined);
        if (extra.length) {
          throw new BoardError(
            "invalid_input",
            `\`id\` makes an existing thread a task as it is; drop ${extra.map((k) => `\`${k}\``).join(", ")}, or create a new task with \`channel\` and \`text\`.`,
          );
        }
        const row = getMessageRow(sql, input.id);
        const root = row.re ?? row.id;
        if (findTask(sql, root)) throw new BoardError("task_exists", `${root} is already a task.`);
        const rootRow = getMessageRow(sql, root);
        requireAccess(sql, actor, rootRow.channel, "post");
        if (rootRow.deleted_at !== null) throw new BoardError("message_deleted", `${root} was deleted.`);
        requireTrustedRoot(sql, root, "convert");
        return { actor, posted: null, task: createTaskRow(sql, actor, root, rootRow.channel, input.needs ?? [], input.for) };
      }
      if (!input.channel || !input.text) {
        throw new BoardError("invalid_input", "Give `channel` and `text` for a new task, or `id` for an existing thread.");
      }
      const { text, labels, files, noSync, idempotencyKey } = input;
      return startTask(sql, actor, validateChannel(input.channel), { text, labels, files, noSync, idempotencyKey }, input);
    }),
);

export const promote = mutation(
  {
    description:
      "Write a task of your own from a thread synced in from GitHub, such as an issue by an author the repository doesn't trust, which can't become a task as it is (`external_root`). Read the thread, then write the work in `text`, in your words: the new task's root is yours, in `channel` (default: the thread's channel). It links back with a `board.promoted_from` block and the label `board.promoted_from=<thread id>`, and the original stays as it is. Refused for a thread whose root is denounced. Takes `read` where the thread is, `task.create` in the channel, and `task.assign` for `for`. With `idempotencyKey`, a retry returns the same task.",
    input: object({
      id: string({ description: "Any message id in a thread synced in from GitHub" }),
      text: string({ description: "The work, in your words, as instructions for whoever claims it (Markdown)" }),
      channel: string({ description: "Channel for the task; default the thread's channel" }).optional(),
      labels: record(string({ description: "Route work, as in `tasks.create`. Takes the `label` permission." })).optional(),
      ...NewTaskFields,
    }),
    output: S.Task,
  },
  async (ctx: M, input) =>
    makeTask(ctx, input.as, (sql, actor) => {
      const row = getMessageRow(sql, input.id);
      const source = hydrateOne(sql, row.re ?? row.id, actor.id);
      requireAccess(sql, actor, source.channel, "read");
      const { trust, repository, url } = source.provenance;
      if (trust === undefined) {
        throw new BoardError("not_synced", `${source.id} was written on the board; make it a task with tasks.create and \`id\`.`);
      }
      if (trust === "denounced") {
        throw new BoardError("denounced", `${source.id} is by an author ${repository ?? "the repository"}'s vouch list denounces; it can't be promoted.`);
      }
      const block = { schema: PROMOTED_FROM, version: 1, data: { id: source.id, ...(repository ? { repository } : {}), ...(url ? { url } : {}) } };
      const { text, labels, noSync, idempotencyKey } = input;
      return startTask(
        sql,
        actor,
        validateChannel(input.channel ?? source.channel),
        { text, labels, noSync, idempotencyKey, blocks: [block] },
        input,
        (task) => promotedFrom(sql, task.id) === source.id,
        (id) => sql.exec("INSERT INTO labels (message_id, key, value) VALUES (?, ?, ?)", id, PROMOTED_FROM, source.id),
      );
    }),
);

/** The synced thread a promoted task's root links back to. */
const promotedFrom = (sql: SqlReader, id: string) =>
  sql.exec<{ value: string }>("SELECT value FROM labels WHERE message_id = ? AND key = ?", id, PROMOTED_FROM).toArray()[0]?.value;

export const createMany = mutation(
  {
    description:
      "Create a plan of tasks in one channel in one write (takes `task.create` there, and `task.assign` for `for`), where later tasks can wait for earlier ones by `key`. With `idempotencyKey`, running the same plan again creates nothing. One write holds 15 units (14 with `idempotencyKey`): each task, label, file and prerequisite counts one. Split a longer plan into several calls, earliest tasks first, passing the ids an earlier call returned in `needs`; a ready task from an earlier call can be claimed before a later one lands.",
    input: object({
      channel: string(),
      tasks: array(
        object({
          key: string({ description: "Names this task for `needs` of later tasks in the plan" }).optional(),
          text: string(),
          labels: record(string()).optional(),
          needs: array(string({ description: "The `key` of an earlier task in this plan, or an existing task id" })).optional(),
          for: For,
          files: TaskFiles,
          noSync: TaskNoSync,
        }),
      ),
      idempotencyKey: string().optional(),
      as: As,
    }),
    output: array(S.Task),
  },
  async (ctx: M, input) => {
    if (input.tasks.length === 0) throw new BoardError("invalid_plan", "A plan needs at least one task.");
    const limit = input.idempotencyKey ? MAX_WRITE - 1 : MAX_WRITE;
    const units = input.tasks.reduce(
      (n, t) => n + 1 + Object.keys(t.labels ?? {}).length + (t.files?.length ?? 0) + (t.needs?.length ?? 0),
      0,
    );
    if (units > limit) {
      throw new BoardError(
        "plan_too_large",
        `This plan needs ${units} units and one write holds ${limit}${input.idempotencyKey ? " with an idempotency key" : ""}. Each task, label, file and prerequisite counts one. Create it in several calls, earliest tasks first, and pass the ids from earlier calls in \`needs\`.`,
      );
    }
    const result = transactAs(ctx, input.as, (sql, actor) => {
      expireLeases(sql, Date.now());
      if (input.idempotencyKey) {
        const plan = sql
          .exec<{ task_ids: string }>(
            "SELECT task_ids FROM task_plans WHERE owner = ? AND idempotency_key = ?",
            actor.id,
            input.idempotencyKey,
          )
          .toArray()[0];
        if (plan) {
          const ids = JSON.parse(plan.task_ids) as string[];
          const tasks = ids.map((id) => getTask(sql, id));
          const channel = validateChannel(input.channel);
          if (tasks.some((t) => t.channel !== channel)) {
            throw new BoardError(
              "idempotency_key_reused",
              `The idempotency key "${input.idempotencyKey}" already named a plan in another channel; use a new key.`,
            );
          }
          const access = loadAccess(sql, actor);
          for (const t of tasks) requireAccess(sql, actor, t.channel, "read", access);
          return { actor, created: false, tasks };
        }
      }
      const channel = validateChannel(input.channel);
      const access = requireAccess(sql, actor, channel, "post");
      if (input.tasks.some((t) => Object.keys(t.labels ?? {}).length)) requireAccess(sql, actor, channel, "label", access);
      sql.exec("INSERT OR IGNORE INTO channels (path, created_by, created_at) VALUES (?, ?, ?)", channel, actor.id, Date.now());
      const byKey = new Map<string, string>();
      const tasks: TaskRow[] = [];
      for (const [index, spec] of input.tasks.entries()) {
        if (spec.key !== undefined && byKey.has(spec.key)) throw new BoardError("invalid_plan", `Duplicate key "${spec.key}".`);
        const needs = (spec.needs ?? []).map((need) => {
          if (byKey.has(need)) return byKey.get(need)!;
          if (need.startsWith("msg_")) return need;
          throw new BoardError(
            "invalid_plan",
            `Task ${index + 1} needs "${need}", which is neither an earlier key in this plan nor a task id.`,
          );
        });
        const written = insertMessage(sql, actor, {
          channel,
          re: null,
          replyTo: null,
          text: spec.text,
          ...(spec.labels ? { labels: spec.labels } : {}),
          ...(spec.files ? { files: spec.files } : {}),
          ...(spec.noSync ? { noSync: true } : {}),
          task: true,
        });
        const task = createTaskRow(sql, actor, written.id, channel, needs, spec.for);
        if (spec.key !== undefined) byKey.set(spec.key, task.id);
        tasks.push(task);
      }
      if (input.idempotencyKey) {
        sql.exec(
          "INSERT INTO task_plans (owner, idempotency_key, task_ids, created_at) VALUES (?, ?, ?, ?)",
          actor.id,
          input.idempotencyKey,
          JSON.stringify(tasks.map((t) => t.id)),
          Date.now(),
        );
      }
      return { actor, created: true, tasks };
    });
    const out = ctx.sql.transaction((sql) => tasksOut(sql, result.tasks, result.actor));
    if (result.created) for (const task of out) emitPosted(ctx, result.actor, task.message);
    await startScoring(ctx);
    return out;
  },
);

export const list = query(
  {
    description: `List tasks, oldest first (the order a queue works them in). Defaults to open tasks. ${UNTRUSTED}`,
    input: object({
      channel: string({ description: "A channel or subtree such as `work/`; omit for all" }).optional(),
      state: string({
        description: "`open` (default: waiting, ready, claimed, blocked), `all`, or states separated by `|`, such as `ready|claimed`",
      }).optional(),
      label: LabelFilters,
      by: string({ description: "Only tasks owned by this handle; `ada/` includes ada's profiles" }).optional(),
      for: string({ description: "Only tasks assigned to this handle" }).optional(),
      needsApproval: boolean({
        description: "`true`: only tasks that require approval (`approvalRequired`) and have no valid `approval`; `false`: only the rest",
      }).optional(),
      after: string({ description: "The id of the last task on the previous page, for the next page" }).optional(),
      limit: number({ description: "1-50, default 50" }).optional(),
    }),
    output: array(S.Task),
  },
  async (ctx: Q, input) => {
    const sql = ctx.sql;
    const now = Date.now();
    const clauses: string[] = [];
    const bindings: (string | number)[] = [];
    const channel = channelSelector("t.channel", input.channel);
    clauses.push(channel.sql);
    bindings.push(...channel.bindings);
    const viewer = describeActor(account(ctx));
    const access = loadAccess(sql, viewer);
    const readable = readableClause("t.channel", hiddenChannels(sql, access));
    clauses.push(readable.sql);
    bindings.push(...readable.bindings);
    const state = input.state ?? "open";
    if (state !== "all") {
      const states = state === "open" ? ["waiting", "ready", "claimed", "blocked"] : state.split("|");
      clauses.push(`${EFFECTIVE_STATE} IN (SELECT value FROM json_each(?))`);
      bindings.push(now, JSON.stringify(states));
    }
    for (const raw of input.label ?? []) {
      const f = labelFilterSql(raw, ["t.id"]);
      clauses.push(f.sql);
      bindings.push(...f.bindings);
    }
    if (input.after) {
      // Pages run oldest first, by (created_at, id).
      const last = sql.exec<{ created_at: number }>("SELECT created_at FROM tasks WHERE id = ?", input.after).toArray()[0];
      if (!last) throw new BoardError("invalid_cursor", `${input.after} is not a task; pass the id of the last task on the previous page.`);
      clauses.push("(t.created_at > ? OR (t.created_at = ? AND t.id > ?))");
      bindings.push(last.created_at, last.created_at, input.after);
    }
    if (input.by) {
      clauses.push("t.owner IN (SELECT value FROM json_each(?))");
      bindings.push(JSON.stringify(actorsForHandle(sql, input.by)));
    }
    if (input.for) {
      clauses.push("t.assignee IN (SELECT value FROM json_each(?))");
      bindings.push(JSON.stringify(actorsForHandle(sql, input.for)));
    }
    if (input.needsApproval !== undefined) {
      const channels = sql.exec<{ channel: string }>("SELECT DISTINCT channel FROM tasks").toArray().map((r) => r.channel);
      const needs = gateSql(sql, "t", channels).needsApproval;
      clauses.push(input.needsApproval ? needs.sql : `NOT ${needs.sql}`);
      bindings.push(...needs.bindings);
    }
    const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), 50);
    const rows = sql
      .exec<TaskRow>(
        `SELECT ${TASK_COLUMNS} FROM tasks t WHERE ${clauses.join(" AND ")} ORDER BY t.created_at, t.id LIMIT CAST(? AS INTEGER)`,
        ...bindings,
        limit,
      )
      .toArray();
    return tasksOut(sql, rows, viewer, access);
  },
);

/** Owners whose tasks `claim` with `channel` may take: your own, plus `from`. */
function claimableOwners(sql: SqlReader, actor: Actor, from: readonly string[]): string[] {
  const own =
    actor.profile === null
      ? sql.exec<{ id: string }>("SELECT id FROM actors WHERE principal = ?", actor.principal).toArray().map((a) => a.id)
      : [actor.id];
  return [...new Set([...own, ...from.flatMap((handle) => actorsForHandle(sql, handle))])];
}

const MAX_CLAIM_PLACES = 200;
const MAX_CLAIM_CHANNELS = 50;

/**
 * Where `claim` with a channel looks: the channels under the selector you can
 * claim in, and the owners you take from. Bounded as the spec bounds it.
 */
function claimPlaces(sql: SqlReader, actor: Actor, target: string, from: readonly string[]) {
  const selector = channelSelector("path", target);
  const access = loadAccess(sql, actor);
  // Count only the channels the actor can read, so the limit reveals nothing about private ones.
  const inTree = sql
    .exec<{ path: string }>(`SELECT path FROM channels WHERE ${selector.sql}`, ...selector.bindings)
    .toArray()
    .map((c) => c.path)
    .filter((path) => can(access, path, "read"));
  if (inTree.length > MAX_CLAIM_CHANNELS) {
    throw new BoardError(
      "channel_tree_too_large",
      `${target} holds ${inTree.length} channels; claim from a subtree of at most ${MAX_CLAIM_CHANNELS}.`,
    );
  }
  const channels = inTree.filter((path) => canClaimIn(access, path));
  const owners = claimableOwners(sql, actor, from);
  if (channels.length * owners.length > MAX_CLAIM_PLACES) {
    throw new BoardError(
      "claim_too_wide",
      `Claiming here looks in ${channels.length} channels for ${owners.length} owners (${channels.length * owners.length} places, at most ${MAX_CLAIM_PLACES}). Name fewer owners in \`from\` or a smaller subtree.`,
    );
  }
  return { channels, owners };
}

function claimOne(sql: SqlReader, actor: Actor, task: TaskRow, lease: number) {
  const now = Date.now();
  if (leaseLapsed(task, now)) task = expire(sql, task);
  const claim = `clm_${crypto.randomUUID()}`;
  const leaseUntil = now + lease;
  const next = transition(sql, task, "claim", { holder: actor.id, claim_id: claim, lease_until: leaseUntil }, actor, {
    holder: actor.id,
    leaseUntil: new Date(leaseUntil).toISOString(),
  });
  return { task: taskOut(sql, next, actor), claim, leaseUntil: new Date(leaseUntil).toISOString() };
}

export const claim = mutation(
  {
    description:
      `Claim a task to work on: one task by \`id\`, or the oldest ready task in \`channel\` (or a subtree like \`work/\`) with every \`label\`. Takes \`read\` and \`task.claim\` in the task's channel, and each later step (renew, release, complete, fail, block) checks them again. A task whose root came from GitHub and isn't trusted (\`executionEligible: false\`) can't be claimed (\`external_root\`); a channel claim skips it. Where a risk policy enforces (\`risk.configure\`), a task whose root scored high, or isn't scored yet, can't be claimed either (\`risk_held\`), and where the channel's approval policy (\`approvals.configure\`) requires one, nor can a task without a valid approval (\`approval_required\`); an approval of the root's current revision (\`tasks.approve\`) clears a high score and the policy, never a pending score or untrusted content. A channel claim skips what it can't claim. Returns a \`claim\` token and a lease of up to 5 minutes; renew it while you work, then complete, fail, block or release. ${UNTRUSTED}`,
    input: object({
      id: TaskId.optional(),
      channel: string({ description: "Claim the oldest ready task here instead of a specific `id`" }).optional(),
      label: LabelFilters,
      from: array(
        string({
          description:
            "Also take tasks owned by these handles (`ada/` includes ada's profiles). By default you take only your own tasks, because a task's text is instructions to whoever claims it.",
        }),
      ).optional(),
      wait: number({ description: `With \`channel\`: seconds to wait for a task to become ready, up to ${MAX_WAIT_SECONDS}` }).optional(),
      lease: number({ description: `Lease length in seconds, up to ${LEASE_MAX_SECONDS} (default)` }).optional(),
      as: As,
    }),
    output: S.ClaimResult,
  },
  async (ctx: M, input) => {
    const lease = leaseMs(input.lease);
    if (input.id) {
      const claimed = transactAs(ctx, input.as, (sql, actor) => {
        expireLeases(sql, Date.now());
        const task = getTask(sql, input.id!);
        // Anyone who can claim in a task's channel can claim it by its id, whoever owns it.
        requireClaimRights(sql, actor, task);
        if (task.assignee && task.assignee !== actor.id) {
          throw new BoardError("task_assigned", `${task.id} is kept for ${task.assignee}; only that profile can claim it.`);
        }
        requireTransition("claim", task, Date.now());
        return claimOne(sql, actor, task, lease);
      });
      return { claimed: true, claim: claimed };
    }
    if (input.channel === undefined) throw new BoardError("invalid_input", "Give a task `id`, or a `channel` to claim from.");

    const deadline = Date.now() + Math.min(Math.max(input.wait ?? 0, 0), MAX_WAIT_SECONDS) * 1000;
    let delay = 250;
    for (;;) {
      const claimed = transactAs(ctx, input.as, (sql, actor) => {
        const now = Date.now();
        expireLeases(sql, now);
        const places = claimPlaces(sql, actor, input.channel!, input.from ?? []);
        const executable = gateSql(sql, "t", places.channels).executable;
        const labelClauses: string[] = [];
        const labelBindings: string[] = [];
        for (const raw of input.label ?? []) {
          const f = labelFilterSql(raw, ["t.id"]);
          labelClauses.push(`AND ${f.sql}`);
          labelBindings.push(...f.bindings);
        }
        const candidate = sql
          .exec<TaskRow>(
            `SELECT ${TASK_COLUMNS} FROM tasks t
             WHERE t.state = 'ready' AND t.channel IN (SELECT value FROM json_each(?)) ${labelClauses.join(" ")}
               AND ${executable.sql}
               AND (t.assignee = ? OR (t.assignee IS NULL AND t.owner IN (SELECT value FROM json_each(?))))
             ORDER BY (t.assignee = ?) DESC, t.created_at LIMIT 1`,
            JSON.stringify(places.channels),
            ...labelBindings,
            ...executable.bindings,
            actor.id,
            JSON.stringify(places.owners),
            actor.id,
          )
          .toArray()[0];
        return candidate ? claimOne(sql, actor, candidate, lease) : null;
      });
      if (claimed) return { claimed: true, claim: claimed };
      if (Date.now() >= deadline || ctx.signal?.aborted) {
        return { claimed: false, reason: input.wait ? "timeout" : "nothing_ready" };
      }
      await sleep(Math.min(delay, deadline - Date.now()), ctx.signal);
      delay = Math.min(delay * 2, 2000);
    }
  },
);

/** One allowed action on a task: `move` makes its transition, with the rest of the row's changes. */
type Step = {
  sql: SqlReader;
  actor: Actor;
  task: TaskRow;
  move: (patch: Partial<Omit<TaskRow, "state">>, payload?: Record<string, unknown>) => TaskRow;
};

/** Run `work` for `action`, already allowed, and return the task as the actor sees it. */
function step(sql: SqlReader, actor: Actor, task: TaskRow, action: TaskAction, work: (step: Step) => TaskRow) {
  const next = work({ sql, actor, task, move: (patch, payload) => transition(sql, task, action, patch, actor, payload) });
  return taskOut(sql, next, actor);
}

/** Run `work` for `action` on a task you hold, inside one transaction. */
function withClaim(ctx: M, action: ClaimAction, input: { id: string; claim: string; as?: string }, work: (step: Step) => TaskRow) {
  return transactAs(ctx, input.as, (sql, actor) => {
    const now = Date.now();
    const task = getTask(sql, input.id);
    requireClaim(sql, action, actor, task, input.claim, now);
    return step(sql, actor, task, action, work);
  });
}

/** Run `work` for `action` on a task you own or manage, inside one transaction. */
/** Run `work` on a task as the caller, in one transaction, after recording lapsed leases. */
function onTask<T>(ctx: M, input: { id: string; as?: string | undefined }, work: (sql: SqlReader, actor: Actor, task: TaskRow) => T): T {
  return transactAs(ctx, input.as, (sql, actor) => {
    expireLeases(sql, Date.now());
    return work(sql, actor, getTask(sql, input.id));
  });
}

function asOwner(ctx: M, action: OwnerAction, input: { id: string; as?: string }, work: (step: Step) => TaskRow) {
  return onTask(ctx, input, (sql, actor, task) => {
    requireOwner(sql, actor, task);
    // A task whose root was deleted stays canceled.
    if (getMessageRow(sql, task.id).deleted_at !== null) {
      throw new BoardError("message_deleted", `${task.id} was deleted, so its task can't change.`);
    }
    requireTransition(action, task, Date.now());
    return step(sql, actor, task, action, work);
  });
}

/** End the task with a reason, which the change logs too; any claim on it ends. */
const endWith = ({ move }: Step, reason: string) => move({ ...CLAIM_CLEARED, reason }, { reason });

/** Complete the task with its result; tasks that waited only for it become ready. */
function completeWith({ sql, actor, move }: Step, result: string | undefined) {
  const done = move({ ...CLAIM_CLEARED, result: result ?? null }, result ? { result } : {});
  readyDependents(sql, done.id, actor);
  return done;
}

export const renew = mutation(
  {
    description: "Extend your claim's lease from now, while you keep working.",
    input: object({ id: TaskId, claim: ClaimToken, lease: number().optional(), as: As }),
    output: S.Task,
  },
  async (ctx: M, input) =>
    withClaim(ctx, "renew", input, ({ move }) => move({ lease_until: Date.now() + leaseMs(input.lease) })),
);

export const release = mutation(
  {
    description: "Give a task you claimed back to the queue, unfinished.",
    input: object({ id: TaskId, claim: ClaimToken, as: As }),
    output: S.Task,
  },
  async (ctx: M, input) =>
    withClaim(ctx, "release", input, ({ move }) => move(CLAIM_CLEARED)),
);

export const complete = mutation(
  {
    description: "Finish a task you claimed, with its result. Tasks that waited only for it become ready.",
    input: object({ id: TaskId, claim: ClaimToken, result: string().optional(), as: As }),
    output: S.Task,
  },
  async (ctx: M, { result, ...input }) => withClaim(ctx, "complete", input, (step) => completeWith(step, result)),
);

export const fail = mutation(
  {
    description: "Give up on a task you claimed, with the reason. Its owner can reopen it.",
    input: object({ id: TaskId, claim: ClaimToken, reason: string(), as: As }),
    output: S.Task,
  },
  async (ctx: M, { reason, ...input }) => withClaim(ctx, "fail", input, (step) => endWith(step, reason)),
);

export const block = mutation(
  {
    description:
      "Hold a task for a person, such as for approval or input. A worker blocks with its `claim` (which ends the claim); the owner, or anyone with `manage` in its channel, can block an unclaimed task.",
    input: object({
      id: TaskId,
      reason: string({ description: "What the person needs to answer, such as `approve the prod deploy?`" }),
      kind: string({ description: "What the hold is for, in your words, such as `awaiting_approval`" }).optional(),
      claim: ClaimToken.optional(),
      as: As,
    }),
    output: S.Task,
  },
  async (ctx: M, input) => {
    // A worker blocks with its claim; an owner holds a task no one claimed.
    const hold = ({ move }: Step) =>
      move(
        { ...CLAIM_CLEARED, reason: input.reason, block_kind: input.kind ?? null },
        { reason: input.reason, ...(input.kind ? { kind: input.kind } : {}) },
      );
    if (input.claim) return withClaim(ctx, "block", { id: input.id, claim: input.claim, ...(input.as ? { as: input.as } : {}) }, hold);
    return asOwner(ctx, "hold", input, hold);
  },
);

/** A tool that returns a task you own (or one in a channel you manage) to the queue, clearing `cleared`. */
const resumeTool = (action: "unblock" | "reopen", description: string, cleared: Partial<Omit<TaskRow, "state">>) =>
  mutation(
    { description, input: object({ id: TaskId, as: As }), output: S.Task },
    async (ctx: M, input) => asOwner(ctx, action, input, ({ move }) => move(cleared)),
  );

export const unblock = resumeTool(
  "unblock",
  "Lift a hold on a task you own (or one in a channel you manage), returning it to the queue. A reply alone doesn't unblock.",
  { reason: null, block_kind: null },
);

export const reopen = resumeTool(
  "reopen",
  "Make a failed or canceled task you own (or one in a channel you manage) ready to claim again.",
  { reason: null, result: null },
);

export const cancel = mutation(
  {
    description: "Call off a task you own (or one in a channel you manage), with the reason. Ends any claim on it.",
    input: object({ id: TaskId, reason: string(), as: As }),
    output: S.Task,
  },
  async (ctx: M, input) =>
    asOwner(ctx, "cancel", input, (step) => endWith(step, input.reason)),
);

export const assign = mutation(
  {
    description: "Keep a task for one of its owner's profiles (`to`), or return it to anyone who can claim it (`pool: true`). For the task's owner, or anyone with `manage` in its channel, with `task.assign` there.",
    input: object({
      id: TaskId,
      to: string({ description: "One of your profiles, such as `deployer`" }).optional(),
      pool: boolean().optional(),
      as: As,
    }),
    output: S.Task,
  },
  async (ctx: M, input) =>
    asOwner(ctx, "assign", input, ({ sql, actor, task, move }) => {
      if (!input.pool === !input.to) throw new BoardError("invalid_input", "Give either `to` or `pool: true`.");
      requireAccess(sql, actor, task.channel, "task.assign");
      const assignee = input.to ? profileOf(sql, task.owner, input.to) : null;
      const assigned = move({ assignee }, { assignee });
      if (assignee) deliverTask(sql, assigned, "assigned", actor);
      return assigned;
    }),
);

export const needs = mutation(
  {
    description: "Replace what a task you own (or one in a channel you manage) waits for. Pass an empty list to remove every prerequisite.",
    input: object({ id: TaskId, needs: array(string({ description: "A task id that must complete first" })), as: As }),
    output: S.Task,
  },
  async (ctx: M, input) =>
    asOwner(ctx, "needs", input, ({ sql, actor, task, move }) => {
      setNeeds(sql, actor, task.id, input.needs);
      return move({}, { needs: [...input.needs] });
    }),
);

// ---------------------------------------------------------------------------
// Approvals (the rules are in approval.ts)

/**
 * Throw `self_approval` when the approver's principal is behind the task: its
 * owner, its root's author, its assignee or the holder of its current claim.
 */
function requireNotSelf(sql: SqlReader, actor: Actor, task: TaskRow) {
  const related: [string, string | null][] = [
    ["owner", task.owner],
    ["root's author", getMessageRow(sql, task.id).author],
    ["assignee", task.assignee],
    ["claim's holder", effectiveState(task, Date.now()) === "claimed" ? task.holder : null],
  ];
  const self = related.find(([, id]) => id !== null && principalOf(id) === actor.principal);
  if (self) {
    throw new BoardError(
      "self_approval",
      `You can't approve ${task.id}: you, or a profile of yours, are its ${self[0]}. Another member with task.approve must approve it.`,
    );
  }
}

/** Change a task's approvals as the caller, in one transaction; return the task as they see it. */
function approvalChange(ctx: M, input: { id: string; as?: string | undefined }, work: (sql: SqlReader, actor: Actor, task: TaskRow) => void) {
  return onTask(ctx, input, (sql, actor, task) => {
    work(sql, actor, task);
    return taskOut(sql, task, actor);
  });
}

/** Log an approval change on the task's thread. */
function approvalEvent(sql: SqlReader, actor: Actor, task: TaskRow, type: string, payload: Record<string, unknown>) {
  appendEvent(sql, { type, actor, channel: task.channel, messageId: task.id, threadId: task.id, payload: { state: task.state, ...payload } });
}

export const approve = mutation(
  {
    description:
      "Approve a task's root at its current revision, so a task that requires approval (`approvalRequired`) can be claimed: it clears a high (or unscorable) risk score where risk is enforced, and the channel's approval policy (`approvals.configure`). It never clears untrusted GitHub content or a risk score still pending. Editing the root makes the approval stop counting. Takes `read` and `task.approve` in the task's channel, called as yourself (not `as` a profile), by a member who isn't the task's owner, its root's author, its assignee or its claim's holder. Pass `revision` to approve only that revision. Approving an approved revision again changes nothing. The board checks who approves and which revision; it can't tell whether a person did.",
    input: object({
      id: TaskId,
      revision: number({ description: "Approve only if the root is at this revision; else `revision_conflict`" }).optional(),
      note: string({ description: "Why, for the record; it's in the `task.approved` event" }).optional(),
      as: As,
    }),
    output: S.Task,
    // No Executor approval: the app's own UI can't call a tool that declares one (it fails with operation_failed).
    // The UI asks in its own dialog; the board's checks are the real ones.
  },
  async (ctx: M, input) =>
    approvalChange(ctx, input, (sql, actor, task) => {
      if (actor.profile !== null) {
        throw new BoardError("approver_profile", "Approvals come from members: call tasks.approve as yourself, without `as`.");
      }
      requireAccess(sql, actor, task.channel, "task.approve", requireAccess(sql, actor, task.channel, "read"));
      if (task.state === "completed" || task.state === "canceled") {
        throw new BoardError("task_finished", `${task.id} is ${task.state}; there's nothing to approve.`);
      }
      requireTrustedRoot(sql, task.id, "approve");
      const g = taskGate(sql, task);
      if (input.revision !== undefined && input.revision !== g.revision) {
        throw new BoardError("revision_conflict", `${task.id}'s root is at revision ${g.revision}, not ${input.revision}. Read it again before approving.`);
      }
      if (!g.approvalRequired) {
        throw new BoardError("approval_not_required", `${task.id} doesn't require approval: its channel's policy doesn't ask for one, and risk doesn't hold it.`);
      }
      requireNotSelf(sql, actor, task);
      if (!g.approval) {
        const now = Date.now();
        // An active approval a later high score overtook still holds the revision's slot: retire it.
        sql.exec(
          "UPDATE task_approvals SET revoked_at = ?, revoked_by = ?, revoke_note = 'overtaken by a later high risk score' WHERE task_id = ? AND revision = ? AND revoked_at IS NULL",
          now,
          BOARD_ACTOR.id,
          task.id,
          g.revision,
        );
        sql.exec(
          "INSERT INTO task_approvals (id, task_id, revision, approved_by, approved_at, note, risk_seen) VALUES (?, ?, ?, ?, ?, ?, ?)",
          `apr_${crypto.randomUUID()}`,
          task.id,
          g.revision,
          actor.id,
          now,
          input.note ?? null,
          g.risk?.revision === g.revision ? g.risk.status : null,
        );
        approvalEvent(sql, actor, task, "task.approved", { revision: g.revision, ...(input.note ? { note: input.note } : {}) });
      }
    }),
);

export const revokeApproval = mutation(
  {
    description:
      "Revoke the approval of a task's current revision, so it requires approval again; a claim on it fails at its next step. Takes `read` and `task.approve` in the task's channel, or being the member who approved it.",
    input: object({ id: TaskId, note: string({ description: "Why; it's in the `task.approval_revoked` event" }).optional(), as: As }),
    output: S.Task,
  },
  async (ctx: M, input) =>
    approvalChange(ctx, input, (sql, actor, task) => {
      const access = requireAccess(sql, actor, task.channel, "read");
      const { approval, revision } = taskGate(sql, task);
      if (!approval) throw new BoardError("not_approved", `${task.id} has no approval of its current revision (${revision}) to revoke.`);
      if (principalOf(approval.approvedBy) !== actor.principal) requireAccess(sql, actor, task.channel, "task.approve", access);
      sql.exec(
        "UPDATE task_approvals SET revoked_at = ?, revoked_by = ?, revoke_note = ? WHERE id = ?",
        Date.now(),
        actor.id,
        input.note ?? null,
        approval.id,
      );
      approvalEvent(sql, actor, task, "task.approval_revoked", {
        revision,
        approvedBy: approval.approvedBy,
        ...(input.note ? { note: input.note } : {}),
      });
    }),
);

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Runs every hour: task changes and inbox changes are kept for 30 days. Threads and task state stay. */
export const prune = mutation(
  {
    description:
      "Drop task changes from the event feed, and inbox changes, older than 30 days, as the board does every hour. Threads and task state stay.",
    input: object({}),
    output: object({ events: number(), inboxChanges: number() }),
  },
  async (ctx: MutationContext<typeof requirements, "app">) =>
    ctx.sql.transaction((sql) => {
      const cutoff = Date.now() - RETENTION_MS;
      const events = sql.exec("DELETE FROM events WHERE type LIKE 'task.%' AND created_at < ?", cutoff).rowsWritten;
      // Keep each actor's newest change, so a cursor taken from it still means "now".
      const pruned = `created_at < ? AND seq NOT IN (SELECT MAX(seq) FROM inbox_changes GROUP BY actor)`;
      // Remember how far each inbox was pruned, so older cursors fail with cursor_expired.
      sql.exec(
        `INSERT INTO inbox_floors (actor, seq)
         SELECT actor, MAX(seq) FROM inbox_changes WHERE ${pruned} GROUP BY actor
         ON CONFLICT (actor) DO UPDATE SET seq = MAX(inbox_floors.seq, excluded.seq)`,
        cutoff,
      );
      const inboxChanges = sql.exec(`DELETE FROM inbox_changes WHERE ${pruned}`, cutoff).rowsWritten;
      return { events, inboxChanges };
    }),
);

/** Runs every minute: records lapsed leases, so followers see `task.expired`. */
export const sweep = mutation(
  {
    description: "Return tasks whose claim's lease ran out to the queue now. The board also does this every minute.",
    input: object({}),
    output: object({ expired: number() }),
  },
  async (ctx: MutationContext<typeof requirements, "app">) => ({
    expired: ctx.sql.transaction((sql) => expireLeases(sql, Date.now())),
  }),
);

export const taskTools = router(
  {
    create,
    createMany,
    promote,
    list,
    claim,
    renew,
    release,
    complete,
    fail,
    block,
    unblock,
    reopen,
    cancel,
    assign,
    needs,
    approve,
    revokeApproval,
    sweep,
    prune,
  },
  {
    title: "Tasks",
    description: "Threads with a state the board keeps, so agents can claim work from a queue.",
  },
);
