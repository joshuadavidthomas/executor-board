import { Bars3Icon, InboxIcon, LockClosedIcon, PlusIcon, QueueListIcon, XMarkIcon } from "@heroicons/react/16/solid";
import { StrictMode, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { attempt, live, m, mutate, prefetch, queryClient, schemas, useLive, useMe, useToasts, type Actor } from "./api.js";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  Link,
  Outlet,
  RouterProvider,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  useRouterState,
} from "@tanstack/react-router";
import { ChannelView } from "./channel.js";
import { InboxView } from "./inbox.js";
import { TasksView } from "./tasks.js";
import { ThreadView } from "./thread.js";
import "./style.css";

function Shell() {
  const path = useRouterState({ select: (state) => state.location.pathname });
  const me = useMe();
  const [menu, setMenu] = useState(false);
  // Close the drawer whenever the page changes.
  const [lastPath, setLastPath] = useState(path);
  if (lastPath !== path) {
    setLastPath(path);
    setMenu(false);
  }
  useEffect(() => {
    document.documentElement.classList.toggle("max-lg:overflow-hidden", menu);
  }, [menu]);

  return (
    <div className="isolate flex min-h-dvh bg-white font-sans text-zinc-950">
      <Sidebar me={me} open={menu} onClose={() => setMenu(false)} />
      {menu && <div className="fixed inset-0 z-30 bg-zinc-950/25 lg:hidden" onClick={() => setMenu(false)} aria-hidden="true" />}
      <main className="min-w-0 flex-1">
        <div className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b border-zinc-950/5 bg-zinc-50 px-2.5 lg:hidden">
          <MobileMenuButton open={menu} onClick={() => setMenu((v) => !v)} />
          <Link to="/" aria-label="Homepage" className="flex items-center gap-2">
            <Logo />
            <span className="text-base font-semibold">Board</span>
          </Link>
        </div>
        <Outlet />
      </main>
      <Toasts />
    </div>
  );
}

function Logo() {
  return (
    <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-zinc-950 text-sm font-semibold text-white" aria-hidden="true">
      B
    </span>
  );
}

function MobileMenuButton({ open, onClick }: { open: boolean; onClick: () => void }) {
  const Icon = open ? XMarkIcon : Bars3Icon;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={open ? "Close menu" : "Open menu"}
      aria-expanded={open}
      className="relative grid size-9 place-items-center rounded-lg hover:bg-zinc-950/5 focus-visible:outline-2 focus-visible:outline-blue-500"
    >
      <span className="absolute top-1/2 left-1/2 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden" aria-hidden="true" />
      <Icon className="size-4 fill-zinc-700" />
    </button>
  );
}

type Node = { path: string; name: string; depth: number; private?: boolean };

/** Channels as a tree: parents of nested channels too, such as `www` above `www/production`. */
function channelTree(channels: readonly { path: string; private?: boolean }[]): Node[] {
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

function ChannelItem({ node: n }: { node: Node }) {
  return (
    <li className="pl-(--indent)" style={{ "--indent": `${n.depth * 0.75}rem` } as React.CSSProperties}>
      <NavLink to={`/c/${n.path}`} exact>
        <span className="font-mono">
          <span className="text-zinc-400">{n.depth === 0 ? "#" : "↳ "}</span>
          {n.name}
          {n.path.endsWith("/") && <span className="text-zinc-400">/</span>}
        </span>
        {n.private && <LockClosedIcon className="ml-1 inline size-3 align-[-1px]" aria-label="Private" />}
      </NavLink>
    </li>
  );
}

function NewChannelForm({ name, setName, onClose }: { name: string; setName: (name: string) => void; onClose: () => void }) {
  return (
    <form
      className="px-2 pb-2"
      onSubmit={async (e) => {
        e.preventDefault();
        const target = name.trim();
        if (!target) return;
        const made = await attempt(() => mutate(m.createChannel, { path: target }, schemas.channel));
        if (!made) return;
        setName("");
        onClose();
        void router.navigate({ to: `/c/${made.path}` });
      }}
    >
      <input
        autoFocus
        name="channel"
        aria-label="New channel path"
        className="w-full rounded-lg bg-white px-2.5 py-1.5 font-mono text-base/6 ring-1 ring-zinc-950/10 placeholder:text-zinc-400 focus:outline-2 focus:-outline-offset-1 focus:outline-blue-500 sm:text-sm/6"
        placeholder="team/topic"
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => e.key === "Escape" && onClose()}
      />
    </form>
  );
}

