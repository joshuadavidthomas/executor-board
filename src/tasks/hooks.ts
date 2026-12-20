/** What message changes do to the task rooted at the message. Run inside the change's transaction. */
import { Effect } from "effect";
import type { Db } from "../db.ts";
import { canModify, type Actor } from "../identity.ts";
import { CLAIM_CLEARED, taskRow, transition } from "./rows.ts";
import { permits } from "./state.ts";

/**
 * Deleting a task's root cancels the task, unless it completed (a failed task
 * is canceled too). Runs after the root's labels are gone, and adds none.
 */
export const onRootDeleted = (db: Db, root: string, actor: Actor, now: number) =>
  Effect.gen(function* () {
    const task = yield* taskRow(db, root);
    if (!task || !permits("rootDeleted", task, now)) return;
    yield* transition(db, task, "rootDeleted", { ...CLAIM_CLEARED, reason: "root message deleted" }, actor, now);
  });

/** When someone other than the owner edits the root, hold the task so the owner can review it. */
export const onRootEdited = (db: Db, root: string, actor: Actor, now: number) =>
  Effect.gen(function* () {
    const task = yield* taskRow(db, root);
    if (!task || !permits("rootEdited", task, now) || canModify(actor, task.owner)) return;
    const patch = { ...CLAIM_CLEARED, reason: `root edited by ${actor.handle}`, block_kind: "edited" };
    yield* transition(db, task, "rootEdited", patch, actor, now);
  });
