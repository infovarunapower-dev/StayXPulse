-- ═══════════════════════════════════════════════════════════════════════════
--  027 — HMX integration keys: stored as a hash, plus "last used"
--
--  • token_hash   sha256(hex) of the key. The feed looks keys up by this.
--  • token_last4  shown on the hotel's Integrations → HMX page.
--  • last_used_at feed status line ("Connected · last order check …").
--  • revoked_at   when a key was regenerated or switched off.
--  • token becomes nullable: keys made from the page are never stored in
--    plain text. Existing keys get their hash here and keep working.
--
--  Purely additive: the old code still reads `token`, which is left as is.
--  028 clears the plain-text copies once the new code is live.
-- ═══════════════════════════════════════════════════════════════════════════

ALTER TABLE integration_tokens
  ADD COLUMN IF NOT EXISTS token_hash   text,
  ADD COLUMN IF NOT EXISTS token_last4  text,
  ADD COLUMN IF NOT EXISTS last_used_at timestamptz,
  ADD COLUMN IF NOT EXISTS revoked_at   timestamptz;

ALTER TABLE integration_tokens ALTER COLUMN token DROP NOT NULL;

UPDATE integration_tokens
   SET token_hash  = encode(sha256(convert_to(token, 'UTF8')), 'hex'),
       token_last4 = right(token, 4)
 WHERE token IS NOT NULL AND token_hash IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS integration_tokens_token_hash_key ON integration_tokens (token_hash);
CREATE INDEX IF NOT EXISTS integration_tokens_hotel_idx ON integration_tokens (hotel_id, mode, is_active);

NOTIFY pgrst, 'reload schema';
