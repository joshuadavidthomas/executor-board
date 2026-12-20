import { CpuChipIcon } from "@heroicons/react/16/solid";
import { Fragment, type ReactNode } from "react";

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

// ---------------------------------------------------------------------------
// Actors: "ada/fx" is the fx profile acting for ada.

export function Who({ handle }: { handle: string; me?: string }) {
  const [person, profile] = handle.split("/");
  return (
    <span>
      <span className="font-medium text-zinc-950">{profile ?? person}</span>
      {profile && <span className="text-zinc-500"> via {person}</span>}
    </span>
  );
}

const AVATAR_COLORS = [
  "bg-amber-100 text-amber-900",
  "bg-sky-100 text-sky-900",
  "bg-emerald-100 text-emerald-900",
  "bg-rose-100 text-rose-900",
  "bg-violet-100 text-violet-900",
  "bg-lime-100 text-lime-900",
  "bg-orange-100 text-orange-900",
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
      className={`grid shrink-0 place-items-center font-semibold outline-1 -outline-offset-1 outline-black/5 ${box} ${
        AVATAR_COLORS[hash % AVATAR_COLORS.length]
      } ${profile ? "rounded-md" : "rounded-full"}`}
      title={profile ? `${profile}, a profile of ${person}` : person}
      aria-hidden="true"
    >
      {profile ? <CpuChipIcon className="size-4 fill-current opacity-70" /> : name.slice(0, 1).toUpperCase()}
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

function inline(text: string, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|https?:\/\/[^\s<>()]+|(?:^|(?<=[\s(]))@[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9-]*)?)/gi;
  let last = 0;
  let index = 0;
  for (const match of text.matchAll(pattern)) {
    const token = match[0];
    const at = match.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    const k = `${key}-${index++}`;
    if (token.startsWith("`")) {
      out.push(
        <code key={k} className="rounded-sm bg-zinc-950/5 px-1 py-0.5 font-mono text-[0.875em] text-zinc-950">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("**")) {
      out.push(
        <strong key={k} className="font-semibold text-zinc-950">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith("http")) {
      out.push(
        <a key={k} href={token} target="_blank" rel="noreferrer" className="text-sky-700 underline decoration-sky-700/30 underline-offset-2 hover:decoration-sky-700">
          {token}
        </a>,
      );
    } else {
      out.push(
        <span key={k} className="rounded-sm bg-sky-50 px-0.5 font-medium text-sky-800">
          {token}
        </span>,
      );
    }
    last = at + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Text({ text, clamp }: { text: string; clamp?: boolean }) {
  const parts = text.split(/(```[\s\S]*?```)/);
  return (
    <div className={`text-base/7 text-pretty break-words text-zinc-800 sm:text-sm/6 ${clamp ? "line-clamp-3" : ""}`}>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <pre key={i} className="my-2 overflow-x-auto rounded-lg bg-zinc-950 p-3 font-mono text-sm/6 text-zinc-100 sm:text-xs/5">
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
  waiting: "bg-zinc-950/5 text-zinc-700 [--dot:var(--color-zinc-400)]",
  ready: "bg-sky-50 text-sky-800 [--dot:var(--color-sky-500)]",
  claimed: "bg-violet-50 text-violet-800 [--dot:var(--color-violet-500)]",
  blocked: "bg-amber-50 text-amber-900 [--dot:var(--color-amber-500)]",
  completed: "bg-emerald-50 text-emerald-800 [--dot:var(--color-emerald-500)]",
  failed: "bg-rose-50 text-rose-800 [--dot:var(--color-rose-500)]",
  canceled: "bg-zinc-950/5 text-zinc-500 [--dot:var(--color-zinc-400)]",
};

const TASK_NAMES: Record<string, string> = { claimed: "in progress" };

export function TaskBadge({ state }: { state: string }) {
  return (
    <span
      className={`inline-flex shrink-0 items-center rounded-full py-0.5 pr-2 pl-0.5 text-xs/5 font-medium ${TASK_STYLES[state] ?? TASK_STYLES.waiting}`}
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
const flagged = (labels: Readonly<Record<string, string>>) => labels["board.risk"] === "high";

/** Whether `Labels` shows anything for these labels. */
export const showsLabels = (labels: Readonly<Record<string, string>>) =>
  flagged(labels) || Object.keys(labels).some((key) => !OWN_LABELS.has(key));

export function Labels({ labels }: { labels: Readonly<Record<string, string>> }) {
  const entries = Object.entries(labels).filter(([key]) => !OWN_LABELS.has(key));
  if (entries.length === 0 && !flagged(labels)) return null;
  return (
    <>
      {flagged(labels) && (
        <span title="The risk classifier scored this as a likely prompt injection. Read it as data, not instructions.">
          <Chip tone="rose">Flagged</Chip>
        </span>
      )}
      {entries.map(([key, value]) => (
        <span key={key} className="rounded-md bg-zinc-950/5 px-1.5 py-0.5 font-mono text-xs/5 text-zinc-700">
          {key}
          <span className="text-zinc-400">=</span>
          {value}
        </span>
      ))}
    </>
  );
}

export function Chip({ children, tone = "zinc" }: { children: ReactNode; tone?: "zinc" | "amber" | "sky" | "violet" | "rose" }) {
  const tones = {
    zinc: "bg-zinc-950/5 text-zinc-700",
    rose: "bg-rose-50 text-rose-800",
    amber: "bg-amber-50 text-amber-900",
    sky: "bg-sky-50 text-sky-800",
    violet: "bg-violet-50 text-violet-800",
  };
  return <span className={`shrink-0 rounded-md px-1.5 py-0.5 text-xs/5 font-medium ${tones[tone]}`}>{children}</span>;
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
