import { attempt, live, m, mutate, schemas, useLive, type InboxFilter, type InboxItem } from "./api.js";
import { useRowLink } from "./links.js";
import { Column, Empty, ErrorLine, Loading, Menu, PageHeader, type MenuItem } from "./components.js";
import { Avatar, Chip, TaskBadge, Who, ago, plain } from "./format.js";
import { useState } from "react";

const REASONS: Record<string, { label: string; tone: "amber" | "sky" | "violet" | "zinc" }> = {
  mention: { label: "mention", tone: "amber" },
  task: { label: "task", tone: "violet" },
  thread: { label: "following", tone: "zinc" },
  channel: { label: "channel", tone: "sky" },
  added: { label: "saved", tone: "zinc" },
};

const FILTERS: { id: InboxFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "unread", label: "Unread" },
  { id: "snoozed", label: "Snoozed" },
];

export function InboxView() {
  const [filter, setFilter] = useState<InboxFilter>("all");
  const { data, pending, error } = useLive(live.inbox(filter));
  const items = data?.items ?? [];
  return (
    <>
      <PageHeader
        title="Inbox"
        subtitle="Mentions, your tasks, and the threads and channels you follow."
        below={
          <div className="flex gap-1 overflow-x-auto" role="tablist" aria-label="Inbox filter">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                role="tab"
                aria-selected={filter === f.id}
                onClick={() => setFilter(f.id)}
                className="shrink-0 rounded-lg px-3 py-1.5 text-base/6 text-zinc-600 hover:bg-zinc-950/5 hover:text-zinc-950 aria-selected:bg-zinc-950/5 aria-selected:text-zinc-950 sm:py-1 sm:text-sm/6"
              >
                {f.label}
              </button>
            ))}
          </div>
        }
      />
      <Column>
        <ErrorLine error={error} />
        {pending ? (
          <Loading />
        ) : items.length === 0 ? (
          <Empty title={filter === "unread" ? "All caught up" : filter === "snoozed" ? "Nothing snoozed" : "Your inbox is empty"}>
            Threads arrive here when someone mentions you, assigns you a task, or posts where you follow.
          </Empty>
        ) : (
          <ul role="list" className="-mx-4 divide-y divide-zinc-950/5 sm:-mx-3">
            {items.map((item) => (
              <Row key={item.item} item={item} />
            ))}
          </ul>
        )}
      </Column>
    </>
  );
}

/** A menu action that runs `work`, reporting a failure. */
const action = <T,>(work: () => Promise<T>) => () => void attempt(work);

/** An item's menu: unsnooze a snoozed item, else mark and snooze; and remove. */
function itemActions(item: InboxItem): MenuItem[] {
  const id = item.item;
  const remove = { label: "Remove from inbox", danger: true, onSelect: action(() => mutate(m.removeItem, { id }, schemas.removed)) };
  if (item.snoozedUntil) return [{ label: "Unsnooze", onSelect: action(() => mutate(m.unsnooze, { id }, schemas.item)) }, remove];
  const mark = item.unread ? { id } : { id, unread: true };
  return [
    { label: item.unread ? "Mark as read" : "Mark as unread", onSelect: action(() => mutate(m.mark, mark, schemas.item)) },
    { label: "Snooze for 3 hours", onSelect: action(() => mutate(m.snooze, { id, until: "3h" }, schemas.item)) },
    remove,
  ];
}

function Row({ item }: { item: InboxItem }) {
  const latest = item.last ?? item.first;
  const task = item.first.labels["board.task"];
  const link = useRowLink(`/t/${item.thread}`);
  const open = () => {
    link.onClick();
    if (item.unread) void attempt(() => mutate(m.mark, { id: item.item }, schemas.item));
  };
  const actions = itemActions(item);
  return (
    <li
      role="link"
      tabIndex={0}
      {...link}
      onClick={open}
      onKeyDown={(e) => e.key === "Enter" && open()}
      className="flex cursor-pointer gap-3 px-4 py-4 hover:bg-zinc-950/2.5 focus-visible:bg-zinc-950/2.5 focus-visible:outline-none sm:rounded-lg sm:px-3"
    >
      <div className="relative">
        <Avatar handle={latest.by.handle} />
        {item.unread && (
          <span className="absolute -top-0.5 -right-0.5 size-2.5 rounded-full bg-sky-500 ring-2 ring-white" aria-label="Unread" />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <p className="min-w-0 truncate font-mono text-sm/6 text-zinc-500 sm:text-xs/5">#{item.channel}</p>
          <p className="ml-auto shrink-0 text-sm/6 text-zinc-400 tabular-nums sm:text-xs/5">{ago(item.updatedAt)}</p>
        </div>
        <p className={`truncate text-base/7 sm:text-sm/6 ${item.unread ? "font-medium text-zinc-950" : "text-zinc-700"}`}>
          {item.first.deleted ? "Deleted message" : plain(item.first.text)}
        </p>
        {item.last && (
          <p className="truncate text-base/7 text-zinc-500 sm:text-sm/6">
            <Who handle={item.last.by.handle} />: {item.last.deleted ? "deleted" : plain(item.last.text)}
          </p>
        )}
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          {item.reasons.map((r) => (
            <Chip key={r} tone={REASONS[r]?.tone ?? "zinc"}>
              {REASONS[r]?.label ?? r}
            </Chip>
          ))}
          {item.unreadTask && <Chip tone="violet">{item.unreadTask === "assigned" ? "assigned to you" : "now ready"}</Chip>}
          {task && <TaskBadge state={task} />}
          {item.unreadCount > 1 && <Chip tone="sky">{item.unreadCount} new</Chip>}
        </div>
      </div>
      <div className="-mr-1 self-start">
        <Menu label="Inbox item actions" items={actions} />
      </div>
    </li>
  );
}
