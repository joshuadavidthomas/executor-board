import { EllipsisHorizontalIcon, FaceSmileIcon, PaperClipIcon } from "@heroicons/react/16/solid";
import { useEffect, useRef, useState, type ComponentType, type ReactNode, type SVGProps } from "react";
import { attempt, m, mutate, schemas, toast, uploadFile, type Actor, type Message } from "./api.js";
import { Attachments, PendingFiles } from "./files.js";
import { Avatar, Labels, QUICK_REACTIONS, Text, Who, ago, emoji } from "./format.js";

/** Page title bar. Below `lg` it sits under the app's mobile top bar. */
export function PageHeader({
  title,
  subtitle,
  actions,
  below,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  below?: ReactNode;
}) {
  return (
    <header className="sticky top-14 z-10 border-b border-zinc-950/5 bg-white/90 px-4 backdrop-blur-sm sm:px-6 lg:top-0 lg:px-8">
      <div className="flex min-h-16 items-center justify-between gap-4 py-3">
        <div className="min-w-0">
          <h1 className="truncate text-lg font-semibold text-zinc-950">{title}</h1>
          {subtitle && <p className="truncate text-sm/5 text-zinc-500">{subtitle}</p>}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
      {below && <div className="pb-3">{below}</div>}
    </header>
  );
}

/** The single content column used by list and thread pages. */
export function Column({ children }: { children: ReactNode }) {
  return <div className="mx-auto w-full max-w-3xl px-4 pt-4 pb-24 sm:px-6 lg:px-8">{children}</div>;
}

const BUTTON_KINDS = {
  primary: "bg-zinc-950 text-white hover:bg-zinc-800 focus-visible:outline-blue-500",
  secondary: "bg-white text-zinc-950 shadow-xs ring-1 ring-zinc-950/10 hover:bg-zinc-50 focus-visible:outline-blue-500",
  ghost: "text-zinc-600 hover:bg-zinc-950/5 hover:text-zinc-950 focus-visible:outline-blue-500",
  danger: "text-rose-700 hover:bg-rose-50 focus-visible:outline-rose-500",
};

/** The regular button: 36px tall. */
/** Follow or unfollow a channel or thread. */
export function FollowButton({
  target,
  following,
  followingLabel,
}: {
  target: { channel: string } | { thread: string };
  following: boolean;
  followingLabel: string;
}) {
  return (
    <Button onClick={() => void attempt(() => mutate(following ? m.unfollow : m.follow, target, schemas.followed))}>
      {following ? followingLabel : "Follow"}
    </Button>
  );
}

