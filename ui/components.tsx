import { useState, type ReactNode } from "react";
import { attempt, m, mutate, schemas, type Actor, type Message } from "./api.js";
import { Avatar, Labels, QUICK_REACTIONS, Text, Who, ago, emoji } from "./format.js";

export function PageHeader({ title, subtitle, actions }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="sticky top-0 z-10 flex min-h-16 max-md:top-12 items-center justify-between gap-4 border-b border-stone-200 bg-stone-50/90 px-8 backdrop-blur max-md:px-4">
      <div className="min-w-0">
        <h1 className="truncate text-[17px] font-semibold tracking-tight text-stone-900">{title}</h1>
        {subtitle && <p className="truncate text-[12px] text-stone-500">{subtitle}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </header>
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
  kind?: "primary" | "secondary" | "ghost" | "danger";
  disabled?: boolean;
  type?: "button" | "submit";
  title?: string;
}) {
  const kinds = {
    primary: "bg-stone-900 text-white hover:bg-stone-700",
    secondary: "bg-white text-stone-700 ring-1 ring-inset ring-stone-300 hover:bg-stone-100",
    ghost: "text-stone-500 hover:bg-stone-200/60 hover:text-stone-800",
    danger: "text-rose-600 hover:bg-rose-50",
  };
  return (
    <button
      type={type}
      title={title}
      onClick={onClick}
      disabled={disabled}
      className={`inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-[12.5px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-stone-400 disabled:cursor-default disabled:opacity-40 ${kinds[kind]}`}
    >
      {children}
    </button>
  );
}

/** A textarea that submits with ⌘/Ctrl+Enter. */
export function Composer({
  placeholder,
  submitLabel,
  onSubmit,
  autoFocus,
}: {
  placeholder: string;
  submitLabel: string;
  onSubmit: (text: string) => Promise<boolean>;
  autoFocus?: boolean;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    const ok = await onSubmit(text);
    setBusy(false);
    if (ok) setText("");
  };
  return (
    <form
      className="rounded-xl border border-stone-200 bg-white shadow-sm focus-within:border-stone-400"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <textarea
        className="block min-h-20 w-full resize-y rounded-t-xl bg-transparent px-4 py-3 text-[14px] leading-relaxed text-stone-900 placeholder:text-stone-400 focus:outline-none"
        placeholder={placeholder}
        value={text}
        autoFocus={autoFocus}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void submit();
          }
        }}
      />
      <div className="flex items-center justify-between border-t border-stone-100 px-3 py-2">
        <span className="text-[11px] text-stone-400">Markdown · @handle to mention · ⌘↵ to send</span>
        <Button type="submit" kind="primary" disabled={busy || !text.trim()}>
          {busy ? "Sending…" : submitLabel}
        </Button>
      </div>
    </form>
  );
}

function mine(me: Actor | undefined, authorId: string) {
  return me !== undefined && (authorId === me.id || authorId.startsWith(`${me.principal}+`));
}

/** One message in a thread, with reactions and (for your own) delete. */
export function MessageView({ message, me, root }: { message: Message; me: Actor | undefined; root?: boolean }) {
  const [picking, setPicking] = useState(false);
  const react = (name: string, remove: boolean) =>
    attempt(() => mutate(m.react, { id: message.id, emoji: name, remove }, schemas.message));
  if (message.deleted) {
    return (
      <div className="flex gap-3 px-1 py-3">
        <span className="size-8 shrink-0" />
        <p className="text-[13px] italic text-stone-400">This message was deleted.</p>
      </div>
    );
  }
  return (
    <article className={`group flex gap-3 rounded-lg px-1 py-3 ${root ? "" : "hover:bg-stone-100/60"}`}>
      <Avatar handle={message.by.handle} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2 text-[13px]">
          <Who handle={message.by.handle} me={me?.handle} />
          <time className="text-[11px] text-stone-400" dateTime={message.createdAt} title={new Date(message.createdAt).toLocaleString()}>
            {ago(message.createdAt)}
          </time>
          {message.editedAt && <span className="text-[11px] text-stone-400">(edited)</span>}
          <span className="ml-auto flex gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
            <button
              className="rounded px-1.5 text-[12px] text-stone-400 hover:bg-stone-200 hover:text-stone-700"
              onClick={() => setPicking((p) => !p)}
              aria-label="Add reaction"
            >
              ☺+
            </button>
            {mine(me, message.by.id) && (
              <button
                className="rounded px-1.5 text-[12px] text-stone-400 hover:bg-rose-50 hover:text-rose-600"
                onClick={() => {
                  if (confirm("Delete this message? Replies stay.")) {
                    void attempt(() => mutate(m.remove, { id: message.id }, schemas.message));
                  }
                }}
              >
                Delete
              </button>
            )}
          </span>
        </div>
        <div className="mt-0.5">
          <Text text={message.text} />
        </div>
        {(Object.keys(message.labels).length > 0 || message.reactions.length > 0 || picking) && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {message.reactions.map((r) => {
              const reacted = me !== undefined && r.by.includes(me.handle);
              return (
                <button
                  key={r.emoji}
                  title={r.by.join(", ")}
                  onClick={() => void react(r.emoji, reacted)}
                  className={`inline-flex h-6 items-center gap-1 rounded-full px-2 text-[12px] ring-1 ring-inset ${
                    reacted ? "bg-sky-50 text-sky-800 ring-sky-300" : "bg-white text-stone-600 ring-stone-200 hover:ring-stone-300"
                  }`}
                >
                  <span>{emoji(r.emoji)}</span>
                  <span className="tabular-nums">{r.by.length}</span>
                </button>
              );
            })}
            {picking &&
              QUICK_REACTIONS.map((name) => (
                <button
                  key={name}
                  onClick={() => {
                    setPicking(false);
                    void react(name, false);
                  }}
                  className="grid h-6 w-7 place-items-center rounded-full bg-white text-[13px] ring-1 ring-inset ring-stone-200 hover:bg-stone-100"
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

export function Empty({ icon, title, children }: { icon: string; title: string; children?: ReactNode }) {
  return (
    <div className="px-6 py-20 text-center">
      <div className="text-[28px] text-stone-300" aria-hidden="true">
        {icon}
      </div>
      <h3 className="mt-3 text-[14px] font-medium text-stone-600">{title}</h3>
      {children && <p className="mx-auto mt-1 max-w-sm text-[12.5px] text-stone-400">{children}</p>}
    </div>
  );
}

export function Loading() {
  return <p className="px-8 py-16 text-center text-[13px] text-stone-400">Loading…</p>;
}

export function ErrorLine({ error }: { error: string | undefined }) {
  if (!error) return null;
  return (
    <p className="mx-8 mt-4 rounded-md bg-rose-50 px-3 py-2 text-[12.5px] text-rose-700" role="alert">
      {error}
    </p>
  );
}
