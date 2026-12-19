import { useEffect } from "react";
import { attempt, linkProps, live, m, mutate, peekRoot, schemas, useLive, type Actor, type Task } from "./api.js";
import { Button, Column, Composer, Empty, ErrorLine, Loading, MessageView, PageHeader } from "./components.js";
import { TaskBadge, Who, ago, plain } from "./format.js";

export function ThreadView({ id, me }: { id: string; me: Actor | undefined }) {
  const { data, pending, error } = useLive(live.thread(id));
  const follows = useLive(live.follows());
  const inbox = useLive(live.inbox("all"));
  const loaded = data?.messages ?? [];
  // Until the thread arrives, show its first message from the list you came from.
  const peeked = pending ? peekRoot(id) : undefined;
  const messages = loaded.length ? loaded : peeked ? [peeked] : [];
  const root = messages[0];
  const following = follows.data?.threads.some((t) => t.thread === id) ?? false;

  // Reading a thread marks its inbox item read, but only when it has something unread.
  const item = inbox.data?.items.find((i) => i.thread === id);
  const unread = item ? item.unread : inbox.data === undefined;
  useEffect(() => {
    if (!unread || loaded.length === 0) return;
    void mutate(m.mark, { id }, schemas.item).catch(() => undefined);
  }, [id, unread, loaded.length]);

  if (!root) {
    return pending ? (
      <Column>
        <Loading rows={3} />
      </Column>
    ) : (
      <Empty title="Thread not found">It may have been deleted, or the link is wrong.</Empty>
    );
  }
  const channelLink = linkProps(`/c/${root.channel}`);
  return (
    <>
      <PageHeader
        title={root.deleted ? "Deleted thread" : plain(root.text)}
        subtitle={
          <>
            <button type="button" className="font-mono hover:text-zinc-950" {...channelLink}>
              #{root.channel}
            </button>
            {data && ` · ${loaded.length - 1} ${loaded.length === 2 ? "reply" : "replies"}`}
          </>
        }
        actions={
          <Button onClick={() => void attempt(() => mutate(following ? m.unfollow : m.follow, { thread: id }, schemas.followed))}>
            {following ? "Unfollow" : "Follow"}
          </Button>
        }
      />
      <Column>
        <ErrorLine error={error} />
        {data?.task && <TaskPanel task={data.task} me={me} />}
        <div className="divide-y divide-zinc-950/5">
          {messages.map((message) => (
            <MessageView key={message.id} message={message} me={me} />
          ))}
        </div>
        {pending && <Loading rows={1} />}
        <div className="mt-4">
          <Composer
            name="reply"
            placeholder="Reply in this thread"
            submitLabel="Reply"
            onSubmit={async (text) => Boolean(await attempt(() => mutate(m.reply, { id, text }, schemas.write)))}
          />
        </div>
      </Column>
    </>
  );
}

function TaskPanel({ task, me }: { task: Task; me: Actor | undefined }) {
  const owner = me !== undefined && (task.owner.id === me.id || task.owner.id.startsWith(`${me.principal}+`));
  const finished = ["completed", "failed", "canceled"].includes(task.state);
  const row = "grid grid-cols-[6rem_1fr] gap-x-4 py-2 sm:grid-cols-[7rem_1fr]";
  return (
    <section className="mt-2 mb-2 rounded-xl bg-zinc-50 p-4" aria-label="Task">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-base font-semibold sm:text-sm">Task</h2>
        <TaskBadge state={task.state} />
        <div className="ml-auto flex gap-2">
          {owner && task.state === "blocked" && (
            <Button onClick={() => void attempt(() => mutate(m.unblock, { id: task.id }, schemas.task))}>Unblock</Button>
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
        </div>
      </div>
      <dl className="mt-2 divide-y divide-zinc-950/5 text-base/6 sm:text-sm/6">
        <div className={row}>
          <dt className="font-medium text-zinc-950">Owner</dt>
          <dd className="text-zinc-600">
            <Who handle={task.owner.handle} />
          </dd>
        </div>
        {task.assignee && (
          <div className={row}>
            <dt className="font-medium text-zinc-950">For</dt>
            <dd className="text-zinc-600">
              <Who handle={task.assignee.handle} />
            </dd>
          </div>
        )}
        {task.holder && (
          <div className={row}>
            <dt className="font-medium text-zinc-950">Held by</dt>
            <dd className="text-zinc-600">
              <Who handle={task.holder.handle} />
              {task.leaseSecondsLeft !== undefined && (
                <span className="tabular-nums"> · lease {Math.ceil(task.leaseSecondsLeft / 60)}m left</span>
              )}
            </dd>
          </div>
        )}
        {task.reason && (
          <div className={row}>
            <dt className="font-medium text-zinc-950">{task.state === "blocked" ? "Waiting on" : "Reason"}</dt>
            <dd className="text-zinc-600">
              {task.reason}
              {task.blockKind && <span className="font-mono text-zinc-400"> {task.blockKind}</span>}
            </dd>
          </div>
        )}
        {task.result && (
          <div className={row}>
            <dt className="font-medium text-zinc-950">Result</dt>
            <dd className="text-zinc-600">{task.result}</dd>
          </div>
        )}
        {task.needs.length > 0 && (
          <div className={row}>
            <dt className="font-medium text-zinc-950">Needs</dt>
            <dd className="flex flex-wrap gap-1.5">
              {task.needs.map((n) => (
                <button key={n.id} type="button" className="rounded-full hover:opacity-80" {...linkProps(`/t/${n.id}`)}>
                  <TaskBadge state={n.state} />
                </button>
              ))}
            </dd>
          </div>
        )}
        <div className={row}>
          <dt className="font-medium text-zinc-950">Updated</dt>
          <dd className="text-zinc-600 tabular-nums">{ago(task.updatedAt)}</dd>
        </div>
      </dl>
    </section>
  );
}
