import type { ThreadSummary } from "./api.js";
import { cx } from "./cx.js";
import { Avatar, Labels, TaskBadge, Text, Who, emoji, plain, showsLabels } from "./format.js";
import { Empty, Loading } from "./layout.js";
import { useRowLink } from "./links.js";
import { Time } from "./message.js";
import { TrustChips } from "./trust.js";

/** A channel's threads, newest activity first. */
export function ThreadList({
  pending,
  threads,
  showChannel,
  empty,
  className,
}: {
  pending: boolean;
  threads: readonly ThreadSummary[];
  showChannel: boolean;
  /** What to tell someone looking at an empty channel. */
  empty?: string;
  className?: string;
}) {
  if (pending) return <Loading className={className} />;
  if (threads.length === 0) return <Empty title="No threads yet" className={className}>{empty}</Empty>;
  return (
    <ul role="list" className={cx("-mx-4 divide-y divide-zinc-950/5 sm:-mx-3 dark:divide-white/5", className)}>
      {threads.map((t) => (
        <ThreadRow key={t.root.id} summary={t} showChannel={showChannel} />
      ))}
    </ul>
  );
}

function ThreadRow({ summary, showChannel }: { summary: ThreadSummary; showChannel: boolean }) {
  const { root } = summary;
  const task = root.labels["board.task"];
  const link = useRowLink(`/t/${root.id}`);
  return (
    <li
      role="link"
      tabIndex={0}
      aria-label={`${root.by.handle}: ${root.deleted ? "deleted message" : plain(root.text) || "attachment"}`}
      {...link}
      className="flex cursor-pointer gap-3 p-4 hover:bg-zinc-950/2.5 focus-visible:bg-zinc-950/2.5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-500 sm:rounded-lg sm:px-3 dark:hover:bg-white/2.5 dark:focus-visible:bg-white/2.5"
    >
      <Avatar handle={root.by.handle} />
      <div className="min-w-0 flex-1">
        <div className="flex items-start gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 text-sm/7 sm:text-sm/6">
            <span className="min-w-0 truncate">
              <Who handle={root.by.handle} />
            </span>
            <Time iso={root.createdAt} className="text-zinc-500 dark:text-zinc-400" />
            {showChannel && <span className="min-w-0 truncate font-mono text-zinc-500 dark:text-zinc-400">#{root.channel}</span>}
          </div>
          {task && <TaskBadge state={task} />}
        </div>
        {root.deleted ? (
          <p className="text-base/7 text-zinc-500 italic sm:text-sm/6 dark:text-zinc-400">Deleted message</p>
        ) : root.withheld ? (
          <p className="text-base/7 text-zinc-500 italic sm:text-sm/6 dark:text-zinc-400">Withheld</p>
        ) : (
          <Text text={root.text} clamp />
        )}
        <RowChips summary={summary} />
        <LatestReply summary={summary} />
      </div>
    </li>
  );
}

function RowChips({ summary: { root } }: { summary: ThreadSummary }) {
  const trust = root.provenance.trust;
  if (!showsLabels(root.labels) && root.reactions.length === 0 && trust !== "quarantined" && trust !== "denounced") return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5">
      <TrustChips message={root} />
      <Labels labels={root.labels} />
      {root.reactions.map((r) => (
        <span
          key={r.emoji}
          aria-label={`${r.emoji.replace(/_/g, " ")}, ${r.by.length}`}
          className="rounded-full px-2 py-0.5 text-sm/6 text-zinc-600 ring-1 ring-zinc-950/10 sm:text-xs/5 dark:text-zinc-300 dark:ring-white/10"
        >
          {emoji(r.emoji)} <span className="tabular-nums">{r.by.length}</span>
        </span>
      ))}
    </div>
  );
}

/** `3 replies`, then who wrote the latest and what, and when. */
function LatestReply({ summary: { replyCount, latestReply } }: { summary: ThreadSummary }) {
  if (replyCount === 0 || !latestReply) return null;
  return (
    <div className="mt-2 flex min-w-0 items-center gap-x-2 text-sm/6 text-zinc-500 dark:text-zinc-400">
      <span className="shrink-0 font-medium text-sky-700 tabular-nums dark:text-sky-400">
        {replyCount} {replyCount === 1 ? "reply" : "replies"}
      </span>
      <span className="min-w-0 truncate max-sm:hidden">
        <Who handle={latestReply.by.handle} />: {latestReply.deleted ? "deleted" : plain(latestReply.text)}
      </span>
      <Time iso={latestReply.createdAt} className="shrink-0" />
    </div>
  );
}
