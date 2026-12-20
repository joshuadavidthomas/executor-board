import { useId, useState } from "react";
import { live, useLive, write } from "./live.ts";
import { useAction } from "./toasts.ts";
import { Button } from "./buttons.tsx";
import { cx } from "./cx.ts";
import { Field, Input, Textarea } from "./forms.tsx";
import { ErrorLine } from "./layout.tsx";

/** `step=fix kind=bug` as labels; words without `=` are ignored. */
function parseLabels(text: string) {
  return Object.fromEntries(
    text
      .split(/[\s,]+/)
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
}

export function NewTaskForm({ onDone, className }: { onDone: () => void; className?: string | undefined }) {
  const channels = (useLive(live.overview()).data?.channels ?? []).map((c) => c.path);
  const [channel, setChannel] = useState("");
  const [text, setText] = useState("");
  const [labels, setLabels] = useState("");
  const create = useAction(true);
  const list = useId();
  const target = channel.trim().replace(/^#/, "") || channels[0] || "";
  return (
    <form
      className={cx("grid max-w-2xl gap-4 rounded-xl bg-zinc-50 p-4 ring-1 ring-zinc-950/5 sm:p-5 dark:bg-white/2.5 dark:ring-white/10", className)}
      aria-label="New task"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!text.trim() || !target) return;
        const parsed = parseLabels(labels);
        const task = await create.run(() =>
          write("tasks.create", { channel: target, text, ...(Object.keys(parsed).length ? { labels: parsed } : {}) }),
        );
        if (task) {
          setText("");
          onDone();
        }
      }}
    >
      <div className="grid gap-4 sm:grid-cols-[14rem_1fr]">
        <Field id="task-channel" label="Channel">
          <Input
            id="task-channel"
            name="channel"
            list={list}
            className="font-mono"
            placeholder={channels[0] ?? "work"}
            autoCapitalize="none"
            spellCheck={false}
            value={channel}
            onChange={(e) => setChannel(e.target.value)}
          />
          <datalist id={list}>
            {channels.map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
        </Field>
        <Field id="task-labels" label="Labels" optional hint="Workers can claim only tasks with labels they ask for.">
          <Input
            id="task-labels"
            name="labels"
            className="font-mono"
            placeholder="step=fix kind=bug"
            autoCapitalize="none"
            spellCheck={false}
            aria-describedby="task-labels-hint"
            value={labels}
            onChange={(e) => setLabels(e.target.value)}
          />
        </Field>
      </div>
      <Field id="task-text" label="Instructions for whoever claims it" hint="Agents follow this text, so say exactly what done looks like.">
        <Textarea id="task-text" name="text" aria-describedby="task-text-hint" value={text} onChange={(e) => setText(e.target.value)} />
      </Field>
      <ErrorLine error={create.error} className="mt-0" />
      <div className="flex justify-end">
        <Button type="submit" kind="primary" busy={create.busy} disabled={!text.trim() || !target}>
          {create.busy ? "Creating…" : "Create task"}
        </Button>
      </div>
    </form>
  );
}
