// CLOSER — turns shortlisted listings into offers on your desk (with the Spanish
// message ready to send), keeps the desk from overflowing, retires offers nobody
// answered, and processes anything you've decided that hasn't been acted on yet.
import { isAccessoryListing } from '../../wallapop.js';
import { firstOfferMessage } from '../negotiation.js';
import { logisticsFor } from '../routing.js';
import { processDecision, extensionLive } from '../actions.js';
import { classify } from '../listings.js';
import { must } from '../context.js';

// Still the product it was valued as, under the current rules? (title AND
// description: a flip must still read as a working unit)
const isGenuine = (l, kind = 'flip') => {
  if (isAccessoryListing(l.title) || !l.model) return false;
  const c = classify(l.title, l.description);
  return c.model === l.model && (kind === 'repair' || c.condition === 'working');
};

// Rank: the appraisal's deal score, with a boost for listings under an hour old —
// on Wallapop the good ones go in minutes.
const rank = (a) => (Number(a.score) || Number(a.expected_net) || 0) *
  (a.listing?.listed_at && Date.now() - new Date(a.listing.listed_at).getTime() < 3600000 ? 1.25 : 1);

const MAX_PENDING_OFFERS = 8;      // offers waiting on your desk at once
const MAX_QUEUED_OFFERS = 5;       // autopilot: offers waiting for the extension at once (kept fresh)
const QUEUE_TTL_HOURS = 3;         // Chrome closed: a queued offer comes back to your desk after this
const QUEUE_MAX_HOURS = 16;        // Chrome running: queued offers wait out quiet hours, but not forever
const OFFER_TTL_HOURS = 24;        // an unanswered offer card expires (the listing has probably moved on)
const NO_REPLY_DAYS = 5;           // a sent offer with no news is written off (the inbox follows up twice before that)

