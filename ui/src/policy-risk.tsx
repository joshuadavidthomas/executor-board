import { live, useLive, write } from "./live.ts";
import { Field, Input } from "./forms.tsx";
import { ErrorLine, Notice } from "./layout.tsx";
import { Choice, Inherited, PolicyCard, PolicyForm, useDraft } from "./policy-parts.tsx";

/** How the prompt-injection classifier's scores count in a scope, and its queue there. */
export function RiskPolicy({ scope, manages }: { scope: string; manages: boolean }) {
  const status = useLive(live.risk(scope));
  const data = status.data;
  const loaded = data && { threshold: data.threshold, enforce: data.enforce, scorePrivate: data.scorePrivate };
  const draft = useDraft(loaded);
  const value = draft.value;
  return (
    <PolicyCard id="risk-policy-title" title="Risk">
      <ErrorLine error={status.error} className="mt-0" />
      {data && !data.classifierLinked && (
        <Notice tone="warning">
          No classifier is linked yet, so nothing is scored. Where risk is enforced, every new task waits on a score it can't get; leave it off for now.
        </Notice>
      )}
      {data && value && (
        <PolicyForm
          manages={manages}
          changed={draft.changed}
          label="Save risk"
          save={() => write("risk.configure", { scope, ...value })}
          onSaved={draft.clear}
        >
          <p className="text-base/6 text-zinc-500 sm:text-sm/6 dark:text-zinc-400">
            <Inherited scope={scope} from={data.policyScope} />
          </p>
          <Choice
            type="checkbox"
            name="enforce"
            label="Enforce"
            hint="High, pending and failed scores hold tasks and wakes here. Off, scores are only recorded and labeled."
            checked={value.enforce}
            disabled={!manages}
            onChange={(checked) => draft.set({ enforce: checked })}
          />
          <Choice
            type="checkbox"
            name="scorePrivate"
            label="Score private channels"
            hint="Sends their text to the classifier too."
            checked={value.scorePrivate}
            disabled={!manages}
            onChange={(checked) => draft.set({ scorePrivate: checked })}
          />
          <Field id="risk-threshold" label="Threshold" hint="The probability at which a score counts as high, above 0 and at most 1.">
            <Input
              id="risk-threshold"
              name="threshold"
              type="number"
              inputMode="decimal"
              min={0.01}
              max={1}
              step={0.05}
              className="max-w-32 tabular-nums"
              aria-describedby="risk-threshold-hint"
              disabled={!manages}
              value={value.threshold}
              onChange={(e) => draft.set({ threshold: Number(e.target.value) })}
            />
          </Field>
          <Queue queue={data.queue} />
        </PolicyForm>
      )}
    </PolicyCard>
  );
}

const QUEUE: { key: "pending" | "low" | "high" | "failed" | "skipped" | "held"; label: string }[] = [
  { key: "pending", label: "Pending" },
  { key: "low", label: "Low" },
  { key: "high", label: "High" },
  { key: "failed", label: "Failed" },
  { key: "skipped", label: "Skipped" },
  { key: "held", label: "Held" },
];

/** The classifier's queue in channels you can read. */
function Queue({ queue }: { queue: Readonly<Record<(typeof QUEUE)[number]["key"], number>> }) {
  return (
    <dl className="grid grid-cols-3 gap-2 sm:grid-cols-6" aria-label="Scores in channels you can read">
      {QUEUE.map((q) => (
        <div key={q.key} className="rounded-lg bg-white px-3 py-2 ring-1 ring-zinc-950/5 dark:bg-white/5 dark:ring-white/10">
          <dt className="text-sm/5 text-zinc-500 sm:text-xs/5 dark:text-zinc-400">{q.label}</dt>
          <dd className="text-base/6 font-medium text-zinc-950 tabular-nums dark:text-white">{queue[q.key]}</dd>
        </div>
      ))}
    </dl>
  );
}
