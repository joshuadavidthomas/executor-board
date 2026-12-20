/** `tasks.create`, `tasks.createMany`, `tasks.promote`: make tasks. */
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";
import { transactAs, type WriteAs } from "../acting.ts";
import { loadAccess, requireAccess } from "../access.ts";
import type { Db } from "../db.ts";
import { BoardFailure, boardError, pure, type BoardError } from "../errors.ts";
import { getMessageRow, hydrateOne } from "../hydrate.ts";
import type { Actor } from "../identity.ts";
import { described } from "../shapes.ts";
import { Task } from "../shapes/tasks.ts";
import { createTaskRow, startTask, type Made } from "../tasks/create.ts";
import { createPlan } from "../tasks/plan.ts";
import { PROMOTED_FROM, taskOut, tasksOut } from "../tasks/out.ts";
import { expireLeases, findTask } from "../tasks/rows.ts";
import { requireTrustedRoot } from "../trust.ts";
import { validateChannel } from "../validate.ts";
import { For, Labels, NewTaskFields, TaskFiles, TaskNoSync, WriteAsFields } from "./task-fields.ts";

const opt = Schema.optionalKey;

export const Create = Tool.make("tasks.create", {
  description:
    "Create a task agents can claim: a new thread in `channel` with `text`, or make the existing thread `id` a task. Takes `task.create` in the channel (whoever created a channel has it there), and `task.assign` for `for`. A thread synced from GitHub becomes a task only if its root is trusted (`provenance.trust`); otherwise this fails with `external_root`: use `tasks.promote`.",
  parameters: Schema.Struct({
    channel: opt(described(Schema.String, "Channel for a new task thread")),
    text: opt(described(Schema.String, "The work, as instructions for whoever claims it (Markdown)")),
    id: opt(
      described(Schema.String, "Instead of channel/text: make this existing thread a task, as it is (no labels, files, noSync or idempotencyKey)"),
    ),
    labels: Labels,
    files: TaskFiles,
    ...NewTaskFields,
  }),
  success: Task,
  failure: BoardFailure,
});

export const Promote = Tool.make("tasks.promote", {
  description:
    "Write a task of your own from a thread synced in from GitHub, such as an issue by an author the repository doesn't trust, which can't become a task as it is (`external_root`). Read the thread, then write the work in `text`, in your words: the new task's root is yours, in `channel` (default: the thread's channel). It links back with a `board.promoted_from` block and the label `board.promoted_from=<thread id>`, and the original stays as it is. Refused for a thread whose root is denounced. Takes `read` where the thread is, `task.create` in the channel, and `task.assign` for `for`. With `idempotencyKey`, a retry returns the same task.",
  parameters: Schema.Struct({
    id: described(Schema.String, "Any message id in a thread synced in from GitHub"),
    text: described(Schema.String, "The work, in your words, as instructions for whoever claims it (Markdown)"),
    channel: opt(described(Schema.String, "Channel for the task; default the thread's channel")),
    labels: opt(described(Schema.Record(Schema.String, Schema.String), "Route work, as in `tasks.create`. Takes the `label` permission.")),
    ...NewTaskFields,
  }),
  success: Task,
  failure: BoardFailure,
});

export const CreateMany = Tool.make("tasks.createMany", {
  description:
    "Create a plan of tasks in one channel in one write (takes `task.create` there, and `task.assign` for `for`), where later tasks can wait for earlier ones by `key`. With `idempotencyKey`, running the same plan again creates nothing. One write holds 15 units (14 with `idempotencyKey`): each task, label, file and prerequisite counts one. Split a longer plan into several calls, earliest tasks first, passing the ids an earlier call returned in `needs`; a ready task from an earlier call can be claimed before a later one lands.",
  parameters: Schema.Struct({
    channel: Schema.String,
    tasks: Schema.Array(
      Schema.Struct({
        key: opt(described(Schema.String, "Names this task for `needs` of later tasks in the plan")),
        text: Schema.String,
        labels: opt(Schema.Record(Schema.String, Schema.String)),
        needs: opt(Schema.Array(described(Schema.String, "The `key` of an earlier task in this plan, or an existing task id"))),
        for: For,
        files: TaskFiles,
        noSync: TaskNoSync,
      }),
    ),
    idempotencyKey: opt(Schema.String),
    ...WriteAsFields,
  }),
  success: Schema.Array(Task),
  failure: BoardFailure,
});

