// CLOSER — turns shortlisted listings into offers on your desk (with the Spanish
// message ready to send), keeps the desk from overflowing, retires offers nobody
// answered, and processes anything you've decided that hasn't been acted on yet.
import { firstOfferMessage } from '../negotiation.js';
import { logisticsFor } from '../routing.js';
import { processDecision } from '../actions.js';
import { must } from '../context.js';

const MAX_PENDING_OFFERS = 8;      // offers waiting on your desk at once
const OFFER_TTL_HOURS = 24;        // an unanswered offer card expires (the listing has probably moved on)
const NO_REPLY_DAYS = 3;           // a sent offer with no news is written off

const IN_FLIGHT = ['offered', 'negotiating', 'accepted'];

export const closer = {
  name: 'closer',
  every: 30_000,
  startDelay: 35_000,
  async run(ctx, company) {
    const owner = company.owner_id;
    const now = new Date();

    // 1. Answers given but not yet acted on (e.g. the server restarted mid-way)
    const answered = must(await ctx.db.from('compusam_decisions').select('*')
      .eq('owner_id', owner).in('status', ['approved', 'skipped']).eq('processed', false).limit(20), 'load answered') || [];
    for (const d of answered) await processDecision(ctx, d);

    // 2. Expire stale offer cards
    const stale = must(await ctx.db.from('compusam_decisions').select('id, deal_id, title')
      .eq('owner_id', owner).eq('status', 'pending').in('kind', ['buy', 'repair'])
      .lt('created_at', new Date(now - OFFER_TTL_HOURS * 3600000).toISOString()), 'load stale') || [];
    for (const d of stale) {
      must(await ctx.db.from('compusam_decisions').update({ status: 'expired', processed: true }).eq('id', d.id), 'expire');
      if (d.deal_id) await ctx.updateDeal(owner, d.deal_id, { status: 'lost', lost_reason: 'offer not sent in time' });
      await ctx.telegram?.markAnswered(company, d.id, '⌛ Expired');
    }

    // 3. Sent offers that never got an answer
    const silent = must(await ctx.db.from('compusam_deals').select('id')
      .eq('owner_id', owner).eq('status', 'offered')
      .lt('updated_at', new Date(now - NO_REPLY_DAYS * 86400000).toISOString()), 'load silent') || [];
    for (const d of silent) await ctx.updateDeal(owner, d.id, { status: 'lost', lost_reason: `no reply in ${NO_REPLY_DAYS} days` });

    // 4. New offers, within the limits
    const pendingOffers = await ctx.count('compusam_decisions', q => q.eq('owner_id', owner).eq('status', 'pending').in('kind', ['buy', 'repair']));
    const madeToday = await ctx.count('compusam_decisions', q => q.eq('owner_id', owner).in('kind', ['buy', 'repair', 'reply']).gte('created_at', ctx.todayStartIso(now)));
    const room = Math.min(MAX_PENDING_OFFERS - pendingOffers, company.messages_per_day - madeToday);

    let proposed = 0;
    if (room > 0) {
      // Money already committed: unsold stock + offers in flight
      const stock = must(await ctx.db.from('vault_items').select('purchase_price, parts, status').eq('user_id', owner), 'load stock') || [];
      const stockValue = stock.filter(v => String(v.status).toUpperCase() !== 'SOLD')
        .reduce((a, v) => a + (Number(v.purchase_price) || 0) + (Number(v.parts) || 0), 0);
      const flying = must(await ctx.db.from('compusam_deals').select('offer_price, agreed_price')
        .eq('owner_id', owner).in('status', IN_FLIGHT), 'load in-flight') || [];
      let committed = stockValue + flying.reduce((a, d) => a + (Number(d.agreed_price ?? d.offer_price) || 0), 0);

      const candidates = must(await ctx.db.from('compusam_appraisals')
        .select('*, listing:compusam_listings!inner(*)')
        .eq('owner_id', owner).eq('listing.status', 'shortlisted')
        .order('expected_net', { ascending: false }).limit(room * 3), 'load shortlist') || [];

      // Sellers already contacted in the last 24 h
      const recent = must(await ctx.db.from('compusam_deals').select('listing:compusam_listings!inner(seller_id)')
        .eq('owner_id', owner).gte('created_at', new Date(now - 86400000).toISOString()), 'load recent sellers') || [];
      const contacted = new Set(recent.map(r => r.listing?.seller_id).filter(Boolean));

      for (const a of candidates) {
        if (proposed >= room) break;
        const l = a.listing;
        if (l.seller_id && contacted.has(l.seller_id)) continue;
        if (committed + Number(a.offer_price) > company.max_stock_value) {
          await ctx.status(owner, 'closer', { status_line: `Holding offers: €${Math.round(committed)} already tied up (limit €${company.max_stock_value})` });
          break;
        }
        const lg = logisticsFor(l, company);
        const kind = a.agent === 'fixer' ? 'repair' : 'buy';
        const deal = must(await ctx.db.from('compusam_deals').insert({
          owner_id: owner, listing_id: l.id, kind: kind === 'repair' ? 'repair' : 'flip', status: 'proposed',
          offer_price: a.offer_price, walk_away_price: a.walk_away_price, resale_price: a.resale_price, expected_net: a.expected_net,
        }).select().single(), 'create deal');
        must(await ctx.db.from('compusam_listings').update({ status: 'proposed' }).eq('id', l.id), 'mark proposed');
        const message = firstOfferMessage({ id: l.id, title: l.title, offer: Number(a.offer_price), logistics: lg.mode, city: l.city, kind: kind === 'repair' ? 'repair' : 'flip' });
        await ctx.decide(owner, {
          kind, agent: a.agent === 'fixer' ? 'fixer' : 'closer', dealId: deal.id,
          title: l.title,
          summary: (a.notes || []).join(' · '),
          expectedNet: a.expected_net,
          expiresAt: new Date(now.getTime() + OFFER_TTL_HOURS * 3600000).toISOString(),
          payload: {
            listing: { url: l.url, title: l.title, price: Number(l.price), image: l.image, city: l.city, listed_at: l.listed_at },
            numbers: { asking: Number(l.price), offer: Number(a.offer_price), walk_away: Number(a.walk_away_price), resale: Number(a.resale_price), costs: Number(a.costs), net: Number(a.expected_net), comparables: a.comparables, market: Number(a.market_price) },
            logistics: lg.mode, km: lg.km, repair: a.repair, confidence: a.confidence,
            message,
          },
        });
        committed += Number(a.offer_price);
        if (l.seller_id) contacted.add(l.seller_id);
        proposed++;
      }
    }

    const offeredToday = await ctx.count('compusam_deals', q => q.eq('owner_id', owner).neq('status', 'proposed').gte('updated_at', ctx.todayStartIso(now)));
    const negotiating = await ctx.count('compusam_deals', q => q.eq('owner_id', owner).eq('status', 'negotiating'));
    return {
      line: proposed ? `Drafted ${proposed} offer${proposed > 1 ? 's' : ''} for your desk` : pendingOffers ? `Waiting for your OK on ${pendingOffers} offer${pendingOffers > 1 ? 's' : ''}` : 'Nothing worth an offer right now',
      stats: { waiting: pendingOffers + proposed, drafted_today: madeToday + proposed, active_today: offeredToday, negotiating },
    };
  },
};
