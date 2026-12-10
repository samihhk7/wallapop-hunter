-- ============================================================
-- CompuSam foundations (Dec 2026)
-- Run once in the Supabase SQL editor BEFORE deploying the matching code.
-- Safe to re-run: every statement is IF NOT EXISTS.
-- ============================================================

-- Empire lot details (multi-unit purchases). The app has always had these fields
-- in its form, but there were no columns, so they were lost on every reload.
ALTER TABLE vault_items ADD COLUMN IF NOT EXISTS lot_id TEXT;
ALTER TABLE vault_items ADD COLUMN IF NOT EXISTS lot_name TEXT;
ALTER TABLE vault_items ADD COLUMN IF NOT EXISTS vendor TEXT;
ALTER TABLE vault_items ADD COLUMN IF NOT EXISTS lot_date TEXT;
ALTER TABLE vault_items ADD COLUMN IF NOT EXISTS lot_total_amount FLOAT;

-- ------------------------------------------------------------
-- OPTIONAL CHECK (read-only): rows that look duplicated by the old
-- "saved without an id" bug. Review the list before deleting anything.
-- ------------------------------------------------------------
-- SELECT description, date, purchase_price, COUNT(*) AS copies,
--        array_agg(id ORDER BY created_at) AS ids
-- FROM vault_items
-- GROUP BY description, date, purchase_price
-- HAVING COUNT(*) > 1
-- ORDER BY copies DESC;