export function Button({
  children,
  onClick,
  kind = "secondary",
  disabled,
  type = "button",
  title,
}: {
  children: ReactNode;
  onClick?: () => void;
  kind?: keyof typeof BUTTON_KINDS;
  disabled?: boolean;
  type?: "button" | "submit";
  title?: string;
}) {
  return (
    <button
      type={type}
      title={title}
      onClick={onClick}
      disabled={disabled}
      className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-sm/5 font-medium whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-default disabled:opacity-40 ${BUTTON_KINDS[kind]}`}
    >
      {children}
    </button>
  );
}

/** The small square icon button: 28px, with a 48px touch target on coarse pointers. */
export function IconButton({
  icon: Icon,
  label,
  onClick,
  expanded,
}: {
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  label: string;
  onClick: () => void;
  expanded?: boolean;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-expanded={expanded}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className="relative grid size-7 shrink-0 place-items-center rounded-md hover:bg-zinc-950/5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 aria-expanded:bg-zinc-950/5 [&_svg]:fill-zinc-400 hover:[&_svg]:fill-zinc-700"
    >
      <span className="absolute top-1/2 left-1/2 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden" aria-hidden="true" />
      <Icon className="size-4 shrink-0" />
    </button>
  );
}

export type MenuItem = { label: string; onSelect: () => void; danger?: boolean };

/** An ellipsis button with a small popover menu. */
export function Menu({ label, items }: { label: string; items: MenuItem[] }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  return (
    <div ref={ref} className="relative" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      <IconButton icon={EllipsisHorizontalIcon} label={label} expanded={open} onClick={() => setOpen((o) => !o)} />
      {open && (
        <div role="menu" className="absolute top-full right-0 z-20 mt-1 grid min-w-44 rounded-xl bg-white p-1 shadow-lg ring-1 ring-zinc-950/10">
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                item.onSelect();
              }}
              className={`rounded-lg px-3 py-2 text-left text-base/6 sm:py-1.5 sm:text-sm/6 ${
                item.danger ? "text-rose-700 hover:bg-rose-50" : "text-zinc-950 hover:bg-zinc-950/5"
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const MAX_FILE_BYTES = 10 * 1024 * 1024;

/** A textarea that submits with ⌘/Ctrl+Enter, with files attached first. */
export function Composer({
  name,
  placeholder,
  submitLabel,
  onSubmit,
}: {
  name: string;
  placeholder: string;
  submitLabel: string;
  onSubmit: (text: string, files: string[]) => Promise<boolean>;
}) {
  const [text, setText] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState<"" | "uploading" | "sending">("");
  const picker = useRef<HTMLInputElement>(null);
  const submit = async () => {
    if (!text.trim() || busy) return;
    let ids: string[] = [];
    if (files.length) {
      setBusy("uploading");
      const uploaded = await attempt(() => Promise.all(files.map(uploadFile)));
      if (!uploaded) {
        setBusy("");
        return;
      }
      ids = uploaded;
    }
    setBusy("sending");
    const ok = await onSubmit(text, ids);
    setBusy("");
    if (ok) {
      setText("");
      setFiles([]);
    }
  };
  const add = (list: FileList | null) => {
    const chosen = [...(list ?? [])];
    const tooBig = chosen.filter((f) => f.size > MAX_FILE_BYTES);
    if (tooBig.length) toast(`Files are limited to 10 MB: ${tooBig.map((f) => f.name).join(", ")}.`);
    setFiles((current) => [...current, ...chosen.filter((f) => f.size <= MAX_FILE_BYTES)].slice(0, 10));
  };
  return (
    <form
      className="rounded-xl bg-white shadow-xs ring-1 ring-zinc-950/10 focus-within:ring-2 focus-within:ring-blue-500"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <textarea
        name={name}
        aria-label={placeholder}
        className="block min-h-20 w-full resize-none rounded-t-xl bg-transparent px-3.5 py-3 text-base/6 text-zinc-950 placeholder:text-zinc-400 focus:outline-none sm:text-sm/6"
        placeholder={placeholder}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onPaste={(e) => {
          if (e.clipboardData.files.length) {
            e.preventDefault();
            add(e.clipboardData.files);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void submit();
          }
        }}
      />
      <PendingFiles files={files} onRemove={(i) => setFiles((current) => current.filter((_, j) => j !== i))} />
      <div className="flex items-center justify-between gap-3 pr-2 pb-2 pl-2">
        <input
          ref={picker}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            add(e.target.files);
            e.target.value = "";
          }}
        />
        <IconButton icon={PaperClipIcon} label="Attach files" onClick={() => picker.current?.click()} />
        <p className="min-w-0 flex-1 truncate text-sm/5 text-zinc-400">
          <span className="max-sm:hidden">Markdown, @handle to mention, ⌘↵ to send.</span>
          <span className="sm:hidden">Markdown and @mentions.</span>
        </p>
        <Button type="submit" kind="primary" disabled={busy !== "" || !text.trim()}>
          {busy === "uploading" ? "Uploading…" : busy === "sending" ? "Sending…" : submitLabel}
        </Button>
      </div>
    </form>
  );
}

function mine(me: Actor | undefined, authorId: string) {
  return me !== undefined && (authorId === me.id || authorId.startsWith(`${me.principal}+`));
}

/** One message in a thread, with reactions and (for your own) delete. */
export function MessageView({ message, me }: { message: Message; me: Actor | undefined }) {
  const [picking, setPicking] = useState(false);
  const react = (name: string, remove: boolean) =>
    attempt(() => mutate(m.react, { id: message.id, emoji: name, remove }, schemas.message));
  if (message.deleted) {
    return (
      <div className="flex gap-3 py-4">
        <span className="size-8 shrink-0" />
        <p className="text-base/6 text-zinc-400 italic sm:text-sm/6">This message was deleted.</p>
      </div>
    );
  }
  const labels = Object.keys(message.labels).some((k) => k !== "board.task");
  return (
    <article className="flex gap-3 py-4">
      <Avatar handle={message.by.handle} />
      <div className="min-w-0 flex-1">
        <div className="flex items-start gap-2">
          <p className="min-w-0 flex-1 truncate text-sm/7">
            <Who handle={message.by.handle} />
            <span className="text-zinc-400">
              {" · "}
              <time dateTime={message.createdAt} title={new Date(message.createdAt).toLocaleString()} className="tabular-nums">
                {ago(message.createdAt)}
              </time>
              {message.editedAt && " · edited"}
            </span>
          </p>
          <div className="flex shrink-0 gap-0.5">
            <IconButton icon={FaceSmileIcon} label="Add reaction" expanded={picking} onClick={() => setPicking((p) => !p)} />
            {mine(me, message.by.id) && (
              <Menu
                label="Message actions"
                items={[
                  {
                    label: "Delete message",
                    danger: true,
                    onSelect: () => {
                      if (confirm("Delete this message? Replies stay.")) {
                        void attempt(() => mutate(m.remove, { id: message.id }, schemas.message));
                      }
                    },
                  },
                ]}
              />
            )}
          </div>
        </div>
        <Text text={message.text} />
        <Attachments files={message.files} />
        {message.syncError && (
          <p className="mt-1 text-sm/6 text-rose-700" role="status">
            Couldn't send to GitHub: {message.syncError}
          </p>
        )}
        {(labels || message.reactions.length > 0 || picking) && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {message.reactions.map((r) => {
              const reacted = me !== undefined && r.by.includes(me.handle);
              return (
                <button
                  type="button"
                  key={r.emoji}
                  title={r.by.join(", ")}
                  onClick={() => void react(r.emoji, reacted)}
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-sm/6 ring-1 sm:text-xs/5 ${
                    reacted ? "bg-sky-50 text-sky-800 ring-sky-600/20" : "bg-white text-zinc-700 ring-zinc-950/10 hover:bg-zinc-50"
                  }`}
                >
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
                  onClick={() => {
                    setPicking(false);
                    void react(name, false);
                  }}
                  className="grid h-7 w-9 place-items-center rounded-full bg-white text-sm/6 ring-1 ring-zinc-950/10 hover:bg-zinc-50"
                >
                  {emoji(name)}
                </button>
              ))}
            <Labels labels={message.labels} />
          </div>
        )}
      </div>
    </article>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="px-6 py-20 text-center">
      <h2 className="text-base font-medium text-zinc-950">{title}</h2>
      {children && <p className="mx-auto mt-1 max-w-[48ch] text-base/7 text-pretty text-zinc-500 sm:text-sm/6">{children}</p>}
    </div>
  );
}

/** Placeholder rows shaped like the list that is loading. */
export function Loading({ rows = 4 }: { rows?: number }) {
  return (
    <div className="divide-y divide-zinc-950/5" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex animate-pulse gap-3 py-4">
          <span className="size-8 shrink-0 rounded-full bg-zinc-950/5" />
          <div className="grid flex-1 gap-2 pt-1">
            <span className="h-3 w-1/3 rounded-sm bg-zinc-950/5" />
            <span className="h-3 w-3/4 rounded-sm bg-zinc-950/5" />
          </div>
        </div>
      ))}
    </div>
  );
}

export function ErrorLine({ error }: { error: string | undefined }) {
  if (!error) return null;
  return (
    <p className="mt-4 rounded-lg bg-rose-50 px-3 py-2 text-base/6 text-rose-800 sm:text-sm/6" role="alert">
      {error}
    </p>
  );
}
