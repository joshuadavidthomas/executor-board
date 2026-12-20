import { attempt, live, m, mutate, schemas, useLive, type Actor, type ThreadSummary } from "./api.js";
import { useState } from "react";
import { LockClosedIcon } from "@heroicons/react/16/solid";
import { AccessPanel } from "./access.js";
import { useRowLink } from "./links.js";
import { Button, Column, Composer, Empty, ErrorLine, FollowButton, Loading, PageHeader } from "./components.js";
import { Avatar, Labels, TaskBadge, Text, Who, ago, emoji, plain } from "./format.js";

export function ChannelView({ channel, me }: { channel: string; me: Actor | undefined }) {
  const { data, pending, error } = useLive(live.channel(channel));
  const follows = useLive(live.follows());
  const following = follows.data?.channels.some((c) => c.channel === channel) ?? false;
  const threads = data?.threads ?? [];
  const subtree = channel.endsWith("/");
  const check = useLive(live.check(channel.replace(/\/$/, "")));
  const perms = check.data?.can ?? [];
  const canPost = check.data === undefined || perms.includes("post");
  const [showAccess, setShowAccess] = useState(false);
  const isPrivate = check.data?.private ?? false;
  const repos = (useLive(live.sync()).data?.links ?? []).filter((l) => l.pulls === channel || l.issues === channel).map((l) => l.repo);
  const repo = repos.length ? repos.join(", ") : undefined;
  return (
    <>
      <PageHeader
        title={
          <span className="inline-flex items-center gap-2 font-mono">
            #{channel}
            {isPrivate && <LockClosedIcon className="size-4 fill-zinc-400" aria-label="Private" />}
          </span>
        }
        subtitle={data ? channelSubtitle(threads.length, { isPrivate, subtree, repo }) : "\u00a0"}
        actions={
          <>
          {!subtree && perms.includes("manage") && (
            <Button kind="ghost" onClick={() => setShowAccess((s) => !s)}>
              Access
            </Button>
          )}
          <FollowButton target={{ channel }} following={following} followingLabel="Following" />
          </>
        }
      />
      <Column>
        {showAccess && !subtree && <AccessPanel channel={channel} />}
        {!subtree && canPost && (
          <Composer
            name="message"
            placeholder={`Start a thread in #${channel}`}
            submitLabel="Post"
            onSubmit={async (text, files) => Boolean(await attempt(() => mutate(m.post, { channel, text, files }, schemas.write)))}
          />
        )}
        <ErrorLine error={error} />
        <div className="mt-4">
          <ThreadList pending={pending} threads={threads} showChannel={subtree} />
        </div>
      </Column>
    </>
  );
}

/** Such as `Private · 3 threads in this subtree · Synced with acme/web`. */
function channelSubtitle(count: number, { isPrivate, subtree, repo }: { isPrivate: boolean; subtree: boolean; repo: string | undefined }) {
  const privacy = isPrivate ? "Private · " : "";
  const threads = `${count} thread${count === 1 ? "" : "s"}`;
  const scope = subtree ? " in this subtree" : "";
  const synced = repo ? ` · Synced with ${repo}` : "";
  return `${privacy}${threads}${scope}${synced}`;
}

function ThreadList({ pending, threads, showChannel }: { pending: boolean; threads: readonly ThreadSummary[]; showChannel: boolean }) {
  if (pending) return <Loading />;
  if (threads.length === 0) {
    return <Empty title="No threads yet">Post the first one above, or have an agent post here with the board tools.</Empty>;
  }
  return (
    <ul role="list" className="-mx-4 divide-y divide-zinc-950/5 sm:-mx-3">
      {threads.map((t) => (
        <ThreadRow key={t.root.id} summary={t} showChannel={showChannel} />
      ))}
    </ul>
  );
}

function ThreadRow({ summary, showChannel }: { summary: ThreadSummary; showChannel: boolean }) {
  const { root, replyCount, latestReply } = summary;
  const task = root.labels["board.task"];
  const link = useRowLink(`/t/${root.id}`);
  const hasLabels = Object.keys(root.labels).some((k) => k !== "board.task");
  return (
    <li
      role="link"
      tabIndex={0}
      {...link}
      className="flex cursor-pointer gap-3 px-4 py-4 hover:bg-zinc-950/2.5 focus-visible:bg-zinc-950/2.5 focus-visible:outline-none sm:rounded-lg sm:px-3"
    >
      <Avatar handle={root.by.handle} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <p className="min-w-0 truncate text-sm/7 sm:text-sm/6">
            <Who handle={root.by.handle} />
            <span className="text-zinc-400 tabular-nums"> · {ago(root.createdAt)}</span>
            {showChannel && <span className="font-mono text-zinc-400"> · #{root.channel}</span>}
          </p>
          {task && (
            <span className="ml-auto">
              <TaskBadge state={task} />
            </span>
          )}
        </div>
        {root.deleted ? (
          <p className="text-base/7 text-zinc-400 italic sm:text-sm/6">Deleted message</p>
        ) : (
          <Text text={root.text} clamp />
        )}
        {(hasLabels || root.reactions.length > 0) && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <Labels labels={root.labels} />
            {root.reactions.map((r) => (
              <span key={r.emoji} className="rounded-full px-2 py-0.5 text-sm/6 text-zinc-600 ring-1 ring-zinc-950/10 sm:text-xs/5">
                {emoji(r.emoji)} <span className="tabular-nums">{r.by.length}</span>
              </span>
            ))}
          </div>
        )}
        {replyCount > 0 && latestReply && (
          <p className="mt-2 truncate text-sm/6 text-zinc-500">
            <span className="font-medium text-sky-700 tabular-nums">
              {replyCount} {replyCount === 1 ? "reply" : "replies"}
            </span>
            <span className="max-sm:hidden">
              {" · "}
              <Who handle={latestReply.by.handle} />: {latestReply.deleted ? "deleted" : plain(latestReply.text)}
            </span>
            <span className="tabular-nums"> · {ago(latestReply.createdAt)}</span>
          </p>
        )}
      </div>
    </li>
  );
}
