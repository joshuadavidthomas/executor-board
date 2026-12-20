/**
 * Clef on Workers AI over REST, through the linked account (account.ts):
 * POST https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/run/@cf/cloudflare/clef
 * with `{ model: "clef", state, questions: { id: { type: "noul", instructions } } }`.
 * Each `noul` answer is `{ type: "noul", noul: <probability of yes> }`. The
 * REST API may wrap the model's output in Cloudflare's `{ result, success }`
 * envelope, so both shapes are read. Every failure becomes its text, which
 * the board records and retries (score.ts).
 */
import type { Accounts } from "apps";
import { Effect, Redacted } from "effect";
import { HttpClientRequest } from "effect/http";
import { CLEF_MODEL, RISK_QUESTIONS, type Classification, type RiskQuestion } from "./classifier.ts";
import type { Classify } from "./scoring.ts";

/** The model's selector, as Cloudflare's Clef schema names it. */
const CLEF_SELECTOR = "clef";
/** How long one request may take before it counts as a failed attempt. */
const CLEF_TIMEOUT = "30 seconds";

const QUESTIONS = Object.fromEntries(Object.entries(RISK_QUESTIONS).map(([id, instructions]) => [id, { type: "noul", instructions }]));

export const clefUrl = (accountId: string) =>
  `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${CLEF_MODEL}`;

type Body = { result?: unknown; errors?: { message?: string }[]; model?: unknown; answers?: Record<string, { type?: unknown; noul?: unknown }> };

/** Why a reply that isn't 2xx failed, with Cloudflare's own messages when it sent any. */
const refusal = (status: number, body: Body) => {
  const detail = Array.isArray(body.errors) ? body.errors.map((e) => e?.message).filter(Boolean).join("; ") : "";
  return `Workers AI answered ${status}${detail ? `: ${detail}` : ""}`;
};

/** Each question's probability from the model's output, or the first one missing. */
const scoresOf = (output: Body): Record<RiskQuestion, number> | RiskQuestion => {
  const scores = {} as Record<RiskQuestion, number>;
  for (const id of Object.keys(RISK_QUESTIONS) as RiskQuestion[]) {
    const answer = output.answers?.[id];
    const p = answer?.noul;
    if (answer?.type !== "noul" || typeof p !== "number" || !(p >= 0 && p <= 1)) return id;
    scores[id] = p;
  }
  return scores;
};

/** Read Clef's answer, bare or in the envelope, or say why it isn't one. */
export const parseClef = (status: number, body: Body | undefined): Classification | string => {
  if (body === undefined) return `Workers AI answered ${status} without JSON`;
  if (status < 200 || status >= 300) return refusal(status, body);
  const output = (body.result && typeof body.result === "object" ? body.result : body) as Body;
  const scores = scoresOf(output);
  if (typeof scores === "string") return `Workers AI returned no probability for "${scores}"`;
  return { model: typeof output.model === "string" && output.model ? output.model.slice(0, 100) : CLEF_MODEL, scores };
};

const accountIdOf = (account: Accounts.Account) =>
  Effect.flatMap(account.credential, ({ fields }) => {
    const id = fields["accountId"] ? Redacted.value(fields["accountId"]).trim() : "";
    return id ? Effect.succeed(id) : Effect.fail({ message: "The linked Cloudflare account has no account ID; link it again with one." });
  });

/** Ask Clef about one state through `account`; fails with the error's text. */
export const clefClassify =
  (account: Accounts.Account): Classify =>
  (state) =>
    Effect.gen(function* () {
      const request = HttpClientRequest.post(clefUrl(yield* accountIdOf(account))).pipe(
        HttpClientRequest.bodyJsonUnsafe({ model: CLEF_SELECTOR, state, questions: QUESTIONS }),
      );
      const response = yield* account.http.execute(request);
      const body = yield* response.json.pipe(
        Effect.map((json) => (json && typeof json === "object" ? (json as Body) : undefined)),
        Effect.orElseSucceed(() => undefined),
      );
      const parsed = parseClef(response.status, body);
      return typeof parsed === "string" ? yield* Effect.fail({ message: parsed }) : parsed;
    }).pipe(
      Effect.timeout(CLEF_TIMEOUT),
      Effect.mapError((error) => ("_tag" in error && error._tag === "TimeoutError" ? `Workers AI didn't answer within ${CLEF_TIMEOUT}` : error.message)),
    );
