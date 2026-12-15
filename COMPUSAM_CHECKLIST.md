# CompuSam — build checklist

The Empire, reimagined as a company of AI employees that hunt, value, negotiate and
organise pickups around the clock. You only approve.
Target: **€1,500 net profit a month** (~24 flips at ~€62 net, ~6 a week).
Concept prototype: https://claude.ai/artifact/PhBxkLvJa9EDAP891EsYrR

Legend: `[x]` done · `[ ]` to do · **(you)** = needs you (an account, a sign-in, or a decision)

---

## Phase 0 — Setup
- [x] Repo cloned on the second PC (`C:\Users\samih\code\wallapop-hunter`)
- [x] `npm install` + `npm run build` pass (baseline)

## Phase 1 — Foundations

### Data you can't afford to lose
- [x] **F1** Empire deletes actually delete in Supabase. "Reset Data" is now "Delete all data" and really deletes.
- [x] **F2** Every Empire item gets an ID when it's created; lot fields are saved; Excel import saves the new rows first, then removes the old ones
- [x] **F2-db** `supabase/migrations/2026-12-compusam-foundations.sql` run in Supabase (2026-12-10)
- [ ] **F2-check** One item is in the Vault 3 times: "840 G8", sold 01/04/2025 at €70, all created on the import day (2026-08-24). Real 3 units, or duplicates? **(you)**
- [x] **F3** Price history loads every row — **there were 4,673; only 1,000 were loading** — and only touched rows are saved
- [x] **F3b** Vanished-listing checks and price-drop alerts actually run (they never fired before)
- [x] **F4** Database errors are shown on screen, not swallowed in the console

### Security
- [x] **F5** `INVESTMENTSXMAIN.csv` removed from `public/` and `src/components/vault/`; CSVs in `public/` are git-ignored
- [x] **F5-check** `wallapop-hunter.vercel.app/INVESTMENTSXMAIN.csv` returns 404 (2026-12-10); old deployment URLs are behind Vercel login, so no deletions were needed
- [x] **F6** `/api/verify-items` only fetches Wallapop item links
- [x] **F6b** Public sign-ups turned off in Supabase (2026-12-10)

### Scanner that can run all day
- [x] **F7** Timeouts, retries with back-off, 30 s pause after a 429, max 6 requests in flight; scans stop when nobody is waiting; cancel works; stalled scans give up after 90 s
- [x] **F8** Valuation per model / storage / condition; real deals no longer thrown out as "scams"; freshness from the listing's real age

### Hosting
- [x] **F9** Railway deploys from GitHub (`main`, root `/server`) — no more `railway up` from the other PC
- [x] **F9b** Railway region: EU West (Amsterdam), was US West
- [x] **F9c** The 8 staged Railway changes discarded (an unused "hello world" function template + 3 variables set to the values they already had)

### Can wait
- [x] Score sliders and seller block take effect immediately
- [ ] Desktop Hunt bugs: insomnia mode, "Factory Reset"
- [ ] Remove dead code: `src/components/vault/`, `electron/`, `src/main/`, `src/preload/`