const COMMITTED = ['offered', 'negotiating', 'accepted', 'ready', 'repairing', 'listed'];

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

    // 2b. Re-check offers on the desk, and ones the AUTOPILOT queued, with today's
    // rules (titles that don't name the product, accessories, look-alikes such as
    // a PlayStation Portal) and withdraw the ones that fail. An offer you queued
    // yourself is your call and is left alone.
    const onDesk = must(await ctx.db.from('compusam_decisions')
      .select('id, deal_id, kind, status, autopilot:payload->autopilot, deal:compusam_deals!inner(kind, listing:compusam_listings!inner(id, title, description, model))')
      .eq('owner_id', owner).in('kind', ['buy', 'repair'])
      .or('status.eq.pending,and(status.eq.approved,send_status.eq.queued)'), 'load desk') || [];
    for (const d of onDesk) {
      const l = d.deal?.listing;
      if (d.status === 'approved' && d.autopilot !== true) continue;
      if (!l || isGenuine(l, d.deal?.kind)) continue;
      must(await ctx.db.from('compusam_decisions').update({ status: 'expired', processed: true, send_status: null }).eq('id', d.id), 'withdraw');
      await ctx.updateDeal(owner, d.deal_id, { status: 'lost', lost_reason: 'not the product it was valued as' });
      await ctx.rejectListing(owner, l.id, 'not the product it was valued as (accessory or other model)');
      await ctx.telegram?.markAnswered(company, d.id, '↩ Withdrawn');
      await ctx.log(owner, 'closer', `Withdrew the offer for “${l.title}” — it isn't the product it was valued as.`);
    }

    // 2c. Queued offers the extension never got to: back to your desk. With Chrome
    // closed, after 3 h. With it running they're only waiting for quiet hours or the
    // daily limit, so they stay queued (an offer queued at 23:05 goes at 08:00) —
    // unless they've waited so long the listing has probably moved on.
    const queueTtl = extensionLive(company) ? QUEUE_MAX_HOURS : QUEUE_TTL_HOURS;
    const stuck = must(await ctx.db.from('compusam_decisions').select('id')
      .eq('owner_id', owner).eq('status', 'approved').eq('send_status', 'queued').in('kind', ['buy', 'repair'])
      .lt('decided_at', new Date(now - queueTtl * 3600000).toISOString()), 'load stuck offers') || [];
    for (const d of stuck) {
      must(await ctx.db.from('compusam_decisions').update({
        status: 'pending', send_status: null, decided_at: null, notified: false,
        expires_at: new Date(now.getTime() + OFFER_TTL_HOURS * 3600000).toISOString(),
      }).eq('id', d.id).eq('send_status', 'queued'), 'return stuck offer');
    }
    if (stuck.length) await ctx.log(owner, 'closer', `${stuck.length} queued offer${stuck.length > 1 ? 's' : ''} weren't sent within ${queueTtl} h${queueTtl === QUEUE_TTL_HOURS ? ' (is Chrome with the extension running?)' : ''}. Back on your desk.`);

    // 3. Sent offers that never got an answer
    const silent = must(await ctx.db.from('compusam_deals').select('id')
      .eq('owner_id', owner).eq('status', 'offered')
      .lt('updated_at', new Date(now - NO_REPLY_DAYS * 86400000).toISOString()), 'load silent') || [];
    for (const d of silent) await ctx.updateDeal(owner, d.id, { status: 'lost', lost_reason: `no reply in ${NO_REPLY_DAYS} days` });

    // 4. New offers, within the limits. Autopilot (extension live): clean offers go
    // straight to the send queue; ones with a ⚠ risk flag still come to you.
    const autopilot = company.autopilot_offers && extensionLive(company);
    const pendingOffers = await ctx.count('compusam_decisions', q => q.eq('owner_id', owner).eq('status', 'pending').in('kind', ['buy', 'repair']));
    const queuedOffers = await ctx.count('compusam_decisions', q => q.eq('owner_id', owner).eq('status', 'approved').eq('send_status', 'queued').in('kind', ['buy', 'repair']));
    const madeToday = await ctx.count('compusam_decisions', q => q.eq('owner_id', owner).in('kind', ['buy', 'repair']).gte('created_at', ctx.todayStartIso(now)));
    const room = Math.min(
      company.messages_per_day - madeToday,
      autopilot ? MAX_QUEUED_OFFERS - queuedOffers : MAX_PENDING_OFFERS - pendingOffers,
    );

    let proposed = 0;
    let autoQueued = 0;
    let held = null;
    if (room > 0) {
      // Money CompuSam has committed: offers in flight + what it bought and hasn't
      // sold yet. Stock that was already in the Vault before CompuSam doesn't
      // count — the limit is on what the team spends, not on your existing stock.
      const flying = must(await ctx.db.from('compusam_deals').select('offer_price, agreed_price')
        .eq('owner_id', owner).in('status', COMMITTED), 'load committed deals') || [];
      let committed = flying.reduce((a, d) => a + (Number(d.agreed_price ?? d.offer_price) || 0), 0);

      const candidates = must(await ctx.db.from('compusam_appraisals')
        .select('*, listing:compusam_listings!inner(*)')
        .eq('owner_id', owner).eq('listing.status', 'shortlisted')
        .order('score', { ascending: false, nullsFirst: false }).limit(room * 4), 'load shortlist') || [];
      candidates.sort((a, b) => rank(b) - rank(a));

      // Sellers already contacted in the last 24 h
      const recent = must(await ctx.db.from('compusam_deals').select('listing:compusam_listings!inner(seller_id)')
        .eq('owner_id', owner).gte('created_at', new Date(now - 86400000).toISOString()), 'load recent sellers') || [];
      const contacted = new Set(recent.map(r => r.listing?.seller_id).filter(Boolean));

      for (const a of candidates) {
        if (proposed >= room) break;
        const l = a.listing;
        if (!isGenuine(l, a.agent === 'fixer' ? 'repair' : 'flip')) {
          await ctx.rejectListing(owner, l.id, 'not the product it was valued as (accessory or other model)');
          continue;
        }
        if (l.seller_id && contacted.has(l.seller_id)) continue;
        if (committed + Number(a.offer_price) > company.max_stock_value) {
          held = `Holding offers: CompuSam has €${Math.round(committed)} tied up (limit €${company.max_stock_value})`;
          break;
        }
        const warnings = (a.notes || []).filter(n => n.startsWith('⚠'));
        // Autopilot: a flagged offer needs a free spot on your desk
        if (autopilot && warnings.length && pendingOffers + (proposed - autoQueued) >= MAX_PENDING_OFFERS) continue;
        const lg = logisticsFor(l, company);
        const kind = a.agent === 'fixer' ? 'repair' : 'buy';
        const deal = must(await ctx.db.from('compusam_deals').insert({
          owner_id: owner, listing_id: l.id, kind: kind === 'repair' ? 'repair' : 'flip', status: 'proposed',
          offer_price: a.offer_price, walk_away_price: a.walk_away_price, resale_price: a.resale_price, expected_net: a.expected_net,
        }).select().single(), 'create deal');
        must(await ctx.db.from('compusam_listings').update({ status: 'proposed' }).eq('id', l.id), 'mark proposed');
        const message = firstOfferMessage({ id: l.id, title: l.title, offer: Number(a.offer_price), logistics: lg.mode, city: l.city, kind: kind === 'repair' ? 'repair' : 'flip' });
        const payload = {
          listing: { url: l.url, title: l.title, price: Number(l.price), image: l.image, city: l.city, listed_at: l.listed_at },
          numbers: { asking: Number(l.price), offer: Number(a.offer_price), walk_away: Number(a.walk_away_price), resale: Number(a.resale_price), costs: Number(a.costs), net: Number(a.expected_net), comparables: a.comparables, market: Number(a.market_price) },
          logistics: lg.mode, km: lg.km, repair: a.repair, confidence: a.confidence,
          warnings,
          message,
        };
        const card = await ctx.decide(owner, {
          kind, agent: a.agent === 'fixer' ? 'fixer' : 'closer', dealId: deal.id,
          title: l.title,
          summary: (a.notes || []).join(' · '),
          expectedNet: a.expected_net,
          expiresAt: new Date(now.getTime() + OFFER_TTL_HOURS * 3600000).toISOString(),
          payload,
        });
        if (autopilot && !warnings.length) {
          // Marked as the autopilot's, so later rule changes may withdraw it (never one you queued yourself)
          must(await ctx.db.from('compusam_decisions').update({ status: 'approved', decided_at: new Date().toISOString(), send_status: 'queued', notified: true, payload: { ...payload, autopilot: true } })
            .eq('id', card.id), 'queue autopilot offer');
          autoQueued++;
        }
        committed += Number(a.offer_price);
        if (l.seller_id) contacted.add(l.seller_id);
        proposed++;
      }
    }

    const offeredToday = await ctx.count('compusam_deals', q => q.eq('owner_id', owner).neq('status', 'proposed').gte('updated_at', ctx.todayStartIso(now)));
    const negotiating = await ctx.count('compusam_deals', q => q.eq('owner_id', owner).eq('status', 'negotiating'));
    return {
      line: autoQueued ? `Sent ${autoQueued} offer${autoQueued > 1 ? 's' : ''} to the auto-send queue${proposed > autoQueued ? `, ${proposed - autoQueued} flagged for you` : ''}`
        : proposed ? `Drafted ${proposed} offer${proposed > 1 ? 's' : ''} for your desk` : held ? held : pendingOffers ? `Waiting for your OK on ${pendingOffers} offer${pendingOffers > 1 ? 's' : ''}` : 'Nothing worth an offer right now',
      stats: { waiting: pendingOffers + proposed - autoQueued, drafted_today: madeToday + proposed, active_today: offeredToday, negotiating, queued: queuedOffers + autoQueued },
    };
  },
};
