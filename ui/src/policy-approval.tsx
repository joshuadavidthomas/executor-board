import { live, useLive, write } from "./live.ts";
import { ErrorLine } from "./layout.tsx";
import { Choice, Inherited, PolicyCard, PolicyForm, useDraft } from "./policy-parts.tsx";

const REQUIRE = [
  { id: "none", label: "Only where trust or risk asks", hint: "The default: untrusted content, and high or unscored risk where it's enforced." },
  { id: "agent-created", label: "Tasks agents create", hint: "Also every task an agent profile owns." },
  { id: "all", label: "Every task", hint: "No agent claims anything here until a member approves it." },
];

/** Which tasks need a member's approval in a scope, and whether that member must be someone else. */
export function ApprovalPolicy({ scope, manages }: { scope: string; manages: boolean }) {
  const status = useLive(live.approvals(scope));
  const loaded = status.data && { require: status.data.require, requireOtherApprover: status.data.requireOtherApprover };
  const draft = useDraft(loaded);
  const value = draft.value;
  return (
    <PolicyCard id="approval-policy-title" title="Approvals">
      <ErrorLine error={status.error} className="mt-0" />
      {value && (
        <PolicyForm
          manages={manages}
          changed={draft.changed}
          label="Save approvals"
          save={() => write("approvals.configure", { scope, ...value })}
          onSaved={draft.clear}
        >
          <fieldset className="grid grid-cols-1">
            <legend className="mb-1 text-base/6 text-zinc-500 sm:text-sm/6 dark:text-zinc-400">
              <Inherited scope={scope} from={status.data?.policyScope} />
            </legend>
            {REQUIRE.map((r) => (
              <Choice
                key={r.id}
                type="radio"
                name="require"
                label={r.label}
                hint={r.hint}
                checked={value.require === r.id}
                disabled={!manages}
                onChange={() => draft.set({ require: r.id })}
              />
            ))}
          </fieldset>
          <Choice
            type="checkbox"
            name="requireOtherApprover"
            label="Someone else approves"
            hint="The task's owner, author, assignee and holder can't approve it themselves."
            checked={value.requireOtherApprover}
            disabled={!manages}
            onChange={(checked) => draft.set({ requireOtherApprover: checked })}
          />
        </PolicyForm>
      )}
    </PolicyCard>
  );
}
