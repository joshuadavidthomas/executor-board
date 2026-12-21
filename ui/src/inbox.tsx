import { useNavigate, useRouterState } from "@tanstack/react-router";
import { live, useLive, write, type InboxFilter } from "./live.ts";
import { attempt } from "./toasts.ts";
import type { InboxItem } from "./types.ts";
import { cx } from "./cx.ts";
import { Avatar, Chip, TaskBadge, Who, plain, until } from "./format.tsx";
import { Column, Empty, ErrorLine, Loading, PageHeader } from "./layout.tsx";
import { RowLink } from "./links.tsx";
import { Menu, type MenuItem } from "./menu.tsx";
import { Time } from "./message.tsx";
import { TrustChips } from "./trust.tsx";

const REASONS: Record<string, { label: string; tone: "amber" | "sky" | "violet" | "zinc"; help: string }> = {
  mention: { label: "mention", tone: "amber", help: "Someone mentioned you" },
  task: { label: "task", tone: "violet", help: "A task you own or are assigned" },
  thread: { label: "following", tone: "zinc", help: "A thread you follow" },
  channel: { label: "channel", tone: "sky", help: "A channel you follow" },
  added: { label: "saved", tone: "zinc", help: "You added it to your inbox" },
};

const FILTERS: { id: InboxFilter; label: string; empty: string; help: string }[] = [
  {
    id: "all",
    label: "All",
    empty: "Your inbox is empty",
    help: "Threads arrive here when someone mentions you, assigns you a task, or posts where you follow.",
  },
  { id: "unread", label: "Unread", empty: "All caught up", help: "Nothing unread. New mentions and replies show up here first." },
  { id: "snoozed", label: "Snoozed", empty: "Nothing snoozed", help: "Snooze an item from its menu to hide it for a while; it comes back on its own." },
];

export function InboxView({ filter }: { filter: InboxFilter }) {
  const navigate = useNavigate();
  const setFilter = (next: InboxFilter) => void navigate({ to: "/", search: next === "all" ? {} : { show: next } });
  const { data, pending, error } = useLive(live.inbox(filter));
  const items = data?.items ?? [];
  const current = FILTERS.find((f) => f.id === filter)!;
  // The tab you picked, while its items load; the panel still shows the last one.
  const picked = useRouterState({
    select: (state) => (state.location.pathname === "/" ? ((state.location.search as { show?: InboxFilter }).show ?? "all") : filter),
  });
  return (
    <>
      <PageHeader title="Inbox" subtitle="Mentions, your tasks, and the threads and channels you follow." below={<Filters filter={picked} onChange={setFilter} />} />
      <Column>
        <div role="tabpanel" id="inbox-panel" aria-labelledby={`inbox-tab-${filter}`}>
          <ErrorLine error={error} />
          {pending ? (
            <Loading />
          ) : items.length === 0 ? (
            <Empty title={current.empty}>{current.help}</Empty>
          ) : (
            <ul role="list" className="-mx-4 divide-y divide-zinc-950/5 sm:-mx-3 dark:divide-white/5">
              {items.map((item) => (
                <Row key={item.item} item={item} />
              ))}
            </ul>
          )}
        </div>
      </Column>
    </>
  );
}

function Filters({ filter, onChange }: { filter: InboxFilter; onChange: (filter: InboxFilter) => void }) {
  return (
    <div
      className="-mx-1 flex gap-1 overflow-x-auto p-1"
      role="tablist"
      aria-label="Inbox filter"
      onKeyDown={(e) => {
        // Arrow keys move between tabs, as in any tab list.
        if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
        const at = FILTERS.findIndex((f) => f.id === filter);
        const next = FILTERS[(at + (e.key === "ArrowRight" ? 1 : FILTERS.length - 1)) % FILTERS.length]!;
        onChange(next.id);
        document.getElementById(`inbox-tab-${next.id}`)?.focus();
      }}
    >
      {FILTERS.map((f) => (
        <button
          key={f.id}
          id={`inbox-tab-${f.id}`}
          type="button"
          role="tab"
          aria-selected={filter === f.id}
          aria-controls="inbox-panel"
          tabIndex={filter === f.id ? 0 : -1}
          onClick={() => onChange(f.id)}
          className="min-w-11 shrink-0 rounded-lg px-3 py-2.5 text-base/6 text-zinc-600 hover:bg-zinc-950/5 hover:text-zinc-950 focus-visible:outline-2 focus-visible:outline-blue-500 aria-selected:bg-zinc-950/5 aria-selected:text-zinc-950 sm:text-sm/6 sm:pointer-fine:py-1 dark:text-zinc-400 dark:hover:bg-white/5 dark:hover:text-white dark:aria-selected:bg-white/10 dark:aria-selected:text-white"
        >
          {f.label}
        </button>
      ))}
    </div>
  );
}

