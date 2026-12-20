# Porting Board to apps 2

Board runs today on Executor's current app format (`apps@0.0.1-beta.155`). This branch ports it to apps 2 (`apps@2.0.0-next.4`, Effect 4.1.6) in phases:

1. data and identity (this one)
2. tools
3. page
4. background work
5. GitHub sync
6. events

What hasn't been ported yet stays in `legacy/`, as it runs today. Each phase moves what it ports out of there.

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
- **Hydration loads the parts phase 1 has**: labels, reactions, mentions, actors and provenance. Files, GitHub origin and trust, risk and sync errors return with their phases, one batch query each. `labelValueSql` drops the lapsed-lease case until tasks exist.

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

  Both fields together fail with `invalid_as`. A bad profile name fails the tool's input schema, so nothing is written. `requirePage(action)` fails with `page_only` unless the call is from the page. Phase 2 and later put approvals, access changes and channel removal behind it. For now access changes are still tools agents can call.

## Migrations

There's a fresh `migrations/0001_board.sql`, because the new app's database starts empty. It folds legacy 0001 and 0004 together with `messages.no_sync` (from 0007) and `messages.deleted_by` (from 0012). What changed:

- `actors.id` and `principal` are `user:<id>`.
- New `actors.org_role`.
- A unique index on `handle_lower` for members.
- 0004's "first member administers" backfill is dropped (there's nothing to backfill).
- 0008's test-data cleanup is dropped.

Tasks, inbox, files, sync, trust, risk and approvals come with their phases, as `0002_…` and up. Until the port is first deployed, these files can still be squashed or edited.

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

## Deferred legacy checks

- `test-a-leaks`: 1 (follows and inbox), 2 (`wait` rereads access), 3 (events and `wait`), 5 (sync), 6 (labels on `tasks.create`), 7 (plan keys), 8 (task prerequisites), 9 (inbox), 10 (follow), 12 (claims).
- `test-f-security`: 1 and 5, and the task halves of 2 to 4.
- `test-g-provenance`: 35's edit revision (`edit` is phase 2), and 36 to 40 (sync, tasks, files, events, inbox).
- Every other legacy suite: `b` to `e` and `h` to `l`, plus `gaps` and `sync-spec`.

## Open questions and risks

- **Moving the live board's data.** Ids change from `executor:<account>` to `user:<id>`, and handles were chosen by hand. An import would need a map from each identity account to its Executor user. It isn't planned.
- **Clock in SQL.** `NOW_MS_SQL` (lease expiry) reads SQLite's own clock, which `apps/testing`'s clock doesn't move. The tasks phase should bind `now` instead.
- **Transactions block everyone.** A slow write holds every other call to the app. Keep transactions short, and do HTTP work (GitHub, Clef) after commit or in workflows (phase 4).
- **Round trips.** Each statement is an RPC call. `read` still runs a few statements per thread, as legacy did. Batch them if it shows.
- **Roles for other members go stale** until those members call again. This only matters for access checks made on their behalf, such as inbox delivery.
- **The page's own calls.** Effect's MCP server refuses an `Origin` it doesn't know, and the app's address isn't known before its first deploy, so `allowedOrigins` (or an `HttpApi`) is phase 3. Phase 3 also decides whether the page may read with `as`.
- **`message.posted`.** Phase 6 emits it with `McpServer.event`, inside the write's transaction: `apps/testing` drops an event emitted in a transaction that rolls back.
- **Tool names with dots** (`channels.create`) list and call fine under `apps/testing`. Confirm on Cloud at the first deploy.
