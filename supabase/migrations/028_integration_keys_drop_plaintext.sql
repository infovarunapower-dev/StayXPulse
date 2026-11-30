-- ═══════════════════════════════════════════════════════════════════════════
--  028 — run ONLY after the code that reads token_hash is live (027 first).
--  Removes the plain-text copies of the old keys. They keep working through
--  token_hash. Check first:  select count(*) from integration_tokens
--                            where token is not null and token_hash is null;  → 0
-- ═══════════════════════════════════════════════════════════════════════════

UPDATE integration_tokens SET token = NULL WHERE token IS NOT NULL AND token_hash IS NOT NULL;
