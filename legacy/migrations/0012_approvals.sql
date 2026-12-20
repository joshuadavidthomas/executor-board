-- Phase 5: approvals bound to a revision (src/approval.ts). A member with
-- `task.approve` approves the exact revision of a task's root they read; an
-- edit bumps the root's revision, so an older approval stops counting without
-- being touched. The board enforces who may approve and which revision; it
-- can't prove a person pressed the button (Executor can't tell a person from
-- an agent calling as them).

-- One row per approval. An approval counts while it isn't revoked and its
-- revision is the root's current one. At most one active row per revision, so
-- approving the same revision again after a revoke adds a new row.
CREATE TABLE task_approvals (
  id TEXT PRIMARY KEY NOT NULL,        -- apr_<uuid>
  task_id TEXT NOT NULL,               -- the task's id (its root message id)
  revision INTEGER NOT NULL,           -- the root's revision it approves
  approved_by TEXT NOT NULL,           -- a member's actor id (never a profile)
  approved_at INTEGER NOT NULL,
  note TEXT,
  risk_seen TEXT,                      -- the root's risk label when approved (pending, low, high, failed, skipped), or NULL if unscored;
                                       -- a high score the approver didn't see cancels the approval where risk is enforced
  revoked_at INTEGER,
  revoked_by TEXT,
  revoke_note TEXT
);
CREATE UNIQUE INDEX task_approvals_active ON task_approvals (task_id, revision) WHERE revoked_at IS NULL;
CREATE INDEX task_approvals_task ON task_approvals (task_id);

-- Per-scope approval policy, scopes as grants and risk_policies name them:
-- "/", a channel such as "dev", or a subtree such as "www/". The most specific
-- scope covering a channel wins. With no row, `none`.
--   none           approval is needed only where trust or risk asks for it
--   agent-created  also every task whose owner is a profile
--   all            every task
CREATE TABLE approval_policies (
  scope TEXT PRIMARY KEY NOT NULL,
  require TEXT NOT NULL,               -- none | agent-created | all
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Who deleted a message, when it wasn't its author: a member with `manage` in
-- its channel, acting as themselves, or a GitHub user deleting synced content.
-- NULL on older tombstones.
ALTER TABLE messages ADD COLUMN deleted_by TEXT;
