// Offers made from the team chat: "offer him €1,500" on a listing the team has
// valued (on your desk, queued, or still waiting for a spot), "send that one",
// "skip it". The same rules as the desk buttons: a card with the Spanish message,
// sent by your Chrome extension when you say send. Each can be undone until the
// message has actually gone out.
import { firstOfferMessage, snipeMessage, withOwnOffer } from './negotiation.js';
import { logisticsFor } from './routing.js';
import { stillForSale } from './listings.js';
import { gemsOf } from './valuation.js';
import { answerDecision, changeOffer, unqueueDecision } from './actions.js';
import { must } from './context.js';

const OFFER_TTL_HOURS = 24;
const euro = (n) => `€${Math.round(Number(n)).toLocaleString('en-GB')}`;

async function cardFor(ctx, owner, listingId) {
  const deals = must(await ctx.db.from('compusam_deals').select('id').eq('owner_id', owner).eq('listing_id', listingId)
    .order('created_at', { ascending: false }).limit(3), 'load deals for listing') || [];
  if (!deals.length) return null;
  const cards = must(await ctx.db.from('compusam_decisions').select('id, status, send_status')
    .eq('owner_id', owner).in('deal_id', deals.map(d => d.id)).in('kind', ['buy', 'repair'])
    .order('created_at', { ascending: false }).limit(1), 'load card for listing') || [];
  return cards[0] || null;
}

// An offer on a listing the team valued. A listing already on your desk (or
// queued) gets its offer changed instead. → result for the chat (throws on a no)
export async function offerOnListing(ctx, company, listingId, { price = null, send = true } = {}) {
  const owner = company.owner_id;
  const a = must(await ctx.db.from('compusam_appraisals').select('*, listing:compusam_listings!inner(*)')
    .eq('owner_id', owner).eq('listing_id', listingId).maybeSingle(), 'load appraisal');
  if (!a?.listing) throw new Error('the team hasn’t valued that listing, so there’s no offer to make');
  const l = a.listing;
  if (l.status === 'proposed') {
    const card = await cardFor(ctx, owner, l.id);
    if (card && (card.status === 'pending' || (card.status === 'approved' && card.send_status === 'queued'))) {
      return offerOnCard(ctx, company, card.id, { price, send });
    }
    throw new Error(card?.send_status === 'sent' ? 'an offer on it was already sent; the Inbox handles the reply' : 'that one already has an offer in progress');
  }
  if (l.status !== 'shortlisted') throw new Error(`that listing was ${l.status === 'rejected' ? `skipped (${l.reject_reason || 'not worth it'})` : l.status}`);

  const asking = Number(l.price);
  const offer = Math.round(Number(price ?? a.offer_price));
  if (!(offer > 0)) throw new Error('a price is needed');
  if (offer > asking) throw new Error(`${euro(offer)} is more than they’re asking (${euro(asking)})`);
  const live = await stillForSale(l.url);
  if (live.up === false) {
    await ctx.rejectListing(owner, l.id, `no longer for sale (${live.why})`);
    throw new Error(`it’s no longer for sale on Wallapop (${live.why})`);
  }

  const kind = a.agent === 'fixer' ? 'repair' : 'buy';
  const lg = logisticsFor(l, company);
  const numbers = withOwnOffer({
    asking, offer: Number(a.offer_price), walk_away: Number(a.walk_away_price), resale: Number(a.resale_price),
    costs: Number(a.costs), net: Number(a.expected_net), comparables: a.comparables, market: Number(a.market_price),
  }, offer);
  const deal = must(await ctx.db.from('compusam_deals').insert({
    owner_id: owner, listing_id: l.id, kind: kind === 'repair' ? 'repair' : 'flip', status: 'proposed',
    offer_price: offer, walk_away_price: a.walk_away_price, resale_price: a.resale_price, expected_net: numbers.net,
  }).select().single(), 'create deal');
  must(await ctx.db.from('compusam_listings').update({ status: 'proposed' }).eq('id', l.id), 'mark proposed');
  const message = offer >= asking
    ? snipeMessage({ id: l.id, title: l.title, offer, logistics: lg.mode, city: l.city })
    : firstOfferMessage({ id: l.id, title: l.title, offer, logistics: lg.mode, city: l.city, kind: kind === 'repair' ? 'repair' : 'flip' });
  const warnings = (a.notes || []).filter(n => n.startsWith('⚠'));
  const card = await ctx.decide(owner, {
    kind, agent: 'closer', dealId: deal.id, title: l.title,
    summary: [`💬 Your offer from the team chat`, ...(a.notes || [])].join(' · '),
    expectedNet: numbers.net,
    expiresAt: new Date(Date.now() + OFFER_TTL_HOURS * 3600000).toISOString(),
    payload: {
      listing: { url: l.url, title: l.title, price: asking, image: l.image, city: l.city, listed_at: l.listed_at },
      numbers, logistics: lg.mode, km: lg.km, repair: a.repair, confidence: a.confidence, warnings, message,
      custom_offer: true, from_chat: true, gems: gemsOf(a.notes),
    },
  });
  const sent = send ? await answerDecision(ctx, owner, card.id, 'autosend') : null;
  await ctx.log(owner, 'closer', `From the team chat: offer ${euro(offer)} on “${l.title}” (≈ +${euro(numbers.net)} net)${send ? ', queued to send' : ', on your desk'}.`, { deal_id: deal.id });
  return { decisionId: card.id, listingId: l.id, created: true, price: offer, asking, net: numbers.net, walkAway: numbers.walk_away, aboveMax: numbers.aboveMax, queued: !!sent?.ok, wait: sent?.wait ?? null, title: l.title };
}

