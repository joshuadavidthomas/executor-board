-- Phase 4: a prompt-injection risk classifier (src/risk.ts), in shadow mode
-- by default. Text agents may act on is scored per revision; the score only
-- ever tightens controls, and only where a scope's policy enforces it.

-- One row per scored (or to-be-scored) revision of a message. An edit queues
-- a new revision; a result for an older revision is ignored.
--   pending  queued, or waiting to retry after a failed attempt (`next_at`)
--   scored   the classifier answered: `scores`, `max_score`, `model`, `version`
--   failed   gave up after its last attempt; `last_error` says why
--   skipped  not scored: no classifier linked (enforced scopes only), deleted,
--            or superseded by a newer revision before it was scored
CREATE TABLE message_risk (
  message_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  status TEXT NOT NULL,                -- pending | scored | failed | skipped
  model TEXT,                          -- the model that answered, such as @cf/cloudflare/clef
  version TEXT,                        -- the board's question set, such as risk-1
  scores TEXT,                         -- JSON: { question id: probability of yes }
  max_score REAL,                      -- the highest of `scores`
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,            -- epoch ms when the sweeper may try it
  scored_at INTEGER,
  last_error TEXT,
  -- 1 while the message's wake (message.posted, profiles' inboxes) waits on
  -- its score, in a scope that enforces. Cleared when a low score releases it.
  deferred INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER,                  -- when a write started its scoring workflow
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, revision)
);
CREATE INDEX message_risk_due ON message_risk (status, next_at);
CREATE INDEX message_risk_deferred ON message_risk (message_id) WHERE deferred = 1;

-- Per-scope policy, scopes as grants name them: "/" (the whole board), a
-- channel such as "dev", or a subtree such as "www/". The most specific scope
-- covering a channel wins: the channel itself, then the longest subtree, then
-- "/". With no row: threshold 0.5, enforce 0 (shadow), score_private 0.
-- Phase 5's per-channel policies (approval and the like) may live beside it.
CREATE TABLE risk_policies (
  scope TEXT PRIMARY KEY NOT NULL,
  threshold REAL NOT NULL,             -- max_score at or above this is high
  enforce INTEGER NOT NULL,            -- 0 shadow: record only; 1: high, pending and failed hold work
  score_private INTEGER NOT NULL,      -- 1: also score private channels (their text goes to Cloudflare)
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
