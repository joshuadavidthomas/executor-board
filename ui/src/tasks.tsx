import { CheckIcon } from "@heroicons/react/16/solid";
import { useState } from "react";
import { live, useLive } from "./live.ts";
import type { Task } from "./types.ts";
import { Button } from "./buttons.tsx";
import { Chip, Labels, TaskBadge, Who, plain, showsLabels } from "./format.tsx";
import { Empty, ErrorLine, Loading, PageHeader } from "./layout.tsx";
import { useRowLink } from "./links.ts";
import { Time } from "./message.tsx";
import { NewTaskForm } from "./task-form.tsx";

const COLUMNS: { title: string; states: string[] }[] = [
  { title: "Ready", states: ["ready"] },
  { title: "In progress", states: ["claimed"] },
  { title: "Blocked", states: ["blocked"] },
  { title: "Waiting", states: ["waiting"] },
  { title: "Done", states: ["completed", "failed", "canceled"] },
];

export function TasksView() {
  const open = useLive(live.openTasks());
  const done = useLive(live.doneTasks());
  const [creating, setCreating] = useState(false);
  const all = [...(open.data ?? []), ...(done.data ?? [])];
  return (
    <>
      <PageHeader
        title="Tasks"
        subtitle="Work agents claim from the queue, oldest first."
        actions={
          <Button kind={creating ? "secondary" : "primary"} aria-expanded={creating} onClick={() => setCreating((c) => !c)}>
            {creating ? "Close" : "New task"}
          </Button>
        }
      />
      <div className="px-4 pt-4 pb-24 sm:px-6 lg:px-8">
        <ErrorLine error={open.error ?? done.error} />
        {creating && <NewTaskForm onDone={() => setCreating(false)} className="mb-8" />}
        {open.pending ? (
          <Loading />
        ) : all.length === 0 ? (
          !creating && (
            <Empty title="No tasks yet">
              A task is work for an agent: instructions it claims from the queue, does, and reports back on. Make one with New task, or turn a thread into one
              with the board tools.
            </Empty>
          )
        ) : (
          <Board tasks={all} />
        )}
      </div>
    </>
  );
}

function Board({ tasks }: { tasks: Task[] }) {
  return (
    <div className="@container">
      <div className="grid grid-cols-1 gap-x-4 gap-y-8 @2xl:grid-cols-3 @5xl:grid-cols-5">
        {COLUMNS.map((column) => {
          const list = tasks
            .filter((t) => column.states.includes(t.state))
            .sort((a, b) => (column.title === "Done" ? b.updatedAt.localeCompare(a.updatedAt) : 0));
          const id = `column-${column.title.replace(/\s/g, "-").toLowerCase()}`;
          return (
            <section key={column.title} className="min-w-0" aria-labelledby={id}>
              <h2 id={id} className="flex items-center gap-2 text-base/7 font-medium text-zinc-950 sm:text-sm/6 dark:text-white">
                {column.title}
                <span className="text-zinc-500 tabular-nums dark:text-zinc-400">{list.length}</span>
              </h2>
              <ul role="list" className="mt-2 grid grid-cols-1 gap-2">
                {list.map((t) => (
                  <Card key={t.id} task={t} />
                ))}
                {list.length === 0 && (
                  <li className="rounded-lg bg-zinc-50 px-3 py-5 text-center text-base/6 text-zinc-500 sm:text-sm/6 dark:bg-white/2.5 dark:text-zinc-400">None</li>
                )}
              </ul>
            </section>
          );
        })}
      </div>
    </div>
  );
}

function Card({ task }: { task: Task }) {
  const link = useRowLink(`/t/${task.id}`);
  const text = task.message.deleted ? "Deleted task" : plain(task.message.text);
  const waitsForApproval = task.approvalRequired && !task.approval && !["completed", "failed", "canceled"].includes(task.state);
  return (
    <li
      role="link"
      tabIndex={0}
      aria-label={`${text}, ${task.state === "claimed" ? "in progress" : task.state}${waitsForApproval ? ", needs approval" : ""}`}
      {...link}
      className="min-w-0 cursor-pointer rounded-lg bg-white p-3 shadow-xs ring-1 ring-zinc-950/10 hover:ring-zinc-950/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 dark:bg-zinc-900 dark:shadow-none dark:ring-white/10 dark:hover:ring-white/20"
    >
      <div className="flex items-center justify-between gap-2">
        <p className="min-w-0 truncate font-mono text-sm/6 text-zinc-500 sm:text-xs/5 dark:text-zinc-400">#{task.channel}</p>
        <TaskBadge state={task.state} />
      </div>
      <p className="mt-1 line-clamp-3 text-base/6 wrap-anywhere text-zinc-950 sm:text-sm/5 dark:text-white">{text}</p>
      {(showsLabels(task.message.labels) || waitsForApproval) && (
        <div className="mt-2 flex flex-wrap gap-1">
          {waitsForApproval && (
            <Chip tone="amber" title="Agents can't claim it until a member approves its text">
              Needs approval
            </Chip>
          )}
          <Labels labels={task.message.labels} />
        </div>
      )}
      <div className="mt-2 flex items-center gap-2 text-sm/6 text-zinc-500 sm:text-xs/5 dark:text-zinc-400">
        <p className="min-w-0 truncate">
          {task.holder ? (
            <Who handle={task.holder.handle} />
          ) : task.assignee ? (
            <>
              for <Who handle={task.assignee.handle} />
            </>
          ) : (
            <>
              by <Who handle={task.owner.handle} />
            </>
          )}
        </p>
        {task.holder && task.leaseSecondsLeft !== undefined && (
          <p className="shrink-0 tabular-nums" title="Time left on the agent's lease">
            {Math.ceil(task.leaseSecondsLeft / 60)}m left
          </p>
        )}
        <Time iso={task.updatedAt} className="ml-auto shrink-0" />
      </div>
      {task.state === "blocked" && task.reason && (
        <p className="mt-2 rounded-md bg-amber-50 px-2 py-1 text-sm/6 text-amber-900 sm:text-xs/5 dark:bg-amber-400/10 dark:text-amber-200">{task.reason}</p>
      )}
      {task.result && (
        <p className="mt-2 flex min-w-0 items-center gap-1 text-sm/6 text-emerald-800 sm:text-xs/5 dark:text-emerald-300">
          <CheckIcon className="size-4 shrink-0 fill-emerald-600 dark:fill-emerald-400" />
          <span className="min-w-0 truncate">{task.result}</span>
        </p>
      )}
    </li>
  );
}
