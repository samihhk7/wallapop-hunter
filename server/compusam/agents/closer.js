// CLOSER — turns shortlisted listings into offers on your desk (with the Spanish
// message ready to send), keeps the desk from overflowing, retires offers nobody
// answered, and processes anything you've decided that hasn't been acted on yet.
import { isAccessoryListing } from '../../wallapop.js';
import { firstOfferMessage, snipePrice, snipeMessage } from '../negotiation.js';
import { logisticsFor } from '../routing.js';
import { processDecision, extensionLive } from '../actions.js';
import { classify, stillForSale, sameAdSellers, RING_SELLERS, ringWarning } from '../listings.js';
import { must, agreedSpend } from '../context.js';
import { gemsOf } from '../valuation.js';
import { avoidHit, avoidReason } from '../orders.js';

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
// What a card on your desk is worth right now: its profit, weighted the same way
const cardValue = (net, listedAt) => (Number(net) || 0) * freshness(ageMinutes({ listed_at: listedAt }));
const adKey = (l) => `${String(l?.title || '').trim().toLowerCase()}|${Number(l?.price)}`;
const OFFER_KINDS = ['buy', 'repair'];

const ON_DESK = 'status.eq.pending,and(status.eq.approved,send_status.eq.queued)'; // on your desk, or queued to send
const CHECK_EVERY_MIN = 10;        // each offer on the desk or in the queue is looked up on Wallapop again this often
const CHECKS_PER_TICK = 4;
const FRESH_MINUTES = 90;          // a deal posted this recently may take the place of a stale card on a full desk
const STALE_CARD_HOURS = 3;
const BUMP_MIN_WAIT_MIN = 30;      // a card gets at least this long on your desk before a better deal may take its spot…
const BUMP_FACTOR = 1.5;           // …and only a deal worth half as much again (profit × freshness)
const SHORTLIST_MAX_HOURS = 24;    // a shortlisted deal not offered within a day is gone by now
const lastChecked = new Map();     // decision id → when it was last looked up on Wallapop

// Which card on a full desk may make way for a fresh deal: one that has waited 3+
// hours (oldest first), or else the weakest one that has had 30+ minutes, if the
// new deal is worth half as much again. → { card, why: 'stale' | 'weaker' } or null
export function pickBump(cards, newValue, now = new Date()) {
  const waited = (c) => (now - Date.parse(c.created_at)) / 60000;
  const stale = cards.filter(c => waited(c) >= STALE_CARD_HOURS * 60).sort((x, y) => Date.parse(x.created_at) - Date.parse(y.created_at))[0];
  if (stale) return { card: stale, why: 'stale' };
  const weakest = cards.filter(c => waited(c) >= BUMP_MIN_WAIT_MIN).sort((x, y) => cardValue(x.expected_net, x.listed_at) - cardValue(y.expected_net, y.listed_at))[0];
  if (weakest && newValue >= BUMP_FACTOR * cardValue(weakest.expected_net, weakest.listed_at)) return { card: weakest, why: 'weaker' };
  return null;
}

