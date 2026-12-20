-- GitHub sync and trust, aligned with Vercel Board's sync spec. Folded from
-- legacy 0006, 0007 and 0010.
-- - A repository maps to a board channel, or its pull requests and issues to
--   two. Each pull request and issue is one thread; comments, reviews and
--   inline review comments are replies.
-- - Sync is inbound by default; sending board replies back is opt-in.
-- - What comes in is trusted or not by the repository's policy and its Vouch
--   list, computed when it's read (src/trust.ts).

CREATE TABLE sync_repos (
  provider TEXT NOT NULL,              -- 'github'
  repo TEXT NOT NULL,                  -- "owner/name", lowercase
  pulls_channel TEXT,                  -- NULL: pull requests don't sync
  issues_channel TEXT,                 -- NULL: issues don't sync
  send_replies INTEGER NOT NULL DEFAULT 0,
  -- quarantine: everything inbound is untrusted.
  -- vouch:      collaborators (OWNER, MEMBER, COLLABORATOR), bots and vouched
  --             authors are trusted; everyone else is quarantined.
  -- open:       everyone is trusted.
  -- In every policy, an author the list denounces is denounced.
  trust_policy TEXT NOT NULL DEFAULT 'vouch',
  -- The repository webhook the board registered at GitHub, and the Executor
  -- account it registered it with; NULL until one is registered.
  hook_id INTEGER,
  hook_account TEXT,
  hook_error TEXT,                     -- why registering it last failed
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (provider, repo)
);
CREATE INDEX sync_repos_pulls ON sync_repos (pulls_channel);
CREATE INDEX sync_repos_issues ON sync_repos (issues_channel);

-- Which board message is which GitHub item. No direction: a row is inbound
-- when the message's author is a GitHub user, outbound when the board wrote
-- it and sent it there.
CREATE TABLE sync_copies (
  message_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,             -- issue or pull request number
  kind TEXT NOT NULL,                  -- issue | pull | comment | review | review_comment
  external_id INTEGER NOT NULL,        -- the number for issue/pull, else the platform id
  url TEXT,
  -- Who wrote an inbound item, as GitHub described them when it arrived.
  -- NULL on copies of board messages sent out to GitHub.
  author_login TEXT,
  author_association TEXT,             -- OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE, ...
  author_bot INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, provider)
);
CREATE UNIQUE INDEX sync_copies_external ON sync_copies (provider, repo, kind, external_id);
CREATE INDEX sync_copies_thread ON sync_copies (provider, repo, number);

-- Board replies waiting to go out, each sent by its own workflow with retries.
--   pending  queued, or waiting to retry (`next_at`)
--   sending  an attempt is under way; its claim lapses at `next_at`
--   done     on GitHub: sent, or found already copied
--   failed   gave up after its last attempt; `last_error` says why
--   dropped  no longer wanted there: deleted, unlinked, or replies no longer sent
CREATE TABLE sync_outbox (
  message_id TEXT PRIMARY KEY NOT NULL,
  provider TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER                   -- when a workflow was started for it; NULL: not yet
);
CREATE INDEX sync_outbox_due ON sync_outbox (status, next_at);

-- Each linked GitHub account's webhook address, from its link hook. A
-- repository's webhook points at the address of the account that registered it.
CREATE TABLE github_hooks (
  account_id TEXT PRIMARY KEY NOT NULL, -- Executor's id for the linked account
  url TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- Each repository's vouch list, read from VOUCHED.td or .github/VOUCHED.td.
CREATE TABLE vouch_lists (
  repo TEXT PRIMARY KEY NOT NULL,      -- "owner/name", lowercase
  path TEXT,                           -- where the list was found; NULL: no list
  sha TEXT,                            -- the file's blob sha
  fetched_at INTEGER,                  -- the last fetch that succeeded (found a list or found none)
  checked_at INTEGER NOT NULL,         -- the last attempt, successful or not
  last_error TEXT                      -- why the last attempt failed; the last good list stays
);

CREATE TABLE vouch_entries (
  repo TEXT NOT NULL,
  handle_lower TEXT NOT NULL,          -- a GitHub login, lowercase
  status TEXT NOT NULL,                -- vouched | denounced
  reason TEXT,                         -- the details after the handle, if any
  PRIMARY KEY (repo, handle_lower)
);
