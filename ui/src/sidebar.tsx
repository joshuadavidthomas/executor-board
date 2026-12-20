import { Bars3Icon, Cog6ToothIcon, InboxIcon, LockClosedIcon, PlusIcon, QueueListIcon, XMarkIcon } from "@heroicons/react/16/solid";
import { Link, useRouter } from "@tanstack/react-router";
import { useState, type CSSProperties, type ReactNode } from "react";
import { live, useLive, write } from "./live.ts";
import { useAction } from "./toasts.ts";
import type { Actor } from "./types.ts";
import { TouchTarget } from "./buttons.tsx";
import { cx } from "./cx.ts";

export function Logo() {
  return (
    <span
      className="grid size-7 shrink-0 place-items-center rounded-lg bg-zinc-950 text-sm font-semibold text-white dark:bg-white dark:text-zinc-950"
      aria-hidden="true"
    >
      B
    </span>
  );
}

export function MobileMenuButton({ open, onClick }: { open: boolean; onClick: () => void }) {
  const Icon = open ? XMarkIcon : Bars3Icon;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={open ? "Close menu" : "Open menu"}
      aria-expanded={open}
      aria-controls="sidebar"
      className="relative grid size-9 place-items-center rounded-lg hover:bg-zinc-950/5 focus-visible:outline-2 focus-visible:outline-blue-500 dark:hover:bg-white/10"
    >
      <TouchTarget />
      <Icon className="size-4 fill-zinc-700 dark:fill-zinc-300" />
    </button>
  );
}

type Node = { path: string; name: string; depth: number; private?: boolean | undefined };

/** Channels as a tree: parents of nested channels too, such as `www` above `www/production`. */
function channelTree(channels: readonly { path: string; private?: boolean | undefined }[]): Node[] {
  const nodes: Node[] = [];
  const seen = new Set<string>();
  for (const c of channels.filter((c) => !c.path.startsWith("zz-"))) {
    const parts = c.path.split("/");
    parts.forEach((part, i) => {
      const p = parts.slice(0, i + 1).join("/");
      if (seen.has(p)) return;
      seen.add(p);
      const own = p === c.path;
      nodes.push({ path: own ? p : `${p}/`, name: part, depth: i, ...(own && c.private ? { private: true } : {}) });
    });
  }
  return nodes;
}

function NavLink({
  to,
  exact,
  icon,
  badge,
  badgeLabel,
  title,
  children,
}: {
  to: string;
  exact?: boolean | undefined;
  icon?: ReactNode;
  badge?: number | undefined;
  badgeLabel?: string | undefined;
  title?: string | undefined;
  children: ReactNode;
}) {
  return (
    <Link
      to={to}
      title={title}
      activeOptions={{ exact: exact ?? false }}
      className="flex items-center gap-2.5 rounded-lg p-2.5 text-base/6 text-zinc-600 hover:bg-zinc-950/5 hover:text-zinc-950 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-500 data-[status=active]:bg-zinc-950/5 data-[status=active]:text-zinc-950 sm:text-sm/6 sm:pointer-fine:py-1.5 dark:text-zinc-400 dark:hover:bg-white/5 dark:hover:text-white dark:data-[status=active]:bg-white/10 dark:data-[status=active]:text-white [&_svg]:fill-zinc-400 data-[status=active]:[&_svg]:fill-zinc-950 dark:[&_svg]:fill-zinc-500 dark:data-[status=active]:[&_svg]:fill-white"
    >
      {icon}
      <span className="flex min-w-0 flex-1 items-center gap-1">{children}</span>
      {badge !== undefined && badge > 0 && (
        <span
          className="rounded-full bg-zinc-950/5 px-2 text-sm/6 font-medium text-zinc-700 tabular-nums sm:text-xs/5 dark:bg-white/10 dark:text-zinc-300"
          aria-label={badgeLabel}
        >
          {badge}
        </span>
      )}
    </Link>
  );
}

function ChannelItem({ node: n }: { node: Node }) {
  return (
    <li className="pl-(--indent)" style={{ "--indent": `${n.depth * 0.75}rem` } as CSSProperties}>
      <NavLink to={`/c/${n.path}`} exact title={`#${n.path}`}>
        <span className="min-w-0 truncate font-mono">
          <span className="text-zinc-400 dark:text-zinc-500" aria-hidden="true">
            {n.depth === 0 ? "#" : "↳ "}
          </span>
          {n.name}
          {n.path.endsWith("/") && <span className="text-zinc-400 dark:text-zinc-500">/</span>}
        </span>
        {n.private && <LockClosedIcon className="size-3 shrink-0" aria-label="Private" />}
      </NavLink>
    </li>
  );
}

