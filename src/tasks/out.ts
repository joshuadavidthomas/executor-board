/** Tasks as a viewer may see them: the shape task tools and `read` return. */
import { Clock, Effect } from "effect";
import { can, loadAccess, type Access } from "../access.ts";
import { approvalPolicyFor, gate, validApprovals, type ValidApproval } from "../approval.ts";
import type { Db } from "../db.ts";
import { hydrate, messageRows, type ActorRef, type Message } from "../hydrate.ts";
import type { Actor } from "../identity.ts";
import { policyFor } from "../risk/policy.ts";
import type { Task } from "../shapes/tasks.ts";
import { TASK_COLUMNS, type TaskRow } from "./rows.ts";
import { effectiveState } from "./state.ts";

/** The label, and block schema, linking a promoted task's root to the synced thread it came from. */
export const PROMOTED_FROM = "board.promoted_from";

const actorRefs = (db: Db, ids: string[]) =>
  Effect.map(
    db.all<{ id: string; handle: string; display_name: string | null }>(
      "SELECT id, handle, display_name FROM actors WHERE id IN (SELECT value FROM json_each(?))",
      JSON.stringify(ids),
    ),
    (rows) => new Map<string, ActorRef>(rows.map((a) => [a.id, { id: a.id, handle: a.handle, ...(a.display_name ? { displayName: a.display_name } : {}) }])),
  );

type NeedRow = { task_id: string; needs_id: string; state: string | null; lease_until: number | null; channel: string | null };

/** A prerequisite's state as `access` may see it; a lapsed claim reads as ready. */
function needState(n: NeedRow, access: Access, now: number): string {
  if (n.channel !== null && !can(access, n.channel, "read")) return "hidden";
  return effectiveState(n, now) ?? "missing";
}

const needsOf = (db: Db, ids: string, access: Access, now: number) =>
  Effect.map(
    db.all<NeedRow>(
      `SELECT n.task_id, n.needs_id, t.state, t.lease_until, t.channel FROM task_needs n LEFT JOIN tasks t ON t.id = n.needs_id
       WHERE n.task_id IN (SELECT value FROM json_each(?))`,
      ids,
    ),
    (rows) => {
      const needs = new Map<string, { id: string; state: string }[]>();
      for (const n of rows) needs.set(n.task_id, [...(needs.get(n.task_id) ?? []), { id: n.needs_id, state: needState(n, access, now) }]);
      return needs;
    },
  );

const leaseOut = (leaseUntil: number, now: number) => ({
  leaseUntil: new Date(leaseUntil).toISOString(),
  leaseSecondsLeft: Math.max(0, Math.round((leaseUntil - now) / 1000)),
});

/**
 * Whether a task's root may be executed (approval.ts's `gate`): board content
 * and trusted GitHub content may, unless risk or the channel's approval
 * policy holds it; claims refuse the same (`requireExecutable`).
 */
const eligibility = (db: Db, task: TaskRow, message: Message, approved: boolean) =>
  Effect.gen(function* () {
    const { provenance } = message;
    const { blockedBy, approvalRequired } = gate({
      owner: task.owner,
      untrusted: provenance.origin === "github" && provenance.trust !== "trusted",
      risk: message.risk,
      revision: message.revision,
      riskPolicy: yield* policyFor(db, task.channel),
      require: (yield* approvalPolicyFor(db, task.channel)).require,
      approved,
    });
    return { provenance, executionEligible: blockedBy.length === 0, ...(blockedBy.length ? { blockedBy } : {}), approvalRequired };
  });

/** The plain fields of a task row; who holds it and its lease show only while it's claimed. */
const rowFields = (t: TaskRow, now: number, ref: (id: string) => ActorRef) => {
  const held = effectiveState(t, now) === "claimed";
  return {
    ...(t.assignee ? { assignee: ref(t.assignee) } : {}),
    ...(held && t.holder ? { holder: ref(t.holder) } : {}),
    ...(held && t.lease_until ? leaseOut(t.lease_until, now) : {}),
    ...(t.result !== null ? { result: t.result } : {}),
    ...(t.reason !== null ? { reason: t.reason } : {}),
    ...(t.block_kind !== null ? { blockKind: t.block_kind } : {}),
  };
};

const messageFields = (message: Message) => ({
  message,
  ...(message.labels[PROMOTED_FROM] ? { promotedFrom: message.labels[PROMOTED_FROM] } : {}),
  ...(message.risk ? { risk: message.risk } : {}),
});

const approvalOut = (approval: ValidApproval | undefined, ref: (id: string) => ActorRef) =>
  approval ? { by: ref(approval.approvedBy), at: new Date(approval.approvedAt).toISOString(), revision: approval.revision } : null;

const peopleOf = (tasks: readonly TaskRow[], approvals: Iterable<ValidApproval>) => [
  ...tasks.flatMap((t) => [t.owner, ...(t.assignee ? [t.assignee] : []), ...(t.holder ? [t.holder] : [])]),
  ...[...approvals].map((a) => a.approvedBy),
];

/** Tasks as `viewer` may see them: a prerequisite in a channel it can't read shows as `hidden`. */
export const tasksOut = (db: Db, tasks: readonly TaskRow[], viewer: Actor, now: number, loaded?: Access): Effect.Effect<Task[]> =>
  Effect.gen(function* () {
    if (tasks.length === 0) return [];
    const access = loaded ?? (yield* loadAccess(db, viewer));
    const ids = JSON.stringify(tasks.map((t) => t.id));
    const rows = yield* messageRows(db, "id IN (SELECT value FROM json_each(?))", ids);
    const messages = new Map((yield* hydrate(db, rows, viewer.id)).map((m) => [m.id, m]));
    const needs = yield* needsOf(db, ids, access, now);
    const approvals = yield* validApprovals(db, tasks.map((t) => t.id));
    const refs = yield* actorRefs(db, peopleOf(tasks, approvals.values()));
    const ref = (id: string): ActorRef => refs.get(id) ?? { id, handle: id };
    return yield* Effect.forEach(tasks, (t) =>
      Effect.gen(function* () {
        const message = messages.get(t.id)!;
        const approval = approvals.get(t.id);
        return {
          id: t.id,
          channel: t.channel,
          state: effectiveState(t, now),
          owner: ref(t.owner),
          ...rowFields(t, now, ref),
          needs: needs.get(t.id) ?? [],
          createdAt: new Date(t.created_at).toISOString(),
          updatedAt: new Date(t.updated_at).toISOString(),
          ...messageFields(message),
          ...(yield* eligibility(db, t, message, approval !== undefined)),
          approval: approvalOut(approval, ref),
        };
      }),
    );
  });

export const taskOut = (db: Db, task: TaskRow, viewer: Actor, now: number) =>
  Effect.map(tasksOut(db, [task], viewer, now), (out) => out[0]!);

/** The task rooted at this thread, for `read`, or undefined. */
export const taskForThread = (db: Db, root: string, viewer: Actor, access: Access) =>
  Effect.gen(function* () {
    const task = yield* db.first<TaskRow>(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = ?`, root);
    if (!task) return undefined;
    const now = yield* Clock.currentTimeMillis;
    return (yield* tasksOut(db, [task], viewer, now, access))[0];
  });
