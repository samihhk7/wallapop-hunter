// What happens when you answer something — from the HQ desk or from Telegram.
// Both go through these functions, which check ownership themselves (the agents'
// database client bypasses row-level security).
import { evaluateCounter, counterReplyMessage, shortName, firstOfferMessage, withOwnOffer } from './negotiation.js';
import { createVaultItemForDeal, proposeListing } from './agents/lister.js';
import { must } from './context.js';
import { stillForSale } from './listings.js';

const ANSWERS = { approve: 'approved', skip: 'skipped', autosend: 'approved' };
const SENDABLE = ['buy', 'repair', 'reply', 'ship', 'chat'];
const OFFER_KINDS = ['buy', 'repair'];          // the only messages that count towards the daily limit
const OPEN_DEALS = ['proposed', 'offered', 'negotiating'];
// Send failures that happen before the message is sent, and usually pass
const RETRYABLE = /frame with id|no tab with id|tab was closed|no answer from the page|chat box not found|send button stayed disabled|send button not found|never finished loading/i;
const SEND_RETRIES = 1;
export const COVERED_RETRIES = 60;  // the send window was covered: says nothing about the listing, so keep trying (it goes out once you step away)
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// The Chrome extension checked in recently and is sending for real (not dry run)
export const extensionLive = (company, now = Date.now()) =>
  !!(company?.ext_live && company.ext_seen_at && now - Date.parse(company.ext_seen_at) < 10 * 60000);

export const isQuietHour = (company, hour) => company.quiet_start_hour > company.quiet_end_hour
  ? hour >= company.quiet_start_hour || hour < company.quiet_end_hour
  : hour >= company.quiet_start_hour && hour < company.quiet_end_hour;

// Why a queued message hasn't gone out yet, in plain words (null = it's next).
export function queueWait(company, { hour, offersToday = 0, kind = 'buy', now = Date.now() }) {
  const seen = company.ext_seen_at && now - Date.parse(company.ext_seen_at) < 10 * 60000;
  if (!seen) return 'the Chrome extension isn\'t running: it goes out once Chrome is open with the extension on';
  if (!company.ext_live) return 'the extension is in dry run: it fills the message in but doesn\'t send it';
  if (isQuietHour(company, hour)) return `quiet hours: it goes out at ${String(company.quiet_end_hour).padStart(2, '0')}:00`;
  if (OFFER_KINDS.includes(kind) && offersToday >= company.messages_per_day) return `today's new-offer limit is reached (${offersToday}/${company.messages_per_day}): it goes out tomorrow`;
  return null;
}

export async function answerDecision(ctx, ownerId, decisionId, answer) {
  const status = ANSWERS[answer];
  if (!status) return { ok: false, error: 'answer must be approve, autosend or skip' };
  const d = must(await ctx.db.from('compusam_decisions').select('*').eq('owner_id', ownerId).eq('id', decisionId).maybeSingle(), 'load decision');
  if (!d) return { ok: false, error: 'not found' };
  if (d.status !== 'pending') return { ok: false, error: `already ${d.status}` };
  const autosend = answer === 'autosend';
  if (autosend && !(SENDABLE.includes(d.kind) && d.payload?.message)) return { ok: false, error: 'this card has no message to send' };
  const updated = must(await ctx.db.from('compusam_decisions')
    .update({ status, decided_at: new Date().toISOString(), ...(autosend ? { send_status: 'queued', send_error: null } : {}) })
    .eq('id', d.id).eq('status', 'pending').select().maybeSingle(), 'answer decision');
  if (!updated) return { ok: false, error: 'already answered' };
  // Auto-send: the deal moves on only once your Chrome reports the message sent
  if (!autosend) await processDecision(ctx, updated);
  const company = await ctx.company(ownerId);
  let wait = null;
  if (autosend) {
    const offersToday = OFFER_KINDS.includes(d.kind) ? await offersSentToday(ctx, ownerId) : 0;
    wait = queueWait(company, { hour: ctx.madridHour(), offersToday, kind: d.kind });
  }
  await ctx.telegram?.markAnswered(company, d.id, autosend ? `🤖 Queued — ${wait ? esc(wait) : 'your Chrome sends it in a minute or two'}` : status === 'approved' ? '✅ Done' : '⏭ Skipped');
  return { ok: true, decision: updated, ...(autosend ? { wait } : {}) };
}

