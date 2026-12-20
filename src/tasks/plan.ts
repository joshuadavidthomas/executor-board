/** A plan: several tasks in one channel in one write, where later tasks wait for earlier ones by key. */
import { Effect } from "effect";
import { loadAccess, requireAccess } from "../access.ts";
import type { Db } from "../db.ts";
import { boardError, pure, type BoardError } from "../errors.ts";
import type { Actor } from "../identity.ts";
import { insertMessage } from "../messages.ts";
import { validateChannel } from "../validate.ts";
import { createTaskRow } from "./create.ts";
import { getTask, type TaskRow } from "./rows.ts";

/** One write creates at most this much: each task, label, file and prerequisite counts one. */
const MAX_WRITE = 15;

type PlanTask = {
  key?: string | undefined;
  text: string;
  labels?: Readonly<Record<string, string>> | undefined;
  needs?: readonly string[] | undefined;
  for?: string | undefined;
  files?: readonly string[] | undefined;
  noSync?: boolean | undefined;
};

export type PlanInput = { channel: string; tasks: readonly PlanTask[]; idempotencyKey?: string | undefined };

const requireSize = (input: PlanInput) =>
  Effect.gen(function* () {
    if (input.tasks.length === 0) return yield* boardError("invalid_plan", "A plan needs at least one task.");
    const limit = input.idempotencyKey ? MAX_WRITE - 1 : MAX_WRITE;
    const units = input.tasks.reduce(
      (n, t) => n + 1 + Object.keys(t.labels ?? {}).length + (t.files?.length ?? 0) + (t.needs?.length ?? 0),
      0,
    );
    if (units > limit) {
      return yield* boardError(
        "plan_too_large",
        `This plan needs ${units} units and one write holds ${limit}${input.idempotencyKey ? " with an idempotency key" : ""}. Each task, label, file and prerequisite counts one. Create it in several calls, earliest tasks first, and pass the ids from earlier calls in \`needs\`.`,
      );
    }
  });

/** The tasks an earlier run of this plan made, if its key was used. */
const earlierPlan = (db: Db, actor: Actor, input: PlanInput) =>
  Effect.gen(function* () {
    if (!input.idempotencyKey) return undefined;
    const plan = yield* db.first<{ task_ids: string }>(
      "SELECT task_ids FROM task_plans WHERE owner = ? AND idempotency_key = ?",
      actor.id,
      input.idempotencyKey,
    );
    if (!plan) return undefined;
    const tasks = yield* Effect.forEach(JSON.parse(plan.task_ids) as string[], (id) => getTask(db, id));
    const channel = yield* pure(() => validateChannel(input.channel));
    if (tasks.some((t) => t.channel !== channel)) {
      return yield* boardError(
        "idempotency_key_reused",
        `The idempotency key "${input.idempotencyKey}" already named a plan in another channel; use a new key.`,
      );
    }
    const access = yield* loadAccess(db, actor);
    for (const t of tasks) yield* requireAccess(db, actor, t.channel, "read", access);
    return tasks;
  });

/** A task's prerequisites: earlier keys in the plan, or existing task ids. */
const resolveNeeds = (spec: PlanTask, index: number, byKey: Map<string, string>) =>
  pure(() =>
    (spec.needs ?? []).map((need) => {
      if (byKey.has(need)) return byKey.get(need)!;
      if (need.startsWith("msg_")) return need;
      throw boardError("invalid_plan", `Task ${index + 1} needs "${need}", which is neither an earlier key in this plan nor a task id.`);
    }),
  );

/** Create the plan's tasks, or return those an earlier run with the same key made. */
export const createPlan = (db: Db, actor: Actor, input: PlanInput, now: number): Effect.Effect<TaskRow[], BoardError> =>
  Effect.gen(function* () {
    yield* requireSize(input);
    const earlier = yield* earlierPlan(db, actor, input);
    if (earlier) return earlier;
    const channel = yield* pure(() => validateChannel(input.channel));
    const access = yield* requireAccess(db, actor, channel, "post");
    if (input.tasks.some((t) => Object.keys(t.labels ?? {}).length)) yield* requireAccess(db, actor, channel, "label", access);
    yield* db.run("INSERT OR IGNORE INTO channels (path, created_by, created_at) VALUES (?, ?, ?)", channel, actor.id, now);
    const byKey = new Map<string, string>();
    const tasks: TaskRow[] = [];
    for (const [index, spec] of input.tasks.entries()) {
      if (spec.key !== undefined && byKey.has(spec.key)) return yield* boardError("invalid_plan", `Duplicate key "${spec.key}".`);
      const needs = yield* resolveNeeds(spec, index, byKey);
      const { text, labels, files, noSync } = spec;
      const written = yield* insertMessage(db, actor, { channel, re: null, replyTo: null, text, labels, files, noSync, task: true }, now);
      const task = yield* createTaskRow(db, actor, written.id, channel, { needs, for: spec.for }, now);
      if (spec.key !== undefined) byKey.set(spec.key, task.id);
      tasks.push(task);
    }
    if (input.idempotencyKey) {
      yield* db.run(
        "INSERT INTO task_plans (owner, idempotency_key, task_ids, created_at) VALUES (?, ?, ?, ?)",
        actor.id,
        input.idempotencyKey,
        JSON.stringify(tasks.map((t) => t.id)),
        now,
      );
    }
    return tasks;
  });
