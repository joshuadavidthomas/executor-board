-- Phase 6: GitHub sync. A channel links to one repository: its issues become
-- threads and their comments replies, and threads started or answered on the
-- board are posted back to GitHub.

CREATE TABLE sync_links (
  channel TEXT PRIMARY KEY NOT NULL,
  provider TEXT NOT NULL,             -- 'github'
  repo TEXT NOT NULL,                 -- "owner/name", lowercase
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX sync_links_repo ON sync_links (provider, repo);

-- Which board message is which GitHub issue (comment = 0) or comment.
CREATE TABLE sync_items (
  message_id TEXT PRIMARY KEY NOT NULL,
  provider TEXT NOT NULL,
  repo TEXT NOT NULL,
  issue INTEGER NOT NULL,
  comment INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX sync_items_external ON sync_items (provider, repo, issue, comment);

-- GitHub users appear as profiles of one "github" principal: github/<login>.
INSERT INTO actors (id, principal, profile, handle, handle_lower, display_name, created_at, updated_at)
VALUES ('github', 'github', NULL, 'github', 'github', 'GitHub', 0, 0);
