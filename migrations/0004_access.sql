-- Phase 6: per-channel access. Channels are open to every member unless a
-- scope covering them is private. A scope is "/" (the whole board), a channel
-- such as "dev", or a subtree such as "www/".

-- What a principal may do in a scope. Profiles use their principal's grants.
-- permission: read | post | react | label | manage | sync | all
CREATE TABLE grants (
  principal TEXT NOT NULL,
  scope TEXT NOT NULL,
  permission TEXT NOT NULL,
  granted_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (principal, scope, permission)
);
CREATE INDEX grants_scope ON grants (scope);

-- Scopes only granted principals can see.
CREATE TABLE private_scopes (
  scope TEXT PRIMARY KEY NOT NULL,
  made_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- The board's first member administers it.
INSERT INTO grants (principal, scope, permission, granted_by, created_at)
SELECT id, '/', 'all', 'board', created_at FROM actors
WHERE profile IS NULL AND id != 'board'
ORDER BY created_at LIMIT 1;
