import { ArrowTopRightOnSquareIcon, FaceSmileIcon } from "@heroicons/react/16/solid";
import { useState } from "react";
import { write } from "./live.ts";
import { attempt, useAction } from "./toasts.ts";
import type { Actor, Message } from "./types.ts";
import { IconButton, TouchTarget } from "./buttons.tsx";
import { ConfirmDialog } from "./dialog.tsx";
import { Attachments } from "./files.tsx";
import { Avatar, Labels, QUICK_REACTIONS, Text, Who, ago, emoji, showsLabels } from "./format.tsx";
import { Menu } from "./menu.tsx";
import { EditMessage } from "./message-edit.tsx";
import { SecurityNotes, TrustChips } from "./trust.tsx";

/** Whether you, or one of your profiles, wrote it. */
export function mine(me: Actor | undefined, authorId: string | undefined) {
  return me !== undefined && authorId !== undefined && (authorId === me.id || authorId.startsWith(`${me.principal}+`));
}

/** A relative time with the exact one as its tooltip. */
export function Time({ iso, className }: { iso: string; className?: string | undefined }) {
  return (
    <time dateTime={iso} title={new Date(iso).toLocaleString()} className={`tabular-nums ${className ?? ""}`}>
      {ago(iso)}
    </time>
  );
}

/**
 * One message in a thread, with reactions and delete: your own, or anyone's when
 * you manage the channel and act as yourself (the board checks again).
 */
export function MessageView({
  message,
  me,
  manages = false,
  isRoot = false,
}: {
  message: Message;
  me: Actor | undefined;
  manages?: boolean | undefined;
  isRoot?: boolean | undefined;
}) {
  const [picking, setPicking] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [editing, setEditing] = useState(false);
  const remove = useAction(true);
  if (message.deleted) {
    return (
      <div className="flex gap-3 py-4">
        <span className="size-8 shrink-0" />
        <p className="text-base/6 text-zinc-500 italic sm:text-sm/6 dark:text-zinc-400">
          {message.deletedBy ? (
            <>
              This message was deleted by <Who handle={message.deletedBy.handle} />.
            </>
          ) : (
            "This message was deleted."
          )}
        </p>
      </div>
    );
  }
  const own = mine(me, message.by.id);
  const canDelete = own || (manages && me?.profile == null);
  const react = (name: string, removing: boolean) => attempt(() => write("react", { id: message.id, emoji: name, remove: removing }));
  return (
    <article className="flex gap-3 py-4">
      <Avatar handle={message.by.handle} />
      <div className="min-w-0 flex-1">
        <div className="flex items-start gap-2">
          <MessageMeta message={message} className="flex-1" />
          <div className="flex shrink-0 gap-0.5">
            <IconButton icon={FaceSmileIcon} label="Add reaction" expanded={picking} onClick={() => setPicking((p) => !p)} />
            {canDelete && (
              <Menu
                label="Message actions"
                items={[
                  ...(own && !message.withheld ? [{ label: "Edit message", onSelect: () => setEditing(true) }] : []),
                  { label: "Delete message", danger: true, onSelect: () => setDeleting(true) },
                ]}
              />
            )}
          </div>
        </div>
        {message.withheld ? null : editing ? <EditMessage message={message} onDone={() => setEditing(false)} /> : <Text text={message.text} />}
        <SecurityNotes message={message} isRoot={isRoot} />
        <Attachments files={message.files} />
        {message.syncError && (
          <p className="mt-1 text-base/6 text-rose-700 sm:text-sm/6 dark:text-rose-400" role="status">
            Couldn't send to GitHub: {message.syncError}
          </p>
        )}
        {(showsLabels(message.labels) || message.reactions.length > 0 || picking) && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <Reactions message={message} me={me} picking={picking} onPick={(name) => {
                setPicking(false);
                void react(name, false);
              }} onToggle={react} />
            <Labels labels={message.labels} />
          </div>
        )}
      </div>
      <ConfirmDialog
        open={deleting}
        title={own ? "Delete this message?" : `Delete @${message.by.handle}'s message?`}
        confirmLabel="Delete message"
        busyLabel="Deleting…"
        busy={remove.busy}
        error={remove.error}
        onClose={() => {
          setDeleting(false);
          remove.reset();
        }}
        onConfirm={async () => {
          if (await remove.run(() => write("remove", { id: message.id }))) setDeleting(false);
        }}
      >
        <p>Everyone sees that it was deleted{own ? "" : ", and by you"}. Replies stay in the thread.</p>
        {!own && message.from === "github" && <p>Only the board's copy goes. The issue or comment on GitHub stays, and syncing won't bring it back.</p>}
      </ConfirmDialog>
    </article>
  );
}

/** Author, time, edited, trust, and a link to the original on GitHub. */
function MessageMeta({ message, className }: { message: Message; className?: string | undefined }) {
  const url = message.provenance.url;
  return (
    <div className={`flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm/7 ${className ?? ""}`}>
      <span className="min-w-0 truncate">
        <Who handle={message.by.handle} />
      </span>
      <Time iso={message.createdAt} className="text-zinc-500 dark:text-zinc-400" />
      {message.editedAt && <span className="text-zinc-500 dark:text-zinc-400">edited</span>}
      <TrustChips message={message} />
      {url && (
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          className="relative inline-flex items-center gap-1 text-zinc-500 hover:text-zinc-950 dark:text-zinc-400 dark:hover:text-white"
        >
          <TouchTarget />
          On GitHub
          <ArrowTopRightOnSquareIcon className="size-3.5 fill-zinc-400 dark:fill-zinc-500" aria-hidden="true" />
        </a>
      )}
    </div>
  );
}

/** Reaction counts you can toggle, and the quick picker while it's open. */
function Reactions({
  message,
  me,
  picking,
  onPick,
  onToggle,
}: {
  message: Message;
  me: Actor | undefined;
  picking: boolean;
  onPick: (name: string) => void;
  onToggle: (name: string, remove: boolean) => void;
}) {
  return (
    <>
      {message.reactions.map((r) => {
        const reacted = me !== undefined && r.by.includes(me.handle);
        return (
          <button
            type="button"
            key={r.emoji}
            title={r.by.join(", ")}
            aria-label={`${r.emoji.replace(/_/g, " ")}, ${r.by.length}${reacted ? ", including you" : ""}`}
            aria-pressed={reacted}
            onClick={() => onToggle(r.emoji, reacted)}
            className={`relative inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-sm/6 ring-1 sm:text-xs/5 ${
              reacted
                ? "bg-sky-50 text-sky-800 ring-sky-600/20 dark:bg-sky-400/10 dark:text-sky-300 dark:ring-sky-400/30"
                : "bg-white text-zinc-700 ring-zinc-950/10 hover:bg-zinc-50 dark:bg-white/5 dark:text-zinc-300 dark:ring-white/10 dark:hover:bg-white/10"
            }`}
          >
            <TouchTarget />
            {emoji(r.emoji)}
            <span className="tabular-nums">{r.by.length}</span>
          </button>
        );
      })}
      {picking &&
        QUICK_REACTIONS.map((name) => (
          <button
            type="button"
            key={name}
            aria-label={`React with ${name.replace(/_/g, " ")}`}
            onClick={() => onPick(name)}
            className="relative grid h-7 w-9 place-items-center rounded-full bg-white text-sm/6 ring-1 ring-zinc-950/10 hover:bg-zinc-50 dark:bg-white/5 dark:ring-white/10 dark:hover:bg-white/10"
          >
            <TouchTarget />
            {emoji(name)}
          </button>
        ))}
    </>
  );
}