const offersSentToday = (ctx, owner) =>
  ctx.count('compusam_decisions', q => q.eq('owner_id', owner).in('kind', OFFER_KINDS).eq('send_status', 'sent').gte('sent_at', ctx.todayStartIso()));

// "Back to desk": take a queued message out of the send queue
export async function unqueueDecision(ctx, ownerId, decisionId) {
  const updated = must(await ctx.db.from('compusam_decisions')
    .update({ status: 'pending', decided_at: null, send_status: null, send_error: null, notified: true })
    .eq('owner_id', ownerId).eq('id', decisionId).eq('status', 'approved').eq('send_status', 'queued')
    .select('id').maybeSingle(), 'unqueue decision');
  return updated ? { ok: true } : { ok: false, error: 'it isn\'t waiting to be sent any more' };
}

// ─── Auto-send (the CompuSam Chrome extension) ───────────────
// The extension authenticates with the company's send_key (HQ › Settings), asks
// for the next approved message, sends it from your logged-in Wallapop in your
// own Chrome, and reports back. Nothing goes out during quiet hours or beyond
// your daily message limit.

export async function companyBySendKey(ctx, key) {
  if (typeof key !== 'string' || key.length < 32) return null;
  return must(await ctx.db.from('compusam_company').select('*').eq('send_key', key).maybeSingle(), 'company by key');
}

// mode: 'live' | 'dry' — what the extension is set to (remembered, so Closer
// only puts offers on autopilot while something is actually sending them).
// Replies to chats go first; new offers follow, up to the daily limit.
export async function sendQueue(ctx, company, mode = null) {
  const owner = company.owner_id;
  if (mode === 'live' || mode === 'dry') {
    must(await ctx.db.from('compusam_company').update({ ext_seen_at: new Date().toISOString(), ext_live: mode === 'live' }).eq('owner_id', owner), 'extension heartbeat');
  }
  if (isQuietHour(company, ctx.madridHour())) return { items: [], waiting: `quiet hours until ${String(company.quiet_end_hour).padStart(2, '0')}:00` };
  const offersToday = await offersSentToday(ctx, owner);
  const limit = company.messages_per_day;
  const rows = must(await ctx.db.from('compusam_decisions')
    .select('id, kind, title, payload, decided_at, deal:compusam_deals(listing:compusam_listings(wallapop_id, url, title))')
    .eq('owner_id', owner).eq('status', 'approved').eq('send_status', 'queued')
    .order('decided_at', { ascending: true }).limit(30), 'load send queue') || [];
  const replies = rows.filter(r => !OFFER_KINDS.includes(r.kind));
  const offers = offersToday < limit ? rows.filter(r => OFFER_KINDS.includes(r.kind)) : [];
  const items = [...replies, ...offers].map(r => {
    const hash = r.payload?.conv_hash;
    const itemId = r.deal?.listing?.wallapop_id;
    const openUrl = hash ? `https://es.wallapop.com/app/chat?conversationId=${encodeURIComponent(hash)}`
      : itemId ? `https://es.wallapop.com/app/chat?itemId=${encodeURIComponent(itemId)}` : null;
    return {
      id: r.id, kind: r.kind, title: r.payload?.listing?.title || r.deal?.listing?.title || r.title,
      itemId, openUrl, message: String(r.payload?.message || '').slice(0, 300),
    };
  }).filter(i => i.openUrl && i.message).slice(0, 3);
  const heldOffers = rows.some(r => OFFER_KINDS.includes(r.kind)) && offersToday >= limit;
  return {
    items, offersToday, limit,
    ...(!items.length && heldOffers ? { waiting: `new-offer limit reached (${offersToday}/${limit}); replies still go out` } : {}),
  };
}

