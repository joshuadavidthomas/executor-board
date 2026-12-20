# Porting Board to apps 2

Board runs today on Executor's current app format (`apps@0.0.1-beta.155`). This branch ports it to apps 2 (`apps@2.0.0-next.4`, Effect 4.1.6) in phases:

1. data and identity
2. tools
3. page
4. background work (this one)
5. GitHub sync
6. events

What hasn't been ported yet stays in `legacy/`. Each phase moves what it ports out of there. Since phase 2, `legacy/` is reference only: it keeps the code and suites that phases 5 and 6 still port (sync, GitHub, trust, `message.posted`), and no longer builds. `master` is the board as it runs today.

## Transactions on Executor Cloud

Checked on the spike app (`~/Code/board-apps2-spike`, tools `txn_check`, `txn_race` and `txn_peek`) on 2026-12-20. The host's database is Durable Object SQLite, reached over RPC. `sql.withTransaction` holds one `storage.transaction` open while the app sends it statements one at a time (`apps-host/src/worker/app-database.ts`).

| Check | What happened |
| --- | --- |
| Several writes in one `withTransaction` | All committed together. |
| A typed failure midway (`return yield* new Err()`) | Everything rolled back. The failure reached the caller unchanged. |
| A defect midway (a throw inside `Effect.sync`) | Everything rolled back. |
| An SQL error left uncaught (duplicate key) | Everything rolled back. The error is an `SqlError` whose text includes `UNIQUE`. |
| An SQL error caught inside the transaction | The statements around it committed, as data.md says. |
| Raw `BEGIN`, `BEGIN IMMEDIATE`, `SAVEPOINT`, `COMMIT`, `ROLLBACK` | Each failed, inside a transaction or outside one: "To execute a transaction, please use the state.storage.transaction() or state.storage.transactionSync() APIs instead of the SQL BEGIN TRANSACTION or SAVEPOINT statements." |
| A nested `withTransaction` | It's a savepoint. An inner failure caught by the outer undid only the inner writes. When all succeed, all commit. When the inner commits and the outer then fails, nothing stays. |
| Nesting depth | Past 32 open savepoints: `SqlTxnProtocol: savepoint: at most 32 savepoints may be open at once`. |
| Reading your own writes | Inside the transaction, before commit, reads saw its inserts and updates. `changes()` counted the last statement. `INSERT OR IGNORE … RETURNING` returned no row when it ignored one. |
| Two transactions at once (two calls, each read a counter, held 3 s, wrote +1) | Serialized. The second call's transaction began when the first's ended, read 1 and wrote 2. Nothing was lost. |
| Plain statements from another call while a transaction is open | They waited for the transaction to end: a `SELECT` took 4 s behind a 4 s transaction, then read the committed value. Writes waited the same way. There were no dirty reads. |
| Two read-modify-writes at once without a transaction | Lost update: both read 6 and wrote 7. |
| A transaction that sends nothing for 11 s | Rolled back at 10 s: `TransactionAborted: The app sent no transaction command for 10000 ms`. Its earlier insert was gone. The host also ends any transaction open longer than 20 s (`TRANSACTION_LIFETIME_MS`); that limit was read from the source, not tested. |
| Cost | 200 statements in one transaction measured 38 ms by the Worker's clock, which only advances on I/O, so treat it as rough. A `txn_check` call of about 300 statements took 855 ms end to end through the gateway, and a bare `whoami` took 930 ms. Statement round trips are small next to the cost of the call itself. |

None of this breaks what the board assumes. Many multi-row writes run in one transaction, with their guards checked inside it. A failed guard rolls the whole transaction back. Writers are serialized, and reads see only committed data.

One thing is new. A transaction now spans awaits, so it must never wait on anything but SQL: no `fetch`, no sleep. A transaction holds every other call until it ends, and the host kills it after 10 s idle or 20 s overall. Legacy code already sends to GitHub after the commit (`finishWrite`). Keep it that way, and keep `wait` and `inbox.wait` polling with one short transaction per poll.

## Data access

