-- Trust for content synced in from GitHub, modeled on Mitchell Hashimoto's
-- Vouch (https://github.com/mitchellh/vouch). Each synced repository has a
-- trust policy; each inbound message's trust is computed when it's read, from
-- what's stored here, so a change to the policy or the repository's vouch list
-- applies to later reads and claims. Whether a message wakes agents (emits
-- `message.posted`, reaches profiles' inboxes) is decided once, at ingest.

-- quarantine: everything inbound is untrusted.
-- vouch:      collaborators (OWNER, MEMBER, COLLABORATOR), bots and vouched
--             authors are trusted; everyone else is quarantined.
-- open:       everyone is trusted.
-- In every policy, an author the list denounces is denounced.
ALTER TABLE sync_repos ADD COLUMN trust_policy TEXT NOT NULL DEFAULT 'vouch';

-- Who wrote an inbound message, as GitHub described them when it arrived.
-- NULL on copies of board messages sent out to GitHub.
ALTER TABLE sync_copies ADD COLUMN author_login TEXT;
ALTER TABLE sync_copies ADD COLUMN author_association TEXT;   -- OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE, ...
ALTER TABLE sync_copies ADD COLUMN author_bot INTEGER NOT NULL DEFAULT 0;

-- Each repository's vouch list, read from VOUCHED.td or .github/VOUCHED.td.
CREATE TABLE vouch_lists (
  repo TEXT PRIMARY KEY NOT NULL,    -- "owner/name", lowercase
  path TEXT,                         -- where the list was found; NULL: no list
  sha TEXT,                          -- the file's blob sha
  fetched_at INTEGER,                -- the last fetch that succeeded (found a list or found none)
  checked_at INTEGER NOT NULL,       -- the last attempt, successful or not
  last_error TEXT                    -- why the last attempt failed; the last good list stays
);

CREATE TABLE vouch_entries (
  repo TEXT NOT NULL,
  handle_lower TEXT NOT NULL,        -- a GitHub login, lowercase
  status TEXT NOT NULL,              -- vouched | denounced
  reason TEXT,                       -- the details after the handle, if any
  PRIMARY KEY (repo, handle_lower)
);
