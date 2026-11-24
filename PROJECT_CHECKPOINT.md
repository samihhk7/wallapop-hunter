# Wallapop Hunter — Project Checkpoint

This file exists so that any agent (or human) picking this project up cold — after a
lost session, on a new machine, whatever — can reconstruct the full picture without
re-deriving it from scratch. Last updated: 2026-11-24.

## What it is

Two tools fused into one app:
- **Hunter** — scans Wallapop for deals, scores them (0–10, "Hunter Score"), tracks
  price history over time, and has a Kanban-style pinboard ("Watchlist": inbox →
  negotiating → bought) for deals you're considering.
- **Empire** — a CRM/vault for what you actually bought: cost, resale price, profit,
  status. Pinning a Watchlist item and moving it to "bought" carries its Hunter
  context (score, seller rating, views/likes) into the Vault record.

They were originally two separate projects; commit `6e70bd1` (2026-08-27) fused them.

## Architecture — three independently hosted pieces

Not one deploy — three, and they can fail independently. The frontend being up does
**not** mean search works; always check all three when something's "broken".

1. **Frontend — Vercel** — `https://wallapop-hunter.vercel.app`
   React 18 + TypeScript + Vite + Tailwind. Static build, no server code.
   Entry: `src/main.tsx` → `src/renderer/App.tsx` (~4,950 lines, the whole desktop UI
   lives here as one component).

2. **API — Railway** — `https://wallapop-hunter-api-production.up.railway.app`
   Express server, `server/server.js` (~380 lines). Verifies the Supabase JWT on
   every request (`Authorization: Bearer <token>`), then talks to Wallapop directly.
   Requires a **paid Railway plan** (Hobby, $5/mo) — the free trial credit runs out
   ~30 days after first deploy and the service gets suspended silently (no email,
   just stops responding). Health check: `GET /health` → `{"ok":true}` when alive;
   a 404 `{"message":"Application not found"}` with header `x-railway-fallback: true`
   means the service isn't running — check Railway dashboard billing/suspension,
   don't assume it's a code bug.
   Dashboard: railway.app/dashboard → project "Wallapop Hunter scraper CDN blocks" →
   service "wallapop-hunter-api".

3. **Database + Auth — Supabase** — project ref `cjuzfqgdbgctqufznyoy`
   (`https://cjuzfqgdbgctqufznyoy.supabase.co`). Postgres with row-level security
   (every table scoped by `auth.uid() = user_id`), email/password auth
   (`src/components/auth/AuthScreen.tsx`). Frontend talks to Supabase **directly**
   via `@supabase/supabase-js` (`src/lib/db.ts`) using the anon key + RLS — Railway
   is only in the loop for scraping, not for regular data reads/writes.
   **Free-tier auto-pause:** Supabase pauses free-tier projects after a period of
   inactivity. A paused project's hostname stops resolving in DNS entirely (confirmed
   via an independent DoH query returning NXDOMAIN — not a local network issue), so
   every Supabase call (including login) fails outright. Data is NOT lost on pause —
   Supabase's own pause notice says data/backups stay safe and the project is
   resumable from the dashboard for a long window (our 2026-11-12 pause was
   resumable until 2027-12-09). Fix: open supabase.com/dashboard → the project will
   show "Project is paused" → click **Resume project**; takes a minute or two.
   To stop this recurring: Supabase Pro ($25/mo) removes auto-pausing, same tradeoff
   as Railway's Hobby plan for the API side.

### Env vars
- Frontend (`.env.local`, and set in Vercel project settings):
  `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_API_URL`
- Server (`server/.env`, and set in Railway service variables):
  `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `FRONTEND_URL`, `PORT`

Changing either the Vercel domain or the Railway domain requires updating the other
side's env var (`VITE_API_URL` / `FRONTEND_URL`) plus Supabase Auth → URL
Configuration if using auth redirects.

## How scraping works

Originally used Puppeteer (headless Chrome) — got CDN-blocked on Railway's cloud IP
("request could not be satisfied"). Replaced (`ef278fe` → `b41152c`, 2026-08-25)
with direct calls to Wallapop's own APIs — no browser automation at all now:

- **Search:** `GET https://api.wallapop.com/api/v3/search` — cursor-paginated via a
  signed `next_page` token from `meta.next_page`.
