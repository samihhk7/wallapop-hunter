// APPRAISER — values every new WORKING listing against comparable units, works out
// the offer and the most we'd pay, and shortlists the ones that clear the floor.
// Broken listings go to the Fixer instead.
//
// Hidden gems rank higher: a misspelled or vague title few buyers find, a price
// typo, a seller who doesn't know what it's worth ("era de mi padre"), few views,
// a price cut, extras in the box. Each shows on the card with its own emoji.
//
// Two stages, so the expensive one only runs on promising listings:
//  1. From search data: distance, price vs market, how long it's been unsold, margin.
//  2. From the item page: still available? exact storage (sharper price), Wallapop's
//     condition rating, damage in the full description, battery health, seller
//     reviews. Then the final offer, and a score to rank it on your desk.
import { fetchWallapopItemPage, isAccessoryListing } from '../../wallapop.js';
import {
  redFlag, damageIn, negotiationCue, CONDITION_FACTOR, dealScore, round5, notTheDevice,
  misspelling, isVagueTitle, priceTypo, sellerClue, untested, attention, extrasIn, gemsOf, gemBoost,
} from '../valuation.js';
import { priceDeal } from '../negotiation.js';
import { logisticsFor } from '../routing.js';
import { valueListing, reclassify, classify, sameAdSellers, RING_SELLERS } from '../listings.js';
import { must } from '../context.js';
import { avoidHit, avoidReason } from '../orders.js';
import { reportSearchResult } from '../chat.js';

const BATCH = 20;
// Risk rules FLAG, they don't reject (your call: "you never know"). Flagged deals
// show ⚠ HIGH RISK on the card and rank lower, so clean deals come first.
const SCAM_RATIO = 0.6;      // under this share of the market: high risk
const WARN_RATIO = 0.7;      // under this, without a good condition rating and a seller with reviews: high risk
const RISK_SCORE_FACTOR = 0.6;
const GOOD = ['new', 'as_good_as_new', 'good'];
const STALE_DAYS = 7;        // a bargain nobody bought in a week usually has a catch
const HAS_STORAGE = ['iphone', 'ipad', 'steamdeck'];
const BATTERY_JOB = { iphone: 25, ipad: 45, macbook: 55 };
const VAGUE_PAGES_PER_RUN = 5; // vague titles looked up on their item page per run
const TYPO_SCORE_FACTOR = 0.3;  // a price typo is a long shot: the seller will most likely correct it

const reject = async (ctx, owner, listing, reason) => { await ctx.rejectListing(owner, listing.id, reason); return null; };

