/** Making tasks: a new thread, or an existing one, becomes a task. Inside the write's transaction. */
import { Effect } from "effect";
import { requireAccess } from "../access.ts";
import type { Db } from "../db.ts";
import { boardError, pure, type BoardError } from "../errors.ts";
import { normalizeProfile } from "../handles.ts";
import type { Actor } from "../identity.ts";
import { deliverTask } from "../inbox/deliver.ts";
import { startThread, type WriteInput } from "../messages.ts";
import { queueRisk } from "../risk/queue.ts";
import { setNeeds } from "./needs.ts";
import { findTask, TASK_COLUMNS, transition, type TaskRow } from "./rows.ts";

/** The actor id for one of the owner's profiles, introduced so its handle shows and mentions of it resolve. */
export const profileOf = (db: Db, owner: string, rawProfile: string, now: number): Effect.Effect<string, BoardError> =>
  Effect.gen(function* () {
    const ownerRow = yield* db.one<{ principal: string }>("SELECT principal FROM actors WHERE id = ?", owner);
    const principal = yield* db.one<{ handle: string }>("SELECT handle FROM actors WHERE id = ?", ownerRow.principal);
    const profile = yield* pure(() => normalizeProfile(rawProfile));
    const id = `${ownerRow.principal}+${profile}`;
    yield* db.run(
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
  });

export type TaskSpec = { needs?: readonly string[] | undefined; for?: string | undefined };

/** Make the thread rooted at `id` a task. */
export const createTaskRow = (db: Db, actor: Actor, id: string, channel: string, spec: TaskSpec, now: number) =>
  Effect.gen(function* () {
    const needs = spec.needs ?? [];
    yield* requireAccess(db, actor, channel, "task.create");
    if (spec.for) yield* requireAccess(db, actor, channel, "task.assign");
    const assignee = spec.for ? yield* profileOf(db, actor.id, spec.for, now) : null;
    yield* db.run(
      `INSERT INTO tasks (id, channel, owner, assignee, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'ready', ?, ?)`,
      id,
      channel,
      actor.id,
      assignee,
      now,
      now,
    );
    yield* setNeeds(db, actor, id, needs);
    // A task's root is scored for risk, whether it's new or an existing thread made a task.
    yield* queueRisk(db, id, now, { task: true });
    const task = yield* db.one<TaskRow>(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = ?`, id);
    const created = yield* transition(db, task, "create", {}, actor, now, {
      ...(needs.length ? { needs: [...needs] } : {}),
      ...(assignee ? { assignee } : {}),
    });
    if (assignee) yield* deliverTask(db, created, "assigned", actor, now);
    return created;
  });

export type Made = { posted: string | null; task: TaskRow };

/**
 * Start a new thread in `channel` and make it a task. A retry with the same
 * idempotency key returns the task the key made, when `same` accepts it; a key
 * that made something else fails. `link` runs on the new root before it
 * becomes a task.
 */
export const startTask = (
  db: Db,
  actor: Actor,
  channel: string,
  write: WriteInput,
  spec: TaskSpec,
  now: number,
  same: (task: TaskRow) => Effect.Effect<boolean> = () => Effect.succeed(true),
  link: (id: string) => Effect.Effect<void> = () => Effect.void,
): Effect.Effect<Made, BoardError> =>
  Effect.gen(function* () {
    const written = yield* startThread(db, actor, channel, { ...write, task: true }, now);
    if (!written.created) {
      const existing = yield* findTask(db, written.id);
      if (existing && (yield* same(existing))) return { posted: null, task: existing };
      return yield* boardError(
        "idempotency_key_reused",
        existing
          ? `The idempotency key "${write.idempotencyKey}" already made the task ${written.id}, from another thread; use a new key.`
          : `The idempotency key "${write.idempotencyKey}" already posted ${written.id}, which isn't a task; use a new key, or make it a task with \`id\`.`,
      );
    }
    yield* link(written.id);
    return { posted: written.id, task: yield* createTaskRow(db, actor, written.id, channel, spec, now) };
  });
