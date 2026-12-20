/**
 * The team's GitHub account for sync: an `app` account, linked once by an
 * admin for everyone, since sync runs in webhooks and workflows with no
 * caller, and every repository's content goes through the same policy.
 * Declared `many` so "none linked" is an empty list rather than a failed
 * call: with none, the board works as before and the sync tools say so. With
 * several, the oldest is used for new work.
 *
 * Settle `hosts` and the fields before anyone links an account: changing
 * either later makes every account reconnect.
 */
import { Accounts, Provider } from "apps";
import { Effect, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

const GitHubUser = Schema.Struct({ id: Schema.Number, login: Schema.String, html_url: Schema.optional(Schema.String) });

export const GitHub = Provider.apiKey({
  name: "GitHub",
  label: "Personal access token",
  guide: `The board brings each synced repository's issues, pull requests, comments and reviews into channels as threads, and, where a link opts in, posts replies written on the board back as this account, so a bot or team account works best. It registers each synced repository's webhook itself, and reads the repository's Vouch list (\`VOUCHED.td\`), which decides whose GitHub content agents trust.`,
  fields: {
    token: {
      label: "Token",
      description:
        "Create a fine-grained token under [Personal access tokens](https://github.com/settings/personal-access-tokens/new), with access to the repositories you'll sync and the repository permissions **Issues: Read and write**, **Pull requests: Read and write**, **Webhooks: Read and write** and **Contents: Read-only**. Starts with `github_pat_`.",
    },
  },
  hosts: ["api.github.com"],
  check: (account) =>
    account.http.get("https://api.github.com/user").pipe(
      Effect.flatMap(Provider.checkStatus),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(GitHubUser)),
      Effect.map((user) => ({ externalId: String(user.id), username: user.login, ...(user.html_url ? { profileUrl: user.html_url } : {}) })),
    ),
});

export const accounts = Accounts.declare({ app: { github: Provider.many(GitHub) } });

/** The linked GitHub account sync uses for new work, or undefined when none is. Fails with why when Executor can't say. */
export const githubAccount = accounts.app.github.pipe(
  Effect.map((linked) => linked[0]),
  Effect.mapError((error) => `Executor couldn't hand over the GitHub account: ${error.message}`),
);

/** Who sync calls GitHub through: the account, or why there's none to use. */
export type Via = Accounts.Account | string;

/** The account to call GitHub through now, or why there's none, as `Via`. */
export const currentGitHub: Effect.Effect<Via, never, HttpClient.HttpClient> = githubAccount.pipe(
  Effect.map((account): Via => account ?? NOT_LINKED),
  Effect.catch((reason) => Effect.succeed<Via>(reason)),
);

export const NOT_LINKED = "No GitHub account is linked to the board";

/** One linked account by Executor's id, or undefined when it's no longer linked. */
export const githubAccountById = (id: string) =>
  accounts.app.github.pipe(
    Effect.map((linked) => linked.find((account) => account.id === id)),
    Effect.orElseSucceed(() => undefined),
  );

const API = "https://api.github.com";

/** How long one request to GitHub may take. */
const TIMEOUT = "20 seconds";

/** A request GitHub refused, or that never got an answer (`status` 0), with why in words. */
export class GitHubError extends Schema.TaggedError<GitHubError>()("GitHubError", {
  status: Schema.Number,
  message: Schema.String,
}) {}

/** Why GitHub refused, with its own message when it sent one. */
const refusal = (response: HttpClientResponse.HttpClientResponse) =>
  response.json.pipe(
    Effect.map((body) => (body && typeof body === "object" && typeof (body as { message?: unknown }).message === "string" ? (body as { message: string }).message : "")),
    Effect.orElseSucceed(() => ""),
    Effect.map((detail) => new GitHubError({ status: response.status, message: `GitHub answered ${response.status}${detail ? `: ${detail}` : ""}` })),
  );

/** Call GitHub's REST API through `account` and read its JSON answer (undefined for 204). */
export const githubApi = <A = unknown>(
  account: Via,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Effect.Effect<A, GitHubError> =>
  Effect.gen(function* () {
    if (typeof account === "string") return yield* new GitHubError({ status: 0, message: account });
    let request = HttpClientRequest.make(method)(`${API}${path}`).pipe(
      HttpClientRequest.setHeaders({ accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "board-executor-app" }),
    );
    if (body !== undefined) request = HttpClientRequest.bodyJsonUnsafe(request, body);
    const response = yield* account.http.execute(request);
    if (response.status < 200 || response.status >= 300) return yield* Effect.flip(refusal(response));
    if (response.status === 204) return undefined as A;
    return (yield* response.json) as A;
  }).pipe(
    Effect.timeout(TIMEOUT),
    Effect.catch((error) =>
      error instanceof GitHubError
        ? Effect.fail(error)
        : Effect.fail(new GitHubError({ status: 0, message: "_tag" in error && error._tag === "TimeoutError" ? `GitHub didn't answer within ${TIMEOUT}` : `GitHub couldn't be reached: ${error.message}` })),
    ),
  );
