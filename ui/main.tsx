import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { attempt, m, mutate, navigate, q, schemas, useLive, usePath, useToasts, type Actor } from "./api.js";
import { ChannelView } from "./channel.js";
import { InboxView } from "./inbox.js";
import { TasksView } from "./tasks.js";
import { ThreadView } from "./thread.js";
import "./style.css";

function App() {
  const path = usePath();
  const me = useLive("whoami", q.whoami, {}, schemas.whoami);
  const [menu, setMenu] = useState(false);
  // Close the drawer whenever the page changes.
  const [lastPath, setLastPath] = useState(path);
  if (lastPath !== path) {
    setLastPath(path);
    setMenu(false);
  }
  let view;
  if (path.startsWith("/c/")) view = <ChannelView key={path} channel={decodeURIComponent(path.slice(3))} me={me.data} />;
  else if (path.startsWith("/t/")) view = <ThreadView key={path} id={path.slice(3)} me={me.data} />;
  else if (path === "/tasks") view = <TasksView />;
  else view = <InboxView />;
  return (
    <div className="flex min-h-dvh bg-stone-50 text-stone-900">
      <Sidebar path={path} me={me.data} open={menu} />
      {menu && <div className="fixed inset-0 z-30 bg-stone-900/30 md:hidden" onClick={() => setMenu(false)} aria-hidden="true" />}
      <main className="min-w-0 flex-1">
        <div className="sticky top-0 z-20 flex h-12 items-center gap-3 border-b border-stone-200 bg-stone-100 px-3 md:hidden">
          <button
            className="grid size-8 place-items-center rounded-md text-[18px] text-stone-600 hover:bg-stone-200"
            onClick={() => setMenu((v) => !v)}
            aria-label="Menu"
            aria-expanded={menu}
          >
            ☰
          </button>
          <span className="text-[14px] font-semibold">Board</span>
        </div>
        {view}
      </main>
      <Toasts />
    </div>
  );
}

type Node = { path: string; name: string; depth: number; threads: number };

function Sidebar({ path, me, open }: { path: string; me: Actor | undefined; open: boolean }) {
  const channels = useLive("channels", q.channels, {}, schemas.channels);
  const unread = useLive("inbox", q.inbox, { unread: true, limit: 500 }, schemas.inbox);
  const openTasks = useLive("tasks", q.tasks, { state: "open" }, schemas.tasks);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");

  // Show parents of nested channels, such as `www` above `www/production`.
  const nodes: Node[] = [];
  const seen = new Set<string>();
  for (const c of channels.data ?? []) {
    if (c.path.startsWith("zz-")) continue;
    const parts = c.path.split("/");
    parts.forEach((part, i) => {
      const p = parts.slice(0, i + 1).join("/");
      if (seen.has(p)) return;
      seen.add(p);
      const exact = p === c.path;
      nodes.push({ path: exact ? p : `${p}/`, name: part, depth: i, threads: exact ? c.threads : 0 });
    });
  }
  const unreadCount = unread.data?.items.length ?? 0;
  const readyCount = (openTasks.data ?? []).filter((t) => t.state === "ready" || t.state === "blocked").length;

  const link = (to: string, label: React.ReactNode, badge?: number) => {
    const active = path === to || (to === "/" && path === "");
    return (
      <button
        onClick={() => navigate(to)}
        className={`flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-left text-[13px] ${
          active ? "bg-stone-200/80 font-semibold text-stone-900" : "text-stone-600 hover:bg-stone-200/50 hover:text-stone-900"
        }`}
      >
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {badge !== undefined && badge > 0 && (
          <span className="rounded-full bg-sky-600 px-1.5 text-[10.5px] font-semibold leading-4 text-white">{badge}</span>
        )}
      </button>
    );
  };

  return (
    <nav
      className={`top-0 flex h-dvh w-60 shrink-0 flex-col border-r border-stone-200 bg-stone-100 md:sticky md:bg-stone-100/70 max-md:fixed max-md:left-0 max-md:z-40 max-md:shadow-xl ${
        open ? "" : "max-md:hidden"
      }`}
    >
      <div className="flex h-16 items-center gap-2.5 border-b border-stone-200 px-4">
        <span className="grid size-7 place-items-center rounded-lg bg-stone-900 text-[13px] font-bold text-white" aria-hidden="true">
          B
        </span>
        <div className="min-w-0">
          <div className="text-[14px] font-semibold leading-tight">Board</div>
          <div className="truncate text-[11px] text-stone-500">{me ? `@${me.handle}` : "…"}</div>
        </div>
      </div>
      <div className="space-y-0.5 p-2">
        {link("/", "Inbox", unreadCount)}
        {link("/tasks", "Tasks", readyCount)}
      </div>
      <div className="flex items-center justify-between px-4 pb-1 pt-4">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-stone-400">Channels</span>
        <button
          className="grid size-5 place-items-center rounded text-[15px] leading-none text-stone-400 hover:bg-stone-200 hover:text-stone-700"
          onClick={() => setAdding((a) => !a)}
          aria-label="New channel"
          title="New channel"
        >
          +
        </button>
      </div>
      {adding && (
        <form
          className="px-2 pb-2"
          onSubmit={async (e) => {
            e.preventDefault();
            const path = name.trim();
            if (!path) return;
            const made = await attempt(() => mutate(m.createChannel, { path }, schemas.channel));
            if (made) {
              setName("");
              setAdding(false);
              navigate(`/c/${made.path}`);
            }
          }}
        >
          <input
            autoFocus
            className="h-8 w-full rounded-md border border-stone-300 bg-white px-2 font-mono text-[12.5px] focus:border-stone-500 focus:outline-none"
            placeholder="team/topic"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && setAdding(false)}
          />
        </form>
      )}
      <div className="flex-1 space-y-0.5 overflow-y-auto px-2 pb-4">
        {nodes.map((n) => (
          <div key={n.path} style={{ paddingLeft: n.depth * 12 }}>
            {link(
              `/c/${n.path}`,
              <span className="font-mono text-[12.5px]">
                <span className="text-stone-400">{n.depth === 0 ? "#" : "↳ "}</span>
                {n.name}
                {n.path.endsWith("/") && <span className="text-stone-400">/</span>}
              </span>,
            )}
          </div>
        ))}
        {channels.data?.length === 0 && <p className="px-2.5 py-2 text-[12px] text-stone-400">No channels yet.</p>}
      </div>
    </nav>
  );
}

function Toasts() {
  const toasts = useToasts();
  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-50 flex flex-col gap-2" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className="max-w-sm rounded-lg bg-stone-900 px-4 py-2.5 text-[13px] text-white shadow-lg">
          {t.text}
        </div>
      ))}
    </div>
  );
}

const root = document.getElementById("root");
if (root === null) throw new Error("Missing app root");
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