// result: { ok, dryRun, error, blocked }
export async function reportSend(ctx, company, decisionId, result = {}) {
  const owner = company.owner_id;
  const d = must(await ctx.db.from('compusam_decisions').select('*').eq('owner_id', owner).eq('id', decisionId).maybeSingle(), 'load decision');
  if (!d || d.send_status !== 'queued') return { ok: false, error: 'not queued' };
  const name = shortName(d.payload?.listing?.title || d.title);

  if (result.ok && !result.dryRun) {
    const updated = must(await ctx.db.from('compusam_decisions')
      .update({ send_status: 'sent', sent_at: new Date().toISOString(), send_error: null }).eq('id', d.id).select().single(), 'mark sent');
    await processDecision(ctx, updated);
    await ctx.log(owner, d.kind === 'chat' ? 'inbox' : 'closer',
      d.kind === 'chat' ? `💬 ${d.payload?.nudge ? 'Followed up' : 'Replied'} (${d.title}): “${d.payload.message}”` : `🤖 Sent from your Wallapop: “${d.payload.message}” → ${name}.`,
      d.deal_id ? { deal_id: d.deal_id } : null);
    return { ok: true };
  }

  // The extension's window was covered by other windows (extension 1.3+ says so):
  // nothing wrong with the listing or the message, so try again next minute
  if (!result.ok && result.hidden && !result.blocked) {
    const covered = Number(d.payload?.covered_tries) || 0;
    if (covered < COVERED_RETRIES) {
      must(await ctx.db.from('compusam_decisions').update({
        decided_at: new Date().toISOString(), send_error: String(result.error).slice(0, 300), payload: { ...(d.payload || {}), covered_tries: covered + 1 },
      }).eq('id', d.id).eq('send_status', 'queued'), 'retry covered send');
      if (!covered) await ctx.log(owner, d.kind === 'chat' ? 'inbox' : 'closer', `Auto-send for “${name}”: your other windows covered the extension's small window, so Wallapop didn't draw the chat. It goes out the next time you leave the computer for a minute.`, d.deal_id ? { deal_id: d.deal_id } : null);
      return { ok: true, retry: true };
    }
  }

  // A hiccup before anything was typed or sent (the window closed, the chat was
  // slow to load): try once more by itself. Safe: before sending, the extension
  // checks the chat and never sends the same message twice.
  if (!result.ok && !result.blocked && RETRYABLE.test(String(result.error || ''))) {
    // "Chat box not found" often means the listing is gone: then there's nothing to bring back
    if (OFFER_KINDS.includes(d.kind) && /chat box not found/i.test(result.error) && d.payload?.listing?.url) {
      const s = await stillForSale(d.payload.listing.url);
      if (s.up === false) {
        must(await ctx.db.from('compusam_decisions').update({ status: 'expired', processed: true, send_status: null, send_error: null }).eq('id', d.id), 'drop gone offer');
        if (d.deal_id) await ctx.updateDeal(owner, d.deal_id, { status: 'lost', lost_reason: `listing ${s.why} on Wallapop` });
        await ctx.log(owner, 'closer', `“${name}” was ${s.why} on Wallapop before the offer went out — dropped it instead of bringing it back to your desk.`, d.deal_id ? { deal_id: d.deal_id } : null);
        return { ok: true, dropped: true };
      }
    }
    const tries = Number(d.payload?.send_tries) || 0;
    if (tries < SEND_RETRIES) {
      must(await ctx.db.from('compusam_decisions').update({
        decided_at: new Date().toISOString(), send_error: String(result.error).slice(0, 300), payload: { ...(d.payload || {}), send_tries: tries + 1 },
      }).eq('id', d.id).eq('send_status', 'queued'), 'retry send');
      await ctx.log(owner, d.kind === 'chat' ? 'inbox' : 'closer', `Auto-send hiccup for “${name}” (${result.error}). Trying again in a minute or two.`, d.deal_id ? { deal_id: d.deal_id } : null);
      return { ok: true, retry: true };
    }
  }

  // Dry run or failure: the card goes back on your desk (and to Telegram)
  must(await ctx.db.from('compusam_decisions').update({
    status: 'pending', decided_at: null, notified: false,
    send_status: result.ok ? 'dry_run' : 'failed',
    send_error: result.ok ? null : String(result.error || 'unknown error').slice(0, 300),
  }).eq('id', d.id), 'return card');
  const text = result.ok
    ? `🧪 Dry run OK for “${name}”: the chat opened and the message was filled in, but not sent. Turn dry run off in the extension to send for real.`
    : `⚠ Auto-send failed for “${name}”: ${result.error || 'unknown error'}.${result.blocked ? ' Auto-send is paused — check Wallapop in Chrome.' : ''} The card is back so you can send it yourself or try again.`;
  await ctx.log(owner, 'closer', text, { deal_id: d.deal_id });
  await ctx.telegram?.send(company, text).catch(() => {});
  return { ok: true };
}

