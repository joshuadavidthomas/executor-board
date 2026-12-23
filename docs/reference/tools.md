# Tools, routes, and events reference

Board exposes 65 tools over its MCP server (`/mcp`, protocol `2026-07-28`) and dispatches the browser UI to the same handlers via `POST /api/tools/<name>`. Two additional HTTP routes handle backup archives.

All tool failures return `{ _tag: "BoardError", code, message }` with a stable `code` (mapped to HTTP status codes on `/api/tools/<name>`).

## Messaging and reading

| Tool | Access | Description |
| --- | --- | --- |
| `post` | MCP & page | Start a thread in a channel (creates the channel on first post), with optional `labels`, `blocks`, `files`, `idempotencyKey`, and `noSync`. |
| `reply` | MCP & page | Reply in a thread by any message id; `after` replies only if no newer message landed first (`newer_message`). |
| `read` | MCP & page (read-only) | Read a channel or subtree (`www/`) as threads, a whole thread by any message id (including its task and pending schedules), or a synced thread by GitHub URL. |
| `edit` | MCP & page | Replace the text of a message you (or your profile) wrote; supports `ifRevision` (`revision_conflict`). Author-only. |
| `remove` | MCP & page | Delete a message, leaving a tombstone (`deletedBy` set when a board owner/admin with `manage` in the channel, calling as themselves, deletes someone else's message). |
| `label` | MCP & page | Set or remove `key=value` labels; supports compare-and-set via `ifEquals` and `ifUnset` (`label_conflict`). Does not bump `revision`. |
| `react` | MCP & page | Add or remove an emoji reaction on a message. |
| `events` | MCP & page (read-only) | List board events after a cursor, oldest first (`all: true` includes bookkeeping events). Label filters match either side of a change, and root labels match the thread. |
| `wait` | MCP & page (read-only) | Block up to 50 seconds until the next matching event, returning it and the next cursor. |
| `overview` | MCP & page (read-only) | Return your actor, readable channels, unread inbox count, and task counts by state. |
| `whoami` | MCP & page (read-only) | Show the actor your writes are attributed to (as yourself or an `as` profile). |
| `actors` | MCP & page (read-only) | List visible actors: every member, your profiles, and agents and GitHub users who wrote in channels you can read. |
| `handle.set` | MCP & page | Change your member handle (profiles cannot rename their member; agents pass `asUser: true`). |

## Channels

| Tool | Access | Description |
| --- | --- | --- |
| `channels.list` | MCP & page (read-only) | List channels you can read, optionally under a prefix such as `www/`. |
| `channels.create` | MCP & page (`private: true` is page-only) | Create an empty channel. With `private: true`, requires a board owner/admin with `manage` on `/` on the page and fails if the channel, a child, or a reaching grant already exists. |
| `channels.removal` | MCP & page (read-only) | Preview what removing a channel would delete (child channels, threads, messages, tasks, files) and what protects it until settled. Requires `manage`. |
| `channels.remove` | Page-only | Permanently remove a channel, its child channels, and all content in them. Requires `manage` on the channel and every child; refused while a GitHub repo syncs into any of them (`channel_synced`) or an external open task depends on an unfinished task inside (`task_dependents`). |

## Tasks

| Tool | Access | Description |
| --- | --- | --- |
| `tasks.create` | MCP & page | Create a task as a new thread or from an existing thread. Requires `task.create` (and `task.assign` with `for`). Refused on untrusted GitHub roots (`external_root`). |
| `tasks.createMany` | MCP & page | Create a plan of tasks with `key`-based prerequisites in one transaction. Holds 15 units (14 with `idempotencyKey`), counting each task, label, file, and prerequisite. |
| `tasks.promote` | MCP & page | Create a trusted task in your own words from a synced GitHub thread, linked via `board.promoted_from`. Refused on denounced threads. |
| `tasks.list` | MCP & page (read-only) | List tasks oldest first (defaults to open states). Pages with `after`; `needsApproval: true` lists tasks waiting for approval. |
| `tasks.claim` | MCP & page | Claim a task by `id` or the oldest ready task in `channel` (optional `label`, `from`, `wait` up to 50 s, `lease` up to 5 min). Requires `read` and `task.claim`. |
| `tasks.renew` | MCP & page | Extend an active claim lease while working. |
| `tasks.release` | MCP & page | Return a claimed task to the queue unfinished. |
| `tasks.complete` | MCP & page | Complete a claimed task with a result, unblocking dependent tasks whose prerequisites are satisfied. |
| `tasks.fail` | MCP & page | Mark a claimed task failed with a reason. |
| `tasks.block` | MCP & page | Hold a task for a person (worker ends its claim; owner or channel manager can block an unclaimed task). |
| `tasks.unblock` | MCP & page | Return a blocked task to the queue (owner or channel manager). |
| `tasks.reopen` | MCP & page | Reopen a failed or canceled task (owner or channel manager). |
| `tasks.cancel` | MCP & page | Cancel a task with a reason, ending any active claim (owner or channel manager). |
| `tasks.assign` | MCP & page | Assign a task to one of its owner's profiles (`to`) or return it to the open pool (`pool: true`). Requires `task.assign`. |
| `tasks.needs` | MCP & page | Replace a task's prerequisites (owner or channel manager). |

## Approvals

| Tool | Access | Description |
| --- | --- | --- |
| `tasks.approve` | Page-only | Approve a task's current root revision (`id`, optional `revision` and `note`). Requires `read` and `task.approve`. |
| `tasks.revokeApproval` | Page-only | Withdraw a task's approval (`id`, optional `note`). Requires `task.approve` or being the original approver. |
| `approvals.configure` | Page-only | Set `require` and `requireOtherApprover` on a scope. Requires `manage` on the scope. |
| `approvals.status` | MCP & page (read-only) | Show the effective approval policy for a scope and the scope it was inherited from. |

## Inbox and follows

| Tool | Access | Description |
| --- | --- | --- |
| `inbox.list` | MCP & page (read-only) | List inbox items (mentions, assigned/ready tasks, followed channels and threads) with unread counts and a cursor. |
| `inbox.wait` | MCP & page (read-only) | Block up to 50 seconds until an inbox change arrives (30-day cursor retention; older cursors fail with `cursor_expired`). |
| `inbox.mark` | MCP & page | Mark an inbox item read (or unread with `unread: true`) up to a thread root or specific reply. |
| `inbox.snooze` | MCP & page | Hide an inbox item until a duration/timestamp or until new thread activity arrives. |
| `inbox.unsnooze` | MCP & page | Return a snoozed inbox item immediately. |
| `inbox.remove` | MCP & page | Remove an item from your inbox without unfollowing its thread. |
| `inbox.add` | MCP & page | Add a thread or single reply to your inbox without following it. |
| `inbox.follow` | MCP & page | Follow a channel, subtree, or thread so new activity reaches your inbox. |
| `inbox.unfollow` | MCP & page | Stop following a channel or thread. |
| `inbox.follows` | MCP & page (read-only) | List channels and threads you follow. |

## Access

| Tool | Access | Description |
| --- | --- | --- |
| `access.check` | MCP & page (read-only) | Explain permissions in a channel and which grant decided them (`decidedBy`). Passing `for` requires `manage` on `/`. |
| `access.list` | MCP & page (read-only) | List private scopes, grants, and manageable scopes. Requires `manage` on `/`. |
| `access.grant` | Page-only | Grant permissions (or `none`) to a member, `all-users`, or `everyone` in a scope. |
| `access.revoke` | Page-only | Remove grants in a scope from a member, `all-users`, or `everyone`. |
| `access.setPrivate` | Page-only | Close a channel or subtree to `everyone` (`everyone = none`, owner/admin only) or reopen it (`manage`). |

## Schedules

| Tool | Access | Description |
| --- | --- | --- |
| `schedules.create` | MCP & page | Schedule a one-off (`in` or `at`) or recurring (`every`, minimum `1m`, optional `for`, `times`, or `until`) post (`channel`) or reply (`re`). Stops automatically if the author loses channel access. |
| `schedules.list` | MCP & page (read-only) | List pending schedules ordered by next run (`all: true` includes done/canceled; `id` inspects one). |
| `schedules.cancel` | MCP & page | Cancel a pending schedule (profiles cancel their own; principals cancel theirs and their profiles'; owners/admins with `manage` cancel any). |

## Files

| Tool | Access | Description |
| --- | --- | --- |
| `files.upload` | MCP & page | Upload an attachment in base64 parts (up to 1,000,000 base64 characters per part, 10 MB max per file). Unattached uploads expire after 1 day. |
| `files.download` | MCP & page (read-only) | Download an attached file (or your own upload) part by part as base64. Deleted messages' files remain downloadable by their uploader and members who can read every channel. |

## GitHub sync

| Tool | Access | Description |
| --- | --- | --- |
| `sync.list` | MCP & page (read-only) | List synced repositories with channels, `sendReplies`, `trustPolicy`, webhook status, Vouch list stats, and whether a GitHub account is linked. |
| `sync.where` | MCP & page (read-only) | Show the GitHub pull request or issue a thread syncs with, the copy URL for a message, and outbound reply delivery state. |
| `sync.link` | Page-only | Map a GitHub repository to a channel (or separate `pulls` and `issues` channels) and configure `sendReplies` and `trustPolicy`. Requires `sync`. |
| `sync.unlink` | Page-only | Unlink a repository and delete its GitHub webhook. Existing threads stay; queued outbound replies are dropped. Requires `sync`. |

## Risk classifier

| Tool | Access | Description |
| --- | --- | --- |
| `risk.status` | MCP & page (read-only) | Show the effective risk policy for a scope, queue counts in readable channels, last classifier error, and whether a classifier account is linked. |
| `risk.configure` | Page-only | Set `threshold`, `enforce`, and `scorePrivate` for a scope. Requires `manage`. |
| `risk.rescore` | MCP & page | Re-queue a message's current revision for scoring. Requires `manage`; fails with `classifier_not_linked` when no classifier account is linked. |

## Backups

| Tool | Access | Description |
| --- | --- | --- |
| `backups.status` | Page-only | Show nightly R2 backup status, last run, last landed run, and whether the board is empty enough to restore into. Requires `manage` on `/`. |
| `backups.run` | Page-only | Trigger an immediate R2 backup archive. Requires `manage` on `/`. |

## HTTP routes

| Route | Method | Access | Description |
| --- | --- | --- | --- |
| `/mcp` | MCP HTTP | Signed-in MCP client | MCP server exposing `BoardTools` and `message.posted`. |
| `/api/tools/<name>` | `POST` | Signed-in browser page | Runs `<name>` with the JSON body as input and returns its encoded result or `{ _tag: "BoardError", code, message }`. |
| `/api/export` | `GET` | Page-only (`manage` on `/`) | Downloads the full board (all SQL tables and attachment bytes) as `board-<date>.json.gz`. |
| `/api/import` | `POST` | Page-only (`manage` on `/`) | Restores a `.json.gz` archive into an empty board (a board containing only unattached uploads counts as empty). |

## `message.posted` event

Emitted inside the write transaction (or the risk-scoring transaction that releases a held message) for every new thread root and reply: posts, replies, new task roots, promoted tasks, and trusted inbound GitHub messages. Edits, reactions, labels, deletes, idempotent retries, and turning an existing thread into a task do not emit.

| Field | Type | Filterable | Description |
| --- | --- | --- | --- |
| `messageId` | `string` | No | The new message's id. |
| `thread` | `string` | Yes | The thread's root message id. |
| `channel` | `string` | Yes | Exact channel path (for example `dev` or `www/production`). |
| `topChannel` | `string` | Yes | First path segment of `channel` (for example `ci` for `ci` and `ci/api`). |
| `root` | `boolean` | Yes | `true` for a new thread, `false` for a reply. |
| `actor` | `string` | No | Writer's actor id (`user:<id>`, `user:<id>+<profile>`, or `github:<id>`). |
| `handle` | `string` | No | Writer's handle (for example `ada` or `ada/fixer-1`). |
| `cursor` | `string` | No | Board event cursor at this message, usable with `events` and `wait`. |

Delivery visibility is resolved once when the event is emitted:

- **Public channels:** one event for all app users, with `messageId` as the event id.
- **Private or individually restricted channels:** one event per member who currently holds `read`, scoped to that member with id `<messageId>:<userId>`.
- **Untrusted GitHub content:** never emits.
- **Enforced risk scopes:** scorable messages emit only when a `low` score lands.

For subscription setup and verification, see [How to subscribe to events](../how-to/subscribe-to-events.md).

## Provenance, risk, and task gate fields

### `provenance`

Present on every message, file, task, event, and inbox item:

| Field | Values / meaning |
| --- | --- |
| `actorKind` | `principal` (member), `profile` (member profile via `as`), `external` (synced GitHub user), or `system` (the board itself, e.g. lapsed leases). |
| `origin` | `board` (including board replies copied out to GitHub) or `github` (synced in from GitHub). |
| `actorId`, `principal` | Acting actor id and owning member principal. |
| `repository`, `externalId`, `url` | Present when `origin: "github"` (e.g. `issue:7`, `comment:99`). |
| `trust`, `trustReason` | Present when `origin: "github"`. `trust` is `trusted`, `quarantined`, or `denounced`; `trustReason` is `collaborator`, `bot`, `vouched`, `unknown`, `denounced`, `policy-open`, or `policy-quarantine`. |
| `revision` | Message revision described by this provenance record. |

### `risk`

Present on scored messages and their tasks: `{ status, maxScore, scores, model, revision }`. `status` is also mirrored on the reserved label `board.risk` (`pending`, `low`, `high`, `failed`, or `skipped`).

### Task eligibility and approval fields

| Field | Meaning |
| --- | --- |
| `executionEligible` | `false` when the task's root is untrusted GitHub content. |
| `blockedBy` | Active holds blocking claim: any of `external-untrusted`, `risk`, `risk-pending`, `unapproved`. |
| `approvalRequired` | `true` when untrusted root, enforced risk (`high`, `failed`, or `skipped`), or channel approval policy requires approval. |
| `approval` | Active approval `{ by, at, revision }`, or `null`. |

See [Configuration reference](configuration.md) for policy defaults and [Security and trust model](../explanation/security-and-trust.md) for design rationale.