- **Per-item detail** (views, likes, reserved/sold status, seller rating): fetches
  the real item HTML page and parses the embedded `__NEXT_DATA__` Next.js JSON blob.
  A plain GET here isn't CDN-blocked the way Puppeteer navigation was.
- **Accessory filter:** `isAccessoryListing()` in `server/server.js` strips cases,
  chargers, screen protectors, etc. from results using word-boundary regex against a
  Spanish/English keyword list — skipped if the search itself is clearly for an
  accessory (e.g. "funda iphone 13").
- **Deep scan:** fetches item detail for every result, 8 at a time (`p-limit`).
  Flags an item `is_hot` if `views > 50 || likes > 3 || reserved`.

Routes: `GET /api/scrape` (SSE-streamed progress), `GET /api/scrape-simple` (plain
JSON), `POST /api/verify-items` (re-checks real status of items that vanished from a
re-scan — a keyword search never returns reserved items, so "disappeared" doesn't
necessarily mean gone), `POST /api/scan/cancel`, `GET /health`.

## Hunter Score

`computeHunterScores()` in `src/renderer/App.tsx` blends price, freshness, and
demand signals into a 0–10 score per item. Weights are user-adjustable in Settings
(`weight_price` / `weight_freshness` / `weight_demand`, default 40/30/30, stored in
`user_settings`).

## Data model (`supabase/schema.sql`)

6 tables, all RLS-scoped to `auth.uid() = user_id`:

| Table | Purpose |
|---|---|
| `search_tabs` | Desktop's saved search tabs — keyword, filters, depth, cached results |
| `history_items` | Price history per listing URL, price-drop log |
| `watchlist` | Pinned items, Kanban status (`inbox` / `negotiating` / `bought`) |
| `scan_logs` | Scan run history (last 50 shown) |
| `vault_items` | Empire's bought-items ledger (cost, resale, profit, status) |
| `user_settings` | One row/user: scan tuning, seller blacklist, score weights, **and** the mobile quick-search session (`mobile_quick_search` JSONB) |

Note: `CREATE POLICY` statements in `schema.sql` aren't idempotent — re-running the
whole file on an existing DB fails on those lines (the `ALTER TABLE ... ADD COLUMN
IF NOT EXISTS` migrations below them are fine to re-run).

## Incident history

All dates are when the fix landed, oldest first.

1. **`search_tabs` wiped on reload** (`bf18360`, 2026-08-28) — `saveSearchTabs()`
   upserted, then deleted every tab *not* in whatever list it was called with, no
   guard. If tabs ever loaded back empty (slow/failed request right after page
   load), local state fell back to one blank default tab, and the very next
   debounced save wiped the whole table. Real user data lost — no recovery path
   existed (no local backups by design, no Supabase PITR enabled).

2. **Debounced saves lost on quick reload** (`da6b86a`, 2026-08-28) — pending
   500ms–1.5s debounced saves now flush immediately on `beforeunload` /
   `visibilitychange`.

3. **Pins silently failing to save** (`1a0e2d6`, 2026-08-28) — the pin payload sent
   both `hunterScore` (camelCase) and `hunter_score` (snake_case) — Supabase/
   PostgREST rejects an entire insert if any key isn't a real column, so every pin
   since the "Rich Vault Records" feature landed succeeded only in the UI
   (optimistic update) and silently reverted on reload.

4. **Railway billing lapse** (2026-09-28, not a code issue) — free trial credit
   expired ~30 days after first deploy, API suspended, search broken while the
   Vercel frontend kept working fine (it's static — nothing there depends on
   Railway). Fixed by upgrading to Railway's Hobby plan.

