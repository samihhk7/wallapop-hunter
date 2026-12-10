-- ============================================================
-- CompuSam — the company's tables (Dec 2026)
-- Run once in the Supabase SQL editor. Safe to re-run.
--
-- The agents run on the Railway server with the service-role key (they bypass
-- RLS). The HQ desk in the app reads and updates these tables as the signed-in
-- owner, so every table is scoped by owner_id = auth.uid().
-- ============================================================

-- One row per owner: the goal, the house rules, Telegram link
CREATE TABLE IF NOT EXISTS compusam_company (
  owner_id          UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  monthly_goal      NUMERIC NOT NULL DEFAULT 1500,
  min_net_flip      NUMERIC NOT NULL DEFAULT 50,
  min_net_repair    NUMERIC NOT NULL DEFAULT 100,
  max_buy_price     NUMERIC NOT NULL DEFAULT 400,
  max_stock_value   NUMERIC NOT NULL DEFAULT 2500,  -- CompuSam's own commitments, not older Vault stock
  home_label        TEXT NOT NULL DEFAULT 'Madrid',
  home_lat          DOUBLE PRECISION NOT NULL DEFAULT 40.4168,
  home_lng          DOUBLE PRECISION NOT NULL DEFAULT -3.7038,
  max_pickup_km     NUMERIC NOT NULL DEFAULT 30,
  messages_per_day  INT NOT NULL DEFAULT 15,
  sell_costs        NUMERIC NOT NULL DEFAULT 8,   -- per resale: cleaning, packaging, a listing bump
  pickup_cost       NUMERIC NOT NULL DEFAULT 4,   -- per pickup stop: fuel / transport
  ship_buy_cost     NUMERIC NOT NULL DEFAULT 9,   -- buying with Wallapop shipping: shipping + buyer protection (rough)
  paused_agents     TEXT[] NOT NULL DEFAULT '{}',
  quiet_start_hour  INT NOT NULL DEFAULT 23,      -- Madrid time; no pings except big deals
  quiet_end_hour    INT NOT NULL DEFAULT 8,
  telegram_chat_id  TEXT,
  telegram_link_code TEXT NOT NULL DEFAULT substr(md5(random()::text), 1, 8),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Scout's saved searches
CREATE TABLE IF NOT EXISTS compusam_searches (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id    UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  keyword     TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'flip' CHECK (kind IN ('flip', 'repair')),
  min_price   NUMERIC,
  max_price   NUMERIC,
  active      BOOLEAN NOT NULL DEFAULT true,
  last_run_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (owner_id, keyword, kind)
);

-- Every listing the team has seen (candidates and price comparables)
CREATE TABLE IF NOT EXISTS compusam_listings (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id        UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  wallapop_id     TEXT NOT NULL,
  url             TEXT NOT NULL,
  title           TEXT,
  description     TEXT,
  price           NUMERIC,
  image           TEXT,
  seller_id       TEXT,
  city            TEXT,
  postal_code     TEXT,
  lat             DOUBLE PRECISION,
  lng             DOUBLE PRECISION,
  shippable       BOOLEAN,
  allows_shipping BOOLEAN,
  is_reserved     BOOLEAN NOT NULL DEFAULT false,
  listed_at       TIMESTAMPTZ,
  first_seen_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  search_id       UUID REFERENCES compusam_searches(id) ON DELETE SET NULL,
  kind            TEXT NOT NULL DEFAULT 'flip',     -- flip | repair | comp
  product_type    TEXT,                             -- iphone | macbook | generic
  model           TEXT,                             -- coarse group, e.g. "iphone 13"
  variant         TEXT,                             -- fine group, e.g. "iphone 13 128GB"
  condition       TEXT,                             -- working | broken
  status          TEXT NOT NULL DEFAULT 'new',      -- new | appraised | rejected | shortlisted | comp
  reject_reason   TEXT,
  UNIQUE (owner_id, wallapop_id)
);
CREATE INDEX IF NOT EXISTS compusam_listings_status_idx ON compusam_listings (owner_id, status);
CREATE INDEX IF NOT EXISTS compusam_listings_model_idx ON compusam_listings (owner_id, model, condition);

-- What the Appraiser / Fixer concluded about a listing
CREATE TABLE IF NOT EXISTS compusam_appraisals (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id         UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  listing_id       UUID NOT NULL UNIQUE REFERENCES compusam_listings(id) ON DELETE CASCADE,
  agent            TEXT NOT NULL,                 -- appraiser | fixer
  comparables      INT,
  comparable_label TEXT,
  market_price     NUMERIC,                       -- median of comparable working units
  resale_price     NUMERIC,                       -- what we'd list it at
  offer_price      NUMERIC,                       -- first offer
  walk_away_price  NUMERIC,                       -- most we'd pay and still clear the floor
  costs            NUMERIC,
  expected_net     NUMERIC,                       -- at the first offer
  repair           JSONB,                         -- {defect, part, part_cost, minutes, difficulty}
  confidence       TEXT,                          -- low | medium | high
  notes            TEXT[] NOT NULL DEFAULT '{}',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- A deal from first offer to sale
CREATE TABLE IF NOT EXISTS compusam_deals (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id         UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  listing_id       UUID NOT NULL REFERENCES compusam_listings(id) ON DELETE CASCADE,
  kind             TEXT NOT NULL DEFAULT 'flip',  -- flip | repair
  status           TEXT NOT NULL DEFAULT 'proposed',
                   -- proposed | offered | negotiating | accepted | bought | listed | sold | lost
  offer_price      NUMERIC,
  agreed_price     NUMERIC,
  walk_away_price  NUMERIC,
  resale_price     NUMERIC,
  expected_net     NUMERIC,
  logistics        TEXT,                          -- pickup | ship
  pickup_run_id    UUID,                          -- the pickup_run decision it belongs to
  vault_item_id    UUID REFERENCES vault_items(id) ON DELETE SET NULL,
  listed_at        TIMESTAMPTZ,
  listed_price     NUMERIC,
  sold_at          TIMESTAMPTZ,
  sold_price       NUMERIC,
  lost_reason      TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (owner_id, listing_id)
);
CREATE INDEX IF NOT EXISTS compusam_deals_status_idx ON compusam_deals (owner_id, status);

-- Your desk: everything waiting for a yes/no
CREATE TABLE IF NOT EXISTS compusam_decisions (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id            UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  kind                TEXT NOT NULL,              -- buy | repair | reply | pickup_run | ship | list | reprice
  agent               TEXT NOT NULL,
  deal_id             UUID REFERENCES compusam_deals(id) ON DELETE CASCADE,
  title               TEXT NOT NULL,
  summary             TEXT,
  payload             JSONB NOT NULL DEFAULT '{}',
  expected_net        NUMERIC,
  status              TEXT NOT NULL DEFAULT 'pending', -- pending | approved | skipped | done | expired
  processed           BOOLEAN NOT NULL DEFAULT false,  -- the team has acted on the answer
  notified            BOOLEAN NOT NULL DEFAULT false,  -- sent to Telegram
  telegram_message_id BIGINT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at          TIMESTAMPTZ,
  expires_at          TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS compusam_decisions_status_idx ON compusam_decisions (owner_id, status, processed);

-- The night-shift log
CREATE TABLE IF NOT EXISTS compusam_events (
  id         BIGSERIAL PRIMARY KEY,
  owner_id   UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  agent      TEXT NOT NULL,
  message    TEXT NOT NULL,
  data       JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS compusam_events_recent_idx ON compusam_events (owner_id, created_at DESC);

-- Each employee's heartbeat and numbers
CREATE TABLE IF NOT EXISTS compusam_agent_status (
  owner_id    UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  agent       TEXT NOT NULL,
  status_line TEXT,
  stats       JSONB NOT NULL DEFAULT '{}',
  last_run_at TIMESTAMPTZ,
  last_ok_at  TIMESTAMPTZ,
  last_error  TEXT,
  PRIMARY KEY (owner_id, agent)
);

-- ─── Row-level security ──────────────────────────────────────
ALTER TABLE compusam_company      ENABLE ROW LEVEL SECURITY;
ALTER TABLE compusam_searches     ENABLE ROW LEVEL SECURITY;
ALTER TABLE compusam_listings     ENABLE ROW LEVEL SECURITY;
ALTER TABLE compusam_appraisals   ENABLE ROW LEVEL SECURITY;
ALTER TABLE compusam_deals        ENABLE ROW LEVEL SECURITY;
ALTER TABLE compusam_decisions    ENABLE ROW LEVEL SECURITY;
ALTER TABLE compusam_events       ENABLE ROW LEVEL SECURITY;
ALTER TABLE compusam_agent_status ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['compusam_company','compusam_searches','compusam_listings','compusam_appraisals',
                           'compusam_deals','compusam_decisions','compusam_events','compusam_agent_status']
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'Own ' || t) THEN
      EXECUTE format('CREATE POLICY %I ON %I FOR ALL USING ((select auth.uid()) = owner_id) WITH CHECK ((select auth.uid()) = owner_id)',
                     'Own ' || t, t);
    END IF;
  END LOOP;
END $$;

-- ─── Seed the company for existing accounts ──────────────────
INSERT INTO compusam_company (owner_id)
SELECT id FROM auth.users
ON CONFLICT (owner_id) DO NOTHING;

-- Starting searches. Flips: liquid products that resell fast. Repairs: listings
-- that are usually an easy fix (screen, battery) rather than board-level work.
INSERT INTO compusam_searches (owner_id, keyword, kind, min_price, max_price)
SELECT c.owner_id, s.keyword, s.kind, s.min_price, s.max_price
FROM compusam_company c
CROSS JOIN (VALUES
  ('iphone 12',             'flip',   120, 330),
  ('iphone 12 pro',         'flip',   150, 380),
  ('iphone 13',             'flip',   180, 420),
  ('iphone 13 pro',         'flip',   250, 460),
  ('iphone 14',             'flip',   250, 460),
  ('ipad 9',                'flip',    90, 300),
  ('ipad air',              'flip',   120, 420),
  ('airpods pro 2',         'flip',    60, 200),
  ('nintendo switch oled',  'flip',   120, 300),
  ('steam deck',            'flip',   150, 420),
  ('ps5',                   'flip',   180, 420),
  ('macbook air m1',        'flip',   250, 460),
  ('macbook air m2',        'flip',   350, 460),
  ('macbook pro m1',        'flip',   350, 460),
  ('macbook pantalla rota', 'repair',  60, 400),
  ('macbook para piezas',   'repair',  40, 350),
  ('iphone pantalla rota',  'repair',  40, 350),
  ('iphone bateria',        'repair',  60, 350),
  ('thinkpad para piezas',  'repair',  20, 200)
) AS s(keyword, kind, min_price, max_price)
ON CONFLICT (owner_id, keyword, kind) DO NOTHING;
