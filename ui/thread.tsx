import { useEffect } from "react";
import { Link } from "@tanstack/react-router";
import { approvalOf, attempt, live, m, mutate, peekRoot, schemas, useLive, type Actor, type Task } from "./api.js";
import { Button, Column, Composer, Empty, ErrorLine, FollowButton, Loading, MessageView, PageHeader } from "./components.js";
import { Chip, TaskBadge, Who, ago, plain } from "./format.js";

/** Reading a thread marks its inbox item read, but only when it has something unread. */
function useMarkRead(id: string, loaded: number) {
  const inbox = useLive(live.inbox("all"));
  const item = inbox.data?.items.find((i) => i.thread === id);
  const unread = item ? item.unread : inbox.data === undefined;
  useEffect(() => {
    if (!unread || loaded === 0) return;
    void mutate(m.mark, { id }, schemas.item).catch(() => undefined);
  }, [id, unread, loaded]);
}

export function ThreadView({ id, me }: { id: string; me: Actor | undefined }) {
  const { data, pending, error } = useLive(live.thread(id));
  const follows = useLive(live.follows());
  const loaded = data?.messages ?? [];
  // Until the thread arrives, show its first message from the list you came from.
  const peeked = pending ? peekRoot(id) : undefined;
  const messages = loaded.length ? loaded : peeked ? [peeked] : [];
  const root = messages[0];
  const following = follows.data?.threads.some((t) => t.thread === id) ?? false;

  useMarkRead(id, loaded.length);

  if (!root) {
    return pending ? (
      <Column>
        <Loading rows={3} />
      </Column>
    ) : (
      <Empty title="Thread not found">It may have been deleted, or the link is wrong.</Empty>
    );
  }
  return (
    <>
      <PageHeader
        title={root.deleted ? "Deleted thread" : plain(root.text)}
        subtitle={
          <>
            <Link to={`/c/${root.channel}`} className="font-mono hover:text-zinc-950">
              #{root.channel}
            </Link>
            {data && ` · ${loaded.length - 1} ${loaded.length === 2 ? "reply" : "replies"}`}
          </>
        }
        actions={
          <FollowButton target={{ thread: id }} following={following} followingLabel="Unfollow" />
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
            onSubmit={async (text, files) => Boolean(await attempt(() => mutate(m.reply, { id, text, files }, schemas.write)))}
          />
        </div>
      </Column>
    </>
  );
}

function TaskPanel({ task, me }: { task: Task; me: Actor | undefined }) {
  const owner = me !== undefined && (task.owner.id === me.id || task.owner.id.startsWith(`${me.principal}+`));
  const finished = ["completed", "failed", "canceled"].includes(task.state);
  const approval = approvalOf(task);
  const row = "grid grid-cols-[6rem_1fr] gap-x-4 py-2 sm:grid-cols-[7rem_1fr]";
  return (
    <section className="mt-2 mb-2 rounded-xl bg-zinc-50 p-4" aria-label="Task">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-base font-semibold sm:text-sm">Task</h2>
        <TaskBadge state={task.state} />
        {task.approvalRequired && <Chip tone={approval ? "sky" : "amber"}>{approval ? "Approved" : "Needs approval"}</Chip>}
        <div className="ml-auto flex gap-2">
          <ApprovalButtons task={task} me={me} />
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
        {task.approvalRequired && <ApprovalRow task={task} className={row} />}
        {task.needs.length > 0 && (
          <div className={row}>
            <dt className="font-medium text-zinc-950">Needs</dt>
            <dd className="flex flex-wrap gap-1.5">
              {task.needs.map((n) => (
                <Link key={n.id} to={`/t/${n.id}`} className="rounded-full hover:opacity-80">
                  <TaskBadge state={n.state} />
                </Link>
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

/**
 * Approve or revoke, where the caller can: `task.approve` in the channel, as a
 * member who isn't behind the task (the board checks the rest, and says why).
 */
function ApprovalButtons({ task, me }: { task: Task; me: Actor | undefined }) {
  const check = useLive(live.check(task.channel));
  const approval = approvalOf(task);
  const canApprove = check.data?.can.includes("task.approve") ?? false;
  const mine = (id: string | undefined) => me !== undefined && id !== undefined && (id === me.id || id.startsWith(`${me.principal}+`));
  const self = mine(task.owner.id) || mine(task.message.by.id) || mine(task.assignee?.id) || mine(task.holder?.id);
  const approvable =
    task.approvalRequired && !approval && canApprove && !self && !["completed", "canceled"].includes(task.state) && !task.blockedBy?.includes("external-untrusted");
  const revision = task.message.revision;
  if (approvable) {
    return (
      <Button
        title={`Approve revision ${revision} of this task's text, so it can be claimed`}
        onClick={() => void attempt(() => mutate(m.approve, { id: task.id, revision }, schemas.task))}
      >
        Approve
      </Button>
    );
  }
  if (approval && (canApprove || mine(approval.by.id))) {
    return <Button onClick={() => void attempt(() => mutate(m.revokeApproval, { id: task.id }, schemas.task))}>Revoke approval</Button>;
  }
  return null;
}

/** Who approved which revision, or what the task waits for. */
function ApprovalRow({ task, className }: { task: Task; className: string }) {
  const approval = approvalOf(task);
  return (
    <div className={className}>
      <dt className="font-medium text-zinc-950">Approval</dt>
      <dd className="text-zinc-600">
        {approval ? (
          <>
            Approved by <Who handle={approval.by.handle} /> <span className="tabular-nums">(rev {approval.revision})</span>
          </>
        ) : task.blockedBy?.includes("external-untrusted") ? (
          "Its root came from GitHub and isn't trusted, which an approval can't change"
        ) : (
          `Needs a member's approval of revision ${task.message.revision}`
        )}
      </dd>
    </div>
  );
}
