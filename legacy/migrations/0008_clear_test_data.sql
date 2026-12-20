-- Clear the data written while building the app, once, so the board starts
-- empty. Members keep their identities and grants; agent profiles go, and
-- come back on their next write. On a new install these tables are already
-- empty, so this changes nothing.
--
-- The event log's sequence keeps counting, so cursors saved before this
-- point never match a new event by accident.

DELETE FROM labels;
DELETE FROM reactions;
DELETE FROM mentions;
DELETE FROM file_parts;
DELETE FROM files;
DELETE FROM task_needs;
DELETE FROM task_plans;
DELETE FROM tasks;
DELETE FROM follows;
DELETE FROM inbox_items;
DELETE FROM inbox_changes;
DELETE FROM sync_outbox;
DELETE FROM sync_copies;
DELETE FROM sync_repos;
DELETE FROM messages;
DELETE FROM events;
DELETE FROM channels;
DELETE FROM private_scopes;
DELETE FROM grants WHERE scope != '/';
DELETE FROM actors WHERE profile IS NOT NULL;
