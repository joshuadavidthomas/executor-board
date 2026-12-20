/**
 * Claiming: who may claim where, the oldest claimable task in a channel, and
 * the checks each step of a claim repeats. Inside the claim's transaction.
 */
import { Effect } from "effect";
import { can, canClaimIn, loadAccess } from "../access.ts";
import { gateSql, requireExecutable } from "../approval.ts";
import type { Db } from "../db.ts";
import { boardError, pure, type BoardError } from "../errors.ts";
import { actorsForHandle, type Actor } from "../identity.ts";
import { channelSelector, labelFilterSql } from "../selectors.ts";
import type { Task } from "../shapes/tasks.ts";
import { taskOut } from "./out.ts";
import { expire, TASK_COLUMNS, transition, type TaskRow } from "./rows.ts";
import { claimLost, leaseLapsed, requireTransition } from "./state.ts";

export const LEASE_MAX_SECONDS = 300;

export const leaseMs = (seconds: number | undefined) =>
  Math.min(Math.max(Math.trunc(seconds ?? LEASE_MAX_SECONDS), 10), LEASE_MAX_SECONDS) * 1000;

/** Fail unless the actor may claim in the task's channel (`read` and `task.claim`) and the task may be worked now. */
export const requireClaimRights = (db: Db, actor: Actor, task: TaskRow): Effect.Effect<void, BoardError> =>
  Effect.gen(function* () {
    if (!canClaimIn(yield* loadAccess(db, actor), task.channel)) {
      return yield* boardError(
        "forbidden",
        `You can't claim or work tasks in #${task.channel}; that takes read and task.claim. Ask someone who manages it for access.`,
      );
    }
    yield* requireExecutable(db, task);
  });

export type ClaimAction = "renew" | "release" | "complete" | "fail" | "block";

/**
 * A claim that is over can't change the task: `action` takes a live claim, and
 * this one. Each step checks the holder may still claim in the task's channel,
 * so revoking `read` or `task.claim` stops a claim at its next step.
 */
export const requireClaim = (db: Db, action: ClaimAction, actor: Actor, task: TaskRow, claim: string, now: number) =>
  Effect.gen(function* () {
    yield* pure(() => requireTransition(action, task, now));
    if (task.claim_id !== claim) return yield* boardError(...claimLost(task));
    if (task.holder !== actor.id) {
      return yield* boardError("claim_not_held", `${task.id} is held by ${task.holder}, not ${actor.id}. Use the same \`as\` you claimed with.`);
    }
    yield* requireClaimRights(db, actor, task);
  });

/** Owners whose tasks `claim` with `channel` may take: your own, plus `from`. */
const claimableOwners = (db: Db, actor: Actor, from: readonly string[]) =>
  Effect.gen(function* () {
    const own =
      actor.profile === null
        ? (yield* db.all<{ id: string }>("SELECT id FROM actors WHERE principal = ?", actor.principal)).map((a) => a.id)
        : [actor.id];
    const others = yield* Effect.forEach(from, (handle) => actorsForHandle(db, handle));
    return [...new Set([...own, ...others.flat()])];
  });

const MAX_CLAIM_PLACES = 200;
const MAX_CLAIM_CHANNELS = 50;

/**
 * Where `claim` with a channel looks: the channels under the selector you can
 * claim in, and the owners you take from. Bounded as the spec bounds it.
 */
const claimPlaces = (db: Db, actor: Actor, target: string, from: readonly string[]) =>
  Effect.gen(function* () {
    const selector = yield* pure(() => channelSelector("path", target));
    const access = yield* loadAccess(db, actor);
    // Count only the channels the actor can read, so the limit reveals nothing about private ones.
    const inTree = (yield* db.all<{ path: string }>(`SELECT path FROM channels WHERE ${selector.sql}`, ...selector.bindings))
      .map((c) => c.path)
      .filter((path) => can(access, path, "read"));
    if (inTree.length > MAX_CLAIM_CHANNELS) {
      return yield* boardError(
        "channel_tree_too_large",
        `${target} holds ${inTree.length} channels; claim from a subtree of at most ${MAX_CLAIM_CHANNELS}.`,
      );
    }
    const channels = inTree.filter((path) => canClaimIn(access, path));
    const owners = yield* claimableOwners(db, actor, from);
    if (channels.length * owners.length > MAX_CLAIM_PLACES) {
      return yield* boardError(
        "claim_too_wide",
        `Claiming here looks in ${channels.length} channels for ${owners.length} owners (${channels.length * owners.length} places, at most ${MAX_CLAIM_PLACES}). Name fewer owners in \`from\` or a smaller subtree.`,
      );
    }
    return { channels, owners };
  });

export type ChannelClaim = { channel: string; label?: readonly string[] | undefined; from?: readonly string[] | undefined };

/** The oldest ready task the actor may claim from a channel or subtree, kept-for-you first. */
export const nextClaimable = (db: Db, actor: Actor, input: ChannelClaim, now: number) =>
  Effect.gen(function* () {
    const places = yield* claimPlaces(db, actor, input.channel, input.from ?? []);
    const executable = (yield* gateSql(db, "t", places.channels)).executable;
    const labels = yield* pure(() => (input.label ?? []).map((raw) => labelFilterSql(raw, ["t.id"], now)));
    return yield* db.first<TaskRow>(
      `SELECT ${TASK_COLUMNS} FROM tasks t
       WHERE t.state = 'ready' AND t.channel IN (SELECT value FROM json_each(?)) ${labels.map((f) => `AND ${f.sql}`).join(" ")}
         AND ${executable.sql}
         AND (t.assignee = ? OR (t.assignee IS NULL AND t.owner IN (SELECT value FROM json_each(?))))
       ORDER BY (t.assignee = ?) DESC, t.created_at LIMIT 1`,
      JSON.stringify(places.channels),
      ...labels.flatMap((f) => f.bindings),
      ...executable.bindings,
      actor.id,
      JSON.stringify(places.owners),
      actor.id,
    );
  });

export type Claimed = { task: Task; claim: string; leaseUntil: string };

/** Claim a task already checked as claimable, recording a lapsed claim on it first. */
export const claimOne = (db: Db, actor: Actor, task: TaskRow, lease: number, now: number): Effect.Effect<Claimed> =>
  Effect.gen(function* () {
    const current = leaseLapsed(task, now) ? yield* expire(db, task, now) : task;
    const claim = `clm_${crypto.randomUUID()}`;
    const leaseUntil = new Date(now + lease).toISOString();
    const patch = { holder: actor.id, claim_id: claim, lease_until: now + lease };
    const next = yield* transition(db, current, "claim", patch, actor, now, { holder: actor.id, leaseUntil });
    return { task: yield* taskOut(db, next, actor, now), claim, leaseUntil };
  });
