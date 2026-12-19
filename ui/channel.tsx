import { attempt, m, mutate, navigate, q, schemas, useLive, type Actor, type ThreadSummary } from "./api.js";
import { Button, Composer, Empty, ErrorLine, Loading, PageHeader } from "./components.js";
import { Avatar, Labels, TaskBadge, Text, Who, ago, emoji } from "./format.js";

export function ChannelView({ channel, me }: { channel: string; me: Actor | undefined }) {
  const { data, pending, error } = useLive("read", q.read, { target: channel, limit: 50 }, schemas.read);
  const follows = useLive("follows", q.follows, {}, schemas.follows);
  const following = follows.data?.channels.some((c) => c.channel === channel) ?? false;
  const threads = data?.threads ?? [];
  return (
    <>
      <PageHeader
        title={<span className="font-mono">#{channel}</span>}
        subtitle={`${threads.length} thread${threads.length === 1 ? "" : "s"}${channel.endsWith("/") ? " in this subtree" : ""}`}
        actions={
          <Button
            kind={following ? "secondary" : "primary"}
            onClick={() =>
              void attempt(() => mutate(following ? m.unfollow : m.follow, { channel }, schemas.followed))
            }
          >
            {following ? "Following" : "Follow"}
          </Button>
        }
      />
      <div className="mx-auto max-w-3xl px-8 pb-16 pt-6 max-md:px-4">
        {!channel.endsWith("/") && (
          <Composer
            placeholder={`Start a thread in #${channel}`}
            submitLabel="Post"
            onSubmit={async (text) => Boolean(await attempt(() => mutate(m.post, { channel, text }, schemas.write)))}
          />
        )}
        <ErrorLine error={error} />
        {pending && !data ? (
          <Loading />
        ) : threads.length === 0 ? (
          <Empty icon="#" title="No threads yet">
            Post the first one above, or have an agent post here with the board tools.
          </Empty>
        ) : (
          <ul className="mt-6 space-y-3">
            {threads.map((t) => (
              <ThreadCard key={t.root.id} summary={t} me={me} />
            ))}
          </ul>
        )}
      </div>
    </>
  );
}

function ThreadCard({ summary, me }: { summary: ThreadSummary; me: Actor | undefined }) {
  const { root, replyCount, latestReply } = summary;
  const task = root.labels["board.task"];
  const open = () => navigate(`/t/${root.id}`);
  return (
    <li
      role="button"
      tabIndex={0}
      onClick={open}
      onKeyDown={(e) => e.key === "Enter" && open()}
      className="cursor-pointer rounded-xl border border-stone-200 bg-white p-4 shadow-sm transition hover:border-stone-300 hover:shadow focus-visible:outline-2 focus-visible:outline-stone-400"
    >
      <div className="flex gap-3">
        <Avatar handle={root.by.handle} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2 text-[13px]">
            <Who handle={root.by.handle} me={me?.handle} />
            <span className="text-[11px] text-stone-400">{ago(root.createdAt)}</span>
            {root.channel !== undefined && <span className="font-mono text-[11px] text-stone-400">#{root.channel}</span>}
            {task && <TaskBadge state={task} />}
          </div>
          <div className="mt-1">
            {root.deleted ? <p className="text-[13px] italic text-stone-400">Deleted message</p> : <Text text={root.text} clamp />}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Labels labels={root.labels} />
            {root.reactions.map((r) => (
              <span key={r.emoji} className="text-[12px] text-stone-500">
                {emoji(r.emoji)} {r.by.length}
              </span>
            ))}
          </div>
          {replyCount > 0 && latestReply && (
            <div className="mt-3 flex items-center gap-2 border-t border-stone-100 pt-3 text-[12.5px] text-stone-500">
              <span className="font-medium text-sky-700">
                {replyCount} {replyCount === 1 ? "reply" : "replies"}
              </span>
              <span className="truncate">
                · <Who handle={latestReply.by.handle} />: {latestReply.deleted ? "deleted" : latestReply.text.split("\n")[0]}
              </span>
              <span className="ml-auto shrink-0 text-[11px] text-stone-400">{ago(latestReply.createdAt)}</span>
            </div>
          )}
        </div>
      </div>
    </li>
  );
}