5. **Desktop tabs still disappearing after (1)–(2), while mobile's recent-searches
   never did** (fixed 2026-09-28, this session) — `saveSearchTabs()`'s "delete
   whatever's not in this call's tab list" step was only guarded against a fully
   *empty* list, not a partial/stale one. With more than one browser tab/window of
   the app open (very plausible on desktop — an old background tab left open from
   earlier), an older window's stale, shorter local tab list would get saved
   (triggered by anything — typing, alt-tabbing away) and its delete-diff step would
   remove tabs a *newer* window had just opened. Mobile's `mobile_quick_search` is a
   single merge-upsert field with no delete step at all, so it was structurally
   immune to this class of bug — which is exactly why it kept working while desktop
   tabs didn't. **Fix:** removed the delete-diff step from `saveSearchTabs()`
   entirely; tab deletion is now explicit only — `db.deleteSearchTab(id)` is called
   directly from `handleCloseTab()`, the same pattern `watchlist` and `vault_items`
   already used safely.

6. **Supabase free-tier pause broke login** (2026-11-12 → 2026-11-24, not a code
   issue) — reported as "website sends me to login page, then says login failed."
   Root cause: the Supabase project had auto-paused from inactivity, so its hostname
   (`cjuzfqgdbgctqufznyoy.supabase.co`) stopped resolving in DNS — confirmed via an
   independent DNS-over-HTTPS query (NXDOMAIN), ruling out a local network issue.
   Every `supabase.auth.signInWithPassword()` call failed outright (couldn't even
   reach the server), which the app surfaces as a generic "login failed" and bounces
   back to the login screen. Not the same failure mode as the Railway billing lapse
   (incident 4) — a *paused* project still normally resolves and returns a "paused"
   page; this was a full DNS NXDOMAIN, which is what tipped us off this needed
   checking in the dashboard rather than assumed deleted. Confirmed via Supabase's
   own pause screen: data/backups intact, resumable until 2027-12-09. Fixed by
   clicking **Resume project** in the Supabase dashboard — no code or schema changes
   needed.
   **Diagnostic pattern for next time:** if login/search fails with everything
   looking fine in the code, check DNS resolution of the Supabase project hostname
   independently (e.g. `curl -s "https://dns.google/resolve?name=<project-ref>.supabase.co&type=A"`)
   before assuming a code bug — `"Status":3` in that response means NXDOMAIN, i.e.
   the project is paused or deleted, not a code issue.

## Known issues not yet fixed

- **`public/INVESTMENTSXMAIN.csv`** — 96 rows of real purchase/resale/profit data,
  committed to git and publicly served at
  `wallapop-hunter.vercel.app/INVESTMENTSXMAIN.csv`. Anyone with the URL can see
  actual margins. A duplicate copy also sits in `src/components/vault/`.
- **`server/nixpacks.toml`** still installs Chromium and sets Puppeteer env vars
  Railway doesn't need anymore — the scraper stopped using Puppeteer back in
  `ef278fe`/`b41152c`. Dead weight slowing down Railway builds.
- **Electron leftovers** — `electron/`, `src/main/`, `electron-builder.json5`, and an
  ~80MB `dist-electron/` are unused by the web app, left over from before the
  Electron→web conversion (`57db3c7`, 2026-08-24).
- **Duplicate components** — `Dashboard` and `StockOverview` exist in both
  `src/components/tracker/` and `src/components/vault/`.
- **No rate limiting on the API** beyond per-request caps (`depth` clamped to ≤5,
  `/api/verify-items` clamped to ≤200 URLs) — any logged-in user could hammer
  Wallapop from the Railway IP.

## Where to look for what

- Desktop UI + all app logic: `src/renderer/App.tsx`
- Mobile quick-search UI: same file, mobile-specific state (`mobileKeyword` etc.),
  synced via `user_settings.mobile_quick_search` (commit `cf37743` moved this off
  device-local `localStorage` onto Supabase so it follows the account across
  devices).
- All Supabase reads/writes: `src/lib/db.ts`
- Supabase client init: `src/lib/supabase.ts`
- Scraping + accessory filter: `server/server.js`
- Auth screen: `src/components/auth/AuthScreen.tsx`
- DB schema + RLS policies: `supabase/schema.sql`
