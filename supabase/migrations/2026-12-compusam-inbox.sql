-- ============================================================
-- CompuSam — the team runs your Wallapop inbox (Dec 2026). Safe to re-run.
--
-- The Chrome extension reads your Wallapop inbox and hands new messages to the
-- server; the team answers buyers and sellers within your price limits, chases
-- sellers who go quiet, and sends you only what it shouldn't decide alone.
-- ============================================================

-- One row per Wallapop conversation
CREATE TABLE IF NOT EXISTS compusam_conversations (
  owner_id         UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  hash             TEXT NOT NULL,                  -- Wallapop's conversation id
  item_hash        TEXT,
  item_title       TEXT,
  item_price       NUMERIC,
  item_status      TEXT,                           -- published | reserved | sold | unpublished
  item_slug        TEXT,
  item_description TEXT,
  is_mine          BOOLEAN NOT NULL DEFAULT false, -- true: a buyer asking about YOUR listing
  with_name        TEXT,
  deal_id          UUID REFERENCES compusam_deals(id) ON DELETE SET NULL,
  mode             TEXT NOT NULL DEFAULT 'auto',   -- auto | you (you answer this chat yourself)
  needs_reply      BOOLEAN NOT NULL DEFAULT false,
  handled_msg_id   TEXT,                           -- newest incoming message the team has dealt with
  last_in_at       TIMESTAMPTZ,
  last_out_at      TIMESTAMPTZ,
  nudges           INT NOT NULL DEFAULT 0,
  floor_price      NUMERIC,                        -- selling: lowest you'll go (default: price × sell_floor_pct)
  note             TEXT,                           -- the team's last note on this chat
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner_id, hash)
);
CREATE INDEX IF NOT EXISTS compusam_conversations_reply_idx ON compusam_conversations (owner_id, needs_reply);
CREATE INDEX IF NOT EXISTS compusam_conversations_recent_idx ON compusam_conversations (owner_id, updated_at DESC);

-- The messages in those conversations
CREATE TABLE IF NOT EXISTS compusam_messages (
  owner_id  UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  id        TEXT NOT NULL,                         -- Wallapop's message id
  conv_hash TEXT NOT NULL,
  from_self BOOLEAN NOT NULL,
  type      TEXT,
  text      TEXT,
  sent_at   TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (owner_id, id)
);
CREATE INDEX IF NOT EXISTS compusam_messages_conv_idx ON compusam_messages (owner_id, conv_hash, sent_at DESC);

-- House rules
ALTER TABLE compusam_company ADD COLUMN IF NOT EXISTS autopilot_offers BOOLEAN NOT NULL DEFAULT true;  -- offers go out without asking
ALTER TABLE compusam_company ADD COLUMN IF NOT EXISTS inbox_autopilot  BOOLEAN NOT NULL DEFAULT true;  -- the team answers your chats
ALTER TABLE compusam_company ADD COLUMN IF NOT EXISTS sell_floor_pct   NUMERIC NOT NULL DEFAULT 0.9;   -- selling: lowest price, share of the listed price
ALTER TABLE compusam_company ADD COLUMN IF NOT EXISTS ext_seen_at      TIMESTAMPTZ;                    -- the Chrome extension last checked in
ALTER TABLE compusam_company ADD COLUMN IF NOT EXISTS ext_live         BOOLEAN NOT NULL DEFAULT false; -- …and was sending for real (not dry run)

-- messages_per_day now means NEW OFFERS per day; replies and follow-ups are unlimited
UPDATE compusam_company SET messages_per_day = 30 WHERE messages_per_day < 30;

ALTER TABLE compusam_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE compusam_messages      ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['compusam_conversations','compusam_messages']
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'Own ' || t) THEN
      EXECUTE format('CREATE POLICY %I ON %I FOR ALL USING ((select auth.uid()) = owner_id) WITH CHECK ((select auth.uid()) = owner_id)',
                     'Own ' || t, t);
    END IF;
  END LOOP;
END $$;
