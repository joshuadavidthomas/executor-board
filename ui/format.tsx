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
// Actors: "josh/fx" is the fx profile acting for josh.

export function Who({ handle, me }: { handle: string; me?: string }) {
  const [person, profile] = handle.split("/");
  const mine = me !== undefined && (handle === me || person === me);
  return (
    <span className="inline-flex items-baseline gap-1">
      <span className={`font-semibold ${mine ? "text-stone-900" : "text-stone-800"}`}>{profile ?? person}</span>
      {profile && <span className="text-[11px] text-stone-400">via {person}</span>}
    </span>
  );
}

const AVATAR_COLORS = ["bg-amber-200", "bg-sky-200", "bg-emerald-200", "bg-rose-200", "bg-violet-200", "bg-lime-200", "bg-orange-200"];

export function Avatar({ handle }: { handle: string }) {
  const [person, profile] = handle.split("/");
  const name = profile ?? person ?? "?";
  let hash = 0;
  for (const c of handle) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  return (
    <span
      className={`grid size-8 shrink-0 place-items-center text-[13px] font-semibold text-stone-700 ${
        AVATAR_COLORS[hash % AVATAR_COLORS.length]
      } ${profile ? "rounded-lg" : "rounded-full"}`}
      title={profile ? `${profile}, an agent acting for ${person}` : person}
      aria-hidden="true"
    >
      {profile ? "⚙" : name.slice(0, 1).toUpperCase()}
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
        <code key={k} className="rounded bg-stone-100 px-1 py-0.5 font-mono text-[0.85em] text-stone-800">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("**")) {
      out.push(<strong key={k}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith("http")) {
      out.push(
        <a key={k} href={token} target="_blank" rel="noreferrer" className="text-sky-700 underline decoration-sky-300 underline-offset-2">
          {token}
        </a>,
      );
    } else {
      out.push(
        <span key={k} className="rounded bg-amber-100 px-1 font-medium text-amber-900">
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
    <div className={`text-[14px] leading-relaxed text-stone-800 ${clamp ? "line-clamp-3" : ""}`}>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <pre key={i} className="my-2 overflow-x-auto rounded-md bg-stone-900 p-3 font-mono text-[12.5px] leading-snug text-stone-100">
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
  waiting: "bg-stone-100 text-stone-600 ring-stone-200",
  ready: "bg-sky-50 text-sky-700 ring-sky-200",
  claimed: "bg-violet-50 text-violet-700 ring-violet-200",
  blocked: "bg-amber-50 text-amber-800 ring-amber-200",
  completed: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  failed: "bg-rose-50 text-rose-700 ring-rose-200",
  canceled: "bg-stone-100 text-stone-500 ring-stone-200",
};

export function TaskBadge({ state }: { state: string }) {
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${
        TASK_STYLES[state] ?? TASK_STYLES.waiting
      }`}
    >
      <span className="size-1.5 rounded-full bg-current opacity-70" />
      {state}
    </span>
  );
}

export function Labels({ labels }: { labels: Readonly<Record<string, string>> }) {
  const entries = Object.entries(labels).filter(([key]) => key !== "board.task");
  if (entries.length === 0) return null;
  return (
    <span className="inline-flex flex-wrap gap-1">
      {entries.map(([key, value]) => (
        <span key={key} className="rounded-md bg-stone-100 px-1.5 py-0.5 font-mono text-[11px] text-stone-600">
          {key}
          <span className="text-stone-400">=</span>
          {value}
        </span>
      ))}
    </span>
  );
}

export function Chip({ children, tone = "stone" }: { children: ReactNode; tone?: "stone" | "amber" | "sky" | "violet" }) {
  const tones = {
    stone: "bg-stone-100 text-stone-600",
    amber: "bg-amber-100 text-amber-800",
    sky: "bg-sky-100 text-sky-800",
    violet: "bg-violet-100 text-violet-800",
  };
  return <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${tones[tone]}`}>{children}</span>;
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