// Your own offer on a card that hasn't been answered yet — any amount, lower or
// higher than the team suggested. Recalculates the profit and rewrites the
// Spanish message with your price; the Telegram card updates in place.
export async function changeOffer(ctx, ownerId, decisionId, rawPrice) {
  const price = Math.round(Number(String(rawPrice ?? '').replace(',', '.').replace(/[^0-9.]/g, '')));
  if (!(price > 0)) return { ok: false, error: 'a price is needed' };
  const d = must(await ctx.db.from('compusam_decisions').select('*').eq('owner_id', ownerId).eq('id', decisionId).maybeSingle(), 'load decision');
  if (!d) return { ok: false, error: 'not found' };
  if (d.status !== 'pending') return { ok: false, error: `already ${d.status}` };
  if (!['buy', 'repair', 'reply'].includes(d.kind) || !d.deal_id) return { ok: false, error: 'this card has no offer to change' };

  const deal = await ctx.deal(ownerId, d.deal_id);
  const l = deal ? await ctx.listing(ownerId, deal.listing_id) : null;
  const p = { ...(d.payload || {}), custom_offer: true };
  let expectedNet, title = d.title;

  if (d.kind === 'reply') {
    const appraisal = must(await ctx.db.from('compusam_appraisals').select('costs').eq('listing_id', deal.listing_id).maybeSingle(), 'load appraisal');
    expectedNet = Math.round(Number(deal.resale_price) - (Number(appraisal?.costs) || 0) - price);
    const action = p.their_price != null && price >= Number(p.their_price) ? 'accept' : 'counter';
    Object.assign(p, { price, action, expected_net: expectedNet, message: counterReplyMessage({ id: `${d.id}${price}`, action, price }) });
    title = `${action === 'accept' ? 'Accept' : 'Counter at'} €${price}: ${shortName(l?.title)}`;
  } else {
    p.numbers = withOwnOffer(p.numbers || {}, price);
    expectedNet = p.numbers.net;
    p.message = firstOfferMessage({ id: l?.id || d.id, title: l?.title || d.title, offer: price, logistics: p.logistics, city: l?.city, kind: d.kind === 'repair' ? 'repair' : 'flip' });
    await ctx.updateDeal(ownerId, d.deal_id, { offer_price: price, expected_net: expectedNet });
  }

  const updated = must(await ctx.db.from('compusam_decisions')
    .update({ payload: p, expected_net: expectedNet, title }).eq('id', d.id).eq('status', 'pending').select().maybeSingle(), 'save own offer');
  if (!updated) return { ok: false, error: 'already answered' };
  await ctx.log(ownerId, 'closer', `You set your own offer: €${price} for “${shortName(l?.title || d.title)}” (≈ ${expectedNet >= 0 ? '+' : ''}€${expectedNet} net).`, { deal_id: d.deal_id });
  await ctx.telegram?.refreshDecision(await ctx.company(ownerId), updated);
  return { ok: true, decision: updated, expectedNet };
}

