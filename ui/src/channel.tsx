import { ArrowPathIcon, LockClosedIcon } from "@heroicons/react/16/solid";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useId, useState } from "react";
import { dropChannelReads, forgetChannels, live, useLive, write } from "./live.ts";
import { attempt, toast, useAction } from "./toasts.ts";
import { AccessPanel } from "./access.tsx";
import { Button } from "./buttons.tsx";
import { Composer } from "./composer.tsx";
import { ConfirmForm, Modal } from "./dialog.tsx";
import { FollowButton } from "./follow.tsx";
import { Column, Empty, ErrorLine, Meta, Notice, PageHeader } from "./layout.tsx";
import { Menu } from "./menu.tsx";
import { ThreadList } from "./thread-list.tsx";

export function ChannelView({ channel }: { channel: string }) {
  const { data, pending, error } = useLive(live.channel(channel));
  const subtree = channel.endsWith("/");
  const check = useLive(live.check(channel.replace(/\/$/, "")));
  const canPost = check.data === undefined || check.data.can.includes("post");
  const manages = !subtree && (check.data?.can.includes("manage") ?? false);
  const [showAccess, setShowAccess] = useState(false);
  const threads = data?.threads ?? [];
  // `board.task` says only the state; these say which open tasks still wait for an approval.
  const unapproved = new Set((useLive(live.unapproved(channel)).data ?? []).map((t) => t.id));

  if (error && !data) {
    return (
      <Column>
        <Empty title="Can't open this channel">{error}</Empty>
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
            onSubmit={async (text, files) => Boolean(await attempt(() => write("post", { channel, text, files })))}
          />
        )}
        {!subtree && !canPost && <Notice>You can read #{channel}, but not post here. Ask someone who manages it for access.</Notice>}
        <ErrorLine error={error} />
        <ThreadList
          className="mt-4"
          pending={pending}
          threads={threads}
          unapproved={unapproved}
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
  const deleting = useId();
  const navigate = useNavigate();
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
          {manages && (
            <Menu
              label="Channel actions"
              items={[
                { label: "Task policies", onSelect: () => void navigate({ to: "/settings", search: { scope: channel } }) },
                { label: "GitHub sync", onSelect: () => void navigate({ to: "/settings", search: { scope: channel }, hash: "github-title" }) },
                { label: "Delete channel", danger: true, opens: deleting },
              ]}
            />
          )}
          {manages && <DeleteChannelDialog channel={channel} id={deleting} />}
        </>
      }
    />
  );
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Deleting a channel, like Django admin's delete: the dialog lists what goes
 * with it (channels under it, threads, tasks, files) before you confirm, and
 * what protects it, which turns the button off until it's settled.
 */
function DeleteChannelDialog({ channel, id }: { channel: string; id: string }) {
  const remove = useAction(true);
  const titleId = useId();
  return (
    <Modal id={id} label={titleId} busy={remove.busy} onClose={remove.reset}>
      <DeleteChannelForm channel={channel} titleId={titleId} remove={remove} />
    </Modal>
  );
}

/** Mounted while the dialog is open, so what goes with the channel is read then. */
function DeleteChannelForm({ channel, titleId, remove }: { channel: string; titleId: string; remove: ReturnType<typeof useAction> }) {
  const router = useRouter();
  const plan = useLive(live.removal(channel));
  const p = plan.data;
  const blocked = (p?.protected.length ?? 0) > 0;
  const goes = p
    ? [
        p.children.length > 0 && `${count(p.children.length, "channel")} under it: ${p.children.map((c) => `#${c}`).join(", ")}`,
        p.threads > 0 && `${count(p.threads, "thread")} with ${count(p.messages, "message")}`,
        p.tasks > 0 && (p.openTasks > 0 ? `${count(p.tasks, "task")}, ${p.openTasks} still open (agents working them lose their claim)` : count(p.tasks, "finished task")),
        p.files > 0 && count(p.files, "file"),
      ].filter((line): line is string => typeof line === "string")
    : [];
  return (
    <ConfirmForm
      titleId={titleId}
      title={`Delete #${channel}?`}
      confirmLabel={goes.length ? "Delete all of it" : "Delete channel"}
      busyLabel="Deleting…"
      busy={remove.busy}
      disabled={!p || blocked}
      error={remove.error ?? plan.error}
      onConfirm={async () => {
        const done = await remove.run(() => write("channels.remove", { channel }));
        if (!done) return;
        forgetChannels(done.channels);
        toast(done.channels.length > 1 ? `Deleted #${done.path} and ${count(done.channels.length - 1, "channel")} under it.` : `Deleted #${done.path}.`);
        void router.navigate({ to: "/" }).then(() => dropChannelReads(done.channels));
        return done;
      }}
    >
      {!p ? (
        <p>{plan.pending ? "Checking what goes with it…" : null}</p>
      ) : blocked ? (
        <>
          <p>#{channel} can't be deleted yet:</p>
          <ul className="space-y-2">
            {p.protected.map((x) => (
              <li key={x.code}>{x.message}</li>
            ))}
          </ul>
        </>
      ) : (
        <>
          {goes.length ? (
            <>
              <p>This deletes #{channel} and everything in it:</p>
              <ul className="space-y-1 font-medium text-zinc-950 dark:text-white">
                {goes.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </>
          ) : (
            <p>#{channel} is empty.</p>
          )}
          <p>Its follows and access settings go with it. This can't be undone.</p>
        </>
      )}
    </ConfirmForm>
  );
}