## Phase 2–4 — The company (built 2026-12-10)
- [x] Tables: `supabase/migrations/2026-12-compusam-agents.sql` (run in Supabase) — company & house rules, searches, listings, appraisals, deals, decisions, events, agent status. Goal **€1,500**, 19 starter searches
- [x] Engine on the Railway server: each employee on its own timer, heartbeat per employee (`server/compusam/`)
- [x] **Scout** — 2 searches a minute, newest first, Spain mainland only, price drops re-checked
- [x] **Appraiser** — values against comparable working units (reserved listings = real demand), skips locked/fake/wanted ads, rejects scam-cheap prices, checks the listing is still live
- [x] **Fixer** — broken listings with an easy, priced repair (screens, batteries, ports, ThinkPad parts); no board work
- [x] **Closer** — Spanish offers and counter-replies under the walk-away price; ≤8 on your desk, ≤15 a day, a limit on the money CompuSam itself ties up (older Vault stock doesn't count), one contact per seller a day
- [x] **Dispatch** — pickup runs (nearest-first, timed, a message per seller) or "buy with shipping"
- [x] **Lister** — files purchases in the Vault, writes the resale listing, suggests −5% after 9 days unsold
- [x] **Ledger** — profit vs goal, pace, stock, pipeline, best earners; morning summary 07:30; daily tidy-up
- [x] **CompuSam HQ** in the app (Empire): your desk, deals, team, house rules, searches
- [x] **Telegram bot** — decisions with Approve/Skip, deal follow-ups, /status /pause /resume /goal
- [x] Tests: `cd server && npm test` (21) · `npm test` (9) · live dry run on real listings
- [x] Fixed after going live: Closer counted older Vault stock against its limit (froze all offers); products were typed from the search keyword (a PS3/PS4 bundle, an SSD and a steering wheel got valued as PS5s)
- [x] **Team on:** Railway variable `COMPUSAM_ENABLED=true` (2026-12-10). First hour: 600+ listings seen, 26 shortlisted, 8 offers on the desk, no errors
- [ ] **Telegram (you):** @BotFather → `/newbot` → put the token in Railway as `TELEGRAM_BOT_TOKEN` → send your bot `/start <code from HQ › Settings>`

## Deal quality v2 (2026-12-11)
- [x] Damage read from the description too ("pantalla rota", broken back, "no funciona", battery %), with negations ignored; red-flagged listings never count as comparables
- [x] Appraiser stage 2 uses Wallapop's item page: condition rating ("fair" −12%, "for parts" out), exact storage, battery health (<80% → battery job costed), seller reviews
- [x] Risk rules FLAG instead of reject (your call, 2026-12-11): under 60% of market, under 70% without good condition + 3 reviews, new seller + bargain → ⚠ HIGH RISK on the card, ranked lower. A bargain unsold for 7+ days is still skipped
- [x] Prices from dedicated uncapped comparable searches (Scout's capped searches were cutting market prices off at the cap); one vote per seller per price
- [x] Negotiation cues: "precio fijo" → no lowball; "urge"/"negociable" → open 15% under
- [x] Deal score = profit × sell speed × money tied up × confidence; Closer ranks by it, fresh listings (<1 h) first
- [x] Fixer rejects back-glass / housing jobs on iPhones
- [x] Buttons say what happened: "I sent it", "Seller accepted / countered / said no", plus Undo
- [x] All stored listings re-read with the current rules at every startup
- [x] `supabase/migrations/2026-12-compusam-quality.sql` run (score, liquidity, days_to_sell)

- [x] ✏️ Change offer on any card (Telegram + HQ): any amount, lower or higher; profit and Spanish message recalculated

## Phase 5 — Next
- [ ] Your older Vault stock: 35 unsold items worth €6,581 (some marked MISSING). Selling it down counts toward the goal **(you)**
- [ ] Check Fixer's part prices against your supplier (`server/compusam/repairs.js`) **(you)**
- [ ] Claude reads descriptions and photos (battery health, scratches, iCloud hints) and writes the messages — needs an Anthropic API key **(you)**
- [x] Auto-send Chrome extension (`extension/`): sends the messages you mark Auto-send from your own Chrome, one at a time, dry-run first; no stealth or CAPTCHA tricks — it stops instead. Migration `2026-12-compusam-autosend.sql` run
- [x] Inbox employee: the extension reads your Wallapop inbox; the team answers sellers (≤ walk-away) and buyers (≥ your floor), follows up twice on silent sellers and once on quiet buyers, and sends you on Telegram only what needs you (scheduling, unanswerable questions, anything odd). AI replies via Claude; numbers checked in code. Migration `2026-12-compusam-inbox.sql` run
- [x] Offer autopilot: up to 30 new offers a day go out by themselves while the extension is live; ⚠ risk-flagged ones still come to you. Replies and follow-ups unlimited
- [ ] Add `ANTHROPIC_API_KEY` in Railway › Variables (without it, every new chat message comes to you instead) **(you)**
- [ ] Install the extension and do a dry run (`extension/README.md`) **(you)**
- [ ] Ledger learns real part costs and real sale times from closed deals
- [x] Hidden gems: misspelled names read as the real product (separate misspelling searches tried and dropped: Wallapop's search already corrects them), vague titles read from the description or Wallapop's item fields, storage/chip from the description, price typos (offered at asking, never auto-sent), "it was my dad's" sellers, few views / many saves, price cuts, extras in the box. Gems rank higher; 💎 filter on the desk
- [x] Team chat (HQ › Team chat): ask the team anything, give orders in plain words (searches, house rules, pause/resume, skip words, inbox notes, focus), each with Undo; Scout reports what chat-added searches find; Ledger wrap-up at 21:00. Claude, same $5/month budget as the inbox. Migration `2026-12-compusam-chat.sql` run
