import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { followChanges } from "./changes.ts";
import { live, load, prefetch, queryClient, useMe, type InboxFilter } from "./live.ts";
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
import { Column, Loading, Toasts } from "./layout.tsx";
import { Logo, MobileMenuButton, NavDrawer, Sidebar } from "./sidebar.tsx";
import { TasksView } from "./tasks.tsx";
import { SettingsView } from "./settings.tsx";
import { ThreadView } from "./thread.tsx";
import "./style.css";

function Shell() {
  const path = useRouterState({ select: (state) => state.location.pathname });
  const me = useMe();
  const loading = useRouterState({ select: (state) => state.isLoading });
  return (
    <div className="isolate flex min-h-dvh bg-white font-sans text-zinc-950 dark:bg-zinc-950 dark:text-white">
      <a
        href="#main"
        className="fixed top-2 left-2 z-50 rounded-lg bg-white px-3 py-2 text-sm font-medium shadow-lg ring-1 ring-zinc-950/10 not-focus:sr-only dark:bg-zinc-800 dark:ring-white/10"
      >
        Skip to content
      </a>
      {/* Only a navigation slower than 150ms shows it (the animation's delay). */}
      {loading && <div aria-hidden="true" className="fixed inset-x-0 top-0 z-50 h-0.5 origin-left animate-nav-progress bg-blue-500" />}
      <Sidebar me={me} />
      <NavDrawer me={me} path={path} />
      <main id="main" tabIndex={-1} aria-busy={loading} className="min-w-0 flex-1 focus:outline-none">
        <div className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b border-zinc-950/5 bg-zinc-50 px-2.5 lg:hidden dark:border-white/10 dark:bg-zinc-900">
          <MobileMenuButton />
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
// Routes. Each loader waits for the reads its page shows, so the page you're
// on stays until the next one can render whole. Links preload on intent
// (hover, touch, focus), so the reads are usually done by the click; a cached
// page renders at once.

const rootRoute = createRootRouteWithContext<{ queryClient: typeof queryClient }>()({
  component: Shell,
  loader: () => load(live.overview()),
});

const inboxRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  // The tab is in the URL, so a reload, a link or Back keeps it.
  validateSearch: (search: Record<string, unknown>): { show?: "unread" | "snoozed" } =>
    search.show === "unread" || search.show === "snoozed" ? { show: search.show } : {},
  loaderDeps: ({ search }) => ({ filter: (search.show ?? "all") as InboxFilter }),
  loader: ({ deps }) => load(live.inbox(deps.filter)),
  component: function InboxPage() {
    return <InboxView filter={inboxRoute.useSearch().show ?? "all"} />;
  },
});

const tasksRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/tasks",
  loader: () => load(live.openTasks(), live.doneTasks()),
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
    const channel = channelOf(params._splat, location.pathname);
    return load(live.channel(channel), live.check(channel.replace(/\/$/, "")), live.unapproved(channel), live.follows(), live.sync());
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
    // Opening a thread marks its inbox item read, which the page needn't wait for.
    prefetch(live.inbox("all"));
    return load(live.thread(params.id), live.follows());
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
  loaderDeps: ({ search }) => ({ scope: search.scope ?? "/" }),
  loader: ({ deps: { scope } }) =>
    load(scope === "/" ? live.access("/") : live.check(scope.replace(/\/$/, "")), live.approvals(scope), live.risk(scope), live.sync(), live.backups()),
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
  // A page whose reads take over a second shows placeholders until they're in.
  defaultPendingComponent: () => (
    <Column>
      <Loading />
    </Column>
  ),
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
