import { bearer, defineProvider, object, ProviderError, secrets, string, decodeJson, json } from "apps";

/**
 * The team's GitHub account for sync, linked to the app for everyone. A
 * fine-grained token with Issues read and write, and Contents read (for each
 * repository's VOUCHED.td), on the synced repositories. Only the wording here
 * changed when Contents was added: changing `hosts` or the auth `request`
 * would make every account reconnect.
 */
export const github = defineProvider({
  name: "GitHub",
  hosts: ["api.github.com"],
  auth: {
    token: secrets({
      label: "Personal access token",
      guide: `
        The board posts threads and replies started on the board to GitHub as this account,
        so a bot or team account works best. Each synced repository also needs a webhook,
        which the board explains after you link a channel.
      `,
      fields: object({
        token: string({
          title: "Token",
          description:
            "Create a fine-grained token under [Personal access tokens](https://github.com/settings/personal-access-tokens/new) with **Issues: Read and write** and **Contents: Read-only** on the repositories you'll sync. Contents lets the board read each repository's Vouch list (`VOUCHED.td`), which decides whose GitHub content agents trust. Starts with `github_pat_`.",
          minLength: 1,
        }),
      }),
      request: ({ token }) => bearer(token),
    }),
  },
  async health({ account, fetch, signal }) {
    const response = await fetch("https://api.github.com/user", {
      signal,
      headers: { ...account.headers(), accept: "application/vnd.github+json", "user-agent": "board-executor-app" },
    });
    if (response.status === 403) throw new ProviderError({ reason: "rejected", status: 403 });
    const user = await decodeJson(response, object({ id: json(), login: string(), name: json(), html_url: json() }));
    return {
      accountInfo: {
        externalId: String(user.id),
        username: user.login,
        ...(typeof user.name === "string" && user.name ? { displayName: user.name.slice(0, 255) } : {}),
        ...(typeof user.html_url === "string" ? { profileUrl: user.html_url } : {}),
      },
    };
  },
});

export type GitHubAccount = { headers(): Record<string, string> };

/** A response GitHub refused, with its status, so callers can tell a 404 from a failure. */
export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "GitHubError";
  }
}

export async function githubApi<T = unknown>(
  fetch: typeof globalThis.fetch,
  account: GitHubAccount,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      ...account.headers(),
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "board-executor-app",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    let detail = "";
    try {
      detail = ((await response.json()) as { message?: string }).message ?? "";
    } catch {
      // not JSON
    }
    throw new GitHubError(response.status, `GitHub answered ${response.status}${detail ? `: ${detail}` : ""}`);
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
}

/** Verify GitHub's X-Hub-Signature-256 over the raw body. */
export async function verifySignature(secret: string, body: ArrayBuffer, header: string | null): Promise<boolean> {
  if (!header?.startsWith("sha256=")) return false;
  const hex = header.slice(7);
  if (!/^[0-9a-f]{64}$/.test(hex)) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "verify",
  ]);
  const signature = new Uint8Array(hex.match(/../g)!.map((b) => parseInt(b, 16)));
  return crypto.subtle.verify("HMAC", key, signature, body);
}
