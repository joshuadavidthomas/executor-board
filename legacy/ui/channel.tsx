import { ArrowPathIcon, LockClosedIcon } from "@heroicons/react/16/solid";
import { useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { attempt, live, m, mutate, schemas, toast, useAction, useLive } from "./api.js";
import { AccessPanel } from "./access.js";
import { Button } from "./buttons.js";
import { Composer } from "./composer.js";
import { ConfirmDialog } from "./dialog.js";
import { describeError } from "./errors.js";
import { FollowButton } from "./follow.js";
import { Column, Empty, ErrorLine, Meta, Notice, PageHeader } from "./layout.js";
import { Menu } from "./menu.js";
import { ThreadList } from "./thread-list.js";

export function ChannelView({ channel }: { channel: string }) {
  const { data, pending, error } = useLive(live.channel(channel));
  const subtree = channel.endsWith("/");
  const check = useLive(live.check(channel.replace(/\/$/, "")));
  const canPost = check.data === undefined || check.data.can.includes("post");
  const manages = !subtree && (check.data?.can.includes("manage") ?? false);
  const [showAccess, setShowAccess] = useState(false);
  const threads = data?.threads ?? [];

  if (error && !data) {
    return (
      <Column>
        <Empty title="Can't open this channel">{describeError(error)}</Empty>
      </Column>
    );
  }
  return (
    <>
      <ChannelHeader
        channel={channel}
        threads={data ? threads.length : undefined}
        isPrivate={check.data?.private ?? false}
        manages={manages}
        showAccess={showAccess}
        onToggleAccess={() => setShowAccess((s) => !s)}
      />
      <Column>
        {showAccess && manages && <AccessPanel channel={channel} className="mb-4" />}
        {!subtree && canPost && (
          <Composer
            name="message"
            placeholder={`Start a thread in #${channel}`}
            submitLabel="Post"
            onSubmit={async (text, files) => Boolean(await attempt(() => mutate(m.post, { channel, text, files }, schemas.write)))}
          />
        )}
        {!subtree && !canPost && <Notice>You can read #{channel}, but not post here. Ask someone who manages it for access.</Notice>}
        <ErrorLine error={error} />
        <ThreadList
          className="mt-4"
          pending={pending}
          threads={threads}
          showChannel={subtree}
          empty={subtree ? "Nothing in these channels yet." : canPost ? "Post the first one above, or have an agent post here with the board tools." : undefined}
        />
      </Column>
    </>
  );
}

/** The channel's name, what kind it is, and following, access and delete. */
function ChannelHeader({
  channel,
  threads,
  isPrivate,
  manages,
  showAccess,
  onToggleAccess,
}: {
  channel: string;
  threads: number | undefined;
  isPrivate: boolean;
  manages: boolean;
  showAccess: boolean;
  onToggleAccess: () => void;
}) {
  const follows = useLive(live.follows());
  const following = follows.data?.channels.some((c) => c.channel === channel) ?? false;
  const repos = (useLive(live.sync()).data?.links ?? []).filter((l) => l.pulls === channel || l.issues === channel).map((l) => l.repo);
  const [deleting, setDeleting] = useState(false);
  const scope = channel.endsWith("/") ? " in this subtree" : "";
  return (
    <PageHeader
      title={
        <span className="font-mono">
          #{channel}
          {isPrivate && <LockClosedIcon className="ml-2 inline size-4 h-lh fill-zinc-400 align-top dark:fill-zinc-500" aria-label="Private" />}
        </span>
      }
      titleText={`#${channel}`}
      subtitle={
        <Meta>
          {isPrivate && <span>Private</span>}
          <span className="tabular-nums">{threads === undefined ? "\u00a0" : `${threads} thread${threads === 1 ? "" : "s"}${scope}`}</span>
          {repos.length > 0 && (
            <span className="inline-flex min-w-0 items-center gap-1" title="New issues, pull requests and comments arrive here as threads">
              <ArrowPathIcon className="size-3.5 shrink-0 fill-zinc-400 dark:fill-zinc-500" aria-hidden="true" />
              <span className="truncate">Synced with {repos.join(", ")}</span>
            </span>
          )}
        </Meta>
      }
      actions={
        <>
          {manages && (
            <Button kind="ghost" aria-expanded={showAccess} onClick={onToggleAccess}>
              Access
            </Button>
          )}
          <FollowButton target={{ channel }} following={following} followingLabel="Following" />
          {manages && <Menu label="Channel actions" items={[{ label: "Delete channel", danger: true, onSelect: () => setDeleting(true) }]} />}
          {manages && <DeleteChannelDialog channel={channel} open={deleting} onClose={() => setDeleting(false)} />}
        </>
      }
    />
  );
}

/** Deleting a channel: the board refuses unless it's empty, and the dialog says why in words. */
function DeleteChannelDialog({ channel, open, onClose }: { channel: string; open: boolean; onClose: () => void }) {
  const remove = useAction(true);
  const router = useRouter();
  return (
    <ConfirmDialog
      open={open}
      title={`Delete #${channel}?`}
      confirmLabel="Delete channel"
      busyLabel="Deleting…"
      busy={remove.busy}
      error={remove.error}
      onClose={() => {
        remove.reset();
        onClose();
      }}
      onConfirm={async () => {
        const done = await remove.run(() => mutate(m.removeChannel, { channel }, schemas.channelRemoved));
        if (!done) return;
        onClose();
        toast(`Deleted #${done.path}.`);
        void router.navigate({ to: "/" });
      }}
    >
      <p>
        Only an empty channel can go: no messages left, no channels under it, no GitHub repository syncing into it, and no open tasks.
      </p>
      <p>Its finished tasks, follows and access settings go with it. This can't be undone.</p>
    </ConfirmDialog>
  );
}
