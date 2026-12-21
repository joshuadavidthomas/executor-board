import { Bars3Icon, Cog6ToothIcon, InboxIcon, LockClosedIcon, PlusIcon, QueueListIcon, XMarkIcon } from "@heroicons/react/16/solid";
import { Link, useRouter } from "@tanstack/react-router";
import { useId, type CSSProperties, type ReactNode } from "react";
import { live, useLive, write } from "./live.ts";
import { useAction } from "./toasts.ts";
import type { Actor } from "./types.ts";
import { TouchTarget } from "./buttons.tsx";
import { cx } from "./cx.ts";
import { Modal, useDialog } from "./dialog.tsx";
import { ANCHORED, useAnchored } from "./popover.ts";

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

/** The nav drawer's id: the menu button opens it, its close button closes it. */
export const DRAWER = "nav-drawer";

const MENU_BUTTON =
  "relative grid size-9 place-items-center rounded-lg hover:bg-zinc-950/5 focus-visible:outline-2 focus-visible:outline-blue-500 dark:hover:bg-white/10";

/** Opens the nav drawer on small screens. */
export function MobileMenuButton() {
  return (
    <button type="button" command="show-modal" commandfor={DRAWER} aria-label="Open menu" className={MENU_BUTTON}>
      <TouchTarget />
      <Bars3Icon className="size-4 fill-zinc-700 dark:fill-zinc-300" />
    </button>
  );
}

/**
 * The sidebar on small screens: a modal <dialog> sliding in from the left,
 * opened by `MobileMenuButton`. The browser traps focus in it, makes the page
 * inert, and closes it on Escape or a click on the backdrop; following a link
 * in it closes it too. Keyed by the page's path, so a page change from
 * anywhere (a form, the back button) closes it.
 */
export function NavDrawer({ me, path }: { me: Actor | undefined; path: string }) {
  return (
    <Modal
      key={path}
      id={DRAWER}
      ariaLabel="Board"
      className="m-0 h-dvh max-h-dvh w-72 max-w-[calc(100vw-3rem)] bg-zinc-50 p-0 text-zinc-950 shadow-xl backdrop:bg-zinc-950/25 lg:hidden dark:bg-zinc-900 dark:text-white dark:shadow-none dark:backdrop:bg-black/60"
    >
      <DrawerContents me={me} />
    </Modal>
  );
}

function DrawerContents({ me }: { me: Actor | undefined }) {
  const dialog = useDialog();
  return (
    // A followed link closes the drawer; the page it opens shows behind it at once.
    <div className="contents" onClick={(e) => (e.target as Element).closest("a[href]") && dialog.close()}>
      <SidebarContents
        me={me}
        close={
          <button type="button" command="close" commandfor={DRAWER} aria-label="Close menu" className={MENU_BUTTON}>
            <TouchTarget />
            <XMarkIcon className="size-4 fill-zinc-700 dark:fill-zinc-300" />
          </button>
        }
      />
    </div>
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

/**
 * The + button and the new-channel form, a `popover` under it: Escape or a
 * click outside closes it, and closing it clears it.
 */
function NewChannel() {
  const router = useRouter();
  const { trigger, panel } = useAnchored();
  const create = useAction(true);
  const input = useId();
  const hint = useId();
  return (
    <>
      <button
        type="button"
        {...trigger}
        className="relative grid size-7 place-items-center rounded-md hover:bg-zinc-950/5 focus-visible:outline-2 focus-visible:outline-blue-500 has-[+:popover-open]:bg-zinc-950/5 dark:hover:bg-white/10 dark:has-[+:popover-open]:bg-white/10"
        aria-label="New channel"
        title="New channel"
      >
        <TouchTarget />
        <PlusIcon className="size-4 fill-zinc-500 dark:fill-zinc-400" />
      </button>
      <div
        {...panel}
        onToggle={(e) => {
          if (e.newState === "open") return e.currentTarget.querySelector("input")?.focus();
          e.currentTarget.querySelector("form")?.reset();
          create.reset();
        }}
        className={cx(ANCHORED, "w-60 rounded-xl bg-white p-2 shadow-lg ring-1 ring-zinc-950/10 dark:bg-zinc-800 dark:shadow-none dark:ring-white/10")}
      >
        <form
          className="grid grid-cols-1 gap-1.5"
          onSubmit={async (e) => {
            e.preventDefault();
            const form = e.currentTarget;
            const target = String(new FormData(form).get("channel") ?? "").trim().replace(/^#/, "");
            if (!target) return;
            const made = await create.run(() => write("channels.create", { path: target }));
            if (!made) return;
            form.closest<HTMLElement>("[popover]")?.hidePopover();
            void router.navigate({ to: `/c/${made.path}` });
          }}
        >
          <label htmlFor={input} className="sr-only">
            New channel name
          </label>
          <input
            id={input}
            name="channel"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            aria-describedby={hint}
            aria-invalid={create.error ? true : undefined}
            disabled={create.busy}
            className="w-full rounded-lg bg-white p-2.5 font-mono text-base/6 text-zinc-950 ring-1 ring-zinc-950/10 placeholder:text-zinc-400 focus:outline-2 focus:-outline-offset-1 focus:outline-blue-500 aria-invalid:ring-rose-500 sm:text-sm/6 sm:pointer-fine:py-1.5 dark:bg-white/5 dark:text-white dark:ring-white/10 dark:placeholder:text-zinc-500"
            placeholder="team/topic"
            onChange={() => create.reset()}
          />
          <p id={hint} className={cx("px-0.5 text-sm/5", create.error ? "text-rose-700 dark:text-rose-400" : "text-zinc-500 dark:text-zinc-400")}>
            {create.busy ? "Creating…" : create.error ? create.error : "Press Enter to create. Use / to nest."}
          </p>
        </form>
      </div>
    </>
  );
}

/** The sidebar on large screens, beside the page. */
export function Sidebar({ me }: { me: Actor | undefined }) {
  return (
    <nav
      aria-label="Board"
      className="sticky top-0 flex h-dvh w-64 shrink-0 flex-col border-r border-zinc-950/5 bg-zinc-50 max-lg:hidden dark:border-white/10 dark:bg-zinc-900"
    >
      <SidebarContents me={me} />
    </nav>
  );
}

/** What the sidebar and the drawer show; `close` is the drawer's close button. */
function SidebarContents({ me, close }: { me: Actor | undefined; close?: ReactNode }) {
  const overview = useLive(live.overview());
  const nodes = channelTree(overview.data?.channels ?? []);
  const counts = overview.data?.tasks ?? {};
  const actionable = (counts.ready ?? 0) + (counts.blocked ?? 0);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-14 items-center gap-2.5 px-4 lg:h-16">
        <Logo />
        <div className="min-w-0 flex-1">
          <p className="text-sm/5 font-semibold text-zinc-950 dark:text-white">Board</p>
          <p className="truncate text-sm/4 text-zinc-500 sm:text-xs/4 dark:text-zinc-400">{me ? `@${me.handle}` : "\u00a0"}</p>
        </div>
        {close}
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
        <NewChannel />
      </div>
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
    </div>
  );
}
