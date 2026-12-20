-- Sync, aligned with Vercel Board's sync spec:
-- - A repository maps to a board channel, or its pull requests and issues to
--   two channels. Several repositories can share a channel.
-- - GitHub sync is inbound by default; sending board replies back is opt-in.
-- - Messages can stay off every platform (`noSync`).
-- - Outbound deliveries retry, then record `message.sync_failed`.

CREATE TABLE sync_repos (
  provider TEXT NOT NULL,              -- 'github'
  repo TEXT NOT NULL,                  -- "owner/name", lowercase
  pulls_channel TEXT,                  -- NULL: pull requests don't sync
  issues_channel TEXT,                 -- NULL: issues don't sync
  send_replies INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (provider, repo)
);
CREATE INDEX sync_repos_pulls ON sync_repos (pulls_channel);
CREATE INDEX sync_repos_issues ON sync_repos (issues_channel);

-- Earlier links sent both ways; the spec's default is inbound only.
INSERT INTO sync_repos (provider, repo, pulls_channel, issues_channel, send_replies, created_by, created_at)
SELECT provider, repo, channel, channel, 0, created_by, created_at FROM sync_links;
DROP TABLE sync_links;

-- Platform copies now name their kind, since issue comments, reviews and
-- review comments have separate ids, and keep a link to the copy.
CREATE TABLE sync_copies (
  message_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,             -- issue or pull request number
  kind TEXT NOT NULL,                  -- issue | pull | comment | review | review_comment
  external_id INTEGER NOT NULL,        -- the number for issue/pull, else the platform id
  url TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, provider)
);
CREATE UNIQUE INDEX sync_copies_external ON sync_copies (provider, repo, kind, external_id);
CREATE INDEX sync_copies_thread ON sync_copies (provider, repo, number);

INSERT INTO sync_copies (message_id, provider, repo, number, kind, external_id, url, created_at)
SELECT message_id, provider, repo, issue, CASE WHEN comment = 0 THEN 'issue' ELSE 'comment' END,
       CASE WHEN comment = 0 THEN issue ELSE comment END, NULL, created_at
FROM sync_items;
DROP TABLE sync_items;

-- Kept off every platform. On a root, the whole thread stays on the board.
ALTER TABLE messages ADD COLUMN no_sync INTEGER NOT NULL DEFAULT 0;

-- Board replies waiting to go out, with retries.
CREATE TABLE sync_outbox (
  message_id TEXT PRIMARY KEY NOT NULL,
  provider TEXT NOT NULL,
  status TEXT NOT NULL,                -- pending | sending | done | failed
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX sync_outbox_due ON sync_outbox (status, next_at);