// Acts on an answered decision. Idempotent: only runs once per decision.
export async function processDecision(ctx, d) {
  if (d.processed) return;
  if (d.send_status === 'queued') return; // waiting for your Chrome to send it
  const owner = d.owner_id;
  const approved = d.status === 'approved';
  const p = d.payload || {};
  const company = await ctx.company(owner);

  switch (d.kind) {
    case 'buy':
    case 'repair': {
      if (approved) {
        await ctx.updateDeal(owner, d.deal_id, { status: 'offered' });
        await ctx.log(owner, 'closer', `Offer sent: €${p.numbers?.offer} for “${shortName(d.title)}”.`, { deal_id: d.deal_id });
        // With the inbox on autopilot the team reads the seller's answer itself
        if (!(company.inbox_autopilot && extensionLive(company))) await ctx.telegram?.dealPrompt(company, d.deal_id, 'offered');
      } else {
        await ctx.updateDeal(owner, d.deal_id, { status: 'lost', lost_reason: 'skipped by you' });
        const deal = await ctx.deal(owner, d.deal_id);
        if (deal) await ctx.rejectListing(owner, deal.listing_id, 'skipped by you');
      }
      break;
    }
    case 'reply': {
      if (approved) {
        if (p.action === 'accept') {
          await ctx.updateDeal(owner, d.deal_id, { status: 'accepted', agreed_price: p.price, expected_net: p.expected_net });
          await ctx.log(owner, 'closer', `Deal agreed at €${p.price} for “${shortName(d.title)}”. Over to Dispatch.`, { deal_id: d.deal_id });
        } else if (p.action === 'counter') {
          await ctx.updateDeal(owner, d.deal_id, { status: 'negotiating', offer_price: p.price, expected_net: p.expected_net });
          if (!(company.inbox_autopilot && extensionLive(company))) await ctx.telegram?.dealPrompt(company, d.deal_id, 'offered');
        } else {
          await ctx.updateDeal(owner, d.deal_id, { status: 'lost', lost_reason: 'seller asked too much' });
        }
      }
      break;
    }
    case 'pickup_run': {
      for (const s of p.stops || []) {
        await ctx.updateDeal(owner, s.deal_id, approved ? { logistics: 'pickup' } : { logistics: 'manual' });
        if (approved) await ctx.telegram?.dealPrompt(company, s.deal_id, 'pickup');
      }
      if (approved) await ctx.log(owner, 'dispatch', `Run confirmed: ${p.stops?.length} stop${p.stops?.length === 1 ? '' : 's'}, ${p.total_km} km.`);
      break;
    }
    case 'ship': {
      await ctx.updateDeal(owner, d.deal_id, { logistics: approved ? 'ship' : 'manual' });
      if (approved) await ctx.telegram?.dealPrompt(company, d.deal_id, 'pickup');
      break;
    }
    case 'list': {
      if (approved) {
        const deal = await ctx.deal(owner, d.deal_id);
        await ctx.updateDeal(owner, d.deal_id, { status: 'listed', listed_at: new Date().toISOString(), listed_price: p.price });
        if (deal?.vault_item_id) {
          must(await ctx.db.from('vault_items').update({ resell_price: p.floor_price ?? p.price, updated_at: new Date().toISOString() })
            .eq('user_id', owner).eq('id', deal.vault_item_id), 'update vault price');
        }
        await ctx.log(owner, 'lister', `Listed “${p.title}” at €${p.price}.`, { deal_id: d.deal_id });
        await ctx.telegram?.dealPrompt(company, d.deal_id, 'listed');
      }
      break;
    }
    case 'reprice': {
      if (approved) {
        await ctx.updateDeal(owner, d.deal_id, { listed_price: p.to, listed_at: new Date().toISOString() });
        await ctx.log(owner, 'lister', `Price dropped from €${p.from} to €${p.to}.`, { deal_id: d.deal_id });
      }
      break;
    }
    case 'chat': {
      // Only when the team's own words went out; if you replied yourself, the
      // inbox reads what you actually wrote on the next sync
      if (approved && d.send_status === 'sent') await applyChatOutcome(ctx, company, d);
      break;
    }
    default:
      break;
  }
  must(await ctx.db.from('compusam_decisions').update({ processed: true, status: d.status === 'approved' ? 'done' : d.status }).eq('id', d.id), 'mark processed');
}

