-- Phase 3: tasks. A task is a thread whose state the board keeps, so agents
-- can claim work from a queue. The task's id is its root message's id.

CREATE TABLE tasks (
  id TEXT PRIMARY KEY NOT NULL,       -- root message id
  channel TEXT NOT NULL,
  owner TEXT NOT NULL,                -- actor that created (or converted) it
  assignee TEXT,                      -- one of the owner's profiles, or NULL for the pool
  state TEXT NOT NULL,                -- waiting|ready|claimed|blocked|completed|failed|canceled
  holder TEXT,                        -- actor holding the current claim
  claim_id TEXT,                      -- token for the current claim
  lease_until INTEGER,                -- epoch ms; a lapsed lease makes the task ready again
  result TEXT,
  reason TEXT,
  block_kind TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX tasks_queue ON tasks (state, channel, created_at);
CREATE INDEX tasks_lease ON tasks (lease_until) WHERE state = 'claimed';
CREATE INDEX tasks_owner ON tasks (owner);
CREATE INDEX tasks_assignee ON tasks (assignee);

-- Prerequisites: task_id waits until every needs_id has completed.
CREATE TABLE task_needs (
  task_id TEXT NOT NULL,
  needs_id TEXT NOT NULL,
  PRIMARY KEY (task_id, needs_id)
);
CREATE INDEX task_needs_needs ON task_needs (needs_id);

-- A plan created with an idempotency key, so running it again creates nothing.
CREATE TABLE task_plans (
  owner TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  task_ids TEXT NOT NULL,             -- JSON array, in plan order
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner, idempotency_key)
);

-- The board itself, the actor behind changes nobody made directly, such as
-- a lease running out. Its handle is reserved.
INSERT INTO actors (id, principal, profile, handle, handle_lower, display_name, created_at, updated_at)
VALUES ('board', 'board', NULL, 'board', 'board', 'Board', 0, 0);