// A card on your desk or in the send queue: change the offer and/or send it.
export async function offerOnCard(ctx, company, decisionId, { price = null, send = true } = {}) {
  const owner = company.owner_id;
  const d = must(await ctx.db.from('compusam_decisions').select('*').eq('owner_id', owner).eq('id', decisionId).maybeSingle(), 'load card');
  if (!d || !['buy', 'repair'].includes(d.kind)) throw new Error('that card isn’t an offer');
  if (d.send_status === 'sent') throw new Error('that offer was already sent; the Inbox handles the reply');
  const wasQueued = d.status === 'approved' && d.send_status === 'queued';
  if (!wasQueued && d.status !== 'pending') throw new Error(`that card was already ${d.status}`);
  const prev = Math.round(Number(d.payload?.numbers?.offer));
  const asking = Number(d.payload?.numbers?.asking ?? d.payload?.listing?.price);
  const offer = price == null ? prev : Math.round(Number(price));
  if (!(offer > 0)) throw new Error('a price is needed');
  if (asking > 0 && offer > asking) throw new Error(`${euro(offer)} is more than they’re asking (${euro(asking)})`);

  if (offer !== prev) {
    if (wasQueued) await unqueueDecision(ctx, owner, d.id);
    const r = await changeOffer(ctx, owner, d.id, offer);
    if (!r.ok) throw new Error(r.error);
  }
  let queued = wasQueued && offer === prev, wait = null;
  if (send && !queued) {
    const r = await answerDecision(ctx, owner, d.id, 'autosend');
    if (!r.ok) throw new Error(r.error);
    queued = true;
    wait = r.wait ?? null;
  }
  const n = withOwnOffer(d.payload?.numbers || {}, offer);
  return { decisionId: d.id, created: false, price: offer, prevOffer: prev, prevQueued: wasQueued, asking, net: n.net, walkAway: n.walk_away, aboveMax: n.aboveMax, queued, wait, title: d.payload?.listing?.title || d.title };
}

// Undo an offer from the chat, as long as it hasn't gone out
export async function withdrawOffer(ctx, company, op) {
  const owner = company.owner_id;
  const d = must(await ctx.db.from('compusam_decisions').select('*').eq('owner_id', owner).eq('id', op.decisionId).maybeSingle(), 'load card');
  if (!d) throw new Error('that card is gone');
  if (d.send_status === 'sent') throw new Error('the message was already sent to the seller');
  if (op.created) {
    must(await ctx.db.from('compusam_decisions').update({ status: 'expired', processed: true, send_status: null }).eq('id', d.id), 'withdraw card');
    if (d.deal_id) await ctx.updateDeal(owner, d.deal_id, { status: 'lost', lost_reason: 'withdrawn from the team chat' });
    if (op.listingId) must(await ctx.db.from('compusam_listings').update({ status: 'shortlisted' }).eq('owner_id', owner).eq('id', op.listingId), 'back to the shortlist');
    return;
  }
  if (d.status === 'approved' && d.send_status === 'queued') await unqueueDecision(ctx, owner, d.id);
  if (op.prevOffer && op.prevOffer !== op.price) {
    const r = await changeOffer(ctx, owner, d.id, op.prevOffer);
    if (!r.ok) throw new Error(r.error);
  }
  if (op.prevQueued) await answerDecision(ctx, owner, d.id, 'autosend');
}

// How an offer from the chat reads in the chat
export function offerLabel(r) {
  const what = `${r.created ? 'Offer' : r.prevOffer !== r.price ? `Offer changed ${euro(r.prevOffer)} →` : 'Offer'} ${euro(r.price)} on “${r.title}”`;
  const where = r.queued ? (r.wait ? `queued, but not going out yet: ${r.wait}` : 'queued: your Chrome sends it in a minute or two') : 'on your desk';
  const net = r.net != null ? ` · about ${r.net >= 0 ? '+' : '−'}${euro(Math.abs(r.net))} if they accept` : '';
  const over = r.aboveMax ? ` · above the ${euro(r.walkAway)} the team would pay at most` : '';
  return `${what} — ${where}${net}${over}`;
}
