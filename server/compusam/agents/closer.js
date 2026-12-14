// CLOSER — turns shortlisted listings into offers on your desk (with the Spanish
// message ready to send), keeps the desk from overflowing, retires offers nobody
// answered, and processes anything you've decided that hasn't been acted on yet.
import { isAccessoryListing } from '../../wallapop.js';
import { firstOfferMessage } from '../negotiation.js';
import { logisticsFor } from '../routing.js';
import { processDecision, extensionLive } from '../actions.js';
import { classify, stillForSale } from '../listings.js';
import { must } from '../context.js';

// Still the product it was valued as, under the current rules? (title AND
// description: a flip must still read as a working unit)
const isGenuine = (l, kind = 'flip') => {
  if (isAccessoryListing(l.title) || !l.model) return false;
  const c = classify(l.title, l.description);
  return c.model === l.model && (kind === 'repair' || c.condition === 'working');
};

// Rank: the appraisal's deal score, weighted by how fresh the listing is — on
// Wallapop the good ones go in minutes, so a deal posted just now beats an older one.
const ageMinutes = (l) => l?.listed_at ? (Date.now() - new Date(l.listed_at).getTime()) / 60000 : Infinity;
const freshness = (min) => min < 30 ? 1.5 : min < 120 ? 1.25 : min < 720 ? 1 : 0.8;
const rank = (a) => (Number(a.score) || Number(a.expected_net) || 0) * freshness(ageMinutes(a.listing));

const ON_DESK = 'status.eq.pending,and(status.eq.approved,send_status.eq.queued)'; // on your desk, or queued to send
const CHECK_EVERY_MIN = 10;        // each offer on the desk or in the queue is looked up on Wallapop again this often
const CHECKS_PER_TICK = 4;
const FRESH_MINUTES = 90;          // a deal posted this recently may take the place of a stale card on a full desk
const STALE_CARD_HOURS = 3;
const SHORTLIST_MAX_HOURS = 24;    // a shortlisted deal not offered within a day is gone by now
const lastChecked = new Map();     // decision id → when it was last looked up on Wallapop

const MAX_PENDING_OFFERS = 8;      // offers waiting on your desk at once
const MAX_QUEUED_OFFERS = 5;       // autopilot: offers waiting for the extension at once (kept fresh)
const QUEUE_TTL_HOURS = 3;         // Chrome closed: a queued offer comes back to your desk after this
const QUEUE_MAX_HOURS = 16;        // Chrome running: queued offers wait out quiet hours, but not forever
const OFFER_TTL_HOURS = 24;        // an unanswered offer card expires (the listing has probably moved on)
const NO_REPLY_DAYS = 5;           // a sent offer with no news is written off (the inbox follows up twice before that)

const COMMITTED = ['offered', 'negotiating', 'accepted', 'ready', 'repairing', 'listed'];

