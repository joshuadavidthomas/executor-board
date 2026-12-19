import { CheckIcon } from "@heroicons/react/16/solid";
import { useState } from "react";
import { attempt, linkProps, live, m, mutate, navigate, schemas, useLive, type Task } from "./api.js";
import { Button, ErrorLine, Loading, PageHeader } from "./components.js";
import { Labels, TaskBadge, Who, ago, plain } from "./format.js";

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
          <Button kind={creating ? "secondary" : "primary"} onClick={() => setCreating((c) => !c)}>
            {creating ? "Close" : "New task"}
          </Button>
        }
      />
      <div className="px-4 pt-4 pb-24 sm:px-6 lg:px-8">
        <ErrorLine error={open.error ?? done.error} />
        {creating && <NewTask onDone={() => setCreating(false)} />}
        {open.pending ? (
          <Loading />
        ) : (
          <div className="@container">
            <div className="grid grid-cols-1 gap-x-4 gap-y-8 @2xl:grid-cols-3 @4xl:grid-cols-5">
              {COLUMNS.map((column) => {
                const tasks = all
                  .filter((t) => column.states.includes(t.state))
                  .sort((a, b) => (column.title === "Done" ? b.updatedAt.localeCompare(a.updatedAt) : 0));
                return (
                  <section key={column.title} className="min-w-0" aria-label={column.title}>
                    <h2 className="flex items-center gap-2 text-base/7 font-medium text-zinc-950 sm:text-sm/6">
                      {column.title}
                      <span className="text-zinc-400 tabular-nums">{tasks.length}</span>
                    </h2>
                    <ul role="list" className="mt-2 grid gap-2">
                      {tasks.map((t) => (
                        <Card key={t.id} task={t} />
                      ))}
                      {tasks.length === 0 && (
                        <li className="rounded-lg bg-zinc-50 px-3 py-5 text-center text-base/6 text-zinc-400 sm:text-sm/6">None</li>
                      )}
                    </ul>
                  </section>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </>
  );
}

function Card({ task }: { task: Task }) {
  const to = `/t/${task.id}`;
  const link = linkProps(to);
  return (
    <li
      role="link"
      tabIndex={0}
      onClick={() => navigate(to)}
      onPointerDown={link.onPointerDown}
      onPointerEnter={link.onPointerEnter}
      onPointerLeave={link.onPointerLeave}
      onKeyDown={(e) => e.key === "Enter" && navigate(to)}
      className="cursor-pointer rounded-lg bg-white p-3 shadow-xs ring-1 ring-zinc-950/10 hover:ring-zinc-950/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500"
    >
      <div className="flex items-center justify-between gap-2">
        <p className="min-w-0 truncate font-mono text-sm/6 text-zinc-500 sm:text-xs/5">#{task.channel}</p>
        <TaskBadge state={task.state} />
      </div>
      <p className="mt-1 line-clamp-3 text-base/6 text-zinc-950 sm:text-sm/5">
        {task.message.deleted ? "Deleted task" : plain(task.message.text)}
      </p>
      {Object.keys(task.message.labels).some((k) => k !== "board.task") && (
        <div className="mt-2 flex flex-wrap gap-1">
          <Labels labels={task.message.labels} />
        </div>
      )}
      <div className="mt-2 flex items-center gap-2 text-sm/6 text-zinc-500 sm:text-xs/5">
        <p className="min-w-0 truncate">
          {task.holder ? (
            <>
              <Who handle={task.holder.handle} />
              {task.leaseSecondsLeft !== undefined && <span className="tabular-nums"> · {Math.ceil(task.leaseSecondsLeft / 60)}m</span>}
            </>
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
        <p className="ml-auto shrink-0 text-zinc-400 tabular-nums">{ago(task.updatedAt)}</p>
      </div>
      {task.state === "blocked" && task.reason && (
        <p className="mt-2 rounded-md bg-amber-50 px-2 py-1 text-sm/6 text-amber-900 sm:text-xs/5">{task.reason}</p>
      )}
      {task.result && (
        <p className="mt-2 flex items-center gap-1 text-sm/6 text-emerald-800 sm:text-xs/5">
          <CheckIcon className="size-4 shrink-0 fill-emerald-600" />
          <span className="truncate">{task.result}</span>
        </p>
      )}
    </li>
  );
}

const FIELD =
  "w-full rounded-lg bg-white px-3 py-2 text-base/6 text-zinc-950 shadow-xs ring-1 ring-zinc-950/10 placeholder:text-zinc-400 focus:outline-2 focus:-outline-offset-1 focus:outline-blue-500 sm:py-1.5 sm:text-sm/6";

function NewTask({ onDone }: { onDone: () => void }) {
  const [channel, setChannel] = useState("work");
  const [text, setText] = useState("");
  const [labels, setLabels] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="mb-8 grid max-w-2xl gap-4 rounded-xl bg-zinc-50 p-4"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!text.trim() || !channel.trim()) return;
        setBusy(true);
        const parsed = Object.fromEntries(
          labels
            .split(/[\s,]+/)
            .filter((l) => l.includes("="))
            .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
        );
        const task = await attempt(() =>
          mutate(m.createTask, { channel: channel.trim(), text, ...(Object.keys(parsed).length ? { labels: parsed } : {}) }, schemas.task),
        );
        setBusy(false);
        if (task) {
          setText("");
          onDone();
        }
      }}
    >
      <div className="grid gap-4 sm:grid-cols-[12rem_1fr]">
        <div className="grid gap-1.5">
          <label htmlFor="task-channel" className="text-base/6 font-medium sm:text-sm/6">
            Channel
          </label>
          <input id="task-channel" name="channel" className={`${FIELD} font-mono`} value={channel} onChange={(e) => setChannel(e.target.value)} />
        </div>
        <div className="grid gap-1.5">
          <label htmlFor="task-labels" className="text-base/6 font-medium sm:text-sm/6">
            Labels <span className="font-normal text-zinc-500">(optional)</span>
          </label>
          <input
            id="task-labels"
            name="labels"
            className={`${FIELD} font-mono`}
            placeholder="step=fix kind=bug"
            value={labels}
            onChange={(e) => setLabels(e.target.value)}
          />
        </div>
      </div>
      <div className="grid gap-1.5">
        <label htmlFor="task-text" className="text-base/6 font-medium sm:text-sm/6">
          Instructions for whoever claims it
        </label>
        <textarea id="task-text" name="text" className={`${FIELD} min-h-24`} value={text} onChange={(e) => setText(e.target.value)} />
      </div>
      <div className="flex justify-end">
        <Button type="submit" kind="primary" disabled={busy || !text.trim()}>
          {busy ? "Creating…" : "Create task"}
        </Button>
      </div>
    </form>
  );
}