function Sidebar({ me, open, onClose }: { me: Actor | undefined; open: boolean; onClose: () => void }) {
  const overview = useLive(live.overview());
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");

  const nodes = channelTree(overview.data?.channels ?? []);
  const counts = overview.data?.tasks ?? {};
  const actionable = (counts.ready ?? 0) + (counts.blocked ?? 0);

  return (
    <nav
      aria-label="Board"
      className={`top-0 flex h-dvh w-72 shrink-0 flex-col border-r border-zinc-950/5 bg-zinc-50 max-lg:fixed max-lg:inset-y-0 max-lg:left-0 max-lg:z-40 max-lg:shadow-xl lg:sticky lg:w-64 ${
        open ? "" : "max-lg:hidden"
      }`}
    >
      <div className="flex h-14 items-center gap-2.5 px-4 lg:h-16">
        <Logo />
        <div className="min-w-0 flex-1">
          <p className="text-sm/5 font-semibold">Board</p>
          <p className="truncate text-sm/4 text-zinc-500 sm:text-xs/4">{me ? `@${me.handle}` : "\u00a0"}</p>
        </div>
        <div className="lg:hidden">
          <MobileMenuButton open onClick={onClose} />
        </div>
      </div>
      <div className="grid gap-0.5 px-2 py-2">
        <NavLink to="/" exact icon={<InboxIcon className="size-4 shrink-0" />} badge={overview.data?.unread}>
          Inbox
        </NavLink>
        <NavLink to="/tasks" icon={<QueueListIcon className="size-4 shrink-0" />} badge={actionable}>
          Tasks
        </NavLink>
      </div>
      <div className="flex items-center justify-between px-4 pt-4 pb-1">
        <h2 className="text-sm/5 font-medium text-zinc-500 sm:text-xs/5">Channels</h2>
        <button
          type="button"
          className="relative grid size-6 place-items-center rounded-md hover:bg-zinc-950/5 focus-visible:outline-2 focus-visible:outline-blue-500"
          onClick={() => setAdding((a) => !a)}
          aria-label="New channel"
          title="New channel"
          aria-expanded={adding}
        >
          <span className="absolute top-1/2 left-1/2 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden" aria-hidden="true" />
          <PlusIcon className="size-4 fill-zinc-500" />
        </button>
      </div>
      {adding && <NewChannelForm name={name} setName={setName} onClose={() => setAdding(false)} />}
      <ul role="list" className="grid flex-1 content-start gap-0.5 overflow-y-auto px-2 pb-6">
        {nodes.map((n) => (
          <ChannelItem key={n.path} node={n} />
        ))}
        {overview.data?.channels.length === 0 && <li className="px-2.5 py-2 text-sm/6 text-zinc-500">No channels yet.</li>}
      </ul>
    </nav>
  );
}

function NavLink({ to, exact, icon, badge, children }: { to: string; exact?: boolean; icon?: ReactNode; badge?: number; children: ReactNode }) {
  return (
    <Link
      to={to}
      activeOptions={{ exact: exact ?? false }}
      className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-base/6 text-zinc-600 hover:bg-zinc-950/5 hover:text-zinc-950 data-[status=active]:bg-zinc-950/5 data-[status=active]:text-zinc-950 sm:py-1.5 sm:text-sm/6 [&_svg]:fill-zinc-400 data-[status=active]:[&_svg]:fill-zinc-950"
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {badge !== undefined && badge > 0 && (
        <span className="rounded-full bg-zinc-950/5 px-2 text-xs/5 font-medium text-zinc-700 tabular-nums">{badge}</span>
      )}
    </Link>
  );
}

function Toasts() {
  const toasts = useToasts();
  return (
    <div className="pointer-events-none fixed right-4 bottom-4 left-4 z-50 flex flex-col items-end gap-2" aria-live="polite">
      {toasts.map((t) => (
        <p key={t.id} className="max-w-sm rounded-lg bg-zinc-950 px-4 py-2.5 text-base/6 text-white shadow-lg sm:text-sm/6">
          {t.text}
        </p>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Routes. Each loader starts its page's queries without waiting, so a page
// shows at once; links preload on intent (hover, touch, focus), so the data
// is usually there first.

const rootRoute = createRootRouteWithContext<{ queryClient: typeof queryClient }>()({
  component: Shell,
  loader: () => prefetch(live.overview()),
});

const inboxRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  loader: () => prefetch(live.inbox("all")),
  component: InboxView,
});

const tasksRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/tasks",
  loader: () => {
    prefetch(live.openTasks());
    prefetch(live.doneTasks());
  },
  component: TasksView,
});

/** The splat drops a trailing slash, which is what marks a subtree such as `incidents/`. */
function channelOf(splat: string | undefined, pathname: string): string {
  const channel = splat ?? "";
  return pathname.endsWith("/") && !channel.endsWith("/") ? `${channel}/` : channel;
}

const channelRoute = createRoute({
  getParentRoute: () => rootRoute,
  // A splat, since channel paths have slashes; `incidents/` is the subtree.
  path: "/c/$",
  loader: ({ params, location }) => {
    prefetch(live.channel(channelOf(params._splat, location.pathname)));
    prefetch(live.follows());
  },
  component: function ChannelPage() {
    const splat = channelRoute.useParams()._splat;
    const pathname = useRouterState({ select: (state) => state.location.pathname });
    const channel = channelOf(splat, pathname);
    return <ChannelView key={channel} channel={channel} me={useMe()} />;
  },
});

const threadRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/t/$id",
  loader: ({ params }) => {
    prefetch(live.thread(params.id));
    prefetch(live.follows());
  },
  component: function ThreadPage() {
    const { id } = threadRoute.useParams();
    return <ThreadView key={id} id={id} me={useMe()} />;
  },
});

const router = createRouter({
  routeTree: rootRoute.addChildren([inboxRoute, tasksRoute, channelRoute, threadRoute]),
  context: { queryClient },
  defaultPreload: "intent",
  defaultPreloadDelay: 50,
  // Loaders only start queries; TanStack Query decides what is fresh.
  defaultPreloadStaleTime: 0,
  trailingSlash: "preserve",
  scrollRestoration: true,
});

const root = document.getElementById("root");
if (root === null) throw new Error("Missing app root");
createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
