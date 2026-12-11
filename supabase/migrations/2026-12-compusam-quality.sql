-- ============================================================
-- CompuSam — deal quality (Dec 2026). Safe to re-run.
-- Adds the ranking score and sell-speed estimate to appraisals.
-- ============================================================
ALTER TABLE compusam_appraisals ADD COLUMN IF NOT EXISTS score        NUMERIC;
ALTER TABLE compusam_appraisals ADD COLUMN IF NOT EXISTS liquidity    TEXT;   -- fast | normal | slow
ALTER TABLE compusam_appraisals ADD COLUMN IF NOT EXISTS days_to_sell INT;
CREATE INDEX IF NOT EXISTS compusam_appraisals_score_idx ON compusam_appraisals (owner_id, score DESC);
