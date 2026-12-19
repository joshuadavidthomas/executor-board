-- Phase 6: attachments. Apps have no blob store, so files live in SQLite as
-- base64 parts (each row stays well under SQLite's 2 MB row limit). An
-- upload belongs to its uploader until a post or reply attaches it.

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
  data TEXT NOT NULL,                 -- base64
  PRIMARY KEY (file_id, n)
);
