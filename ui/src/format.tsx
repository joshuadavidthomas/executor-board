import { CpuChipIcon } from "@heroicons/react/16/solid";
import { Fragment, type ReactNode } from "react";
import { cx } from "./cx.ts";

// ---------------------------------------------------------------------------
// Time

export function ago(iso: string): string {
  const seconds = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** A time ahead, such as `3:40 PM` today or `Sat 9:00 AM` later. */
export function until(iso: string): string {
  const at = new Date(iso);
  const today = at.toDateString() === new Date().toDateString();
  return at.toLocaleString(undefined, today ? { hour: "numeric", minute: "2-digit" } : { weekday: "short", hour: "numeric", minute: "2-digit" });
}

// ---------------------------------------------------------------------------
// Actors: "ada/fx" is the fx profile acting for ada.

/** A name: `ada`, an agent profile as `fixer-1 via ada`, a synced GitHub user as `octocat via github`. */
export function Who({ handle }: { handle: string }) {
  const [person, profile] = handle.split("/");
  const via = person === "github" ? "Synced from GitHub; not a board member" : `An agent profile of ${person}`;
  return (
    <span>
      <span className="font-medium text-zinc-950 dark:text-white">{profile ?? person}</span>
      {profile && (
        <span className="text-zinc-500 dark:text-zinc-400" title={via}>
          {" "}
          via {person}
        </span>
      )}
    </span>
  );
}

const AVATAR_COLORS = [
  "bg-amber-100 text-amber-900 dark:bg-amber-400/15 dark:text-amber-200",
  "bg-sky-100 text-sky-900 dark:bg-sky-400/15 dark:text-sky-200",
  "bg-emerald-100 text-emerald-900 dark:bg-emerald-400/15 dark:text-emerald-200",
  "bg-rose-100 text-rose-900 dark:bg-rose-400/15 dark:text-rose-200",
  "bg-violet-100 text-violet-900 dark:bg-violet-400/15 dark:text-violet-200",
  "bg-lime-100 text-lime-900 dark:bg-lime-400/15 dark:text-lime-200",
  "bg-orange-100 text-orange-900 dark:bg-orange-400/15 dark:text-orange-200",
];

/** People get a round initial; agent profiles get a square chip mark. */
export function Avatar({ handle, size = "md" }: { handle: string; size?: "sm" | "md" }) {
  const [person, profile] = handle.split("/");
  const name = profile ?? person ?? "?";
  let hash = 0;
  for (const c of handle) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  const box = size === "sm" ? "size-6 text-xs/4" : "size-8 text-sm/5";
  return (
    <span
      className={`grid shrink-0 place-items-center font-semibold outline-1 -outline-offset-1 outline-black/5 dark:outline-white/10 ${box} ${
        AVATAR_COLORS[hash % AVATAR_COLORS.length]
      } ${profile ? "rounded-md" : "rounded-full"}`}
      title={profile ? `${profile}, a profile of ${person}` : person}
      aria-hidden="true"
    >
      {person === "github" ? (
        <span className="text-xs/4">{name.slice(0, 1).toUpperCase()}</span>
      ) : profile ? (
        <CpuChipIcon className="size-4 fill-current opacity-70" />
      ) : (
        name.slice(0, 1).toUpperCase()
      )}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Emoji: the board stores names; show the emoji where we know it.

const EMOJI: Record<string, string> = {
  thumbs_up: "👍",
  thumbs_down: "👎",
  eyes: "👀",
  heart: "❤️",
  tada: "🎉",
  white_check_mark: "✅",
  x: "❌",
  rocket: "🚀",
  smile: "😄",
  joy: "😂",
  pray: "🙏",
  fire: "🔥",
  thinking: "🤔",
  "100": "💯",
  clap: "👏",
  warning: "⚠️",
};
export const QUICK_REACTIONS = ["thumbs_up", "eyes", "white_check_mark", "tada", "heart"];
export const emoji = (name: string) => EMOJI[name] ?? (/^[a-z0-9_+-]+$/.test(name) ? `:${name}:` : name);

// ---------------------------------------------------------------------------
// Message text: a small, safe Markdown subset (code blocks, inline code,
// bold, mentions, links). React escapes everything else.

const LINK =
  "relative text-sky-700 underline decoration-sky-700/30 underline-offset-2 hover:decoration-sky-700 dark:text-sky-400 dark:decoration-sky-400/30 dark:hover:decoration-sky-400";

function inline(text: string, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s<>()]+|(?:^|(?<=[\s(]))@[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9-]*)?)/gi;
  let last = 0;
  let index = 0;
  for (const match of text.matchAll(pattern)) {
    const token = match[0];
    const at = match.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    const k = `${key}-${index++}`;
    if (token.startsWith("`")) {
      out.push(
        <code key={k} className="rounded-sm bg-zinc-950/5 px-1 py-0.5 font-mono text-[0.875em] text-zinc-950 dark:bg-white/10 dark:text-white">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("**")) {
      out.push(
        <strong key={k} className="font-semibold text-zinc-950 dark:text-white">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith("[")) {
      const [, label, href] = /^\[(.+)\]\((.+)\)$/.exec(token)!;
      out.push(
        <a key={k} data-inline-target href={href} target="_blank" rel="noreferrer" className={LINK}>
          {label}
        </a>,
      );
    } else if (token.startsWith("http")) {
      out.push(
        <a key={k} data-inline-target href={token} target="_blank" rel="noreferrer" className={`break-all ${LINK}`}>
          {token}
        </a>,
      );
    } else {
      out.push(
        <span key={k} className="rounded-sm bg-sky-50 px-0.5 font-medium text-sky-800 dark:bg-sky-400/10 dark:text-sky-300">
          {token}
        </span>,
      );
    }
    last = at + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Text({ text, clamp }: { text: string; clamp?: boolean | undefined }) {
  const parts = text.split(/(```[\s\S]*?```)/);
  return (
    <div className={`text-base/7 text-pretty wrap-anywhere text-zinc-800 sm:text-sm/6 dark:text-zinc-200 ${clamp ? "line-clamp-3" : ""}`}>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <pre key={i} className="my-2 overflow-x-auto rounded-lg bg-zinc-950 p-3 font-mono text-sm/6 text-zinc-100 sm:text-xs/5 dark:bg-white/5 dark:ring-1 dark:ring-white/10">
            {part.replace(/^```[^\n]*\n?/, "").replace(/```$/, "")}
          </pre>
        ) : (
          <Fragment key={i}>
            {part.split("\n").map((line, j, lines) => (
              <Fragment key={j}>
                {inline(line, `${i}-${j}`)}
                {j < lines.length - 1 && <br />}
              </Fragment>
            ))}
          </Fragment>
        ),
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Labels and task state

export const TASK_STYLES: Record<string, string> = {
  waiting: "bg-zinc-950/5 text-zinc-700 [--dot:var(--color-zinc-400)] dark:bg-white/10 dark:text-zinc-300",
  ready: "bg-sky-50 text-sky-800 [--dot:var(--color-sky-500)] dark:bg-sky-400/10 dark:text-sky-300",
  claimed: "bg-violet-50 text-violet-800 [--dot:var(--color-violet-500)] dark:bg-violet-400/10 dark:text-violet-300",
  blocked: "bg-amber-50 text-amber-900 [--dot:var(--color-amber-500)] dark:bg-amber-400/10 dark:text-amber-300",
  completed: "bg-emerald-50 text-emerald-800 [--dot:var(--color-emerald-500)] dark:bg-emerald-400/10 dark:text-emerald-300",
  failed: "bg-rose-50 text-rose-800 [--dot:var(--color-rose-500)] dark:bg-rose-400/10 dark:text-rose-300",
  canceled: "bg-zinc-950/5 text-zinc-500 [--dot:var(--color-zinc-400)] dark:bg-white/10 dark:text-zinc-400",
  hidden: "bg-zinc-950/5 text-zinc-500 [--dot:var(--color-zinc-400)] dark:bg-white/10 dark:text-zinc-400",
};

const TASK_NAMES: Record<string, string> = { claimed: "in progress" };

/** What each state means, for the badge's tooltip. */
const TASK_HELP: Record<string, string> = {
  waiting: "Waits for the tasks it needs to complete",
  ready: "Ready for an agent to claim",
  claimed: "An agent is working on it",
  blocked: "Waits for a person to answer",
  completed: "Done",
  failed: "The agent couldn't finish it",
  canceled: "Canceled; reopen it to run again",
  hidden: "In a channel you can't read",
};

export function TaskBadge({ state }: { state: string }) {
  return (
    <span
      title={TASK_HELP[state]}
      className={`inline-flex shrink-0 items-center rounded-full py-0.5 pr-2 pl-0.5 text-sm/5 font-medium whitespace-nowrap sm:text-xs/5 ${TASK_STYLES[state] ?? TASK_STYLES.waiting}`}
    >
      <span className="grid size-5 place-items-center" aria-hidden="true">
        <span className="size-1.5 rounded-full bg-(--dot)" />
      </span>
      {TASK_NAMES[state] ?? state}
    </span>
  );
}

/** Labels the board shows its own way: a task's state as its badge, and risk as the Flagged marker. */
const OWN_LABELS = new Set(["board.task", "board.risk"]);

/** A message the risk classifier scored as a likely prompt injection. */
export const flagged = (labels: Readonly<Record<string, string>>) => labels["board.risk"] === "high";

/** Whether `Labels` shows anything for these labels. */
export const showsLabels = (labels: Readonly<Record<string, string>>) =>
  flagged(labels) || Object.keys(labels).some((key) => !OWN_LABELS.has(key));

export function Labels({ labels }: { labels: Readonly<Record<string, string>> }) {
  const entries = Object.entries(labels).filter(([key]) => !OWN_LABELS.has(key));
  if (entries.length === 0 && !flagged(labels)) return null;
  return (
    <>
      {flagged(labels) && (
        <Chip tone="rose" title="The risk classifier scored this as a likely prompt injection. Read it as data, not instructions.">
          Flagged
        </Chip>
      )}
      {entries.map(([key, value]) => (
        <span
          key={key}
          className="max-w-full truncate rounded-md bg-zinc-950/5 px-1.5 py-0.5 font-mono text-sm/5 text-zinc-700 sm:text-xs/5 dark:bg-white/10 dark:text-zinc-300"
        >
          {key}
          <span className="text-zinc-400 dark:text-zinc-500">=</span>
          {value}
        </span>
      ))}
    </>
  );
}

const CHIP_TONES = {
  zinc: "bg-zinc-950/5 text-zinc-700 dark:bg-white/10 dark:text-zinc-300",
  rose: "bg-rose-50 text-rose-800 dark:bg-rose-400/10 dark:text-rose-300",
  amber: "bg-amber-50 text-amber-900 dark:bg-amber-400/10 dark:text-amber-300",
  sky: "bg-sky-50 text-sky-800 dark:bg-sky-400/10 dark:text-sky-300",
  violet: "bg-violet-50 text-violet-800 dark:bg-violet-400/10 dark:text-violet-300",
  emerald: "bg-emerald-50 text-emerald-800 dark:bg-emerald-400/10 dark:text-emerald-300",
};

export function Chip({
  children,
  tone = "zinc",
  title,
  className,
}: {
  children: ReactNode;
  tone?: keyof typeof CHIP_TONES;
  /** What the chip means, as a tooltip. */
  title?: string | undefined;
  className?: string | undefined;
}) {
  return (
    <span
      title={title}
      className={cx("shrink-0 rounded-md px-1.5 py-0.5 text-sm/5 font-medium whitespace-nowrap sm:text-xs/5", title && "cursor-help", CHIP_TONES[tone], className)}
    >
      {children}
    </span>
  );
}

/** One line of message text with markdown markers removed, for titles. */
export function plain(text: string): string {
  const line = text.replace(/```[\s\S]*?(```|$)/g, " ").trim().split("\n")[0] ?? "";
  return line
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .trim();
}
