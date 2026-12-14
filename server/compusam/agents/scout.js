// SCOUT — runs the saved searches newest-first, around the clock, and files every
// listing it sees. Speed is the edge on Wallapop: good deals go in minutes.
import { scrapeWallapop } from '../../wallapop.js';
import { listingRow, saveListings, isServiceable } from '../listings.js';
import { must } from '../context.js';

// Two searches every 20 seconds: 19 searches come round about every 3 minutes
// (was 10), roughly 360 Wallapop requests an hour from Scout. Each one reads the
// newest listings first, so a deal is seen a few minutes after it's posted.
const SEARCHES_PER_TICK = 2;

export const scout = {
  name: 'scout',
  every: 20_000,
  startDelay: 3_000,
  async run(ctx, company) {
    const owner = company.owner_id;
    const searches = must(await ctx.db.from('compusam_searches')
      .select('*').eq('owner_id', owner).eq('active', true)
      .order('last_run_at', { ascending: true, nullsFirst: true })
      .limit(SEARCHES_PER_TICK), 'load searches') || [];
    if (searches.length === 0) return { line: 'No active searches — add some in HQ › Settings' };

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
    const activeSearches = await ctx.count('compusam_searches', q => q.eq('owner_id', owner).eq('active', true));
    return {
      line: `Scanned “${searches.map(s => s.keyword).join('”, “')}” — ${fresh} new`,
      stats: { new_today: newToday, last_tick_seen: seen, searches: activeSearches },
    };
  },
};
