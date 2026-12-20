-- How far each inbox's change log has been pruned. A cursor older than its
-- actor's floor may have missed changes, so `inbox.wait` fails it with
-- `cursor_expired` instead of skipping them silently.
CREATE TABLE inbox_floors (
  actor TEXT PRIMARY KEY NOT NULL,
  seq INTEGER NOT NULL                -- the newest change seq that was pruned
);
