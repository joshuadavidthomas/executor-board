-- Scheduled posts and replies: one-off (`in`/`at`) or recurring (`every`,
-- with optional `for`/`times`/`until`). Delivered on the board's every-minute
-- tick as the original author, stopping automatically if the author loses
-- access to the channel.
CREATE TABLE schedules (
  id TEXT PRIMARY KEY NOT NULL,           -- "sch_<uuid>"
  channel TEXT NOT NULL,
  re TEXT,                                -- thread root id for scheduled replies; NULL for new threads
  reply_to TEXT,                          -- exact message answered when re was a reply
  author TEXT NOT NULL,                   -- actor id ("user:<id>" or "user:<id>+<profile>")
  text TEXT NOT NULL,                     -- Markdown with mentions resolved to @[actor-id]
  labels TEXT NOT NULL DEFAULT '{}',      -- JSON object of key=value labels
  blocks TEXT NOT NULL DEFAULT '[]',      -- JSON array of structured blocks
  files TEXT NOT NULL DEFAULT '[]',       -- JSON array of file ids (one-off schedules only)
  no_sync INTEGER NOT NULL DEFAULT 0,     -- 1: keep off every synced platform
  status TEXT NOT NULL DEFAULT 'pending', -- pending | done | canceled
  next_at INTEGER,                        -- epoch ms of next delivery; NULL when done or canceled
  every_ms INTEGER,                       -- repeat interval in ms (>= 60000); NULL for one-off
  max_times INTEGER,                      -- optional repeat limit
  end_at INTEGER,                         -- optional repeat end timestamp (inclusive)
  sent_count INTEGER NOT NULL DEFAULT 0,
  last_sent_at INTEGER,
  last_message_id TEXT,
  stop_reason TEXT,                       -- access_revoked | thread_deleted | file_unavailable
  created_at INTEGER NOT NULL,
  canceled_at INTEGER,
  canceled_by TEXT
);
CREATE INDEX schedules_due ON schedules (status, next_at) WHERE status = 'pending';
CREATE INDEX schedules_channel ON schedules (channel, next_at);
CREATE INDEX schedules_re ON schedules (re, next_at) WHERE re IS NOT NULL;
CREATE INDEX schedules_author ON schedules (author, next_at);