/** A menu action that runs `work`, reporting a failure. */
const action =
  <T,>(work: () => Promise<T>) =>
  () =>
    void attempt(work);

/** An item's menu: unsnooze a snoozed item, else mark and snooze; and remove. */
function itemActions(item: InboxItem): MenuItem[] {
  const id = item.item;
  const remove = { label: "Remove from inbox", danger: true, onSelect: action(() => write("inbox.remove", { id })) };
  if (item.snoozedUntil) return [{ label: "Unsnooze", onSelect: action(() => write("inbox.unsnooze", { id })) }, remove];
  const mark = item.unread ? { id } : { id, unread: true };
  return [
    { label: item.unread ? "Mark as read" : "Mark as unread", onSelect: action(() => write("inbox.mark", mark)) },
    { label: "Snooze for 3 hours", onSelect: action(() => write("inbox.snooze", { id, until: "3h" })) },
    { label: "Snooze until tomorrow", onSelect: action(() => write("inbox.snooze", { id, until: "1d" })) },
    remove,
  ];
}

function Row({ item }: { item: InboxItem }) {
  const latest = item.last ?? item.first;
  const task = item.first.labels["board.task"];
  const title = item.first.deleted ? "Deleted message" : item.first.withheld ? "Withheld message" : plain(item.first.text) || "Attachment";
  return (
    <li className="relative flex gap-3 p-4 hover:bg-zinc-950/2.5 has-[>a:focus-visible]:bg-zinc-950/2.5 sm:rounded-lg sm:px-3 dark:hover:bg-white/2.5 dark:has-[>a:focus-visible]:bg-white/2.5">
      <RowLink thread={item.thread} label={`${item.unread ? "Unread: " : ""}${title}, in #${item.channel}`} />
      <div className="relative shrink-0">
        <Avatar handle={latest.by.handle} />
        {item.unread && <span className="absolute -top-0.5 -right-0.5 size-2.5 rounded-full bg-sky-500 ring-2 ring-white dark:ring-zinc-950" />}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <p className="min-w-0 truncate font-mono text-sm/6 text-zinc-500 sm:text-xs/5 dark:text-zinc-400">#{item.channel}</p>
          <p className="ml-auto shrink-0 text-sm/6 text-zinc-500 sm:text-xs/5 dark:text-zinc-400">
            {item.snoozedUntil ? (
              <time dateTime={item.snoozedUntil}>Snoozed until {until(item.snoozedUntil)}</time>
            ) : (
              <Time iso={item.updatedAt} />
            )}
          </p>
        </div>
        <p className={cx("truncate text-base/7 sm:text-sm/6", item.unread ? "font-medium text-zinc-950 dark:text-white" : "text-zinc-700 dark:text-zinc-300")}>{title}</p>
        {item.last && (
          <p className="truncate text-base/7 text-zinc-500 sm:text-sm/6 dark:text-zinc-400">
            <Who handle={item.last.by.handle} />: {item.last.deleted ? "deleted" : plain(item.last.text)}
          </p>
        )}
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          {item.reasons.map((r) => (
            <Chip key={r} tone={REASONS[r]?.tone ?? "zinc"} title={REASONS[r]?.help}>
              {REASONS[r]?.label ?? r}
            </Chip>
          ))}
          {item.unreadTask && <Chip tone="violet">{item.unreadTask === "assigned" ? "assigned to you" : "now ready"}</Chip>}
          {task && <TaskBadge state={task} />}
          {item.unreadCount > 1 && <Chip tone="sky">{item.unreadCount} new</Chip>}
          <TrustChips message={item.first} />
        </div>
      </div>
      <div className="relative -mr-1 self-start">
        <Menu label="Inbox item actions" items={itemActions(item)} />
      </div>
    </li>
  );
}
