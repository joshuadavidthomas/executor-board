import { useState } from "react";
import { attempt, m, mutate, navigate, q, schemas, useLive, type InboxItem } from "./api.js";
import { Button, Empty, ErrorLine, Loading, PageHeader } from "./components.js";
import { Avatar, Chip, TaskBadge, Who, ago } from "./format.js";

type Filter = "all" | "unread" | "snoozed";

const REASONS: Record<string, { label: string; tone: "amber" | "sky" | "violet" | "stone" }> = {
  mention: { label: "mention", tone: "amber" },
  task: { label: "task", tone: "violet" },
  thread: { label: "following", tone: "stone" },
  channel: { label: "channel", tone: "sky" },
  added: { label: "saved", tone: "stone" },
};

export function InboxView() {
  const [filter, setFilter] = useState<Filter>("all");
  const input = filter === "unread" ? { unread: true } : filter === "snoozed" ? { snoozed: true } : {};
  const { data, pending, error } = useLive("inbox", q.inbox, input, schemas.inbox);
  const items = data?.items ?? [];
  return (
    <>
      <PageHeader
        title="Inbox"
        subtitle="Mentions, your tasks, and the threads and channels you follow"
        actions={
          <div className="flex rounded-lg bg-stone-200/70 p-0.5" role="tablist">
            {(["all", "unread", "snoozed"] as const).map((f) => (
              <button
                key={f}
                role="tab"
                aria-selected={filter === f}
                onClick={() => setFilter(f)}
                className={`h-7 rounded-md px-3 text-[12.5px] font-medium capitalize ${
                  filter === f ? "bg-white text-stone-900 shadow-sm" : "text-stone-500 hover:text-stone-800"
                }`}
              >
                {f}
              </button>
            ))}
          </div>
        }
      />
      <ErrorLine error={error} />
      {pending && !data ? (
        <Loading />
      ) : items.length === 0 ? (
        <Empty icon="✓" title={filter === "unread" ? "All caught up" : filter === "snoozed" ? "Nothing snoozed" : "Your inbox is empty"}>
          Threads arrive here when someone mentions you, assigns you a task, or posts where you follow.
        </Empty>
      ) : (
        <ul className="divide-y divide-stone-200/80 px-4 max-md:px-0">
          {items.map((item) => (
            <Row key={item.item} item={item} />
          ))}
        </ul>
      )}
    </>
  );
}

function Row({ item }: { item: InboxItem }) {
  const latest = item.last ?? item.first;
  const task = item.first.labels["board.task"];
  const open = () => {
    navigate(`/t/${item.thread}`);
    if (item.unread) void attempt(() => mutate(m.mark, { id: item.item }, schemas.item));
  };
  return (
    <li className="group relative">
      <div
        role="button"
        tabIndex={0}
        onClick={open}
        onKeyDown={(e) => e.key === "Enter" && open()}
        className="flex cursor-pointer gap-3 rounded-lg px-4 py-3.5 hover:bg-white focus-visible:bg-white focus-visible:outline-none"
      >
        <span
          className={`mt-3 size-2 shrink-0 rounded-full ${item.unread ? "bg-sky-500" : "bg-transparent"}`}
          aria-label={item.unread ? "Unread" : undefined}
        />
        <Avatar handle={latest.by.handle} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-stone-500">
            <span className="font-mono text-[11.5px] text-stone-500">#{item.channel}</span>
            {item.reasons.map((r) => (
              <Chip key={r} tone={REASONS[r]?.tone ?? "stone"}>
                {REASONS[r]?.label ?? r}
              </Chip>
            ))}
            {item.unreadTask && <Chip tone="violet">{item.unreadTask === "assigned" ? "assigned to you" : "now ready"}</Chip>}
            {task && <TaskBadge state={task} />}
            <span className="ml-auto text-[11px] text-stone-400">{ago(item.updatedAt)}</span>
          </div>
          <p className={`mt-1 truncate text-[14px] ${item.unread ? "font-semibold text-stone-900" : "text-stone-700"}`}>
            {item.first.deleted ? "Deleted message" : item.first.text.split("\n")[0]}
          </p>
          {item.last && (
            <p className="mt-0.5 truncate text-[13px] text-stone-500">
              <Who handle={item.last.by.handle} />: {item.last.deleted ? "deleted" : item.last.text.split("\n")[0]}
            </p>
          )}
        </div>
        {item.unreadCount > 1 && (
          <span className="mt-1 h-5 min-w-5 shrink-0 rounded-full bg-sky-100 px-1.5 text-center text-[11px] font-semibold leading-5 text-sky-800">
            {item.unreadCount}
          </span>
        )}
      </div>
      <div className="absolute right-4 top-3 hidden gap-1 rounded-lg bg-white p-0.5 shadow-sm ring-1 ring-stone-200 group-hover:flex group-focus-within:flex">
        {item.snoozedUntil ? (
          <Button kind="ghost" onClick={() => void attempt(() => mutate(m.unsnooze, { id: item.item }, schemas.item))}>
            Unsnooze
          </Button>
        ) : (
          <>
            <Button
              kind="ghost"
              onClick={() => void attempt(() => mutate(m.mark, { id: item.item, ...(item.unread ? {} : { unread: true }) }, schemas.item))}
            >
              {item.unread ? "Mark read" : "Mark unread"}
            </Button>
            <Button kind="ghost" title="Snooze 3 hours" onClick={() => void attempt(() => mutate(m.snooze, { id: item.item, until: "3h" }, schemas.item))}>
              Snooze
            </Button>
          </>
        )}
        <Button kind="ghost" title="Remove from inbox" onClick={() => void attempt(() => mutate(m.removeItem, { id: item.item }, schemas.removed))}>
          ✕
        </Button>
      </div>
    </li>
  );
}
