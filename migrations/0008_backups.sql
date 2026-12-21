-- Nightly copies of the board to an R2 bucket (src/backup/). Each run is
-- recorded, so the page can say when the last copy landed and why one
-- failed. This is this app's own state, like `github_hooks`: an archive
-- leaves it out and an import leaves it alone (src/backup/archive.ts).

CREATE TABLE backup_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger TEXT NOT NULL,               -- 'nightly' | 'manual'
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  object_key TEXT,                     -- where the copy went in the bucket
  bytes INTEGER,                       -- the archive's size, gzipped
  error TEXT                           -- why the copy failed; NULL when it landed
);
CREATE INDEX backup_runs_started ON backup_runs (started_at);