// A chat reply went out: move the deal along with what was agreed in it.
async function applyChatOutcome(ctx, company, d) {
  const owner = d.owner_id;
  const p = d.payload || {};
  const name = shortName(p.listing?.title || d.title);
  const price = Math.round(Number(p.agreed_price) || 0);
  if (p.side === 'buying' && d.deal_id) {
    const deal = await ctx.deal(owner, d.deal_id);
    if (!deal || !OPEN_DEALS.includes(deal.status)) return;
    if (p.outcome === 'agreed' && price > 0) {
      await dealAction(ctx, owner, d.deal_id, 'accepted', price);
      await ctx.telegram?.send(company, `🤝 <b>${esc(name)}</b>: the seller agreed to <b>€${price}</b>. Dispatch is planning how to get it; you'll get a card.`).catch(() => {});
    } else if (p.outcome === 'lost') {
      await ctx.updateDeal(owner, d.deal_id, { status: 'lost', lost_reason: p.note || 'seller said no' });
      await ctx.log(owner, 'inbox', `“${name}”: ${p.note || 'the seller said no'}. Deal closed.`, { deal_id: d.deal_id });
    } else if (Number(p.our_price) > 0 && Number(p.our_price) !== Number(deal.offer_price)) {
      await ctx.updateDeal(owner, d.deal_id, { status: 'negotiating', offer_price: Math.round(Number(p.our_price)) });
    } else if (deal.status === 'offered' && !p.nudge) {
      await ctx.updateDeal(owner, d.deal_id, { status: 'negotiating' });
    }
    return;
  }
  if (p.side === 'selling' && p.outcome === 'agreed' && price > 0) {
    const who = esc(d.title.split(' · ')[0] || 'A buyer');
    await ctx.log(owner, 'inbox', `Agreed to sell “${name}” for €${price} (${who}).`);
    await ctx.telegram?.send(company, `🤝 <b>${esc(name)}</b>: agreed to sell for <b>€${price}</b> to ${who}. Accept their offer in Wallapop when it arrives, or arrange the handover.${p.listing?.url ? ` <a href="${esc(p.listing.url)}">Open chat</a>` : ''}`).catch(() => {});
  }
}

// Things only you know: the seller said yes, countered, you bought it, repaired it, sold it.
const NEEDS_PRICE = new Set(['counter', 'bought', 'sold']);

