// APPRAISER — values every new WORKING listing against comparable units, works out
// the offer and the most we'd pay, and shortlists the ones that clear the floor.
// Broken listings go to the Fixer instead.
import { fetchWallapopItemPage, isAccessoryListing } from '../../wallapop.js';
import { redFlag, damageIn } from '../valuation.js';
import { priceDeal } from '../negotiation.js';
import { logisticsFor } from '../routing.js';
import { valueListing, reclassify } from '../listings.js';
import { must } from '../context.js';

const BATCH = 20;
// For a REPAIR the asking price is compared with a working unit, so the scam
// check only applies when the listing is sold as working (extraCosts === 0).
const SCAM_RATIO = 0.6;   // under this share of the market: skip
const WARN_RATIO = 0.7;    // under this: only with a good condition rating and a seller with reviews
const GOOD = ['new', 'as_good_as_new', 'good'];

// Shared with the Fixer: everything after "what is it worth".
export async function shortlistIfProfitable(ctx, company, listing, { agent, value, extraCosts = 0, minNet, repair = null }) {
  const owner = company.owner_id;
  const logistics = logisticsFor(listing, company);
  if (logistics.mode === 'unreachable') {
    await ctx.rejectListing(owner, listing.id, `${logistics.km ?? '?'} km away and the seller doesn't ship`);
    return null;
  }
  // Far under the market is how scams and hidden faults look. Under half: skip.
  // Under ~two thirds: keep it, but say so on the card.
  const ratio = repair ? 1 : Number(listing.price) / value.market;
  if (ratio < SCAM_RATIO) {
    await ctx.rejectListing(owner, listing.id, `suspiciously cheap: €${listing.price} vs ~€${value.market} usual — likely a scam or hidden fault`);
    return null;
  }
  const costs = company.sell_costs + (logistics.mode === 'pickup' ? company.pickup_cost : company.ship_buy_cost) + extraCosts;
  const deal = priceDeal({ asking: Number(listing.price), resale: value.resale, costs, minNet, maxBuy: company.max_buy_price });
  if (!deal.ok) {
    await ctx.rejectListing(owner, listing.id, deal.reason);
    return null;
  }

  // Still available? (Search results lag; reserved items never show in search.)
  const live = await fetchWallapopItemPage(listing.url).catch(() => null);
  if (live?.notFound || live?.isSold || live?.isReserved) {
    await ctx.rejectListing(owner, listing.id, 'already reserved or sold');
    return null;
  }

  // The item page knows more than search: Wallapop's condition rating and the full
  // description. A "working" title with "pantalla rota" inside goes to the Fixer.
  if (live && !repair) {
    if (live.condition === 'has_given_it_all') {
      await ctx.rejectListing(owner, listing.id, 'sold for parts (Wallapop condition)');
      return null;
    }
    const dmg = damageIn(live.description || listing.description);
    if (dmg.broken) {
      must(await ctx.db.from('compusam_listings').update({ condition: 'broken', status: 'new' }).eq('id', listing.id), 'route to fixer');
      return null;
    }
    if (ratio < WARN_RATIO && !(GOOD.includes(live.condition) && live.sellerReviews >= 3)) {
      await ctx.rejectListing(owner, listing.id, `too good to be true: ${Math.round(ratio * 100)}% of market, condition ${live.condition || '?'}, seller ${live.sellerReviews} reviews`);
      return null;
    }
  }

  const notes = [
    `${value.comparables} comparable listings${value.reservedCount ? `, ${value.reservedCount} already reserved` : ''}`,
    logistics.mode === 'pickup' ? `pickup, ${logistics.km} km` : `shipping${logistics.km ? ` (${logistics.km} km away)` : ''}`,
  ];
  if (live?.conditionText) notes.push(`Wallapop: ${live.conditionText}`);
  if (live) notes.push(`${live.views} views, ${live.likes} likes; seller ${live.sellerReviews} reviews (${live.sellerRating}/5)`);
  if (ratio < WARN_RATIO) notes.unshift(`⚠ ${Math.round((1 - ratio) * 100)}% under the usual price — check it isn't locked or faulty before paying`);
  if (live && live.sellerReviews === 0) notes.push('⚠ seller has no reviews');

  must(await ctx.db.from('compusam_appraisals').upsert({
    owner_id: owner,
    listing_id: listing.id,
    agent,
    comparables: value.comparables,
    comparable_label: value.label,
    market_price: value.market,
    resale_price: value.resale,
    offer_price: deal.offer,
    walk_away_price: deal.walkAway,
    costs,
    expected_net: deal.expectedNet,
    repair,
    confidence: value.confidence,
    notes,
  }, { onConflict: 'listing_id' }), 'save appraisal');
  must(await ctx.db.from('compusam_listings').update({ status: 'shortlisted' }).eq('id', listing.id), 'shortlist');

  const age = listing.listed_at ? Math.round((Date.now() - new Date(listing.listed_at).getTime()) / 60000) : null;
  await ctx.log(owner, agent,
    `${agent === 'fixer' ? 'Repair' : 'Deal'}: “${listing.title}” asking €${listing.price}. Resells ~€${value.resale}; offer €${deal.offer} → +€${deal.expectedNet} net.` +
    (age != null && age < 120 ? ` Spotted ${age} min after posting.` : ''),
    { listing_id: listing.id });
  return deal;
}

export const appraiser = {
  name: 'appraiser',
  every: 30_000,
  startDelay: 15_000,
  async run(ctx, company) {
    const owner = company.owner_id;
    const batch = must(await ctx.db.from('compusam_listings')
      .select('*').eq('owner_id', owner).eq('status', 'new').eq('condition', 'working').in('kind', ['flip', 'repair'])
      .order('listed_at', { ascending: false, nullsFirst: false }).limit(BATCH), 'load new listings') || [];

    let shortlisted = 0, rejected = 0;
    for (const stored of batch) {
      const listing = await reclassify(ctx, stored);
      if (isAccessoryListing(listing.title)) { await ctx.rejectListing(owner, listing.id, 'an accessory, not the device'); rejected++; continue; }
      if (listing.condition !== 'working') continue; // re-read as broken: the Fixer's
      const flag = redFlag(listing.title, listing.description);
      if (flag) { await ctx.rejectListing(owner, listing.id, flag); rejected++; continue; }
      if (!listing.model) { await ctx.rejectListing(owner, listing.id, 'model not clear from the title'); rejected++; continue; }
      const value = await valueListing(ctx, owner, listing);
      if (!value) { await ctx.rejectListing(owner, listing.id, 'too few comparable listings to price it'); rejected++; continue; }
      if (value.confidence === 'low') { await ctx.rejectListing(owner, listing.id, 'prices for this model vary too much to be sure'); rejected++; continue; }
      const deal = await shortlistIfProfitable(ctx, company, listing, { agent: 'appraiser', value, minNet: company.min_net_flip });
      if (deal) shortlisted++; else rejected++;
    }

    const today = ctx.todayStartIso();
    const appraisedToday = await ctx.count('compusam_listings', q => q.eq('owner_id', owner).in('status', ['shortlisted', 'rejected', 'proposed']).gte('first_seen_at', today));
    const worthIt = await ctx.count('compusam_appraisals', q => q.eq('owner_id', owner).eq('agent', 'appraiser').gte('created_at', today));
    return {
      line: batch.length ? `Valued ${batch.length}: ${shortlisted} worth it, ${rejected} not` : 'Waiting for new listings',
      stats: { appraised_today: appraisedToday, worth_it_today: worthIt },
    };
  },
};