// Shared with the Fixer: everything after "what is it worth".
export async function shortlistIfProfitable(ctx, company, listing, { agent, value, extraCosts = 0, minNet, repair = null }) {
  const owner = company.owner_id;
  const asking = Number(listing.price);
  const notes = [];
  const risks = [];

  // ── Stage 1: search data only ──
  const logistics = logisticsFor(listing, company);
  if (logistics.mode === 'unreachable') return reject(ctx, owner, listing, `${logistics.km ?? '?'} km away and the seller doesn't ship`);

  let ratio = repair ? 1 : asking / value.market;
  if (ratio < SCAM_RATIO) risks.push(`only ${Math.round(ratio * 100)}% of the usual price (~€${value.market}) — could be a different product, a scam or a hidden fault`);
  // Several "sellers" posting the identical ad within hours: a scam ring
  const ring = await sameAdSellers(ctx, owner, listing);
  if (ring >= RING_SELLERS) risks.push(`the same ad (title and price) was put up by ${ring} different sellers within hours — a common scam pattern`);

  const ageDays = listing.listed_at ? (Date.now() - new Date(listing.listed_at).getTime()) / 86400000 : 0;
  if (!repair && ageDays > STALE_DAYS && ratio < 0.8) {
    return reject(ctx, owner, listing, `unsold for ${Math.round(ageDays)} days at ${Math.round(ratio * 100)}% of market — there's usually a catch`);
  }

  // Hidden gems from the search data
  const gems = [];
  const typo = misspelling(listing.title);
  if (typo) gems.push(`🔤 Misspelled “${typo}” in the title: buyers searching the usual name may miss it`);
  if (isVagueTitle(listing.title)) gems.push(`🔎 The title doesn't name the model (“${listing.title}”); the description says ${listing.variant || listing.model}`);
  let cue = negotiationCue(listing.description);
  const firstPrice = Number(listing.first_price);
  if (firstPrice > asking) {
    const cut = 1 - asking / firstPrice;
    if (cut >= 0.05) gems.push(`📉 Price cut from €${firstPrice} to €${asking} (−${Math.round(cut * 100)}%): the seller wants it gone`);
    if (cut >= 0.1 && !cue) cue = 'flexible';
  }
  let costs = company.sell_costs + (logistics.mode === 'pickup' ? company.pickup_cost : company.ship_buy_cost) + extraCosts;
  const first = priceDeal({ asking, resale: value.resale, costs, minNet, maxBuy: company.max_buy_price, cue });
  if (!first.ok) return reject(ctx, owner, listing, first.reason);

  // ── Stage 2: the item page ──
  const live = await fetchWallapopItemPage(listing.url).catch(() => null);
  if (live?.notFound || live?.isSold || live?.isReserved || live?.isExpired) return reject(ctx, owner, listing, 'already reserved or sold');

  if (live) {
    // Exact storage → compare with the same storage only (a 256 GB iPhone isn't a 128 GB one)
    if (live.storage && listing.model && HAS_STORAGE.includes(listing.product_type)) {
      const variant = `${listing.model} ${live.storage}`;
      if (listing.variant !== variant) {
        must(await ctx.db.from('compusam_listings').update({ variant }).eq('id', listing.id), 'set variant');
        const sharper = await valueListing(ctx, owner, { ...listing, variant });
        if (sharper && sharper.label === variant && sharper.confidence !== 'low') {
          value = sharper;
          ratio = repair ? 1 : asking / sharper.market;
          notes.push(`priced against ${live.storage} units only`);
        }
      }
    }
  }

  let resale = value.resale;
  if (live && !repair) {
    if (live.condition === 'has_given_it_all') return reject(ctx, owner, listing, 'sold for parts (Wallapop condition)');
    const dmg = damageIn(live.description || listing.description);
    if (dmg.broken) {
      // A "working" title with "pantalla rota" inside: the Fixer's call
      must(await ctx.db.from('compusam_listings').update({
        condition: 'broken', status: 'new', description: (live.description || listing.description || '').slice(0, 2000),
      }).eq('id', listing.id), 'route to fixer');
      return null;
    }
    // Wallapop's condition rating changes what it resells for
    const factor = CONDITION_FACTOR[live.condition] ?? 1;
    if (factor !== 1) resale = round5(resale * factor);
    // Battery health: under 80% means a battery job before resale
    const job = BATTERY_JOB[listing.product_type];
    if (dmg.battery != null && job) {
      if (dmg.battery < 80) { costs += job; notes.push(`battery ${dmg.battery}% — new battery ~€${job} included`); }
      else if (dmg.battery < 85) { resale -= 10; notes.push(`battery ${dmg.battery}% — priced a little lower`); }
      else notes.push(`battery ${dmg.battery}%`);
    }
  }

  const text = live?.description || listing.description || '';
  if (!repair) {
    const clue = sellerClue(text);
    if (clue) gems.push(`💎 The seller may not know what it's worth: “${clue}”`);
    const extras = extrasIn(`${listing.title} ${text}`, listing.product_type, resale);
    if (extras) { resale += extras.value; gems.push(extras.note); }
    const notTried = untested(text);
    if (notTried) notes.push(`⚠ The seller hasn't tested it (“${notTried}”): check it works before paying`);
  }
  if (live) {
    const eyes = attention({ views: live.views, likes: live.likes, listedAt: listing.listed_at });
    if (eyes) gems.push(eyes.note);
  }

  if (live) {
    // Seller trust, and the "too good to be true" gate
    if (!repair && live.sellerReviews === 0 && ratio < 0.8) risks.push('brand-new seller (no reviews) with a bargain price');
    if (!repair && ratio >= SCAM_RATIO && ratio < WARN_RATIO && !(GOOD.includes(live.condition) && live.sellerReviews >= 3)) {
      risks.push(`${Math.round(ratio * 100)}% of market with condition “${live.conditionText || live.condition || '?'}” and ${live.sellerReviews} seller reviews`);
    }
    if (live.conditionText) notes.push(`Wallapop: ${live.conditionText}`);
    notes.push(`${live.views} views, ${live.likes} likes; seller ${live.sellerReviews} reviews (${live.sellerRating}/5)`);
  }

  // Final numbers with everything known
  const deal = priceDeal({ asking, resale, costs, minNet, maxBuy: company.max_buy_price, cue });
  if (!deal.ok) return reject(ctx, owner, listing, deal.reason);

  notes.unshift(
    `${value.comparables} comparable listings · sells ${value.liquidity === 'fast' ? 'fast' : value.liquidity === 'slow' ? 'slowly' : 'normally'} (~${value.daysToSell} days)`,
    logistics.mode === 'pickup' ? `pickup, ${logistics.km} km` : `shipping${logistics.km ? ` (${logistics.km} km away)` : ''}`,
  );
  if (cue) notes.push(cue === 'firm' ? 'seller says the price is fixed' : cue === 'urgent' ? 'seller is in a hurry — opening lower' : 'seller is open to offers — opening lower');
  // A price typo: offered at the asking price (never auto-sent), numbers both ways
  const pt = repair ? null : priceTypo({ asking, market: value.market, description: text });
  if (pt) {
    const atReal = Math.round(resale - costs - pt.real);
    gems.unshift((pt.kind === 'description'
      ? `💥 Possible price typo: listed at €${asking}, but the description says €${pt.real}`
      : `💥 Possible missing zero: €${asking} for a ~€${value.market} item`) +
      `. If they meant €${pt.real}: ${atReal >= minNet ? `still +€${atReal}` : 'not worth it'}`);
  }
  notes.unshift(...gems);
  if (risks.length) notes.unshift(...risks.map(r => `⚠ HIGH RISK: ${r} — check it isn't locked, fake or faulty before paying`));
  else if (!repair && ratio < 0.75) notes.unshift(`⚠ ${Math.round((1 - ratio) * 100)}% under the usual price — check it isn't locked or faulty before paying`);

  const score = Math.round(dealScore({ expectedNet: deal.expectedNet, buyPrice: deal.offer, daysToSell: value.daysToSell, confidence: value.confidence })
    * (risks.length ? RISK_SCORE_FACTOR : 1) * gemBoost(gemsOf(gems)) * (pt ? TYPO_SCORE_FACTOR : 1));
  must(await ctx.db.from('compusam_appraisals').upsert({
    owner_id: owner,
    listing_id: listing.id,
    agent,
    comparables: value.comparables,
    comparable_label: value.label,
    market_price: value.market,
    resale_price: resale,
    offer_price: deal.offer,
    walk_away_price: deal.walkAway,
    costs,
    expected_net: deal.expectedNet,
    repair,
    confidence: value.confidence,
    score,
    liquidity: value.liquidity,
    days_to_sell: value.daysToSell,
    notes,
    created_at: new Date().toISOString(), // when it was last valued (a price drop re-values it)
  }, { onConflict: 'listing_id' }), 'save appraisal');
  must(await ctx.db.from('compusam_listings').update({ status: 'shortlisted' }).eq('id', listing.id), 'shortlist');

  const age = listing.listed_at ? Math.round((Date.now() - new Date(listing.listed_at).getTime()) / 60000) : null;
  await ctx.log(owner, agent,
    `${agent === 'fixer' ? 'Repair' : 'Deal'}: “${listing.title}” asking €${asking}. Resells ~€${resale}; offer €${deal.offer} → +€${deal.expectedNet} net (score ${score}).` +
    (age != null && age < 120 ? ` Spotted ${age} min after posting.` : '') +
    (gems.length ? ` ${gems.map(g => [...g][0]).join('')}` : ''),
    { listing_id: listing.id });
  await reportSearchResult(ctx, company, listing, deal);
  return deal;
}