export async function dealAction(ctx, ownerId, dealId, action, rawPrice) {
  const deal = await ctx.deal(ownerId, dealId);
  if (!deal) return { ok: false, error: 'not found' };
  const price = rawPrice == null || rawPrice === '' ? null : Math.round(Number(String(rawPrice).replace(',', '.')));
  if (NEEDS_PRICE.has(action) && !(price > 0)) return { ok: false, error: 'a price is needed' };
  const company = await ctx.company(ownerId);
  const l = await ctx.listing(ownerId, deal.listing_id);
  const name = shortName(l?.title);
  const appraisal = must(await ctx.db.from('compusam_appraisals').select('*').eq('listing_id', deal.listing_id).maybeSingle(), 'load appraisal');
  const costs = Number(appraisal?.costs) || company.sell_costs;

  switch (action) {
    case 'accepted': {
      const agreed = price ?? Number(deal.offer_price);
      await ctx.updateDeal(ownerId, dealId, { status: 'accepted', agreed_price: agreed, expected_net: Math.round(Number(deal.resale_price) - costs - agreed) });
      await ctx.log(ownerId, 'closer', `Seller said yes to €${agreed} for “${name}”. Over to Dispatch.`, { deal_id: dealId });
      return { ok: true };
    }
    case 'counter': {
      const e = evaluateCounter({ counter: price, offer: Number(deal.offer_price), walkAway: Number(deal.walk_away_price), resale: Number(deal.resale_price), costs });
      await ctx.updateDeal(ownerId, dealId, { status: 'negotiating' });
      const label = e.action === 'accept' ? `Accept €${price}` : e.action === 'counter' ? `Counter at €${e.price}` : 'Walk away';
      await ctx.decide(ownerId, {
        kind: 'reply', agent: 'closer', dealId,
        title: `${label}: ${name}`,
        summary: e.action === 'walk'
          ? `They want €${price}; the most we pay is €${deal.walk_away_price} (that would leave €${e.expectedNet}).`
          : `They want €${price}. At €${e.price} you'd make about €${e.expectedNet}.`,
        expectedNet: e.action === 'walk' ? null : e.expectedNet,
        payload: { action: e.action, price: e.price, expected_net: e.expectedNet, their_price: price, listing: { url: l?.url, title: l?.title },
                   message: counterReplyMessage({ id: dealId + price, action: e.action, price: e.price }) },
      });
      return { ok: true, evaluation: e };
    }
    case 'bought': {
      const next = deal.kind === 'repair' ? 'repairing' : 'ready';
      await ctx.updateDeal(ownerId, dealId, { status: next, agreed_price: price });
      const fresh = await ctx.deal(ownerId, dealId);
      await createVaultItemForDeal(ctx, company, fresh);
      if (next === 'ready') await proposeListing(ctx, company, await ctx.deal(ownerId, dealId));
      await ctx.log(ownerId, 'closer', `Bought “${name}” for €${price}.${next === 'repairing' ? ' On the repair bench.' : ''}`, { deal_id: dealId });
      if (next === 'repairing') await ctx.telegram?.dealPrompt(company, dealId, 'repairing');
      return { ok: true };
    }
    case 'repaired': {
      if (deal.status !== 'repairing') return { ok: false, error: 'not on the repair bench' };
      await ctx.updateDeal(ownerId, dealId, { status: 'ready' });
      await proposeListing(ctx, company, await ctx.deal(ownerId, dealId));
      await ctx.log(ownerId, 'fixer', `Repaired “${name}”. Ready to list.`, { deal_id: dealId });
      return { ok: true };
    }
    case 'sold': {
      await ctx.updateDeal(ownerId, dealId, { status: 'sold', sold_price: price, sold_at: new Date().toISOString() });
      let profit = null;
      if (deal.vault_item_id) {
        const v = must(await ctx.db.from('vault_items').select('purchase_price, parts').eq('user_id', ownerId).eq('id', deal.vault_item_id).maybeSingle(), 'load vault item');
        profit = Math.round(price - (Number(v?.purchase_price) || 0) - (Number(v?.parts) || 0));
        must(await ctx.db.from('vault_items').update({ status: 'SOLD', resell_price: price, profit, updated_at: new Date().toISOString() })
          .eq('user_id', ownerId).eq('id', deal.vault_item_id), 'mark vault sold');
      }
      await ctx.log(ownerId, 'ledger', `Sold “${name}” for €${price}${profit != null ? ` (+€${profit})` : ''}.`, { deal_id: dealId });
      return { ok: true, profit };
    }
    case 'lost': {
      await ctx.updateDeal(ownerId, dealId, { status: 'lost', lost_reason: 'marked lost by you' });
      return { ok: true };
    }
    case 'undo': {
      // A tap in the wrong place: step the deal back one stage.
      if (['accepted', 'negotiating'].includes(deal.status)) {
        await ctx.updateDeal(ownerId, dealId, { status: 'offered', agreed_price: null, logistics: null, pickup_run_id: null });
        must(await ctx.db.from('compusam_decisions').update({ status: 'expired', processed: true })
          .eq('owner_id', ownerId).eq('deal_id', dealId).eq('status', 'pending'), 'withdraw follow-ups');
        await ctx.log(ownerId, 'closer', `Undone: “${name}” is back to “offer sent, waiting for the seller”.`, { deal_id: dealId });
        return { ok: true, status: 'offered' };
      }
      if (deal.status === 'offered') {
        // "I sent it" by mistake: the offer card goes back on the desk
        await ctx.updateDeal(ownerId, dealId, { status: 'proposed' });
        const card = must(await ctx.db.from('compusam_decisions').select('id').eq('owner_id', ownerId).eq('deal_id', dealId)
          .in('kind', ['buy', 'repair']).order('created_at', { ascending: false }).limit(1).maybeSingle(), 'find offer card');
        if (card) {
          must(await ctx.db.from('compusam_decisions').update({
            status: 'pending', processed: false, notified: false, decided_at: null,
            expires_at: new Date(Date.now() + 24 * 3600000).toISOString(),
          }).eq('id', card.id), 'reopen offer card');
        }
        await ctx.log(ownerId, 'closer', `Undone: the offer for “${name}” is back on your desk (not sent).`, { deal_id: dealId });
        return { ok: true, status: 'proposed' };
      }
      return { ok: false, error: `nothing to undo from “${deal.status}”` };
    }
    default:
      return { ok: false, error: `unknown action ${action}` };
  }
}
