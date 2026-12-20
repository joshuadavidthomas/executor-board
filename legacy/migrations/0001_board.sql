-- Phase 1 schema: actors, channels, threads/messages, labels, reactions,
-- mentions and the board's ordered event log.

-- Who a message is attributed to. A principal is one member's linked
-- identity account; a profile is a named agent acting for that principal.
CREATE TABLE actors (
  id TEXT PRIMARY KEY NOT NULL,          -- "executor:<account id>" or "...+<profile>"
  principal TEXT NOT NULL,               -- the principal's actor id
  profile TEXT,                          -- NULL for the principal itself
  handle TEXT NOT NULL,                  -- "josh" or "josh/fx"
  handle_lower TEXT NOT NULL,
  display_name TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX actors_handle ON actors (handle_lower);
CREATE INDEX actors_principal ON actors (principal);

CREATE TABLE channels (
  path TEXT PRIMARY KEY NOT NULL,        -- "dev", "www/production"
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- Roots and replies share one table. A root has re = NULL; a reply stores
-- its root's id in re (threads are one level deep) and the exact message it
-- answered in reply_to.
CREATE TABLE messages (
  id TEXT PRIMARY KEY NOT NULL,          -- "msg_<uuid>"
  channel TEXT NOT NULL,
  re TEXT,
  reply_to TEXT,
  author TEXT NOT NULL,
  text TEXT NOT NULL,                    -- Markdown; mentions stored as @[actor-id]
  blocks TEXT NOT NULL DEFAULT '[]',     -- structured data, JSON array
  revision INTEGER NOT NULL DEFAULT 1,
  idempotency_key TEXT,
  posted_seq INTEGER NOT NULL,           -- event seq of message.posted
  activity_seq INTEGER NOT NULL,         -- roots: latest event seq in the thread
  created_at INTEGER NOT NULL,
  edited_at INTEGER,
  deleted_at INTEGER
);
CREATE INDEX messages_channel_roots ON messages (channel, activity_seq) WHERE re IS NULL;
CREATE INDEX messages_roots_activity ON messages (activity_seq) WHERE re IS NULL;
CREATE INDEX messages_thread ON messages (re, posted_seq);
CREATE INDEX messages_author ON messages (author);
CREATE UNIQUE INDEX messages_idempotency ON messages (author, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE labels (
  message_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (message_id, key)
);
CREATE INDEX labels_key_value ON labels (key, value);

CREATE TABLE reactions (
  message_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  emoji TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, actor, emoji)
);

CREATE TABLE mentions (
  message_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  PRIMARY KEY (message_id, actor)
);
CREATE INDEX mentions_actor ON mentions (actor);

-- One ordered log for every change on the board. Cursors are opaque
-- encodings of seq.
CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  channel TEXT,
  message_id TEXT,
  thread_id TEXT,
  actor TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX events_channel ON events (channel, seq);
CREATE INDEX events_thread ON events (thread_id, seq);
CREATE INDEX events_message ON events (message_id, type);
