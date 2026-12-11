-- ============================================================
-- CompuSam — auto-send from your own Chrome (Dec 2026). Safe to re-run.
-- The CompuSam Chrome extension sends the messages you approved with
-- "Auto-send", from your logged-in Wallapop account, one at a time.
-- ============================================================

-- Per-decision send state: queued → sent | failed | dry_run
ALTER TABLE compusam_decisions ADD COLUMN IF NOT EXISTS send_status TEXT;
ALTER TABLE compusam_decisions ADD COLUMN IF NOT EXISTS send_error  TEXT;
ALTER TABLE compusam_decisions ADD COLUMN IF NOT EXISTS sent_at     TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS compusam_decisions_send_idx ON compusam_decisions (owner_id, send_status);

-- The key you paste into the extension once (HQ › Settings shows it; regenerate any time)
ALTER TABLE compusam_company ADD COLUMN IF NOT EXISTS send_key TEXT
  DEFAULT replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
UPDATE compusam_company
  SET send_key = replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '')
  WHERE send_key IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS compusam_company_send_key_idx ON compusam_company (send_key);
