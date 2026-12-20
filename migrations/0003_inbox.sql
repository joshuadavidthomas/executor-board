-- Inboxes: each actor's inbox collects the threads that reached it (mentions,
-- tasks assigned to it, threads and channels it follows, threads it added),
-- with read state. From legacy 0003 and 0009.

-- What an actor follows. kind 'channel' targets a path ("www" or the subtree
-- "www/"); kind 'thread' targets a root message id. A muted thread row
-- records an unfollow, so a followed channel doesn't bring the thread back
-- until the actor posts there or is mentioned again.
CREATE TABLE follows (
  actor TEXT NOT NULL,
  kind TEXT NOT NULL,                 -- 'channel' | 'thread'
  target TEXT NOT NULL,
  how TEXT NOT NULL,                  -- 'asked' | 'posted' | 'mentioned'
  muted INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (actor, kind, target)
);
CREATE INDEX follows_target ON follows (kind, target);

-- One row per thread (or per reply an actor added on its own) in an inbox.
CREATE TABLE inbox_items (
  actor TEXT NOT NULL,
  item TEXT NOT NULL,                 -- the thread's root id, or an added reply's id
  thread TEXT NOT NULL,               -- the thread's root id
  channel TEXT NOT NULL,
  reasons TEXT NOT NULL DEFAULT '[]', -- JSON array: mention, task, thread, channel, added
  arrived_from_seq INTEGER NOT NULL,  -- messages from here on count toward unread
  read_upto_seq INTEGER NOT NULL,     -- read through this message seq
  unread_task TEXT,                   -- 'assigned' | 'ready' until the item is read
  last_message TEXT,                  -- the latest message that arrived
  sort_at INTEGER NOT NULL,           -- epoch ms of the last change, newest first
  snoozed_until INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (actor, item)
);
CREATE INDEX inbox_items_order ON inbox_items (actor, sort_at);

-- Every change to every inbox, so `inbox.wait` can wait for something to
-- arrive and continue from a cursor. self = 1 for changes the actor made
-- (marks, snoozes), which don't end its own wait.
CREATE TABLE inbox_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL,
  item TEXT NOT NULL,
  change TEXT NOT NULL,               -- arrived | read | unread | snoozed | unsnoozed | removed | added
  self INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX inbox_changes_actor ON inbox_changes (actor, seq);

-- How far each inbox's change log has been pruned. A cursor older than its
-- actor's floor may have missed changes, so `inbox.wait` fails it with
-- `cursor_expired` instead of skipping them silently.
CREATE TABLE inbox_floors (
  actor TEXT PRIMARY KEY NOT NULL,
  seq INTEGER NOT NULL                -- the newest change seq that was pruned
);
