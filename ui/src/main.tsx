import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { followChanges } from "./changes.ts";
import { live, prefetch, queryClient, useMe } from "./live.ts";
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
import { ChannelView } from "./channel.tsx";
import { InboxView } from "./inbox.tsx";
import { Toasts } from "./layout.tsx";
import { Logo, MobileMenuButton, Sidebar } from "./sidebar.tsx";
import { TasksView } from "./tasks.tsx";
import { SettingsView } from "./settings.tsx";
import { ThreadView } from "./thread.tsx";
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
    if (!menu) return;
    const escape = (e: KeyboardEvent) => e.key === "Escape" && setMenu(false);
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [menu]);

  return (
    <div className="isolate flex min-h-dvh bg-white font-sans text-zinc-950 dark:bg-zinc-950 dark:text-white">
      <a
        href="#main"
        className="fixed top-2 left-2 z-50 rounded-lg bg-white px-3 py-2 text-sm font-medium shadow-lg ring-1 ring-zinc-950/10 not-focus:sr-only dark:bg-zinc-800 dark:ring-white/10"
      >
        Skip to content
      </a>
      <Sidebar me={me} open={menu} onClose={() => setMenu(false)} />
      {menu && <div className="fixed inset-0 z-30 bg-zinc-950/25 lg:hidden dark:bg-black/60" onClick={() => setMenu(false)} aria-hidden="true" />}
      <main id="main" tabIndex={-1} className="min-w-0 flex-1 focus:outline-none" inert={menu ? true : undefined}>
        <div className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b border-zinc-950/5 bg-zinc-50 px-2.5 lg:hidden dark:border-white/10 dark:bg-zinc-900">
          <MobileMenuButton open={menu} onClick={() => setMenu((v) => !v)} />
          <Link to="/" aria-label="Board, inbox" className="flex items-center gap-2 rounded-lg py-2 pr-2 focus-visible:outline-2 focus-visible:outline-blue-500">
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
    return <ChannelView key={channel} channel={channel} />;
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

const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  validateSearch: (search: Record<string, unknown>): { scope?: string } =>
    typeof search.scope === "string" && search.scope ? { scope: search.scope } : {},
  loader: () => prefetch(live.access("/")),
  component: function SettingsPage() {
    const { scope } = settingsRoute.useSearch();
    return <SettingsView scope={scope ?? "/"} />;
  },
});

const router = createRouter({
  routeTree: rootRoute.addChildren([inboxRoute, tasksRoute, channelRoute, threadRoute, settingsRoute]),
  context: { queryClient },
  defaultPreload: "intent",
  defaultPreloadDelay: 50,
  // Loaders only start queries; TanStack Query decides what is fresh.
  defaultPreloadStaleTime: 0,
  trailingSlash: "preserve",
  scrollRestoration: true,
});

// Other members' and agents' writes reach the page as Executor's change notices.
followChanges(queryClient);

const root = document.getElementById("root");
if (root === null) throw new Error("Missing app root");
createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