function NewChannelForm({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const create = useAction(true);
  const hint = "new-channel-hint";
  return (
    <form
      className="grid grid-cols-1 gap-1.5 px-2 pb-2"
      onSubmit={async (e) => {
        e.preventDefault();
        const target = name.trim().replace(/^#/, "");
        if (!target) return;
        const made = await create.run(() => write("channels.create", { path: target }));
        if (!made) return;
        onClose();
        void router.navigate({ to: `/c/${made.path}` });
      }}
    >
      <label htmlFor="new-channel" className="sr-only">
        New channel name
      </label>
      <input
        id="new-channel"
        autoFocus
        name="channel"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        aria-describedby={hint}
        aria-invalid={create.error ? true : undefined}
        disabled={create.busy}
        className="w-full rounded-lg bg-white p-2.5 font-mono text-base/6 text-zinc-950 ring-1 ring-zinc-950/10 placeholder:text-zinc-400 focus:outline-2 focus:-outline-offset-1 focus:outline-blue-500 aria-invalid:ring-rose-500 sm:text-sm/6 sm:pointer-fine:py-1.5 dark:bg-white/5 dark:text-white dark:ring-white/10 dark:placeholder:text-zinc-500"
        placeholder="team/topic"
        value={name}
        onChange={(e) => {
          setName(e.target.value);
          create.reset();
        }}
        onKeyDown={(e) => e.key === "Escape" && onClose()}
      />
      <p id={hint} className={cx("px-0.5 text-sm/5", create.error ? "text-rose-700 dark:text-rose-400" : "text-zinc-500 dark:text-zinc-400")}>
        {create.busy ? "Creating…" : create.error ? create.error : "Press Enter to create. Use / to nest."}
      </p>
    </form>
  );
}

export function Sidebar({ me, open, onClose }: { me: Actor | undefined; open: boolean; onClose: () => void }) {
  const overview = useLive(live.overview());
  const [adding, setAdding] = useState(false);
  const nodes = channelTree(overview.data?.channels ?? []);
  const counts = overview.data?.tasks ?? {};
  const actionable = (counts.ready ?? 0) + (counts.blocked ?? 0);
  return (
    <nav
      id="sidebar"
      aria-label="Board"
      className={cx(
        "top-0 flex h-dvh w-72 max-w-[calc(100vw-3rem)] shrink-0 flex-col border-r border-zinc-950/5 bg-zinc-50 max-lg:fixed max-lg:inset-y-0 max-lg:left-0 max-lg:z-40 max-lg:shadow-xl lg:sticky lg:w-64 dark:border-white/10 dark:bg-zinc-900 dark:max-lg:shadow-none",
        !open && "max-lg:hidden",
      )}
    >
      <div className="flex h-14 items-center gap-2.5 px-4 lg:h-16">
        <Logo />
        <div className="min-w-0 flex-1">
          <p className="text-sm/5 font-semibold text-zinc-950 dark:text-white">Board</p>
          <p className="truncate text-sm/4 text-zinc-500 sm:text-xs/4 dark:text-zinc-400">{me ? `@${me.handle}` : "\u00a0"}</p>
        </div>
        <div className="lg:hidden">
          <MobileMenuButton open onClick={onClose} />
        </div>
      </div>
      <div className="grid grid-cols-1 gap-0.5 p-2">
        <NavLink to="/" exact icon={<InboxIcon className="size-4 shrink-0" />} badge={overview.data?.unread} badgeLabel={`${overview.data?.unread} unread`}>
          Inbox
        </NavLink>
        <NavLink to="/tasks" icon={<QueueListIcon className="size-4 shrink-0" />} badge={actionable} badgeLabel={`${actionable} ready or blocked`}>
          Tasks
        </NavLink>
      </div>
      <div className="flex items-center justify-between py-1 pr-2 pl-4 lg:pt-4">
        <h2 className="text-sm/5 font-medium text-zinc-500 sm:text-xs/5 dark:text-zinc-400">Channels</h2>
        <button
          type="button"
          className="relative grid size-7 place-items-center rounded-md hover:bg-zinc-950/5 focus-visible:outline-2 focus-visible:outline-blue-500 aria-expanded:bg-zinc-950/5 dark:hover:bg-white/10 dark:aria-expanded:bg-white/10"
          onClick={() => setAdding((a) => !a)}
          aria-label="New channel"
          title="New channel"
          aria-expanded={adding}
        >
          <TouchTarget />
          <PlusIcon className="size-4 fill-zinc-500 dark:fill-zinc-400" />
        </button>
      </div>
      {adding && <NewChannelForm onClose={() => setAdding(false)} />}
      <ul role="list" className="grid flex-1 grid-cols-1 content-start gap-0.5 overflow-y-auto px-2 pb-6">
        {nodes.map((n) => (
          <ChannelItem key={n.path} node={n} />
        ))}
        {overview.data?.channels.length === 0 && (
          <li className="px-2.5 py-2 text-base/6 text-pretty text-zinc-500 sm:text-sm/6 dark:text-zinc-400">
            No channels yet. Make the first one with the + button.
          </li>
        )}
      </ul>
      <div className="border-t border-zinc-950/5 p-2 dark:border-white/10">
        <NavLink to="/settings" icon={<Cog6ToothIcon className="size-4 shrink-0" />}>
          Settings
        </NavLink>
      </div>
    </nav>
  );
}
