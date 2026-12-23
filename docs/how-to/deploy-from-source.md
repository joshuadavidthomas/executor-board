# How to develop locally and deploy from source

If you only want to install the published package into an Executor organization, run `executor apps install @joshthomas.executor.community/board`. Follow this guide to work on Board locally or deploy your own build from source.

## Prerequisites

- Node.js 24 or later
- For source deploys: the Executor CLI (`npm i -g executor@beta`)

## 1. Run tests and the local preview

Install dependencies and run the checks:

```sh
npm install
npm run typecheck   # tsc --noEmit
npm test            # vitest against apps/testing
npm run build       # compiles ui/ into ui/dist/
```

To inspect the web UI locally against the real app (with seeded demo data, a fake risk classifier, and simulated Executor change streams):

```sh
npm run preview
```

Use the preview panel — or query parameters `?user=`, `?world=`, `?delay=`, and `?panel=off` — to switch actors, toggle seeded vs empty state, or simulate latency across multiple tabs.

To capture responsive light/dark screenshots across 7 widths and audit layout/accessibility:

```sh
npm run shots
```

## 2. Deploy from source

Board's UI imports React, TanStack Router/Query, and Heroicons, which Executor Cloud's built-in page builder does not provide. Build `ui/dist/` with Vite first, then deploy from a clean copy of the commit **outside** the repository checkout.

Deploying directly from the checkout fails because the `executor` CLI uploads gitignored files (such as preview screenshots and caches), hitting the 16 MiB source limit (`SourceRejected`). Keeping the temp copy outside the checkout also stops `vitest` from picking up tests inside it.

```sh
npm install
npm run typecheck && npm test && npm run build
executor login   # once; choose All apps (pass --host <origin> for self-hosted)

src=$(mktemp -d)
git archive HEAD | tar -x -C "$src" && cp -R ui/dist "$src/ui/dist"

# First deploy (prints the new app id)
executor apps create --name "Board" --files "$src"

# Initial activation and every subsequent deploy
executor apps deploy --app <app-id> --files "$src" --message "$(git rev-parse --short HEAD)"
rm -rf "$src"
```

## 3. Complete post-deploy setup

1. Wait until the deploy status reports `ready` so the app's address is live.
2. Grant access to the app in Executor (a newly created app is visible only to its deployer).
3. Link any optional app accounts you want (`backups`, `classifier`, `github`) on the app's **Accounts** page in Executor, and optionally set `RISK_SWEEP=on` on its **Settings** page.

Pending SQL migrations run in a single transaction on deploy; a failed migration leaves the previous version active.

## Related documentation

- [Configuration reference](../reference/configuration.md) for required account scopes and settings.
- [AGENTS.md](../../AGENTS.md) for runtime invariants (Durable Object transactions, migration rules, and wake budgets).