const MAX_PENDING_OFFERS = 8;      // offers waiting on your desk at once
const MAX_QUEUED_OFFERS = 5;       // autopilot: offers waiting for the extension at once (kept fresh)
const QUEUE_TTL_HOURS = 3;         // Chrome closed: a queued offer comes back to your desk after this
const QUEUE_MAX_HOURS = 16;        // Chrome running: queued offers wait out quiet hours, but not forever
const OFFER_TTL_HOURS = 24;        // an unanswered offer card expires (the listing has probably moved on)
const NO_REPLY_DAYS = 5;           // a sent offer with no news is written off (the inbox follows up twice before that)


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
      .select('id, deal_id, kind, status, autopilot:payload->autopilot, deal:compusam_deals!inner(kind, listing:compusam_listings!inner(id, url, title, description, model, price))')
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
    const pendingOffers = await ctx.count('compusam_decisions', q => q.eq('owner_id', owner).eq('status', 'pending').in('kind', OFFER_KINDS));
    const queuedOffers = await ctx.count('compusam_decisions', q => q.eq('owner_id', owner).eq('status', 'approved').eq('send_status', 'queued').in('kind', OFFER_KINDS));
    const today = ctx.todayStartIso(now);
    const madeToday = await ctx.count('compusam_decisions', q => q.eq('owner_id', owner).in('kind', OFFER_KINDS).neq('status', 'expired').gte('created_at', today));
    // The daily limit counts offers that actually went out — sent by your Chrome, or
    // by you ("Copy & open chat") — plus the ones queued to go. Cards waiting on your
    // desk, ones you skipped and ones withdrawn don't use it up.
    const sentByChrome = await ctx.count('compusam_decisions', q => q.eq('owner_id', owner).in('kind', OFFER_KINDS).eq('send_status', 'sent').gte('sent_at', today));
    const sentByYou = await ctx.count('compusam_decisions', q => q.eq('owner_id', owner).in('kind', OFFER_KINDS).eq('status', 'approved').is('send_status', null).gte('decided_at', today));
    const offersOut = sentByChrome + sentByYou;
    const dailyLeft = company.messages_per_day - offersOut - queuedOffers;
    let deskFree = MAX_PENDING_OFFERS - pendingOffers;
    let queueFree = autopilot ? Math.min(MAX_QUEUED_OFFERS - queuedOffers, dailyLeft) : 0;

    let proposed = 0;
    let autoQueued = 0;
    let goneFirst = 0;
    let replaced = 0;
    let sniped = 0;
    let held = dailyLeft > 0 ? null
      : `Holding new offers: today's limit of ${company.messages_per_day} is used up (${offersOut} sent${queuedOffers ? `, ${queuedOffers} queued` : ''}). They start again tomorrow`;
    let deskCards = null; // loaded the first time a fresh deal finds the desk full
    if (dailyLeft > 0) {
      // Your money limit counts deals a seller agreed to and that aren't sold yet
      // (offers merely sent don't: most sellers never say yes). Stock that was in
      // the Vault before CompuSam doesn't count either. Once agreed deals reach
      // the limit, new offers wait; a "yes" that would go past it comes to you.
      const committed = await agreedSpend(ctx, owner);

      const candidates = must(await ctx.db.from('compusam_appraisals')
        .select('*, listing:compusam_listings!inner(*)')
        .eq('owner_id', owner).eq('listing.status', 'shortlisted')
        .order('created_at', { ascending: false }).limit(60), 'load shortlist') || [];
      candidates.sort((a, b) => rank(b) - rank(a));

      // Sellers already contacted in the last 24 h
      const recent = must(await ctx.db.from('compusam_deals').select('listing:compusam_listings!inner(seller_id)')
        .eq('owner_id', owner).gte('created_at', new Date(now - 86400000).toISOString()), 'load recent sellers') || [];
      const contacted = new Set(recent.map(r => r.listing?.seller_id).filter(Boolean));
      // Ads already on your desk or in the queue (title + price), for scam rings
      const deskAds = new Set(onDesk.map(d => d.deal?.listing).filter(Boolean).map(adKey));

      for (const a of candidates) {
        if (deskFree <= 0 && queueFree <= 0 && ageMinutes(a.listing) >= FRESH_MINUTES) continue;
        const l = a.listing;
        const kind = a.agent === 'fixer' ? 'repair' : 'buy';
        if (!isGenuine(l, kind === 'repair' ? 'repair' : 'flip')) {
          await ctx.rejectListing(owner, l.id, 'not the product it was valued as (accessory or other model)');
          continue;
        }
        const avoided = avoidHit(company.orders, l);
        if (avoided) { await ctx.rejectListing(owner, l.id, avoidReason(avoided)); continue; }
        if (l.seller_id && contacted.has(l.seller_id)) continue;
        // Snipe: posted minutes ago and still well worth it at the full asking
        // price → offer what they ask, so nobody beats you to it
        const minutesOld = ageMinutes(l);
        const snipe = kind === 'buy' ? snipePrice({ asking: Number(l.price), resale: Number(a.resale_price), costs: Number(a.costs), minNet: company.min_net_flip, maxBuy: company.max_buy_price, minutesOld }) : null;
        // A possible price typo: offer exactly what they ask (haggling over a typo
        // is pointless) and never auto-send it — it comes to you
        const typo = kind === 'buy' && (a.notes || []).some(n => n.startsWith('💥'));
        const full = snipe || (typo ? { offer: Number(l.price), expectedNet: Math.round(Number(a.resale_price) - Number(a.costs) - Number(l.price)) } : null);
        const offerPrice = full ? full.offer : Number(a.offer_price);
        const expectedNet = full ? full.expectedNet : Number(a.expected_net);
        if (committed + offerPrice > company.max_stock_value) {
          held = `Holding offers: €${Math.round(committed)} in agreed deals not sold yet (limit €${company.max_stock_value})`;
          break;
        }
        const warnings = (a.notes || []).filter(n => n.startsWith('⚠'));
        let toQueue = autopilot && !warnings.length && !typo;
        // No free spot: a deal posted in the last 90 minutes may take the place of a
        // card that has waited 3+ hours, or of a much weaker one (profit × freshness).
        let bump = null;
        const freeSpot = () => (toQueue ? queueFree > 0 : deskFree > 0);
        if (!freeSpot()) {
          if (toQueue || minutesOld >= FRESH_MINUTES) continue;
          deskCards ??= must(await ctx.db.from('compusam_decisions')
            .select('id, deal_id, title, created_at, expected_net, listed_at:payload->listing->>listed_at, deal:compusam_deals(listing_id)')
            .eq('owner_id', owner).eq('status', 'pending').in('kind', OFFER_KINDS)
            .order('created_at', { ascending: true }).limit(60), 'load desk cards') || [];
          bump = pickBump(deskCards, cardValue(expectedNet, l.listed_at) * (typo ? 0.3 : 1), now);
          if (!bump) continue;
          deskCards.splice(deskCards.indexOf(bump.card), 1);
        }
        // The same ad from several "sellers" within hours: one card at most, flagged
        const ring = await sameAdSellers(ctx, owner, l);
        if (ring >= RING_SELLERS) {
          if (deskAds.has(adKey(l))) {
            await ctx.rejectListing(owner, l.id, `the same ad as one already on your desk, posted by ${ring} sellers (scam pattern)`);
            if (bump) deskCards.push(bump.card);
            continue;
          }
          if (!warnings.some(w => /same ad/.test(w))) warnings.unshift(ringWarning(ring));
          if (toQueue) {
            toQueue = false;
            if (!bump && deskFree <= 0) continue;
          }
        }
        // Still for sale? (it may have waited on the shortlist)
        const s = await stillForSale(l.url);
        if (s.up === false) {
          await ctx.rejectListing(owner, l.id, `no longer for sale (${s.why}) before an offer went out`);
          if (bump) deskCards.push(bump.card);
          goneFirst++;
          continue;
        }
        if (bump) {
          const c = bump.card;
          const out = must(await ctx.db.from('compusam_decisions').update({ status: 'expired', processed: true })
            .eq('id', c.id).eq('status', 'pending').select('id'), 'replace desk card') || [];
          if (!out.length) continue; // you answered it meanwhile
          const stale = bump.why === 'stale';
          if (c.deal_id) await ctx.updateDeal(owner, c.deal_id, { status: 'lost', lost_reason: stale ? 'made way for a fresher deal' : 'made way for a better deal' });
          if (c.deal?.listing_id) await ctx.rejectListing(owner, c.deal.listing_id, stale ? 'waited on your desk; made way for a fresher deal' : 'made way for a better, fresher deal');
          await ctx.telegram?.markAnswered(company, c.id, stale ? '↪ Replaced by a fresher deal' : '↪ Replaced by a better deal');
          await ctx.log(owner, 'closer', stale
            ? `Took “${c.title}” off your desk after ${STALE_CARD_HOURS}+ hours to make way for “${l.title}”, posted ${Math.round(minutesOld)} min ago.`
            : `Swapped “${c.title}” (+€${Math.round(Number(c.expected_net) || 0)}) for a better deal posted ${Math.round(minutesOld)} min ago: “${l.title}” (+€${expectedNet}).`);
          deskFree++;
          replaced++;
        }
        const lg = logisticsFor(l, company);
        const deal = must(await ctx.db.from('compusam_deals').insert({
          owner_id: owner, listing_id: l.id, kind: kind === 'repair' ? 'repair' : 'flip', status: 'proposed',
          offer_price: offerPrice, walk_away_price: a.walk_away_price, resale_price: a.resale_price, expected_net: expectedNet,
        }).select().single(), 'create deal');
        must(await ctx.db.from('compusam_listings').update({ status: 'proposed' }).eq('id', l.id), 'mark proposed');
        const message = full
          ? snipeMessage({ id: l.id, title: l.title, offer: offerPrice, logistics: lg.mode, city: l.city })
          : firstOfferMessage({ id: l.id, title: l.title, offer: offerPrice, logistics: lg.mode, city: l.city, kind: kind === 'repair' ? 'repair' : 'flip' });
        const notes = [
          ...warnings.filter(w => !(a.notes || []).includes(w)),
          ...(snipe ? [`🎯 Still +€${expectedNet} at the asking price: offering full price so nobody beats you to it`] : []),
          ...(a.notes || []),
        ];
        const payload = {
          listing: { url: l.url, title: l.title, price: Number(l.price), image: l.image, city: l.city, listed_at: l.listed_at },
          numbers: { asking: Number(l.price), offer: offerPrice, walk_away: Number(a.walk_away_price), resale: Number(a.resale_price), costs: Number(a.costs), net: expectedNet, comparables: a.comparables, market: Number(a.market_price) },
          logistics: lg.mode, km: lg.km, repair: a.repair, confidence: a.confidence,
          warnings,
          message,
          ...(snipe ? { snipe: true } : {}),
          ...(typo ? { typo: true } : {}),
          gems: gemsOf(a.notes),
        };
        const card = await ctx.decide(owner, {
          kind, agent: a.agent === 'fixer' ? 'fixer' : 'closer', dealId: deal.id,
          title: l.title,
          summary: notes.join(' · '),
          expectedNet,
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
        if (l.seller_id) contacted.add(l.seller_id);
        deskAds.add(adKey(l));
        if (snipe) sniped++;
        proposed++;
      }
    }
    if (goneFirst) await ctx.log(owner, 'closer', `${goneFirst} shortlisted deal${goneFirst > 1 ? 's were' : ' was'} already sold, reserved or deleted on Wallapop — skipped.`);

    if (sniped) await ctx.log(owner, 'closer', `🎯 ${sniped === 1 ? 'One deal was' : `${sniped} deals were`} still well worth it at the asking price: offered full price so nobody beats you to ${sniped === 1 ? 'it' : 'them'}.`);
    const offeredToday = await ctx.count('compusam_deals', q => q.eq('owner_id', owner).neq('status', 'proposed').gte('updated_at', today));
    // While new offers are on hold: how many good deals are waiting for a spot
    const shortlisted = held ? await ctx.count('compusam_listings', q => q.eq('owner_id', owner).eq('status', 'shortlisted')) : null;
    const negotiating = await ctx.count('compusam_deals', q => q.eq('owner_id', owner).eq('status', 'negotiating'));
    return {
      line: autoQueued ? `Sent ${autoQueued} offer${autoQueued > 1 ? 's' : ''} to the auto-send queue${proposed > autoQueued ? `, ${proposed - autoQueued} flagged for you` : ''}`
        : proposed ? `Drafted ${proposed} offer${proposed > 1 ? 's' : ''} for your desk` : held ? held : pendingOffers ? `Waiting for your OK on ${pendingOffers} offer${pendingOffers > 1 ? 's' : ''}` : 'Nothing worth an offer right now',
      stats: {
        waiting: pendingOffers - replaced + proposed - autoQueued, drafted_today: madeToday + proposed, offers_sent_today: offersOut,
        active_today: offeredToday, negotiating, queued: queuedOffers + autoQueued, holding: held, shortlisted,
      },
    };
  },
};
