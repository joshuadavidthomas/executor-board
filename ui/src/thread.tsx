import { useEffect } from "react";
import { Link } from "@tanstack/react-router";
import { live, useLive, write } from "./live.ts";
import { attempt } from "./toasts.ts";
import type { Actor, Message } from "./types.ts";
import { TouchTarget } from "./buttons.tsx";
import { Composer } from "./composer.tsx";
import { FollowButton } from "./follow.tsx";
import { plain } from "./format.tsx";
import { Column, Empty, ErrorLine, Loading, Meta, PageHeader } from "./layout.tsx";
import { MessageView } from "./message.tsx";
import { TaskPanel } from "./task-panel.tsx";

/** Inbox items being marked read, so a second render or mount doesn't send it again. */
const marking = new Set<string>();

/**
 * Reading a thread marks its inbox item read: only once the inbox has loaded
 * and holds an unread item for it, by the item's own id. A thread that isn't
 * in your inbox has nothing to mark, so nothing is sent. Once the write lands
 * the item is read in the cache, so it isn't marked again; if it fails, the
 * next visit tries again.
 */
function useMarkRead(id: string, loaded: number) {
  const inbox = useLive(live.inbox("all"));
  const item = inbox.data?.items.find((i) => i.thread === id && i.unread)?.item;
  useEffect(() => {
    if (!item || loaded === 0 || marking.has(item)) return;
    marking.add(item);
    void write("inbox.mark", { id: item })
      .catch(() => undefined)
      .finally(() => marking.delete(item));
  }, [item, loaded]);
}

export function ThreadView({ id, me }: { id: string; me: Actor | undefined }) {
  const { data, pending, error } = useLive(live.thread(id));
  const follows = useLive(live.follows());
  const messages: readonly Message[] = data?.messages ?? [];
  const root = messages[0];
  const following = follows.data?.threads.some((t) => t.thread === id) ?? false;

  useMarkRead(id, messages.length);

  if (!root) {
    return pending && !error ? (
      <Column>
        <Loading rows={3} />
      </Column>
    ) : (
      <Empty title="Thread not found">It may have been deleted, or the link is wrong.</Empty>
    );
  }
  const title = root.deleted ? "Deleted thread" : root.withheld ? "Withheld thread" : plain(root.text) || "Attachment";
  const replies = messages.length - 1;
  return (
    <>
      <PageHeader
        title={title}
        titleText={title}
        subtitle={
          <Meta>
            <Link
              to={`/c/${root.channel}`}
              className="relative min-w-0 truncate font-mono hover:text-zinc-950 focus-visible:outline-2 focus-visible:outline-blue-500 dark:hover:text-white"
            >
              <TouchTarget />#{root.channel}
            </Link>
            <span className="tabular-nums">{replies === 0 ? "No replies yet" : `${replies} ${replies === 1 ? "reply" : "replies"}`}</span>
          </Meta>
        }
        actions={<FollowButton target={{ thread: id }} following={following} followingLabel="Unfollow" />}
      />
      <Column>
        <ErrorLine error={error} />
        {data?.task && <TaskPanel task={data.task} me={me} className="my-2" />}
        <ThreadMessages channel={root.channel} messages={messages} me={me} />
        <Composer
          className="mt-4"
          name="reply"
          placeholder="Reply in this thread"
          submitLabel="Reply"
          onSubmit={async (text, files) => Boolean(await attempt(() => write("reply", { id, text, files })))}
        />
      </Column>
    </>
  );
}

/** The thread's messages. Board owners who manage its channel can delete anyone's. */
function ThreadMessages({ channel, messages, me }: { channel: string; messages: readonly Message[]; me: Actor | undefined }) {
  const check = useLive(live.check(channel));
  const overview = useLive(live.overview());
  const canModerate = (overview.data?.isOwner ?? false) && (check.data?.can.includes("manage") ?? false);
  return (
    <div className="divide-y divide-zinc-950/5 dark:divide-white/5">
      {messages.map((message, i) => (
        <MessageView key={message.id} message={message} me={me} manages={canModerate} isRoot={i === 0} />
      ))}
    </div>
  );
}
