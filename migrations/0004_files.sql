-- Attachments. The bytes live in the app's file system, one object per part
-- (`/files/<file id>/<part uuid>`); this records what each upload is and where
-- its parts are, so attaching and access checks stay in SQL transactions.
-- An upload belongs to its uploader until a post or reply attaches it.
-- From legacy 0005, which kept base64 parts in SQLite.

CREATE TABLE files (
  id TEXT PRIMARY KEY NOT NULL,       -- "file_<uuid>"
  uploader TEXT NOT NULL,             -- principal actor id
  name TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,    -- bytes received so far
  parts INTEGER NOT NULL DEFAULT 0,
  complete INTEGER NOT NULL DEFAULT 0,
  message_id TEXT,                    -- set once attached
  created_at INTEGER NOT NULL
);
CREATE INDEX files_message ON files (message_id);
CREATE INDEX files_pending ON files (created_at) WHERE message_id IS NULL;

CREATE TABLE file_parts (
  file_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  path TEXT NOT NULL,                 -- the part's bytes in the app's file system
  size INTEGER NOT NULL,              -- bytes
  PRIMARY KEY (file_id, n)
);
