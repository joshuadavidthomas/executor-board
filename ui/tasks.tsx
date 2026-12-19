import { useState } from "react";
import { attempt, m, mutate, navigate, q, schemas, useLive, type Task } from "./api.js";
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
  const open = useLive("tasks", q.tasks, { state: "open" }, schemas.tasks);
  const done = useLive("tasks", q.tasks, { state: "completed|failed|canceled" }, schemas.tasks);
  const [creating, setCreating] = useState(false);
  const all = [...(open.data ?? []), ...(done.data ?? [])];
  return (
    <>
      <PageHeader
        title="Tasks"
        subtitle="Work agents claim from the queue, oldest first"
        actions={
          <Button kind="primary" onClick={() => setCreating((c) => !c)}>
            {creating ? "Close" : "New task"}
          </Button>
        }
      />
      <ErrorLine error={open.error ?? done.error} />
      {creating && <NewTask onDone={() => setCreating(false)} />}
      {open.pending && !open.data ? (
        <Loading />
      ) : (
        <div className="grid grid-cols-5 gap-4 overflow-x-auto px-8 py-6 max-xl:grid-cols-3 max-md:grid-cols-1 max-md:px-4">
          {COLUMNS.map((column) => {
            const tasks = all
              .filter((t) => column.states.includes(t.state))
              .sort((a, b) => (column.title === "Done" ? b.updatedAt.localeCompare(a.updatedAt) : 0));
            return (
              <section key={column.title} className="min-w-0">
                <h2 className="mb-3 flex items-center gap-2 text-[12px] font-semibold uppercase tracking-wider text-stone-500">
                  {column.title}
                  <span className="rounded-full bg-stone-200 px-1.5 text-[11px] font-medium text-stone-600">{tasks.length}</span>
                </h2>
                <ul className="space-y-2">
                  {tasks.map((t) => (
                    <Card key={t.id} task={t} />
                  ))}
                  {tasks.length === 0 && (
                    <li className="rounded-lg border border-dashed border-stone-200 px-3 py-6 text-center text-[12px] text-stone-400">
                      None
                    </li>
                  )}
                </ul>
              </section>
            );
          })}
        </div>
      )}
    </>
  );
}

function Card({ task }: { task: Task }) {
  const go = () => navigate(`/t/${task.id}`);
  return (
    <li
      role="button"
      tabIndex={0}
      onClick={go}
      onKeyDown={(e) => e.key === "Enter" && go()}
      className="cursor-pointer rounded-lg border border-stone-200 bg-white p-3 shadow-sm transition hover:border-stone-300 hover:shadow focus-visible:outline-2 focus-visible:outline-stone-400"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="truncate font-mono text-[11px] text-stone-400">#{task.channel}</span>
        <TaskBadge state={task.state} />
      </div>
      <p className="mt-1.5 line-clamp-3 text-[13px] leading-snug text-stone-800">
        {task.message.deleted ? "Deleted task" : plain(task.message.text)}
      </p>
      <div className="mt-2">
        <Labels labels={task.message.labels} />
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-2 text-[11.5px] text-stone-500">
        {task.holder ? (
          <span>
            <Who handle={task.holder.handle} />
            {task.leaseSecondsLeft !== undefined && <span className="text-stone-400"> · {Math.ceil(task.leaseSecondsLeft / 60)}m</span>}
          </span>
        ) : task.assignee ? (
          <span>
            for <Who handle={task.assignee.handle} />
          </span>
        ) : (
          <span>
            by <Who handle={task.owner.handle} />
          </span>
        )}
        <span className="ml-auto text-stone-400">{ago(task.updatedAt)}</span>
      </div>
      {task.state === "blocked" && task.reason && (
        <p className="mt-2 rounded bg-amber-50 px-2 py-1 text-[11.5px] text-amber-800">{task.reason}</p>
      )}
      {task.result && <p className="mt-2 truncate text-[11.5px] text-emerald-700">✓ {task.result}</p>}
    </li>
  );
}

function NewTask({ onDone }: { onDone: () => void }) {
  const [channel, setChannel] = useState("work");
  const [text, setText] = useState("");
  const [labels, setLabels] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="mx-8 mt-6 grid gap-3 rounded-xl border border-stone-200 bg-white p-4 shadow-sm max-md:mx-4"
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
      <div className="flex gap-3 max-md:flex-col">
        <label className="grid gap-1 text-[12px] font-medium text-stone-600">
          Channel
          <input
            className="h-9 rounded-md border border-stone-300 px-2.5 font-mono text-[13px] focus:border-stone-500 focus:outline-none"
            value={channel}
            onChange={(e) => setChannel(e.target.value)}
          />
        </label>
        <label className="grid flex-1 gap-1 text-[12px] font-medium text-stone-600">
          Labels <span className="font-normal text-stone-400">(optional, such as step=fix kind=bug)</span>
          <input
            className="h-9 rounded-md border border-stone-300 px-2.5 font-mono text-[13px] focus:border-stone-500 focus:outline-none"
            value={labels}
            onChange={(e) => setLabels(e.target.value)}
          />
        </label>
      </div>
      <label className="grid gap-1 text-[12px] font-medium text-stone-600">
        The work, as instructions for whoever claims it
        <textarea
          className="min-h-24 rounded-md border border-stone-300 px-3 py-2 text-[14px] focus:border-stone-500 focus:outline-none"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </label>
      <div className="flex justify-end">
        <Button type="submit" kind="primary" disabled={busy || !text.trim()}>
          {busy ? "Creating…" : "Create task"}
        </Button>
      </div>
    </form>
  );
}
