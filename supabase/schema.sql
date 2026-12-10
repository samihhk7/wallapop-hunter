-- ============================================================
-- Wallapop Hunter - Supabase Schema
-- Run this in your Supabase SQL editor
-- ============================================================

-- ─────────────────────────────────────────
-- 1. SEARCH TABS
-- ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS search_tabs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  tab_id        TEXT NOT NULL,
  name          TEXT DEFAULT 'Search 1',
  keyword       TEXT DEFAULT '',
  must_include  TEXT DEFAULT '',
  min_price     TEXT DEFAULT '',
  max_price     TEXT DEFAULT '',
  depth         INT  DEFAULT 3,
  deep_scan     BOOLEAN DEFAULT true,
  search_mode   TEXT DEFAULT 'newest',
  view_mode     TEXT DEFAULT 'grid',
  items         JSONB DEFAULT '[]',
  last_scan     BIGINT DEFAULT 0,
  sort_order    INT DEFAULT 0,
  updated_at    TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(user_id, tab_id)
);

-- ─────────────────────────────────────────
-- 2. PRICE HISTORY
-- ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS history_items (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  url          TEXT NOT NULL,
  title        TEXT,
  first_price  FLOAT DEFAULT 0,
  last_price   FLOAT DEFAULT 0,
  lowest_price FLOAT DEFAULT 0,
  first_seen   BIGINT,
  last_seen    BIGINT,
  keywords     TEXT[] DEFAULT '{}',
  is_sold      BOOLEAN DEFAULT false,
  is_reserved  BOOLEAN DEFAULT false,
  price_drops  JSONB DEFAULT '[]',
  updated_at   TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(user_id, url)
);

-- ─────────────────────────────────────────
-- 3. WATCHLIST (Kanban)
-- ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS watchlist (
  id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id   UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  url       TEXT NOT NULL,
  title     TEXT,
  price     TEXT,
  image     TEXT,
  status    TEXT DEFAULT 'inbox',
  added_at  BIGINT,
  UNIQUE(user_id, url)
);

-- ─────────────────────────────────────────
-- 4. SCAN LOGS
-- ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS scan_logs (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  keyword      TEXT,
  timestamp    BIGINT,
  items_found  INT DEFAULT 0,
  price_drops  JSONB DEFAULT '[]',
  created_at   TIMESTAMPTZ DEFAULT NOW()
);

-- ─────────────────────────────────────────
-- 5. VAULT (Empire / CRM)
-- ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS vault_items (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  description    TEXT,
  date           TEXT,
  quarter        TEXT,
  units          INT DEFAULT 1,
  purchase_price FLOAT DEFAULT 0,
  parts          FLOAT DEFAULT 0,
  resell_price   FLOAT DEFAULT 0,
  profit         FLOAT DEFAULT 0,
  status         TEXT DEFAULT 'Pending',
  wallapop_url   TEXT,
  notes          TEXT,
  created_at     TIMESTAMPTZ DEFAULT NOW(),
  updated_at     TIMESTAMPTZ DEFAULT NOW()
);

-- ─────────────────────────────────────────
-- 6. USER SETTINGS  (one row per user)
-- ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS user_settings (
  user_id          UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  scan_settings    JSONB DEFAULT '{"waitBetweenScans":180,"reQueueInterval":300,"maxQueueSize":10,"batchSize":15,"batchDelay":2,"itemTimeout":30,"antiBanMode":true,"notifyOnCompletion":true,"notifyOnErrors":true,"notifyOnNewItems":true,"maxScansPerHour":300}',
  seller_blacklist TEXT[] DEFAULT '{}',
  visited_urls     TEXT[] DEFAULT '{}',
  weight_price     INT DEFAULT 40,
  weight_freshness INT DEFAULT 30,
  weight_demand    INT DEFAULT 30,
  mobile_quick_search JSONB DEFAULT '{}',
  updated_at       TIMESTAMPTZ DEFAULT NOW()
);

-- ============================================================
-- ROW LEVEL SECURITY
-- ============================================================
ALTER TABLE search_tabs    ENABLE ROW LEVEL SECURITY;
ALTER TABLE history_items  ENABLE ROW LEVEL SECURITY;
ALTER TABLE watchlist      ENABLE ROW LEVEL SECURITY;
ALTER TABLE scan_logs      ENABLE ROW LEVEL SECURITY;
ALTER TABLE vault_items    ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_settings  ENABLE ROW LEVEL SECURITY;

-- Each user can only see and modify their own rows
CREATE POLICY "Own search_tabs"   ON search_tabs   FOR ALL USING (auth.uid() = user_id);
CREATE POLICY "Own history_items" ON history_items FOR ALL USING (auth.uid() = user_id);
CREATE POLICY "Own watchlist"     ON watchlist     FOR ALL USING (auth.uid() = user_id);
CREATE POLICY "Own scan_logs"     ON scan_logs     FOR ALL USING (auth.uid() = user_id);
CREATE POLICY "Own vault_items"   ON vault_items   FOR ALL USING (auth.uid() = user_id);
CREATE POLICY "Own user_settings" ON user_settings FOR ALL USING (auth.uid() = user_id);

-- ============================================================
-- MIGRATIONS (safe to re-run; only applies if missing)
-- ============================================================
ALTER TABLE history_items ADD COLUMN IF NOT EXISTS is_reserved BOOLEAN DEFAULT false;
ALTER TABLE user_settings ADD COLUMN IF NOT EXISTS mobile_quick_search JSONB DEFAULT '{}';
ALTER TABLE watchlist     ADD COLUMN IF NOT EXISTS note TEXT DEFAULT '';
ALTER TABLE watchlist     ADD COLUMN IF NOT EXISTS tag  TEXT DEFAULT '';
ALTER TABLE watchlist     ADD COLUMN IF NOT EXISTS hunter_score FLOAT;
ALTER TABLE watchlist     ADD COLUMN IF NOT EXISTS seller_rating FLOAT;
ALTER TABLE watchlist     ADD COLUMN IF NOT EXISTS seller_reviews INT;
ALTER TABLE watchlist     ADD COLUMN IF NOT EXISTS views INT;
ALTER TABLE watchlist     ADD COLUMN IF NOT EXISTS likes INT;
-- Hunter -> Empire bridge: carries the scored/verified context of a buy into its
-- Vault record instead of just title/price/url.
ALTER TABLE vault_items   ADD COLUMN IF NOT EXISTS image TEXT;
ALTER TABLE vault_items   ADD COLUMN IF NOT EXISTS hunter_score FLOAT;
ALTER TABLE vault_items   ADD COLUMN IF NOT EXISTS seller_rating FLOAT;
ALTER TABLE vault_items   ADD COLUMN IF NOT EXISTS seller_reviews INT;
ALTER TABLE vault_items   ADD COLUMN IF NOT EXISTS views INT;
ALTER TABLE vault_items   ADD COLUMN IF NOT EXISTS likes INT;
-- Empire lot details (see supabase/migrations/2026-12-compusam-foundations.sql)
ALTER TABLE vault_items ADD COLUMN IF NOT EXISTS lot_id TEXT;
ALTER TABLE vault_items ADD COLUMN IF NOT EXISTS lot_name TEXT;
ALTER TABLE vault_items ADD COLUMN IF NOT EXISTS vendor TEXT;
ALTER TABLE vault_items ADD COLUMN IF NOT EXISTS lot_date TEXT;
ALTER TABLE vault_items ADD COLUMN IF NOT EXISTS lot_total_amount FLOAT;