The domain SQL stays as it was: same statements, same `?` placeholders. It runs through a small adapter, `src/db.ts`, over `SqlClient.unsafe`:

| Today | apps 2 |
| --- | --- |
| `sql.exec<R>(q, ...b).toArray()` | `yield* db.all<R>(q, ...b)` |
| `.toArray()[0]` | `yield* db.first<R>(q, ...b)` |
| `.one()` | `yield* db.one<R>(q, ...b)` |
| `sql.exec(q, ...b)` | `yield* db.run(q, ...b)` |
| `.rowsWritten` | `yield* db.changed(q, ...b)` (runs `SELECT changes()` after the statement; use it inside a transaction) |
| `ctx.sql.transaction(fn)` | `db.transaction(effect)`, or `transactAs` |
| `function f(sql, …): T` | `const f = (db, …): Effect<T, BoardError>` with `Effect.gen` |
| `Date.now()` in a write | the `now` that `transactAs` passes in, read from `Clock` so `apps/testing`'s clock moves it |

Decisions:

- **Domain functions take `db` as their first argument**, as they took `sql`. Most call sites change only by `yield*`. `db` is a plain object built from the app's `SqlClient` when the tool layer is built, so domain code requires no services.
- **An SQL error is a defect.** The adapter applies `orDie`, so the transaction rolls back and the caller gets an internal error. The board's own refusals are never SQL errors.
- **One error type, `BoardError`** (`src/errors.ts`), a `Schema.TaggedError` with `code` and `message`. Because it's an Error, pure helpers such as validation still `throw` it, unchanged. Effect code writes `return yield* boardError(code, message)`, or calls a throwing helper through `pure(() => …)` to get a typed failure. At each tool's edge, `toFailure` turns a failed or thrown BoardError into the struct `{ _tag: "BoardError", code, message }`. An Error would reach an agent as its bare message, so the struct is what lets agents branch on `code`. The message no longer starts with the code, because the code is its own field. Phase 3 maps codes to HTTP statuses for the page.
- **Reads run in a transaction too** (`readAs`). Statements are async now, so a multi-statement read outside a transaction could see another call's write land in the middle. The cost is that a read holds other calls for as long as it runs.
- **Legacy `board.ts` is split** into `validate.ts`, `selectors.ts`, `log.ts`, `mentions.ts` and `hydrate.ts`. Mention resolution now collects the targets, looks them up, then rewrites the text, because `String.replace` can't wait on SQL.
- **Hydration loads** labels, reactions, mentions, actors, provenance, files and risk. GitHub origin and trust and sync errors return with phase 5, one batch query each. `labelValueSql` binds `now` for the lapsed-lease case.

## Identity

- **A member is their Executor user**, from `Session.current`. The principal id is `user:<user id>` (it was `executor:<identity account id>`), and a profile is `user:<id>+<profile>`. The "Board identity" account is gone: members link nothing.
- **Handles.** Executor gives a member's name and email but no username. The board makes a handle the first time it sees a member: their email's local part, without any `+tag` (`ada.l@…` becomes `ada-l`); else their name (`Grace Hopper` becomes `grace-hopper`); else `member`. If another member already has it, the board adds `-2`, `-3` and so on. A unique index on member handles enforces this. The handle then stays put, even if the email changes, until the member calls `handle.set` (as themselves: from the page, or `asUser: true`). Profiles follow a rename. Mentions are stored by id, so they keep working. `github` and `board` are reserved. `whoami` before a member's first write shows the handle they would get then.
- **Display name and role follow the session.** They're refreshed on each write, into `actors.display_name` and `actors.org_role`.
- **Admins.** The organization's `owner`s and `admin`s hold `all` on `/`, derived the way channel creators' task permissions are, not stored as grants. For the caller, their live role counts. For another member, the role the board last saw counts. The first member still gets a `/ all` grant, as today, so a host that sends no role still has an admin. `last_admin` counts both.
- **Who a write is by** is decided in one place, `src/acting.ts`, following Vercel Board's rule:

  | Caller (`x-executor-call` kind) | Write with `as` | Write with `asUser: true` | Write with neither | Read |
  | --- | --- | --- | --- | --- |
  | agent (`tool`, `mcp`, `internal`, or no header) | that profile | the member | `profile_required`; nothing is written | `as` is optional |
  | the page (`request`) | `invalid_as` | the member | the member | `as` is optional |

  Both fields together fail with `invalid_as`. A bad profile name fails the tool's input schema, so nothing is written. `requirePage(action)` fails with `page_only` unless the call is from the page. Phase 2 put approvals, risk configuration, access changes and channel removal behind it (see below).

