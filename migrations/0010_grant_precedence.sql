-- Unify private scopes into grants as `everyone = none` so access control
-- follows Vercel Board's specificity precedence (exact > longest subtree > /,
-- then individual > all-users > everyone) with `none` denials and narrowing.
-- The private_scopes table stays empty in schema so older archives restore cleanly.
INSERT OR IGNORE INTO grants (principal, scope, permission, granted_by, created_at)
SELECT 'everyone', scope, 'none', made_by, created_at FROM private_scopes;
DELETE FROM private_scopes;
