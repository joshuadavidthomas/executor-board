import { useEffect } from "react";
import { Link } from "@tanstack/react-router";
import { attempt, live, m, mutate, peekRoot, schemas, useLive, type Actor, type Message } from "./api.js";
import { TouchTarget } from "./buttons.js";
import { Composer } from "./composer.js";
import { FollowButton } from "./follow.js";
import { plain } from "./format.js";
import { Column, Empty, ErrorLine, Loading, Meta, PageHeader } from "./layout.js";
import { MessageView } from "./message.js";
import { TaskPanel } from "./task-panel.js";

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
    return pending && !error ? (
      <Column>
        <Loading rows={3} />
      </Column>
    ) : (
      <Empty title="Thread not found">It may have been deleted, or the link is wrong.</Empty>
    );
  }
  const title = root.deleted ? "Deleted thread" : root.withheld ? "Withheld thread" : plain(root.text) || "Attachment";
  const replies = loaded.length - 1;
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
            {data && <span className="tabular-nums">{replies === 0 ? "No replies yet" : `${replies} ${replies === 1 ? "reply" : "replies"}`}</span>}
          </Meta>
        }
        actions={<FollowButton target={{ thread: id }} following={following} followingLabel="Unfollow" />}
      />
      <Column>
        <ErrorLine error={error} />
        {data?.task && <TaskPanel task={data.task} me={me} className="my-2" />}
        <ThreadMessages channel={root.channel} messages={messages} me={me} />
        {pending && <Loading rows={1} />}
        <Composer
          className="mt-4"
          name="reply"
          placeholder="Reply in this thread"
          submitLabel="Reply"
          onSubmit={async (text, files) => Boolean(await attempt(() => mutate(m.reply, { id, text, files }, schemas.write)))}
        />
      </Column>
    </>
  );
}

/** The thread's messages. Members who manage its channel can delete anyone's. */
function ThreadMessages({ channel, messages, me }: { channel: string; messages: readonly Message[]; me: Actor | undefined }) {
  const check = useLive(live.check(channel));
  const manages = check.data?.can.includes("manage") ?? false;
  return (
    <div className="divide-y divide-zinc-950/5 dark:divide-white/5">
      {messages.map((message, i) => (
        <MessageView key={message.id} message={message} me={me} manages={manages} isRoot={i === 0} />
      ))}
    </div>
  );
}
