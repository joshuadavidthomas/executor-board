# Porting Board to apps 2

Board ran on Executor's first app format (`apps@0.0.1-beta.155`) until commit `0adc149`. Board is now ported to apps 2 (`apps@2.0.0-next.4`, Effect 4.1.6). The port is complete: every tool, the page, the background work, GitHub sync and `message.posted` are ported, every legacy test is ported or replaced, and `legacy/` is gone. It went in six phases:

1. data and identity
2. tools
3. page
4. background work
5. GitHub sync
6. events

This document is the record: what changed from the old app and why ([summary](#what-changed-from-the-old-app), then each phase), what was measured on Executor Cloud, and the [first deploy checklist](#first-deploy-checklist): the Cloud checks every phase deferred. The port was first deployed as a second app, `board-next`. Once its checklist passed, the old app and the spike were removed, and `board-next` was renamed `Board` (slug `board`), taking over the old address.

## What changed from the old app

The details and reasons are under each phase below. In short:

**Platform.**

- Effect 4 and `apps` 2: tools are `effect/ai` `Tool`s on `McpServer.toolkit`, data goes through `SqlClient`, background work is workflows and `ClusterCron` jobs, GitHub is `Webhooks.make` on an app account, and `message.posted` is `McpServer.event`.
- A fresh migration set (`0001_board` to `0007_sync`) for an empty database. Nothing moves the live board's data.
- The page is built with its own Vite into `ui/dist/` and deployed with the `executor` CLI, and calls the tools through one route, `POST /api/tools/<name>`.
- Attachment bytes live in the app's file system instead of SQLite.

**Every behavior change.**

- Identity:
  - Members are their Executor user (`user:<id>`, was `executor:<identity account>`); the "Board identity" account is gone, and handles are made from the member's email (then name) and changed with `handle.set`.
  - Display name and organization role follow the session; the organization's owners and admins hold `all` on `/`.
  - An agent's write must name `as` (a profile) or `asUser: true`, else `profile_required`. The page writes as the member and refuses `as` (`invalid_as`).
- Page only (`page_only` for agents), all acting as the member:
  - approving and revoking approvals;
  - configuring approvals and risk;
  - granting, revoking and making scopes private;
  - removing channels;
  - linking and unlinking GitHub repositories, which sets trust policies.

  So `approver_profile` and `remover_profile` are gone.
- Approvals: self-approval is allowed by default; a scope's `requireOtherApprover: true` restores the old rule (`self_approval`).
- Waits: `wait`, `inbox.wait` and claim waits last at most 50 s, and default to 50 s (were up to 240 s, default 60 s).
- `post` and `reply` take `files`.
- The board actor has no `actors` row, so `actors` doesn't list it.
- Risk:
  - A failed score is retried by its own workflow; the old app retried only from its schedule.
  - `risk.score` and `risk.sweep` are gone.
  - The risk sweep is off unless the `RISK_SWEEP` setting is `on`, and takes a row only two minutes past due.
- The other jobs (`lease-sweep`, `prune`, `upload-sweep`, `github-sweep`) run without anyone turning them on; the old schedules started paused.
- GitHub:
  - The account is the app's `github`, a fine-grained token that now also needs **Pull requests** and **Webhooks: Read and write**.
  - The board registers repository webhooks itself, signed with a generated secret, at the address Executor gives the account; a delivery to the address of an account since unlinked gets 404.
  - `sync.link` registers the hook and rereads the Vouch list in the background on every save.
  - A reply is sent after its write returns, through a workflow.
  - `sync.retry` is gone: the hourly sweep rereads lists and retries hooks, and a failed reply stays failed.
- `message.posted`:
  - A private channel's message emits one event per member who can read it, each naming that member, with id `<message id>:<user id>`; the old app never emitted for private channels.
  - It's emitted inside the write's transaction, and a low score's release emits inside the scoring's transaction.
  - The payload, filters and the trust and risk rules are the old app's.
- The page:
  - a Settings page (handle, approval and risk policies per scope, GitHub sync);
  - editing your own message from its menu;
  - "Needs approval" in a channel's thread list;
  - opening a thread marks it read only when the inbox has it unread;
  - the self-approval notice names `requireOtherApprover`.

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
- **Hydration loads** labels, reactions, mentions, actors, provenance, files and risk. GitHub origin, trust and sync errors (phase 5) are one batch query each (`src/sync/origins.ts`). `labelValueSql` binds `now` for the lapsed-lease case.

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

Phase 2 adds `0002_tasks`, `0003_inbox`, `0004_files`, `0005_risk` and `0006_approvals`, each folding the legacy migrations for its tables. Phase 5 adds `0007_sync`, folding legacy 0006, 0007 and 0010. The live app (deployed as `board-next`, now `board`) has applied all seven, so a change to them from here is a new migration (or a fresh app).

A migration file must end with a statement. Executor Cloud runs each file as one script through the Durable Object's SQLite `exec`, which refuses text after the last statement that holds none, such as a closing comment ("SQL code did not contain a statement"), and fails the deploy. `apps/testing` splits the file and drops comments, so only `tests/migrations.test.ts` catches it before a deploy.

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
- When a risk hold lifts, the board delivers the waiting inbox items as before, but emitted no `message.posted` until phase 6, which emits it from the scoring's transaction.
- `tasks.promote` failed `not_synced` until sync returned in phase 5.
- `channels.remove` had no `channel_synced` refusal until phase 5.
- Events named GitHub origins again from phase 5.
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
- Sync status, repository links and GitHub trust were gone until phase 5, which brings them back in Settings and on messages.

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

## What phase 5 ports

- **GitHub sync** (`src/sync/`), from legacy `github.ts` and `sync.ts`:
  - `github.ts`: the `github` account and the REST calls.
  - `repos.ts`, `copies.ts`, `labels.ts`, `inbound.ts`, `deliveries.ts`: applying a delivery (issues, pull requests, comments, reviews and review comments become threads and replies, with labels, links and origins).
  - `outbound.ts`: the outbox, sending replies, and mirroring edits and deletes.
  - `hooks.ts`: repository webhooks at GitHub.
  - `vouch.ts`: reading `VOUCHED.td`.
  - `workflow.ts`, `webhook.ts`, `sweep.ts`, `origins.ts`, `settings.ts`.
- **Trust** (`src/trust.ts`), from legacy `trust.ts`: each GitHub author's trust under the repository's policy, and `requireTrustedRoot` for `tasks.promote`.
- **Migration** `0007_sync`: `sync_repos` (now with the repository hook's id, the account that registered it and its error), `sync_copies`, `sync_outbox` (with `started_at`), `github_hooks`, `vouch_lists` and `vouch_entries`, folding legacy 0006, 0007 and 0010.
- **Tools** (`src/tools/sync.ts`): `sync.list` and `sync.where` (read-only, for agents too), `sync.link` and `sync.unlink` (the page only).
- **What phases 2 and 3 took out, back:**
  - `channels.remove`'s `channel_synced` refusal, which names the repositories and `sync.unlink`; the purge clears `sync_copies` and `sync_outbox` too.
  - Messages' GitHub origin and trust in their provenance, `syncError`, and `withheld` (a denounced author's text, hidden from agent profiles).
  - Events naming a GitHub origin, and trust when the author caused the event.
  - `read` by a GitHub link (`invalid_link`, `not_synced`), and `tasks.promote` for trusted GitHub roots.
  - On the page: a GitHub sync section in Settings (each link's channels, replies, trust, webhook and Vouch list, with change and unlink, and a form to link one), "Synced with" in the channel header, "via github" with the link to the original, the trust chips and notes, a withheld message's note, and a reply's sync error. The preview seeds a synced pull request with a review, an untrusted issue with a failed reply, and a denounced author's issue.
- **Scheduled job** `github-sweep`, hourly at :15: rereads Vouch lists, registers repository webhooks that are missing or failed, restarts sends stuck for 30 minutes, and sends what's queued.
- **Tests:** 119 cases in 23 files (`npm test`), up from 91. All run against a fake GitHub (`tests/github.ts`) that signs deliveries with the hook's secret and posts them to the account's address. New:
  - `sync-inbound` (4): threads, replies, labels and links from deliveries; review edits holding a task and deletes cancelling it; actor ids in filters; `from`, reading by link, provenance; a deleted thread staying deleted.
  - `sync-outbound` (5): what's queued, the echo, five attempts on the durable clock and then `syncError`, dropped and already-copied replies, edits and deletes mirrored, a copied reply's provenance, and the sweep restarting a stale send.
  - `sync-link` (7): link and unlink only from the page; who sees and changes links; registering a repository's webhook and adopting one GitHub already has; deliveries (a repeated id gets 204, a bad signature 401, an unknown address 404, `ping` ignored, an unlinked repository ignored); no account and the account's unlink; the account's link registering missing hooks; the sweep retrying a failed one.
  - `trust` (9): legacy `test-h-trust` 41 to 51, without the `message.posted` checks.
  - `sync-board` (3): scoring of inbound content and a trust hold a low score can't lift, untrusted roots and approvals, trusted roots as tasks, and removing a synced channel.
- **Checks:** `tsc --noEmit` is clean and `npm run build` succeeds. The preview's report is clean for the new screens (`channel-github`, `thread-github-pr`, `thread-github-untrusted`, `thread-github-denounced`, `dialog-unlink-repo`, `settings-github-change`, `settings-github-empty`) at all seven widths, light and dark.

### Decisions

- **Whose account: the app's.** An admin links one GitHub account for the board, as with the classifier. Deliveries, sends and sweeps have no caller, and a repository's hook and comments should belong to one identity, not to whoever linked the repository. The slot is `Provider.many`; with several, the oldest is used. The account is a fine-grained personal access token (`Provider.apiKey`), checked against `GET /user` when it's linked.
- **With none linked**, the board works as before. `sync.list` says `githubLinked: false` and still lists links, `sync.link` fails `github_not_linked`, and the page shows a notice in the GitHub section. Links made before the account was unlinked stay: their deliveries stop (Executor forgets the address), and a reply in their threads fails after its five attempts with "No GitHub account is linked to the board".
- **The webhook: `Webhooks.make`, per account** (`src/sync/webhook.ts`), not a public route. Executor gives each linked GitHub account an address, `/webhooks/github/<subscription>`, runs `handle` only while that account is linked, and checks the signature first (`hmacSha256` on `x-hub-signature-256`). `x-github-delivery` is the delivery id, so a redelivery gets 204 and isn't applied twice. A delivery is applied in one transaction, then scoring starts for what it queued; `ping` and events the board doesn't sync are taken and ignored.
- **The signing secret is the app's**, `GITHUB_HOOK_SECRET`, a generated setting: Executor makes it, and nobody has to copy it anywhere. Every repository hook the board registers uses it.
- **Linking registers the webhooks.** The account's `register` hook records its address and registers hooks for up to 20 linked repositories that lack one; its `unregister` deletes the hooks it registered and marks those repositories' webhooks with why. `sync.link` saves the link, then starts a `SyncRepo` workflow that registers the repository's hook (on GitHub's 422 for an existing hook at the same address, it adopts and updates that one) and reads the Vouch list; `sync.unlink` deletes the row and starts `DropHook`. The hourly sweep retries any hook that's missing or failed. So `sync.link` returns before GitHub answers, and the page shows the webhook and Vouch list as they land.
- **Replies go out through a workflow per reply.** A reply in a synced thread whose link sends replies writes an outbox row in its transaction; after the write, `SendReply` claims fresh rows and posts each with no transaction open, recording the result in another. Failures retry after 30 s, 1, 2 and 4 minutes, as legacy did; after the fifth the row is `failed`, the message shows `syncError`, and a `message.sync_failed` event is recorded. A run is keyed by message and when its send started (not by time alone: the test clock is frozen).
- **Edits and deletes are mirrored best effort** by `MirrorChange`, keyed by message, change and revision, and started only when the message has a GitHub copy, so most writes cost no wake. A failure is logged, not retried.
- **Vouch lists** are reread when a link is saved, when a push touches the list, and by the hourly sweep (each list at most every 55 minutes, so every sweep rereads it). Legacy's `sync.retry` is gone.
- **Page-only:** `sync.link` (which also sets the trust policy) and `sync.unlink`, as `transactAsPage` tools, since a link decides what reaches agents and what's posted publicly. `sync.list` and `sync.where` stay readable by agents.

### Behavior changes

- `sync.link`, `sync.unlink` and trust policies change only from the page.
- `sync.link` registers the repository's webhook itself, in the background; legacy left that to a person. It reads the Vouch list in the background too, on every save rather than only for a new link or policy, so its result shows the list as it was, and `sync.list` shows the new read once it lands.
- `sync.retry` is gone. A failed reply stays failed; the sweep rereads lists and retries hooks.
- A reply is sent after its write returns, not within it.
- A delivery to the address of an account since unlinked gets 404, because Executor forgets the address.

### What a person sets up on Cloud

- **Link the GitHub account** (an organization admin, on the app's Accounts page in Executor): `github`, with a fine-grained personal access token for the repositories to sync, with **Issues: Read and write**, **Pull requests: Read and write**, **Webhooks: Read and write** and **Contents: Read** (for `VOUCHED.td`). Comments the board sends appear as that token's user. Until then, nothing syncs.
- **Nothing else.** `GITHUB_HOOK_SECRET` is generated, and the repository webhooks are registered by the board. Then a member with `sync` in the channel links each repository from Settings.

## What phase 6 ports

- **`message.posted`** (`src/posted.ts`), declared with `McpServer.event` and registered beside the toolkit (`McpServer.events`), so the server lists it in `events/list` and Executor learns it at deploy. Its payload (`messageId`, `thread`, `channel`, `root`, `actor`, `handle`, `cursor`) and filters (`channel`, `thread`, `root`) are legacy's.
- **Emitting.** `announcePosted` runs at the end of `insertMessage`'s wake step, in the write's transaction, for posts, replies, tasks' roots (`tasks.create`, `tasks.createMany`, `tasks.promote`) and synced GitHub content. A low score's `release` (`risk/score.ts`) calls it in the scoring's transaction, after delivering the held inbox items, as legacy's scoring mutation did. That covers a score recorded after enforcement was turned off, which releases whatever it scores. `Db` now carries its `SqlClient`, which `emit` reads from the context.
- **The server's instructions** describe subscribing, and say untrusted and held content doesn't emit.
- **`tools/events/watch.py`**, moved from `legacy/tools/events/` (below).
- **`legacy/` is deleted.** Comments that named its paths name `master`'s.
- **Tests:** 125 cases in 24 files (`npm test`), up from 119. New:
  - `posted` (4): a post and a reply each emit once, by message id, for everyone, with the payload and the clock's time; an idempotent retry, an edit, a reaction, a label and a delete emit nothing. A task's new root emits; making a task of an existing thread doesn't again. A plan whose second task fails takes the first's event with it. A private channel emits once per reader (the first member, a grantee, an organization admin by stored role, a private subtree), and a public one stays one event. `events/list` lists the event with its filters and payload.
  - `risk`, 2 more: turning enforcement off releases a held message at its next score, high or not; a held message in a private channel is released to each reader.
  - The `message.posted` checks from legacy `test-h-trust` (43 to 47: a collaborator's, a bot's and a vouched author's issue emit, an unknown author's, an outsider's comment and a denounced author's don't, a trusted comment does, a promoted task does, and under `open` a stranger's issue does) and `test-i-risk` (56: shadow mode emits at once; 57: enforced, nothing while pending, low releases once, high, failed and a held reply never; a post that isn't scored emits at once), in `trust`, `risk`, `risk-background` (on the real workflow) and `sync-board` (a quarantined issue that scores low still doesn't emit).
- **Checks:** `tsc --noEmit` is clean, `npm test` passes and `npm run build` writes `ui/dist/`.

### Decisions

- **A private channel emits to its readers, by name.** Legacy never emitted for private channels: its events went to every subscriber, so not emitting was the only way to keep one from members without `read`. apps 2's `emit` takes `member`, and Executor then delivers the event only to that member's subscriptions (a member who may not use the app gets nothing, and Executor records it as refused). So a private channel's message now emits once per member who can read it: those holding a `read` or `all` grant that covers the channel, and members the board last saw as organization owners or admins, each checked with the same `loadAccess` and `can` the tools use. A member's agents subscribe under the member's grant, so they get what the member can read, as they do with `read`. The event id is `<message id>:<user id>`, because Executor keeps one event per name and id. Trust and risk apply first, as for a public channel.
- **What a private emit can't know.** Who may read is decided when the message is written, or when its score releases it: a grant revoked afterwards doesn't recall an event already emitted, as it doesn't recall an inbox item. An admin the board has never seen (no `actors` row) isn't named, since the board has no user id for them; once they call, later events include them. Stale roles: a member whose role changed reads by the role the board last saw, as inbox delivery does.
- **Emit inside the transaction.** apps 2's `emit` writes the event to the app's own outbox (`apps_event_outbox`) on the current connection: inside `withTransaction` it commits or rolls back with it. That's what legacy's buffered `ctx.events.emit` gave, and it's why the board emits in the transaction rather than after commit: a write that fails takes its event with it, and one that commits can't lose its event to a crash between the two. It's three statements per emit (the outbox's `CREATE TABLE IF NOT EXISTS`, a `PRAGMA`, the insert), well inside the transaction limits. Executor takes the outbox's events in the report that ends each call or run, at most 100 per report, coming back for the rest; an event it hasn't taken in three days is dropped.
- **A failed emit doesn't fail the write.** `emit` fails only for an unregistered event or one past its limits (250 KiB of data, a 200-character id), neither of which the board's payload can reach. If one did, the write would still commit, with a warning in the logs.
- **The time is the board's clock.** `occurredAt` is the write's (or the scoring's) `now`, so tests on the test clock see it, and a release carries the time it was released.

### Behavior changes

- A private channel's messages emit, to the members who can read it (above). The README and the server's instructions said they didn't.
- A private channel's event id is `<message id>:<user id>`; a public one's is the message id, as before.
- Executor's `events/list` lists only `executor.app_event`: a client subscribes by `<slug>.message.posted` directly, or through `executor.app_event` with `{ app, event, ...filters }`. The old app's event was listed by its own name.

### The events tool

`tools/events/watch.py` is a PEP 723 `uv` script: a local receiver that verifies Standard Webhooks signatures and answers the verification challenge, a Cloudflare quick tunnel to it, and a FastMCP OAuth client against Executor's endpoint, `https://mcp.executor.sh/mcp`, on protocol `2026-07-28`. What changed for apps 2:

- It no longer looks for `<slug>.message.posted` in `events/list`, which now lists only `executor.app_event`. It checks that `executor.app_event` is offered, then subscribes by the event's own name, `<slug>.message.posted` (`--app`, default `board`; the new app's slug is whatever its first deploy gives it), with `channel`, `thread` and `root` as arguments.
- `--shared` subscribes through `executor.app_event` with `{ app, event, ...filters }` instead; its deliveries wrap the payload as `{ app, event, data }`.
- A subscribe refused with -32011 (no such app or event for this sign-in) or -32012 (a scoped connection that doesn't allow the event) says so.
- Its docs explain who receives a private channel's events.
- `ruff check` and `ruff format --check` are clean (`tools/events/ruff.toml` sets 120 columns). It hasn't been run against Cloud.

## First deploy checklist

Nothing below has run on Executor Cloud. Every phase deferred these checks to the first deploy of a new app; none of them needs the live board. Deploy with the CLI (README, "Deploying"), set the app's access, link both accounts, and then:

**The page and the tools route** (phase 3)

- [ ] The CLI builds `ui/` and uploads `ui/dist/`, and the app's address serves the page.
- [ ] `POST /api/tools/<name>` answers under the app's address, with the call header's `kind: "request"`: a page-only tool works from the page, and the same tool over MCP gets `page_only`.
- [ ] A refused call reaches the page with its status and `{ _tag, code, message }` body, not a page from Executor.
- [ ] Tool names with dots (`channels.create`) list and call over MCP.

**The change stream** (phases 3 and 4)

- [ ] An open page refreshes after an agent's MCP write, not only after its own route calls.
- [ ] It refreshes after a workflow writes, such as a score's `board.risk` label or a synced issue.

**The file system** (phase 2)

- [ ] Uploads, downloads and channel removal work on Cloud's file system.
- [ ] How large one file may be (the board allows 10 MB, in parts).
- [ ] What removing a missing file does.
- [ ] What `stat` gives, before any sweep of orphaned parts under `/files/`.

**Workflows, retries and jobs** (phase 4)

- [ ] A write's `ScoreRisk` run shows on the Runs page and scores, and a failed attempt's pause wakes it.
- [ ] The `classifier` account's `credential.fields` carries `accountId`, and the token goes out as the bearer.
- [ ] `lease-sweep`, `prune`, `upload-sweep` and `github-sweep` run on their slots.
- [ ] `RISK_SWEEP` = `on` mounts the risk sweep after the restart it causes, and `off` drops it.

**GitHub** (phase 5), with a test repository

- [ ] Linking the `github` account calls `register` with an address GitHub can reach.
- [ ] `sync.link` registers the repository's hook at that address with the generated `GITHUB_HOOK_SECRET`.
- [ ] The token's permissions cover registering hooks; a fine-grained token on an organization's repository may need the organization's approval.
- [ ] Executor checks GitHub's signature (`x-hub-signature-256`) and the delivery id as `apps/testing` does: a redelivery from GitHub's own page gets 204 and isn't applied twice, and a bad signature is refused.
- [ ] Unlinking the account deletes the hooks it registered.

**Transaction limits** (spike, phases 2 and 5)

- [ ] A large pull request's delivery fits the host's 10 s idle and 20 s overall transaction limits.
- [ ] Waiting agents (`wait`, `inbox.wait`, claim waits) don't hold other calls noticeably: each poll is a short transaction.

**Events delivery** (phase 6), with `tools/events/watch.py` and two members

- [ ] The deploy is accepted with `message.posted` declared, and Executor's `events/list` offers `executor.app_event`.
- [ ] Subscribing to `<slug>.message.posted` with `--channel` works, and so does `--shared`.
- [ ] A post in a public channel is delivered once, with the message id as `webhook-id`.
- [ ] A post in a private channel reaches a member who can read it, and not one who can't (`--expect-none` as the second member).
- [ ] An untrusted issue's delivery, and a task held in an enforced scope, deliver nothing (`--expect-none`), and a low score then delivers the held one.
- [ ] A `tasks.createMany` of 15 tasks in a private channel with seven or more readers (more than 100 events) is all delivered, and the app's records show no "events not handed over".

**Wake budget** (phases 4 to 6)

- [ ] Wakes stay well inside Executor Cloud's 600 an hour: the lease sweep is 60 an hour, the risk sweep (when on) 60 more, the hourly jobs 3; each scored revision is at least 1, plus one per retry pause; GitHub adds one per sent reply and per retry pause, one per mirrored edit or delete of a copied message, and one per link saved, link removed or push touching a Vouch list. Check how the Runs page and the app's records count them.
- [ ] Whether Executor taking more than 100 events from one call costs a wake of its own.

**Backups** (src/backup/, after the port)

- [x] Linking the `backups` account with an R2 key scoped to one bucket passes its check, which writes `board/.linked` (2026-12-21).
- [x] **Copy now** on Settings lands `board/<time>.json.gz` in the bucket: a valid 146 KB archive, schema 8 (2026-12-21).
- [ ] The nightly job copies at 03:00 UTC (one wake a night).
- [ ] **Download the board** saves the archive through the app's address (a `GET` with the person's session, as the page's calls have).
- [ ] Restoring a downloaded archive into a copy of the app (`executor apps copy` starts with no data) brings the board back, and fits the 10 s and 20 s transaction limits at the board's size.

## Open questions and risks

- **Moving the live board's data.** Ids change from `executor:<account>` to `user:<id>`, and handles were chosen by hand. An import would need a map from each identity account to its Executor user. It isn't planned.
- **Transactions block everyone.** A slow write holds every other call to the app. Keep transactions short, and do HTTP work after commit or in workflows, as Clef (phase 4) and GitHub (phase 5) are. A delivery is the exception: its transaction does only SQL, but a large pull request's payload is many statements.
- **Round trips.** Each statement is an RPC call. `read` still runs a few statements per thread, as legacy did. Batch them if it shows. A private channel's message costs a few statements per candidate reader, and three per emit.
- **Polling cost.** A 50 s `wait` makes about 30 short reads, each a transaction that holds other calls while it runs. Many waiting agents add up. `message.posted` lets an agent that works in turns subscribe instead.
- **Enforced risk without a classifier holds tasks.** Until an admin links the `classifier` account, a scope with `enforce` on records every task `skipped`, and none can be claimed (`risk_held`) without an approval. Legacy did the same with no account linked. Leave `enforce` off until then.
- **Orphaned parts.** A part written but never recorded, or not removed after its rows went, stays in the file system. The upload sweep removes only what its rows name. Listing `/files/` for parts no row names would need each part's age, so a sweep doesn't remove a part an upload is about to record.
- **One account's address per hook.** A repository's hook points at the address of the account that registered it. If several GitHub accounts are linked, hooks may point at different ones; unlinking one breaks its hooks until the sweep registers them under another, within the hour.
- **Unsent replies are dropped on unlink.** Unlinking a repository drops its queued replies, as legacy did, and a reply that failed five times is only retried by writing it again.
- **Roles for other members go stale** until those members call again. This matters for access checks made on their behalf: inbox delivery, and which admins a private channel's `message.posted` names.
- **A private event can't be recalled.** Revoking a member's `read` doesn't stop an event already emitted for them; Executor may still deliver it, with its retries, for up to three days.
