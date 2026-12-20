/** The four-eyes rule, where an approval policy asks for it (`requireOtherApprover`). */
import { Effect } from "effect";
import { principalOf } from "../access.ts";
import type { Db } from "../db.ts";
import { boardError, type BoardError } from "../errors.ts";
import { getMessageRow } from "../hydrate.ts";
import type { Actor } from "../identity.ts";
import type { TaskRow } from "./rows.ts";
import { effectiveState } from "./state.ts";

/**
 * Fail `self_approval` when the approver's principal is behind the task: its
 * owner, its root's author, its assignee or the holder of its current claim.
 */
export const requireNotSelf = (db: Db, actor: Actor, task: TaskRow, now: number): Effect.Effect<void, BoardError> =>
  Effect.gen(function* () {
    const related: [string, string | null][] = [
      ["owner", task.owner],
      ["root's author", (yield* getMessageRow(db, task.id)).author],
      ["assignee", task.assignee],
      ["claim's holder", effectiveState(task, now) === "claimed" ? task.holder : null],
    ];
    const self = related.find(([, id]) => id !== null && principalOf(id) === actor.principal);
    if (!self) return;
    return yield* boardError(
      "self_approval",
      `You can't approve ${task.id}: you, or a profile of yours, are its ${self[0]}. This scope's approval policy requires another member with task.approve to approve it.`,
    );
  });
