# Wallapop Hunter — Project Checkpoint

This file exists so that any agent (or human) picking this project up cold — after a
lost session, on a new machine, whatever — can reconstruct the full picture without
re-deriving it from scratch. Last updated: 2026-12-10.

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
   Dashboard: railway.com/dashboard → project "wallapop-hunter-api" → service
   "wallapop-hunter-api". Deploys automatically from GitHub `main` (root `/server`),
   region EU West, since 2026-12-10.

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

## CompuSam foundations (2026-12-10, branch `compusam/foundations`)

The Empire is being rebuilt as **CompuSam** — a team of AI employees that hunt,
value, negotiate and organise pickups around the clock while you only approve.
Plan and progress: `COMPUSAM_CHECKLIST.md`. Concept: https://claude.ai/artifact/PhBxkLvJa9EDAP891EsYrR

Fixed before any agent runs 24/7:
- **Empire deletes now reach Supabase** (`deleteInvestment`, "Delete all data"); they
  used to only leave the screen and came back on reload.
- **Every Vault item gets an id at creation** (`db.newVaultId()`). Items without one
  made whole save batches fail (null primary key) or got re-inserted on every autosave.
  Lot fields now persist — **needs `supabase/migrations/2026-12-compusam-foundations.sql`
  run first** (until then, only items with lot details fail to save).
- **History loads past 1,000 rows** (paged) and only touched rows are saved; brand-new
  rows use insert-only so a half-failed load can't overwrite a listing's first price.
- **Ghost verification and price-drop alerts actually run.** They were collected inside a
  `setHistory(prev => …)` updater that React runs later, so the lists read right after it
  were always empty. History updates now go through `historyRef` + `commitHistory()`.
- **DB errors are visible** — `db.reportDbError()` → red box bottom-right (App) / banner
  (Empire). A "can't reach the database" message hints at a paused Supabase project.
- **`INVESTMENTSXMAIN.csv` removed** from `public/` and `src/components/vault/`; CSVs in
  `public/` are git-ignored. Old Vercel deployment URLs may still serve it.
- **API:** `/api/verify-items` only fetches Wallapop item links (it fetched any URL);
  every Wallapop call has a timeout, retries with back-off, a 30 s pause after a 429 and a
  global cap of 6 in flight (`server/wallapop.js`); scans stop when the client leaves —
  detected on `res` 'close', because `req` 'close' fires as soon as the request is read
  on current Node; auth middleware can't hang on a Supabase outage.
- **Hunter Score** moved to `src/lib/scoring.ts`: price compared within the same
  model/storage/condition (broken vs broken), suspicious only below half the median,
  freshness from each listing's real age (`created_at` from the API), weights and
  seller blacklist apply immediately.
- Tests: `npm test` (scoring) and `cd server && npm test` (Wallapop client).

## CompuSam — the agents (2026-12-10)

Seven employees run inside the Railway API process when `COMPUSAM_ENABLED=true`
(`server/compusam/index.js` starts them; each has its own timer and writes a heartbeat
to `compusam_agent_status`). They use the service-role client, so **every query filters
by `owner_id` itself**. Goal and house rules live in `compusam_company` (goal €1,500).

| Employee | File | Every | Does |
|---|---|---|---|
| Scout | `agents/scout.js` | 60 s | 2 saved searches per tick, newest first, Spain mainland only |
| Appraiser | `agents/appraiser.js` | 30 s | working listings → market from comparables → offer / walk-away → shortlist |
| Fixer | `agents/fixer.js` | 45 s | broken listings → `repairs.js` catalog → shortlist if repaired flip clears €100 |
| Closer | `agents/closer.js` | 30 s | shortlist → deal + offer card with Spanish message; expiries; acts on answers |
| Dispatch | `agents/dispatch.js` | 2 min | accepted deals → pickup run (nearest-first) or "buy with shipping" |
| Lister | `agents/lister.js` | 2 min | bought → Vault item + listing card; −5 % after 9 days unsold |
| Ledger | `agents/ledger.js` | 5 min | month profit vs goal, pace, stock, pipeline; 07:30 summary; tidy-up |

Flow of a deal: `proposed` (card on desk) → `offered` (you approved + sent) → `negotiating`
→ `accepted` → `ready` / `repairing` → `listed` → `sold` (or `lost`). Steps only you know
(seller said yes, countered, bought, repaired, sold) are buttons in HQ › Deals and in
Telegram; both call `server/compusam/actions.js` via `POST /api/compusam/deals/:id`.
Decisions are answered via `POST /api/compusam/decisions/:id`.

**Messages are never sent automatically.** Approving copies the drafted message and opens
the listing; you press send in Wallapop (protects your selling account).

Pure, tested logic: `valuation.js`, `repairs.js`, `negotiation.js`, `routing.js`, `money.js`
(`server/test/compusam.test.js`). Railway env: `COMPUSAM_ENABLED`, `TELEGRAM_BOT_TOKEN`
(optional), plus the existing `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `FRONTEND_URL`.

## Known issues not yet fixed

- **Electron leftovers** — `electron/`, `src/main/`, `electron-builder.json5`, and an
  ~80MB `dist-electron/` are unused by the web app, left over from before the
  Electron→web conversion (`57db3c7`, 2026-08-24).
- **Duplicate components** — `Dashboard` and `StockOverview` exist in both
  `src/components/tracker/` and `src/components/vault/` (only `tracker/` is used).
- **No per-user rate limit on the API** beyond per-request caps (`depth` ≤5,
  `/api/verify-items` ≤200 URLs) and the global in-flight cap. Turn off public sign-ups
  in Supabase so only you can log in.
- Railway now deploys from GitHub (`main`, root `/server`) in EU West (changed 2026-12-10).

## Where to look for what

- Desktop UI + all app logic: `src/renderer/App.tsx`
- Mobile quick-search UI: same file, mobile-specific state (`mobileKeyword` etc.),
  synced via `user_settings.mobile_quick_search` (commit `cf37743` moved this off
  device-local `localStorage` onto Supabase so it follows the account across
  devices).
- All Supabase reads/writes: `src/lib/db.ts`
- Supabase client init: `src/lib/supabase.ts`
- API routes: `server/server.js`; Wallapop client + accessory filter + URL guard: `server/wallapop.js`
- Hunter Score (pure, tested): `src/lib/scoring.ts`
- Auth screen: `src/components/auth/AuthScreen.tsx`
- DB schema + RLS policies: `supabase/schema.sql`
