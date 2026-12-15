// SCOUT — runs the saved searches newest-first, around the clock, and files every
// listing it sees. Speed is the edge on Wallapop: good deals go in minutes.
import { scrapeWallapop } from '../../wallapop.js';
import { listingRow, saveListings, isServiceable } from '../listings.js';
import { must } from '../context.js';
import { focused } from '../orders.js';

// Two searches every 20 seconds, roughly 360 Wallapop requests an hour from Scout.
// Not round-robin any more: a search that has turned up deals this week comes
// round up to 3× as often as one that hasn't (hot ones every ~2 minutes, quiet
// ones every ~5), so the deals that are there get seen sooner.
const SEARCHES_PER_TICK = 2;
const HOT_DAYS = 7;
const WEIGHTS_EVERY_MIN = 30;
let weights = { at: 0, owner: null, bySearch: new Map() };

// Misspelled ads ("ipone 13", "nintendo swich") need no searches of their own:
// Wallapop's search already returns most of them for the usual name, and the
// Appraiser reads them as the real product (tried 2026-12-15: separate
// misspelling searches only repeated normal results or found nothing).
const FOCUS_FACTOR = 2;     // "focus on X" from the team chat

// How much each search is worth scanning: 1 (nothing found lately) to 3 (the best)
export function searchWeights(hitsBySearch) {
  const max = Math.max(0, ...hitsBySearch.values());
  return new Map([...hitsBySearch].map(([id, n]) => [id, max ? 1 + 2 * (n / max) : 1]));
}

// Which searches to run now: longest wait × weight first; never run = first
export function pickSearches(searches, weightOf, now = Date.now(), n = SEARCHES_PER_TICK) {
  const due = (s) => s.last_run_at ? (now - Date.parse(s.last_run_at)) * (weightOf.get(s.id) ?? 1) : Infinity;
  return [...searches].sort((a, b) => due(b) - due(a)).slice(0, n);
}

async function loadWeights(ctx, owner) {
  if (weights.owner === owner && Date.now() - weights.at < WEIGHTS_EVERY_MIN * 60000) return weights.bySearch;
  const rows = must(await ctx.db.from('compusam_appraisals').select('listing:compusam_listings!inner(search_id)')
    .eq('owner_id', owner).gte('created_at', new Date(Date.now() - HOT_DAYS * 86400000).toISOString()).limit(3000), 'load deals per search') || [];
  const hits = new Map();
  for (const r of rows) { const id = r.listing?.search_id; if (id) hits.set(id, (hits.get(id) || 0) + 1); }
  weights = { at: Date.now(), owner, bySearch: searchWeights(hits) };
  return weights.bySearch;
}

export const scout = {
  name: 'scout',
  every: 20_000,
  startDelay: 3_000,
  async run(ctx, company) {
    const owner = company.owner_id;
    const all = must(await ctx.db.from('compusam_searches')
      .select('*').eq('owner_id', owner).eq('active', true), 'load searches') || [];
    if (all.length === 0) return { line: 'No active searches — add some in HQ › Settings' };
    const weightOf = new Map(await loadWeights(ctx, owner));
    for (const s of all) if (focused(company.orders, s.keyword)) weightOf.set(s.id, (weightOf.get(s.id) ?? 1) * FOCUS_FACTOR);
    const searches = pickSearches(all, weightOf);

    let seen = 0, fresh = 0;
    for (const s of searches) {
      // Search a little above the price ceiling: sellers come down ~10%
      const maxPrice = s.max_price ?? Math.round(company.max_buy_price * 1.15);
      const items = await scrapeWallapop({
        keyword: s.keyword, minPrice: s.min_price ?? undefined, maxPrice, sortBy: 'newest', maxPages: 1,
      });
      must(await ctx.db.from('compusam_searches').update({ last_run_at: new Date().toISOString() }).eq('id', s.id), 'mark search run');
      const rows = items.filter(isServiceable).map(it => listingRow(it, owner, { searchId: s.id, kind: s.kind, keyword: s.keyword }));
      const { inserted, dropped } = await saveListings(ctx, owner, rows);
      seen += rows.length;
      fresh += inserted;
      for (const d of dropped) {
        await ctx.log(owner, 'scout', `Price drop: “${d.title}” went from €${d.oldPrice} to €${d.price}. Sent back to the Appraiser.`);
      }
    }

    const today = ctx.todayStartIso();
    const newToday = await ctx.count('compusam_listings', q => q.eq('owner_id', owner).neq('kind', 'comp').gte('first_seen_at', today));
    const hot = [...all].sort((a, b) => (weightOf.get(b.id) ?? 1) - (weightOf.get(a.id) ?? 1))
      .filter(s => (weightOf.get(s.id) ?? 1) > 1.5).slice(0, 3).map(s => s.keyword);
    return {
      line: `Scanned “${searches.map(s => s.keyword).join('”, “')}” — ${fresh} new`,
      stats: { new_today: newToday, last_tick_seen: seen, searches: all.length, hot },
    };
  },
};