export const appraiser = {
  name: 'appraiser',
  every: 15_000,
  startDelay: 15_000,
  async run(ctx, company) {
    const owner = company.owner_id;
    const batch = must(await ctx.db.from('compusam_listings')
      .select('*').eq('owner_id', owner).eq('status', 'new').eq('condition', 'working').in('kind', ['flip', 'repair'])
      .order('listed_at', { ascending: false, nullsFirst: false }).limit(BATCH), 'load new listings') || [];

    let shortlisted = 0, rejected = 0, vaguePages = 0;
    for (const stored of batch) {
      let listing = await reclassify(ctx, stored);
      const avoided = avoidHit(company.orders, listing);
      if (avoided) { await ctx.rejectListing(owner, listing.id, avoidReason(avoided)); rejected++; continue; }
      // "Móvil Apple" with nothing in the description: Wallapop's own fields on the
      // item page often name the model ("Apple · iPhone 15 Pro · 256 GB")
      if (!listing.model && isVagueTitle(listing.title) && vaguePages < VAGUE_PAGES_PER_RUN) {
        vaguePages++;
        const page = await fetchWallapopItemPage(listing.url).catch(() => null);
        if (page?.characteristics) {
          const description = `${listing.description || ''}\n[Wallapop] ${page.characteristics}`.trim().slice(0, 2000);
          const c = classify(listing.title, description);
          if (c.model) {
            must(await ctx.db.from('compusam_listings').update({ description, ...c }).eq('id', listing.id), 'read vague title');
            listing = { ...listing, description, ...c };
          }
        }
      }
      if (isAccessoryListing(listing.title)) { await ctx.rejectListing(owner, listing.id, 'an accessory, not the device'); rejected++; continue; }
      if (listing.condition !== 'working') continue; // re-read as broken: the Fixer's
      const flag = redFlag(listing.title, listing.description);
      if (flag) { await ctx.rejectListing(owner, listing.id, flag); rejected++; continue; }
      if (notTheDevice(listing.title, listing.product_type)) { await ctx.rejectListing(owner, listing.id, 'not the device itself (a game, accessory, part, lot or look-alike such as a PlayStation Portal)'); rejected++; continue; }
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