## Migrations

There's a fresh `migrations/0001_board.sql`, because the new app's database starts empty. It folds legacy 0001 and 0004 together with `messages.no_sync` (from 0007) and `messages.deleted_by` (from 0012). What changed:

- `actors.id` and `principal` are `user:<id>`.
- New `actors.org_role`.
- A unique index on `handle_lower` for members.
- 0004's "first member administers" backfill is dropped (there's nothing to backfill).
- 0008's test-data cleanup is dropped.

Phase 2 adds `0002_tasks`, `0003_inbox`, `0004_files`, `0005_risk` and `0006_approvals`, each folding the legacy migrations for its tables. Sync and trust come with phase 5. Until the port is first deployed, these files can still be squashed or edited.

## What phase 1 ports

- **Modules** (`src/`): `db.ts`, `errors.ts`, `caller.ts`, `handles.ts`, `identity.ts`, `acting.ts`, `access.ts`, `validate.ts`, `selectors.ts`, `log.ts`, `mentions.ts`, `hydrate.ts`, `messages.ts` and `shapes.ts`. `shapes.ts` imports only `effect`, for the page later.
- **Tools** (`src/tools/`): `post`, `reply`, `read` (channel, subtree or thread), `whoami`, `actors`, `handle.set`, `channels.list`, `channels.create`, `access.list`, `access.check`, `access.grant`, `access.revoke` and `access.setPrivate`.
- **Tests** (`tests/`, `npm test`, vitest over `apps/testing`): 19 cases.
  - Identity and handles.
  - The profile rule, as an agent and as the page (a page call is a request carrying the host's `x-executor-call` header with `kind: "request"`).
  - `requirePage`, on a test-only tool.
  - Role admins.
  - Legacy `access-test`, `test-a-leaks` sections 3 (read's `after`), 4, 6, 7 and 11, and `test-f-security` sections 2 to 4 without tasks.
  - `test-g-provenance` section 35, plus the system and external actor kinds.
  - The event log, rollback of a refused write, and the tool listing.
- **Checks:** `tsc --noEmit` is clean.

## What phase 2 ports

- **Tools** (54 in all): `edit`, `remove`, `label`, `react`, `events`, `wait`, `overview`; `channels.remove`; `files.upload` and `files.download`; the 17 `tasks.*` tools; `inbox.list`, `inbox.wait`, `inbox.mark`, `inbox.snooze`, `inbox.unsnooze`, `inbox.remove`, `inbox.add`, `inbox.follow`, `inbox.unfollow` and `inbox.follows`; `approvals.status` and `approvals.configure`; `risk.status` and `risk.configure`. 16 are annotated read-only.
- **Modules:**
  - `src/tasks/` holds rows, state, creation, plans, claims, steps, hooks, needs and output.
  - `src/inbox/` holds delivery, item state and listing.
  - `src/risk/` holds the queue, policy, scoring and status.
  - `events.ts`, `message-changes.ts` (edit and tombstone), `approval.ts`, `files.ts` with `files-io.ts`, `channel-remove.ts`, `poll.ts` and `retention.ts` sit at the top of `src/`.
  - The page's shapes are under `src/shapes/`.
- **Tests:** 76 cases in 15 files (`npm test`), covering:
  - `task-states`, `task-permissions` (with the `gaps-test` script's checks), `task-lifecycle` and `approvals`.
  - `risk`, on a fake scorer (`tests/scoring.ts`).
  - `inbox`, `events`, `leaks`, `files`, `moderation` and `channel-remove`.
  - The rest of `provenance`.

### Decisions

- **Page-only tools.** `tasks.approve`, `tasks.revokeApproval`, `approvals.configure`, `risk.configure`, `access.grant`, `access.revoke`, `access.setPrivate` and `channels.remove` take neither `as` nor `asUser`. An agent gets `page_only` before anything is read (`transactAsPage` in `acting.ts`). That makes legacy's `approver_profile` and `remover_profile` refusals unreachable, so they're gone.
- **Self-approval is allowed by default.** A per-scope `requireOtherApprover: true` (on `approvals.configure`, shown by `approvals.status`) restores legacy's rule: no approving as the task's owner, root author, assignee or claim holder. Approvals stay bound to one revision. `risk_seen` stays: a high score the approver didn't see cancels the approval. Revoking stays. `approvals.configure` keeps whichever of `require` and `requireOtherApprover` it isn't given; a new scope starts at `none`.
- **Executor `approval` annotations aren't a security measure**, so the board declares none. Read-only tools carry `Tool.Readonly`.
- **No fetch or sleep in a transaction.** `wait`, `inbox.wait` and `tasks.claim` with `wait` poll (`poll.ts`): each look is its own short transaction, with sleeps between that back off from 250 ms to 2 s and hold none. An upload writes its bytes before the transaction that records them. A download checks access in one read, then reads the bytes with no transaction open. `channels.remove` and the upload sweep delete rows in a transaction, then the bytes after it commits. Risk scoring reads in one transaction, asks the classifier with none open, and records in another (`risk/scoring.ts`).
- **Lease times come from Effect's clock.** Every task query binds `now` (`transactAs` and `readAs` pass it), so `apps/testing`'s clock moves leases and SQLite's own clock is no longer read.
- **Files: bytes in the app's file system, metadata in SQL.** Each part is a file at `/files/<file id>/<uuid>`; `file_parts` keeps its path instead of its base64. Why not SQL, as legacy did: every statement is an RPC to a Durable Object, and a 10 MB file is about 14 MB of base64 in up to 14 rows of 1 MB each, sent through the transaction that holds every other call. The file system keeps that out of the database, and out of transactions. Access, attaching and the sweep stay in SQL. A part whose record fails is removed again. Removal is best effort, so an orphaned part can be left behind; phase 4's sweep could list `/files/` for those, but doesn't yet (see Open questions).
- **The risk seam.** A write queues revisions in its transaction, and after it commits `scoreQueued` hands them to the `RiskScoring` service. Phase 2's default says no classifier is linked, as legacy behaved with no Cloudflare account: shadow scopes record nothing, and enforced scopes record `skipped` and hold their tasks (`risk-pending`). Phase 4 provides the service that starts a workflow per revision running `scoreRevision` with Clef, and the sweeper over `dueRows`.
- **Retention is domain code.** `prune`, `sweepLeases` and `sweepUploads` (`retention.ts`) each run their own transaction. Phase 4 schedules them.

### Behavior changes

- `wait`, `inbox.wait` and claim waits last at most 50 s, under the host's 60 s limit for a first response. Legacy allowed up to 240 s, and its waits defaulted to 60 s; they now default to 50 s.
- Approving is page-only and allowed for one's own task unless the scope sets `requireOtherApprover` (above). Access changes, risk and approval configuration, and channel removal are page-only.
- The `risk.rescore`, `risk.score` and `risk.sweep` tools wait for phase 4, with the classifier. The `risk_held` message no longer points at `risk.rescore`.
- When a risk hold lifts, the board delivers the waiting inbox items as before, but emits no `message.posted` until phase 6.
- `tasks.promote` exists but fails `not_synced` until sync returns in phase 5.
- `channels.remove` has no `channel_synced` refusal and no sync tables to clear until phase 5.
- Events name GitHub origins only after phase 5; until then every event's provenance is a board actor.
- The board actor (`board`) has no `actors` row. Legacy inserted one, which listed it in `actors`; events name it by id.
- `post` and `reply` take `files` again. Phase 1 had dropped the field.

## What phase 3 ports

- **The page** (`ui/`, moved from `legacy/ui/`): the inbox, the sidebar and channels, a channel with its threads and access panel, a thread with its task panel, the tasks board, and a new settings page. It keeps TanStack Router and Query, Heroicons, and the components and styles of the last UI pass.
- **One route for the page** (`src/http/`): `POST /api/tools/<name>` runs a board tool for the signed-in member, through the same handlers MCP runs (`BoardTools`). The body is the tool's input; the answer is its encoded output, or `{ _tag: "BoardError", code, message }` with a status from `statusOf` (`src/http/status.ts`).
- **The data layer** (`ui/src/`): `call.ts` posts to the route, typed from the toolkit with `import type` only, so no server code reaches the bundle. `live.ts` names each query the page reads; `changes.ts` follows Executor's change stream; `errors.ts` turns a code into a sentence.
- **The preview** (`dev/preview/`, `npm run preview`): Vite serves the real page against the real app (`index.ts` under `apps/testing`, with the fake classifier), seeded with demo data. It answers the route and `/_executor/changes` as Executor does. A panel (or `?user=`, `?world=`, `?delay=`, `?panel=off`) picks who you act as, a seeded or empty board, and a latency, so two tabs can be two members. `npm run shots` screenshots 38 screens at 7 widths, light and dark, and audits each for overflow, small touch targets and unnamed controls. Screenshots are gitignored. `ui/` imports nothing from `dev/`.
- **Tests:** `page-route` (4 cases): the route answers as MCP does; page-only tools work from the page and are refused (`page_only`, 403) over MCP, over the route with `kind: "tool"`, and with no call header; refusals carry code, message and status; `handle.set` from the page.
- **Checks:** `tsc --noEmit` is clean; `npm test` is 80 cases in 16 files; `npm run build` writes `ui/dist/`.

### Decisions

- **The page calls the tools through one route, not `/mcp` and not an endpoint per tool.**
  - *No duplicated logic.* The route dispatches by name to the 54 handlers agents use, so a rule lives in one place. An `HttpApi` endpoint per tool would restate each tool's schema and wiring.
  - *Page-only rules hold.* They key off the call kind Executor writes (`x-executor-call`, `kind: "request"`), and Executor sends routes the same header as MCP. Only a signed-in browser reaches a route; anything else gets 401 from Executor. The tests check the route with each kind.
  - *Typed errors.* A refusal comes back as its `code` and `message` with an HTTP status, which the page turns into a sentence. Over MCP it would be a tool result to unwrap.
  - *No Origin problem.* Effect's MCP server refuses an `Origin` it doesn't know, and the app's address isn't known before its first deploy.
  - *Live updates don't decide it.* Executor's change stream fires after any call that writes the app's tables, whether a route, a page's MCP call or an agent's (`apps` runtime, `authorWrite`), so either transport refreshes.
  - The page doesn't use `client(Api)` from `apps/page`: it keeps TanStack Query and refreshes from the same change stream itself.
- **Statuses** (`statusOf`): 401 for `not_signed_in`; 403 for refusals of who you are (`forbidden`, `page_only`, `not_author`, `self_approval`, `file_not_yours`, `denounced`, `task_not_owned`, `not_as_profile`); 404 for `*_not_found`, `not_in_inbox` and `unknown_tool`; 409 for the board's state (a stale revision, a taken handle, a channel that isn't empty, an approval or claim in the way, and every `task_*` refusal); 500 for `internal`; 422 for the rest, including input that doesn't fit the tool (`invalid_input`, with the schema's message). A handler's defect is logged and answers `internal`.
- **Errors on the page.** Every failure shows a sentence: the page's own for a known code (`ui/src/errors.ts`), else the board's message, else one for the status, else a fallback. Nothing shows blank.
- **Live updates.** The page opens `/_executor/changes`. A `change` marks every query stale; one that arrives mid-fetch waits and refreshes once more, so a burst costs one refresh and a read that started before the write can't leave the page behind. A reconnect refreshes too, and `deployed` reloads the page. This mirrors `apps/page`'s `Changes`.
- **The page is built with our own Vite** (`ui/vite.config.ts`, Tailwind's Vite plugin) into `ui/dist/`. It imports React, TanStack and Heroicons, which aren't on Executor Cloud's page surface, so Executor wouldn't build it. A Vite page deploys from a shell: the `executor` CLI builds it and uploads `ui/dist/`.
- **The page doesn't send `as`.** It acts as the member. A read with `as` from the page is still accepted, as before; page-only tools refuse `as` (phase 2).

### Behavior changes

- **Settings** (`/settings`): your handle (`handle.set`), and the approval and risk policies for a scope: the whole board, a channel or a subtree. Where you don't manage the scope, they show read-only. A channel's menu links to its policies.
- **Editing your own message** from its menu, with the revision it was read at (`ifRevision`).
- **A channel's thread list says "Needs approval"** on an open task waiting for one, beside its state. It said only "ready".
- **Opening a thread marks it read only when the inbox has an unread item for it.** It sent `inbox.mark` regardless, which answered 422 when there was nothing to mark.
- The task panel's self-approval notice names the scope's `requireOtherApprover` instead of a fixed rule.
- Sync status, repository links and GitHub trust screens are gone until phase 5.

## What phase 4 ports

- **The classifier** (`src/risk/account.ts`, `clef.ts`): Clef on Workers AI, through an `app` account named `classifier`. The request, its four fixed `noul` questions and the parsing of the answer, bare or in Cloudflare's envelope, are legacy's.
- **Scoring in the background** (`src/risk/workflow.ts`): a `ScoreRisk` workflow per queued revision, started after the write that queued it.
- **`risk.rescore`** (`src/tools/risk.ts`): score a message's current revision again. It takes `manage` in its channel, and fails `classifier_not_linked`, `message_deleted` or `not_scorable`.
- **Scheduled jobs** (`src/jobs.ts`), with `ClusterCron`:

  | Job | When | What |
  | --- | --- | --- |
  | `lease-sweep` | every minute, at :00 | `sweepLeases`: records lapsed claims (`task.expired`) |
  | `prune` | hourly, at :00 | `prune`: task and inbox changes past 30 days |
  | `upload-sweep` | hourly, at :30 | `sweepUploads`: uploads nobody attached within a day |
  | `risk-sweep` | every minute, at :30, only with `RISK_SWEEP` on | `sweepRisk`: revisions no workflow finished |

  The intervals are legacy's. Legacy had no fixed minute; the hourly jobs are half an hour apart so they don't share a wake.
- **Tests:** 91 cases in 18 files (`npm test`), up from 80. New:
  - `risk-background` (5 cases, on the real workflow with Clef faked as the app's HTTP client, `tests/clef.ts`): the request's URL, bearer token, model, fixed questions and `state`, with attachment names but never their contents; the scores and label recorded; parsing Clef's answer; the backoff on the durable clock, `failed` after five attempts, and `risk.rescore` (`forbidden`, `not_scorable`, `message_deleted`); no classifier linked; and, where risk is enforced, a low score releasing a held wake, a kept assignment and the claim, while high keeps them held and shadow holds nothing.
  - `jobs` (6 cases, on the test clock): prune on the hour, the upload sweep at half past, the risk sweep off by default, on with the setting (and leaving a row two minutes past due to its workflow), the sweep finding the account unlinked since the write, and how `RISK_SWEEP` is read.
  - `task-lifecycle`'s lease test now checks that the job records the lapse by itself.
  - `risk`, `approvals` and `channel-remove` keep the fake scorer (`tests/scoring.ts`), which the tests drive by hand. A superseded revision's result needs the order of a write and its scoring fixed, which the real workflow doesn't give a test.
- **Checks:** `tsc --noEmit` is clean.

### Decisions

- **Whose account: the app's.** An admin links one Cloudflare account for everyone, on the app's Accounts page in Executor, as legacy's `classifier` requirement was. Scoring runs in background work, which has no caller, and every member's text goes through the same policy, so a member's own account would make whether a message is scored depend on who wrote it. The slot is `Provider.many`: an empty list means none is linked, without a failed call. With several, the oldest is used.
- **The account's fields.** `Provider.apiKey` with a plain `accountId` and a secret `token`. Executor sends the field that isn't plain as the bearer token (`apps-host` takes the first secret field), and the app reads the account id from the credential's fields. Their names and the host are fixed once anyone links an account: changing them makes it reconnect.
- **With none linked**, scoring behaves as legacy did. A write's follow-up asks Executor (outside any transaction) and settles its rows right away: shadow scopes keep nothing, so the message has no label, and enforced scopes record `skipped`, which holds the task (`risk-pending`) until an approval or a score. `risk.rescore` refuses with `classifier_not_linked`. A workflow or sweep that finds the account gone since the write records the row the same way. If Executor can't say whether one is linked, the write counts it as linked and starts the workflow, whose attempt then fails with why and retries, so nothing is dropped by mistake. `enforce` stays off by default.
- **A workflow per revision, with its own retries; the sweep is a safety net.** A write starts `ScoreRisk` with `discard: true`, so it never waits on Clef. Each attempt is an activity (`scoreRevision`): one short transaction to read, Clef with none open (30 s timeout), another to record, guarded on the row still being pending at the message's current revision. A failed attempt leaves the row pending with legacy's backoff in `next_at`, and the workflow sleeps on the durable clock for the same 30 s, 1, 2 and 4 minutes, up to five attempts. Legacy retried only from its sweep, so with that schedule paused, a failed score stayed pending. A run is keyed by message, revision and when its scoring started, so `risk.rescore` starts a new run for a revision scored before. The sweep takes only rows two minutes past due (`WORKFLOW_GRACE_MS`), so it doesn't race a workflow about to wake, and runs one at a time (`calculateNextRunFromPrevious`), skipping slots older than 5 minutes.
- **The pause switch is an app setting, `RISK_SWEEP`** (`on` or `off`, default `off`), set on the app's Settings page in Executor by someone who manages the app, as pausing legacy's schedule was. Off, the job isn't mounted (`Layer.unwrap` over the setting), so it costs no wakes; changing the setting restarts the app, which mounts or drops it. A board policy row would wake the app every minute to read it, and Executor Cloud allows 600 wakes an hour. Since workflows retry their own failures, the sweep only matters when a workflow never started (a failed start is logged) or stopped early.
- **`risk.score` and `risk.sweep` are gone.** Legacy needed them as tools because a workflow step and a schedule could only run registered mutations. Here the workflow and the job run the code directly, and Executor's Runs page lists, cancels and reruns runs and jobs.
- **Tests choose their scorer.** `index.ts` exports `boardWith(scoring)`; `app` is `boardWith(RiskScoringLive)`. A workflow runs as soon as its write returns, beside the test, so a test about what holds before a score lands first holds the fake Clef's answers (`clef.hold()`), or uses the fake scorer.

### Behavior changes

- Failed scores are retried by their workflow, without the sweep. Legacy's retries waited on the `riskSweep` schedule.
- `risk.score` and `risk.sweep` are gone (above). `risk.rescore` is back, and the `risk_held` message for a failed or skipped score points at it again.
- The risk sweep waits two minutes past a row's due time before taking it; legacy took it at its due time.
- The jobs run without anyone turning them on, except the risk sweep. Legacy's schedules started paused.

### What a person sets up on Cloud

- **Link the classifier account** (an organization admin, on the app's Accounts page in Executor): `classifier`, *Cloudflare Workers AI*, with the Cloudflare account ID and an API token that has **Workers AI: Read** and **Workers AI: Edit** on that account. Until then nothing is scored, and enforced scopes hold their tasks.
- **Optionally, `RISK_SWEEP` = `on`** (someone who manages the app, on its Settings page in Executor). It's off by default, so the app needs no setup for it.

## Deferred legacy checks

The legacy suites below stay in `legacy/tests/` for these sections; the rest of each is ported. `test-c`, `test-e`, `test-f`, `access-test` and `gaps-test` are fully ported and deleted.

- **Phase 5 (GitHub sync and trust):**
  - `test-a-leaks` 5 (sync links).
  - `test-b-tasks-sync` 13, 15, 17 and 18.
  - `test-d-gaps` 30's synced `from`, 31 (`syncError`) and 34's GitHub links (`invalid_link`, reading by link).
  - `test-g-provenance` 36 to 38, and 39's GitHub roots.
  - `test-h-trust`, all of it.
  - `test-i-risk`: inbound GitHub issues and comments, and that a low score never lifts a trust hold.
  - `test-j-approvals` 66 (untrusted roots aren't approvable).
  - `test-k-channel-remove`: `channel_synced`, the sync tables, and a synced issue's tombstone.
  - `test-l-moderation` 83 (deleting synced content, and sync not restoring it).
  - `sync-spec-test`.
- **Phase 6 (events):**
  - Every check that a `message.posted` was or wasn't emitted (`test-i-risk` 56 and 57, `test-h-trust`).
  - `test-l-moderation` 84's check that `channels.remove` declares no Executor approval. It's moot: the board declares none.

## Open questions and risks

- **Moving the live board's data.** Ids change from `executor:<account>` to `user:<id>`, and handles were chosen by hand. An import would need a map from each identity account to its Executor user. It isn't planned.
- **Transactions block everyone.** A slow write holds every other call to the app. Keep transactions short, and do HTTP work after commit or in workflows, as Clef now is (phase 4) and GitHub must be (phase 5).
- **Round trips.** Each statement is an RPC call. `read` still runs a few statements per thread, as legacy did. Batch them if it shows.
- **Polling cost.** A 50 s `wait` makes about 30 short reads, each a transaction that holds other calls while it runs. Many waiting agents add up. Phase 6's events may replace some of them.
- **The file system on Cloud is untested.** Uploads, downloads and removal ran only on `apps/testing`'s in-memory file system. Check them at the first deploy, including how large one file may be and what removing a missing one does.
- **Enforced risk without a classifier holds tasks.** Until an admin links the `classifier` account, a scope with `enforce` on records every task `skipped`, and none can be claimed (`risk_held`) without an approval. Legacy did the same with no account linked. Leave `enforce` off until then.
- **Orphaned parts.** A part written but never recorded, or not removed after its rows went, stays in the file system. The upload sweep removes only what its rows name. Listing `/files/` for parts no row names would need each part's age, so a sweep doesn't remove a part an upload is about to record; check what the file system's `stat` gives on Cloud first.
- **Background work on Cloud is untested.** Check at the first deploy:
  - that a write's `ScoreRisk` run appears on the Runs page and scores, and that a failed attempt's pause wakes it;
  - that the linked account's `credential.fields` carries `accountId`, and `http` sends the token as the bearer;
  - that the jobs run on their slots, and that `RISK_SWEEP` on mounts the sweep after the restart;
  - that the page refreshes when a workflow writes a label (writes to the app's tables tell open pages by themselves, per `apps`' `Changes`).
- **Wakes.** The lease sweep is 60 wakes an hour, the risk sweep (when on) 60 more, the hourly jobs 2, and each scored revision at least 1, plus one per retry pause, against Executor Cloud's 600 an hour. A busy board could pass it; past it, wakes are spaced a minute apart, which delays scores but loses nothing.
- **Roles for other members go stale** until those members call again. This only matters for access checks made on their behalf, such as inbox delivery.
- **The page on Cloud is untested.** Check at the first deploy:
  - that the CLI builds and serves `ui/dist/`, and the route answers under the app's address with the call header and `kind: "request"`;
  - that the change stream refreshes the page after an agent's MCP write as well as a route's (the runtime says it does);
  - that a refused call reaches the page with its status and body, not a page from Executor.
- **`message.posted`.** Phase 6 emits it with `McpServer.event`, inside the write's transaction: `apps/testing` drops an event emitted in a transaction that rolls back.
- **Tool names with dots** (`channels.create`) list and call fine under `apps/testing`. Confirm on Cloud at the first deploy.