export const closer = {
  name: 'closer',
  every: 20_000,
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
      .select('id, deal_id, kind, status, autopilot:payload->autopilot, deal:compusam_deals!inner(kind, listing:compusam_listings!inner(id, url, title, description, model))')
      .eq('owner_id', owner).in('kind', ['buy', 'repair'])
      .or(ON_DESK), 'load desk') || [];
    const withdrawn = new Set();
    for (const d of onDesk) {
      const l = d.deal?.listing;
      if (d.status === 'approved' && d.autopilot !== true) continue;
      if (!l || isGenuine(l, d.deal?.kind)) continue;
      must(await ctx.db.from('compusam_decisions').update({ status: 'expired', processed: true, send_status: null }).eq('id', d.id), 'withdraw');
      withdrawn.add(d.id);
      await ctx.updateDeal(owner, d.deal_id, { status: 'lost', lost_reason: 'not the product it was valued as' });
      await ctx.rejectListing(owner, l.id, 'not the product it was valued as (accessory or other model)');
      await ctx.telegram?.markAnswered(company, d.id, '↩ Withdrawn');
      await ctx.log(owner, 'closer', `Withdrew the offer for “${l.title}” — it isn't the product it was valued as.`);
    }

    // 2d. Still for sale? Every offer on your desk or in the send queue is looked
    // up on Wallapop again every 10 minutes; sold, reserved and deleted ones go.
    const deskIds = new Set(onDesk.map(d => d.id));
    for (const id of lastChecked.keys()) if (!deskIds.has(id)) lastChecked.delete(id);
    const due = onDesk.filter(d => d.deal?.listing && !withdrawn.has(d.id) && now - (lastChecked.get(d.id) || 0) > CHECK_EVERY_MIN * 60000)
      .sort((a, b) => (lastChecked.get(a.id) || 0) - (lastChecked.get(b.id) || 0))
      .slice(0, CHECKS_PER_TICK);
    for (const d of due) {
      lastChecked.set(d.id, Date.now());
      const l = d.deal.listing;
      const s = await stillForSale(l.url);
      if (s.up !== false) continue;
      // Only if it's still waiting (you may have just answered it)
      const gone = must(await ctx.db.from('compusam_decisions').update({ status: 'expired', processed: true, send_status: null })
        .eq('id', d.id).or(ON_DESK).select('id'), 'withdraw sold offer') || [];
      if (!gone.length) continue;
      await ctx.updateDeal(owner, d.deal_id, { status: 'lost', lost_reason: `listing ${s.why} on Wallapop` });
      await ctx.rejectListing(owner, l.id, `no longer for sale (${s.why})`);
      await ctx.telegram?.markAnswered(company, d.id, `🚫 Gone: ${s.why} on Wallapop`);
      await ctx.log(owner, 'closer', `“${l.title}” was ${s.why} on Wallapop — took it ${d.status === 'approved' ? 'out of the send queue' : 'off your desk'}.`);
    }

    // 2e. Shortlisted deals that never became an offer within a day: gone by now
    const oldShortlist = must(await ctx.db.from('compusam_appraisals')
      .select('listing_id, listing:compusam_listings!inner(status)')
      .eq('owner_id', owner).eq('listing.status', 'shortlisted')
      .lt('created_at', new Date(now - SHORTLIST_MAX_HOURS * 3600000).toISOString()).limit(100), 'load old shortlist') || [];
    for (const a of oldShortlist) await ctx.rejectListing(owner, a.listing_id, `shortlisted over ${SHORTLIST_MAX_HOURS} h ago and never offered`);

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
    // Freshest deals first, each looked up on Wallapop right before it's offered.
    const autopilot = company.autopilot_offers && extensionLive(company);
    const pendingOffers = await ctx.count('compusam_decisions', q => q.eq('owner_id', owner).eq('status', 'pending').in('kind', ['buy', 'repair']));
    const queuedOffers = await ctx.count('compusam_decisions', q => q.eq('owner_id', owner).eq('status', 'approved').eq('send_status', 'queued').in('kind', ['buy', 'repair']));
    // Cards withdrawn because the listing went (or made way for a fresher deal) don't use up the day
    const madeToday = await ctx.count('compusam_decisions', q => q.eq('owner_id', owner).in('kind', ['buy', 'repair']).neq('status', 'expired').gte('created_at', ctx.todayStartIso(now)));
    const dailyLeft = company.messages_per_day - madeToday;
    let deskFree = MAX_PENDING_OFFERS - pendingOffers;
    let queueFree = autopilot ? MAX_QUEUED_OFFERS - queuedOffers : 0;

    let proposed = 0;
    let autoQueued = 0;
    let goneFirst = 0;
    let replaced = 0;
    let held = null;
    let staleCards = null; // loaded the first time a fresh deal finds the desk full
    if (dailyLeft > 0) {
      // Money CompuSam has committed: offers in flight + what it bought and hasn't
      // sold yet. Stock that was already in the Vault before CompuSam doesn't
      // count — the limit is on what the team spends, not on your existing stock.
      const flying = must(await ctx.db.from('compusam_deals').select('offer_price, agreed_price')
        .eq('owner_id', owner).in('status', COMMITTED), 'load committed deals') || [];
      let committed = flying.reduce((a, d) => a + (Number(d.agreed_price ?? d.offer_price) || 0), 0);

      const candidates = must(await ctx.db.from('compusam_appraisals')
        .select('*, listing:compusam_listings!inner(*)')
        .eq('owner_id', owner).eq('listing.status', 'shortlisted')
        .order('created_at', { ascending: false }).limit(60), 'load shortlist') || [];
      candidates.sort((a, b) => rank(b) - rank(a));

      // Sellers already contacted in the last 24 h
      const recent = must(await ctx.db.from('compusam_deals').select('listing:compusam_listings!inner(seller_id)')
        .eq('owner_id', owner).gte('created_at', new Date(now - 86400000).toISOString()), 'load recent sellers') || [];
      const contacted = new Set(recent.map(r => r.listing?.seller_id).filter(Boolean));

      for (const a of candidates) {
        if (proposed >= dailyLeft) break;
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
        const toQueue = autopilot && !warnings.length;
        // No free spot: a deal posted in the last 90 minutes may take the place of
        // the oldest card that has waited 3+ hours on your desk.
        let bump = null;
        if (toQueue ? queueFree <= 0 : deskFree <= 0) {
          if (toQueue || ageMinutes(l) >= FRESH_MINUTES) continue;
          staleCards ??= must(await ctx.db.from('compusam_decisions')
            .select('id, deal_id, title, deal:compusam_deals(listing_id)')
            .eq('owner_id', owner).eq('status', 'pending').in('kind', ['buy', 'repair'])
            .lt('created_at', new Date(now - STALE_CARD_HOURS * 3600000).toISOString())
            .order('created_at', { ascending: true }).limit(MAX_PENDING_OFFERS), 'load stale cards') || [];
          bump = staleCards.shift();
          if (!bump) continue;
        }
        // Still for sale? (it may have waited on the shortlist)
        const s = await stillForSale(l.url);
        if (s.up === false) {
          await ctx.rejectListing(owner, l.id, `no longer for sale (${s.why}) before an offer went out`);
          if (bump) staleCards.unshift(bump);
          goneFirst++;
          continue;
        }
        if (bump) {
          const out = must(await ctx.db.from('compusam_decisions').update({ status: 'expired', processed: true })
            .eq('id', bump.id).eq('status', 'pending').select('id'), 'replace stale card') || [];
          if (!out.length) continue; // you answered it meanwhile
          if (bump.deal_id) await ctx.updateDeal(owner, bump.deal_id, { status: 'lost', lost_reason: 'made way for a fresher deal' });
          if (bump.deal?.listing_id) await ctx.rejectListing(owner, bump.deal.listing_id, 'waited on your desk; made way for a fresher deal');
          await ctx.telegram?.markAnswered(company, bump.id, '↪ Replaced by a fresher deal');
          await ctx.log(owner, 'closer', `Took “${bump.title}” off your desk after ${STALE_CARD_HOURS}+ hours to make way for “${l.title}”, posted ${Math.round(ageMinutes(l))} min ago.`);
          deskFree++;
          replaced++;
        }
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
        if (s.up) lastChecked.set(card.id, Date.now());
        if (toQueue) {
          // Marked as the autopilot's, so later rule changes may withdraw it (never one you queued yourself)
          must(await ctx.db.from('compusam_decisions').update({ status: 'approved', decided_at: new Date().toISOString(), send_status: 'queued', notified: true, payload: { ...payload, autopilot: true } })
            .eq('id', card.id), 'queue autopilot offer');
          autoQueued++;
          queueFree--;
        } else {
          deskFree--;
        }
        committed += Number(a.offer_price);
        if (l.seller_id) contacted.add(l.seller_id);
        proposed++;
      }
    }
    if (goneFirst) await ctx.log(owner, 'closer', `${goneFirst} shortlisted deal${goneFirst > 1 ? 's were' : ' was'} already sold, reserved or deleted on Wallapop — skipped.`);

    const offeredToday = await ctx.count('compusam_deals', q => q.eq('owner_id', owner).neq('status', 'proposed').gte('updated_at', ctx.todayStartIso(now)));
    const negotiating = await ctx.count('compusam_deals', q => q.eq('owner_id', owner).eq('status', 'negotiating'));
    return {
      line: autoQueued ? `Sent ${autoQueued} offer${autoQueued > 1 ? 's' : ''} to the auto-send queue${proposed > autoQueued ? `, ${proposed - autoQueued} flagged for you` : ''}`
        : proposed ? `Drafted ${proposed} offer${proposed > 1 ? 's' : ''} for your desk` : held ? held : pendingOffers ? `Waiting for your OK on ${pendingOffers} offer${pendingOffers > 1 ? 's' : ''}` : 'Nothing worth an offer right now',
      stats: { waiting: pendingOffers - replaced + proposed - autoQueued, drafted_today: madeToday + proposed, active_today: offeredToday, negotiating, queued: queuedOffers + autoQueued },
    };
  },
};
