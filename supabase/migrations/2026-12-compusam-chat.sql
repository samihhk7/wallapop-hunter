-- ============================================================
-- CompuSam — team chat and hidden gems (Dec 2026). Safe to re-run.
--
-- The team chat: you and the eight employees in one conversation (HQ › Team
-- chat). Orders you give there that stay in force (skip listings that mention X,
-- tell the inbox Y, focus on Z) live on the company row as `orders`.
-- Listings remember the first price seen, so a seller cutting the price shows.
-- ============================================================

CREATE TABLE IF NOT EXISTS compusam_chat (
  id          BIGSERIAL PRIMARY KEY,
  owner_id    UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  author      TEXT NOT NULL,                   -- 'you' or an employee: scout, appraiser, …
  text        TEXT NOT NULL,
  data        JSONB,                           -- orders carried out (with what undoes them), report kind
  cost_usd    NUMERIC NOT NULL DEFAULT 0,      -- AI cost of this reply (shares the inbox's monthly budget)
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS compusam_chat_recent_idx ON compusam_chat (owner_id, created_at DESC);

-- Standing orders from the team chat: { avoid: [], inbox: [], focus: [], added_searches: [] }
ALTER TABLE compusam_company  ADD COLUMN IF NOT EXISTS orders      JSONB NOT NULL DEFAULT '{}'::jsonb;
-- The first price a listing was seen at (set when the seller cuts it)
ALTER TABLE compusam_listings ADD COLUMN IF NOT EXISTS first_price NUMERIC;

ALTER TABLE compusam_chat ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'compusam_chat' AND policyname = 'Own compusam_chat') THEN
    CREATE POLICY "Own compusam_chat" ON compusam_chat FOR ALL
      USING ((select auth.uid()) = owner_id) WITH CHECK ((select auth.uid()) = owner_id);
  END IF;
END $$;
