# Board — Agent Guide

Non-obvious constraints for working on this repository. Check `package.json` for scripts and dependencies, and `index.ts` for app wiring.

## Transactions

Executor Cloud runs the database on Durable Object SQLite over RPC. Every `db.transaction`, `transactAs`, and `readAs` serializes all other calls to the app and aborts after 10 s idle or 20 s total.

- Keep transactions strictly SQL-only: run `fetch`, sleeps, and filesystem I/O outside transactions (`scoreQueued`, `sync.send`, `sync.mirror`, and `removeParts` run after commit; `files.upload` writes bytes before recording rows; `files.download` checks access before reading bytes).
- Use `db.transaction` for nesting (backed by savepoints, max depth 32). Raw SQL `BEGIN`, `COMMIT`, `ROLLBACK`, and `SAVEPOINT` fail on Durable Object SQLite.
- Keep blocking tools (`wait`, `inbox.wait`, `tasks.claim` with `wait`) polling through `src/poll.ts` with short per-poll transactions and a 50 s cap (under the host's 60 s first-response limit).
- Emit `message.posted` inside the writing transaction (or the scoring transaction that releases a held message) so rollbacks drop the event cleanly.

## Migrations

- Applied migrations `0001_board.sql` through `0010_grant_precedence.sql` are live; make schema changes in a new numbered file under `migrations/`.
- End every `.sql` migration file with a SQL statement, with no trailing comments after the final semicolon. Executor Cloud executes each file as one SQLite script and rejects trailing comment-only text; `apps/testing` strips comments, so only `tests/migrations.test.ts` catches this locally.

## Time and tests

- Read timestamps from the `now` parameter provided by `transactAs` / `readAs` (from Effect `Clock`), rather than `Date.now()`, so `apps/testing`'s test clock controls leases, schedules, and retention.
- `index.ts` exports `boardWith(scoring)` so tests can inject the manual scorer (`tests/scoring.ts`) when testing revision races, or hold fake HTTP responses (`tests/clef.ts`, `tests/github.ts`) when exercising real workflows.

## Page and MCP boundary

- The browser page (`ui/`) dispatches to the same `BoardTools` handlers via `POST /api/tools/<name>` (`src/http/tools-route.ts`). Keep `ui/` importing only `import type` from `src/shapes/` and importing nothing from `dev/`.
- Page-only actions must run through `transactAsPage` (keyed on Executor's `x-executor-call` header with `kind: "request"`).
- Dedicated page-only tools omit `as` and `asUser` from their input schemas (enforced by `tests/tools.test.ts`) and keep single-line MCP descriptions prefixed with `Page-only (returns \`page_only\` over MCP).` to minimize agent context load.

## Wake budget and deploy packaging

- Executor Cloud limits wakes to 600/hr. Mount optional cron jobs via `Layer.unwrap` returning `Layer.empty` when disabled (`RISK_SWEEP` in `src/jobs.ts`), and start workflows only when a write produced work (`MirrorChange` only for messages copied to GitHub).
- `ui/` imports packages Executor Cloud's built-in page builder does not provide, so `npm run build` compiles `ui/dist/` with Vite. Source deploys must copy `git archive HEAD` plus `ui/dist/` into a temp directory outside the checkout (see `tools/release.sh`): the `executor` CLI uploads gitignored files (tripping its 16 MiB text limit), and vitest scans subdirectories inside the checkout.

## Documentation updates

Keep each audience's docs in its own place and update them in the same change as behavior edits:

- **MCP agent behavior** (cross-cutting invariants, loops, safety rules): update `src/tools/text.ts`; keep per-tool parameter details on the tool schema in `src/tools/` rather than duplicating them in `text.ts`.
- **Tool, route, or event changes**: update `docs/reference/tools.md`.
- **Account, setting, job, or policy changes**: update `docs/reference/configuration.md`.
- **Identity, trust, risk, or approval model changes**: update `docs/explanation/security-and-trust.md`.
- **Setup or workflow changes**: update the matching guide in `docs/how-to/` (`github-sync.md`, `subscribe-to-events.md`, `deploy-from-source.md`).
