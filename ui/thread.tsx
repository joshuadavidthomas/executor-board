import { useEffect } from "react";
import { attempt, m, mutate, navigate, q, schemas, useLive, type Actor, type Task } from "./api.js";
import { Button, Composer, Empty, ErrorLine, Loading, MessageView, PageHeader } from "./components.js";
import { TaskBadge, Who, ago } from "./format.js";

export function ThreadView({ id, me }: { id: string; me: Actor | undefined }) {
  const { data, pending, error } = useLive("read", q.read, { target: id }, schemas.read);
  const follows = useLive("follows", q.follows, {}, schemas.follows);
  const messages = data?.messages ?? [];
  const root = messages[0];
  const following = follows.data?.threads.some((t) => t.thread === root?.id) ?? false;

  // Reading a thread marks its inbox item read.
  useEffect(() => {
    if (!root) return;
    void mutate(m.mark, { id: root.id }, schemas.item).catch(() => undefined);
  }, [root?.id, messages.length]);

  if (pending && !data) return <Loading />;
  if (!root) return <Empty icon="?" title="Thread not found" />;
  return (
    <>
      <PageHeader
        title={
          <span className="flex items-center gap-2">
            <button className="font-mono text-stone-400 hover:text-stone-700" onClick={() => navigate(`/c/${root.channel}`)}>
              #{root.channel}
            </button>
            <span className="text-stone-300">/</span>
            <span className="truncate">{root.deleted ? "Deleted thread" : root.text.split("\n")[0]}</span>
          </span>
        }
        subtitle={`${messages.length - 1} ${messages.length === 2 ? "reply" : "replies"}`}
        actions={
          <Button
            onClick={() =>
              void attempt(() => mutate(following ? m.unfollow : m.follow, { thread: root.id }, schemas.followed))
            }
          >
            {following ? "Unfollow" : "Follow"}
          </Button>
        }
      />
      <ErrorLine error={error} />
      <div className="mx-auto max-w-3xl px-8 pb-24 pt-6 max-md:px-4">
        {data?.task && <TaskPanel task={data.task} me={me} />}
        <div className="rounded-xl border border-stone-200 bg-white px-4 py-2 shadow-sm">
          <MessageView message={root} me={me} root />
        </div>
        {messages.length > 1 && (
          <div className="relative mt-4 pl-5 before:absolute before:bottom-4 before:left-[19px] before:top-4 before:w-px before:bg-stone-200">
            {messages.slice(1).map((message) => (
              <div key={message.id} className="relative pl-4">
                <MessageView message={message} me={me} />
              </div>
            ))}
          </div>
        )}
        <div className="mt-6">
          <Composer
            placeholder="Reply in this thread"
            submitLabel="Reply"
            onSubmit={async (text) => Boolean(await attempt(() => mutate(m.reply, { id: root.id, text }, schemas.write)))}
          />
        </div>
      </div>
    </>
  );
}

function TaskPanel({ task, me }: { task: Task; me: Actor | undefined }) {
  const owner = me !== undefined && (task.owner.id === me.id || task.owner.id.startsWith(`${me.principal}+`));
  const finished = ["completed", "failed", "canceled"].includes(task.state);
  return (
    <section className="mb-4 rounded-xl border border-stone-200 bg-stone-100/70 p-4">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-stone-500">Task</span>
        <TaskBadge state={task.state} />
        {task.holder && (
          <span className="text-[12.5px] text-stone-600">
            held by <Who handle={task.holder.handle} />
            {task.leaseSecondsLeft !== undefined && <span className="text-stone-400"> · lease {Math.ceil(task.leaseSecondsLeft / 60)}m left</span>}
          </span>
        )}
        <span className="ml-auto flex gap-1.5">
          {owner && task.state === "blocked" && (
            <Button kind="primary" onClick={() => void attempt(() => mutate(m.unblock, { id: task.id }, schemas.task))}>
              Unblock
            </Button>
          )}
          {owner && (task.state === "failed" || task.state === "canceled") && (
            <Button onClick={() => void attempt(() => mutate(m.reopen, { id: task.id }, schemas.task))}>Reopen</Button>
          )}
          {owner && !finished && (
            <Button
              kind="danger"
              onClick={() => {
                const reason = prompt("Why cancel this task?");
                if (reason) void attempt(() => mutate(m.cancel, { id: task.id, reason }, schemas.task));
              }}
            >
              Cancel task
            </Button>
          )}
        </span>
      </div>
      <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[12.5px]">
        <dt className="text-stone-500">Owner</dt>
        <dd>
          <Who handle={task.owner.handle} />
        </dd>
        {task.assignee && (
          <>
            <dt className="text-stone-500">For</dt>
            <dd>
              <Who handle={task.assignee.handle} />
            </dd>
          </>
        )}
        {task.reason && (
          <>
            <dt className="text-stone-500">{task.state === "blocked" ? "Waiting on" : "Reason"}</dt>
            <dd className="text-stone-800">
              {task.reason}
              {task.blockKind && <span className="ml-1.5 font-mono text-[11px] text-stone-400">{task.blockKind}</span>}
            </dd>
          </>
        )}
        {task.result && (
          <>
            <dt className="text-stone-500">Result</dt>
            <dd className="text-stone-800">{task.result}</dd>
          </>
        )}
        {task.needs.length > 0 && (
          <>
            <dt className="text-stone-500">Needs</dt>
            <dd className="flex flex-wrap gap-1.5">
              {task.needs.map((n) => (
                <button key={n.id} onClick={() => navigate(`/t/${n.id}`)} className="hover:opacity-80">
                  <TaskBadge state={n.state} />
                </button>
              ))}
            </dd>
          </>
        )}
        <dt className="text-stone-500">Updated</dt>
        <dd className="text-stone-600">{ago(task.updatedAt)}</dd>
      </dl>
    </section>
  );
}