/** Make a task in one transaction as the caller, after recording lapsed leases; return it as its maker sees it. */
const makeTask = (db: Db, input: WriteAs, work: (actor: Actor, now: number) => Effect.Effect<Made, BoardError>) =>
  transactAs(db, input, (actor, now) =>
    Effect.gen(function* () {
      yield* expireLeases(db, now);
      const made = yield* work(actor, now);
      return yield* taskOut(db, made.task, actor, now);
    }),
  );

type CreateInput = Tool.Parameters<typeof Create>;

/** Make the existing thread `id` a task, as it is. */
const convert = (db: Db, actor: Actor, input: CreateInput & { id: string }, now: number) =>
  Effect.gen(function* () {
    const extra = (["channel", "text", "labels", "files", "noSync", "idempotencyKey"] as const).filter((k) => input[k] !== undefined);
    if (extra.length) {
      return yield* boardError(
        "invalid_input",
        `\`id\` makes an existing thread a task as it is; drop ${extra.map((k) => `\`${k}\``).join(", ")}, or create a new task with \`channel\` and \`text\`.`,
      );
    }
    const row = yield* getMessageRow(db, input.id);
    const root = row.re ?? row.id;
    if (yield* findTask(db, root)) return yield* boardError("task_exists", `${root} is already a task.`);
    const rootRow = yield* getMessageRow(db, root);
    yield* requireAccess(db, actor, rootRow.channel, "post");
    if (rootRow.deleted_at !== null) return yield* boardError("message_deleted", `${root} was deleted.`);
    yield* requireTrustedRoot(db, root, "convert");
    return { posted: null, task: yield* createTaskRow(db, actor, root, rootRow.channel, input, now) };
  });

export const create = (db: Db, input: CreateInput) =>
  makeTask(db, input, (actor, now) =>
    Effect.gen(function* () {
      if (input.id) return yield* convert(db, actor, { ...input, id: input.id }, now);
      if (!input.channel || !input.text) {
        return yield* boardError("invalid_input", "Give `channel` and `text` for a new task, or `id` for an existing thread.");
      }
      const channel = yield* pure(() => validateChannel(input.channel!));
      const { text, labels, files, noSync, idempotencyKey } = input;
      return yield* startTask(db, actor, channel, { text, labels, files, noSync, idempotencyKey }, input, now);
    }),
  );

/** The synced thread a promoted task's root links back to. */
const promotedFrom = (db: Db, id: string) =>
  Effect.map(
    db.first<{ value: string }>("SELECT value FROM labels WHERE message_id = ? AND key = ?", id, PROMOTED_FROM),
    (r) => r?.value,
  );

/** A task of the caller's own from a synced thread; board threads fail `not_synced`, denounced ones `denounced`. */
export const promote = (db: Db, input: Tool.Parameters<typeof Promote>) =>
  makeTask(db, input, (actor, now) =>
    Effect.gen(function* () {
      const row = yield* getMessageRow(db, input.id);
      const source = yield* hydrateOne(db, row.re ?? row.id, actor.id);
      yield* requireAccess(db, actor, source.channel, "read");
      const { trust, repository, url } = source.provenance;
      if (trust === undefined) {
        return yield* boardError("not_synced", `${source.id} was written on the board; make it a task with tasks.create and \`id\`.`);
      }
      if (trust === "denounced") {
        return yield* boardError("denounced", `${source.id} is by an author ${repository ?? "the repository"}'s vouch list denounces; it can't be promoted.`);
      }
      const data = { id: source.id, ...(repository ? { repository } : {}), ...(url ? { url } : {}) };
      const block = { schema: PROMOTED_FROM, version: 1, data };
      const { text, labels, noSync, idempotencyKey } = input;
      const channel = yield* pure(() => validateChannel(input.channel ?? source.channel));
      const write = { text, labels, noSync, idempotencyKey, blocks: [block] };
      const same = (task: { id: string }) => Effect.map(promotedFrom(db, task.id), (from) => from === source.id);
      const link = (id: string) => db.run("INSERT INTO labels (message_id, key, value) VALUES (?, ?, ?)", id, PROMOTED_FROM, source.id);
      return yield* startTask(db, actor, channel, write, input, now, same, link);
    }),
  );

export const createMany = (db: Db, input: Tool.Parameters<typeof CreateMany>) =>
  transactAs(db, input, (actor, now) =>
    Effect.gen(function* () {
      yield* expireLeases(db, now);
      const tasks = yield* createPlan(db, actor, input, now);
      return yield* tasksOut(db, tasks, actor, now, yield* loadAccess(db, actor));
    }),
  );
