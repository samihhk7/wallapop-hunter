// INBOX — the team runs your Wallapop chats.
//
// The Chrome extension reads your inbox every minute and hands new messages over
// (ingestInbox). This employee then:
//   - answers sellers about the offers the team made (never above the most we'd pay)
//   - answers buyers about your listings (never below your floor price)
//   - follows up when a seller goes quiet (twice), or a keen buyer does (once)
//   - sends you, on Telegram, only what it shouldn't decide alone: scheduling a
//     meetup, questions the listing doesn't answer, anything odd, and chats about
//     purchases the team didn't start.
// Replies go out through the extension's send queue; replies and follow-ups are
// unlimited, only new offers count towards the daily limit.
import { brainReady, draftReply, AI_BUDGET_USD, checkBrain } from './brain.js';
import { chatSpend, teamPost } from './chat.js';
import { inboxOrders } from './orders.js';
import { shortName } from './negotiation.js';
import { round5 } from './valuation.js';
import { fetchWallapopItemPage } from '../wallapop.js';
import { must, agreedSpend } from './context.js';

const HOUR = 3600000;
const FIRST_SYNC_WINDOW = 12 * HOUR;   // first time a chat is seen: only answer messages this recent
const BUY_NUDGES = [24, 48];           // hours after our last message: 1st and 2nd follow-up
const GIVE_UP_AFTER = 72;              // hours after the 2nd follow-up → the deal is written off
const SELL_NUDGE_AFTER = 24;
const MAX_REPLY = 300;
const OPEN_DEALS = ['proposed', 'offered', 'negotiating'];

export const chatUrl = (hash) => `https://es.wallapop.com/app/chat?conversationId=${encodeURIComponent(hash)}`;

// ─── Pure helpers (tested) ──────────────────────────────────

// Where a chat stands after a sync. msgs: [{ id, from_self, type, sent_at }]
// → { lastIn, lastOut, needsReply, baseline }
export function chatState(existing, msgs, now = Date.now()) {
  const byTime = (a, b) => Date.parse(b.sent_at) - Date.parse(a.sent_at);
  const lastIn = msgs.filter(m => !m.from_self && (m.type || 'text') === 'text').sort(byTime)[0] || null;
  const lastOut = msgs.filter(m => m.from_self).sort(byTime)[0] || null;
  const unanswered = !!lastIn && (!lastOut || Date.parse(lastIn.sent_at) > Date.parse(lastOut.sent_at));
  const handled = !!lastIn && existing?.handled_msg_id === lastIn.id;
  if (!existing) {
    const recent = !!lastIn && now - Date.parse(lastIn.sent_at) < FIRST_SYNC_WINDOW;
    return { lastIn, lastOut, needsReply: unanswered && recent, baseline: !(unanswered && recent) };
  }
  return { lastIn, lastOut, needsReply: unanswered && !handled, baseline: false };
}

// Selling: the lowest price, and what to say when someone asks for "your best price"
export function sellingPrices(price, pct = 0.9, floorOverride = null) {
  const p = Number(price) || 0;
  const floor = floorOverride != null ? Number(floorOverride) : Math.max(5, round5(p * pct));
  const discount = Math.max(floor, round5((p + floor) / 2));
  return { price: p, floor, discount };
}

// Euro amounts written in a Spanish message ("180 €", "180€", "€180", "180 euros")
export function eurosIn(text) {
  const out = [];
  const re = /(?:€\s*(\d{1,5}(?:[.,]\d{1,2})?))|(?:(\d{1,5}(?:[.,]\d{1,2})?)\s*(?:€|eur(?:o|os)?\b|pavos\b))/gi;
  for (const m of String(text || '').matchAll(re)) out.push(Number((m[1] || m[2]).replace(',', '.')));
  return out;
}

// The safety net under the model: prices outside your limits, or a reply that
// isn't a sendable message, go to you instead.
// facts: { side, max (buying), floor (selling) }
export function checkReply(out, facts) {
  const r = { ...out, reply: String(out.reply || '').trim(), why: null };
  const fail = (why) => ({ ...r, action: 'needs_you', why });
  if (r.action === 'needs_you') return { ...r, why: r.note || 'needs your call' };
  if (r.action !== 'reply') return r;
  if (!r.reply) return fail('empty reply');
  if (r.reply.length > MAX_REPLY) return fail('reply too long');
  if (/https?:\/\/|www\.|whats ?app|telegram|@[a-z0-9_.-]+\.[a-z]{2,}|\b\d{9}\b/i.test(r.reply)) return fail('reply contains contact details or a link');
  // Repeating THEIR number ("120 € se me va de presupuesto") is fine; what we propose or agree isn't
  const theirs = Number(r.their_price);
  const said = eurosIn(r.reply).filter(n => !(theirs > 0 && n === theirs && r.outcome !== 'agreed' && r.our_price !== theirs));
  const amounts = [...said, r.our_price, r.outcome === 'agreed' ? r.agreed_price : null].filter(n => n != null && !Number.isNaN(n));
  if (facts.side === 'buying') {
    const over = amounts.find(n => n > facts.max);
    if (over != null) return fail(`would offer €${over}, above the most we pay (€${facts.max})`);
  } else {
    const under = amounts.find(n => n < facts.floor);
    if (under != null) return fail(`would sell for €${under}, below your floor (€${facts.floor})`);
  }
  if (r.outcome === 'agreed' && !(Number(r.agreed_price) > 0)) return fail('agreed without a price');
  return r;
}

// Follow-up due on a chat that's waiting for the other side? → 'nudge' | 'give_up' | null
export function followUpDue(conv, { dealStatus = null, now = Date.now() } = {}) {
  if (conv.mode !== 'auto' || conv.needs_reply || !conv.last_out_at) return null;
  const outAt = Date.parse(conv.last_out_at);
  if (conv.last_in_at && Date.parse(conv.last_in_at) > outAt) return null; // they answered
  const hours = (now - outAt) / HOUR;
  if (!conv.is_mine) {
    if (!['offered', 'negotiating'].includes(dealStatus)) return null;
    if (conv.nudges < BUY_NUDGES.length) return hours >= BUY_NUDGES[conv.nudges] ? 'nudge' : null;
    return hours >= GIVE_UP_AFTER ? 'give_up' : null;
  }
  // Selling: one nudge to a buyer who talked to us and went quiet (not ancient chats)
  if (conv.nudges > 0 || conv.item_status !== 'published' || !conv.last_in_at) return null;
  return hours >= SELL_NUDGE_AFTER && hours < 72 ? 'nudge' : null;
}

export function nudgeMessage(conv, deal, n) {
  const name = shortName(conv.item_title);
  if (conv.is_mine) return `¡Hola! ¿Sigues interesado en el ${name}? Sigue disponible 🙂`;
  const offer = Math.round(Number(deal?.offer_price) || 0);
  return n === 0
    ? `¡Hola! ¿Sigue disponible el ${name}? Mi oferta de ${offer} € sigue en pie 🙂`
    : `Buenas, te escribo por última vez por el ${name}. Si te encajan ${offer} €, lo cerramos hoy mismo.`;
}

// ─── From the extension: new messages ───────────────────────
// payload: { conversations: [{ hash, item: { hash, title, price, status, is_mine, slug },
//            with_user: { name }, messages: [{ id, from_self, text, timestamp, type }] }] }
export async function ingestInbox(ctx, company, payload) {
  const owner = company.owner_id;
  const convs = Array.isArray(payload?.conversations) ? payload.conversations.slice(0, 40) : [];
  let fresh = 0;
  for (const c of convs) {
    if (typeof c?.hash !== 'string' || !/^[a-z0-9]{6,40}$/i.test(c.hash) || !Array.isArray(c.messages)) continue;
    const msgs = c.messages.filter(m => m?.id && Number(m.timestamp) > 0).slice(0, 30).map(m => ({
      owner_id: owner, id: String(m.id).slice(0, 80), conv_hash: c.hash, from_self: !!m.from_self,
      type: String(m.type || 'text').slice(0, 40), text: String(m.text ?? '').slice(0, 1000),
      sent_at: new Date(Number(m.timestamp)).toISOString(),
    }));
    if (msgs.length) must(await ctx.db.from('compusam_messages').upsert(msgs, { onConflict: 'owner_id,id', ignoreDuplicates: true }), 'save messages');

    const existing = must(await ctx.db.from('compusam_conversations').select('*').eq('owner_id', owner).eq('hash', c.hash).maybeSingle(), 'load chat');
    const item = c.item || {};
    const isMine = !!item.is_mine;

    // A chat about a listing the team made an offer on → link it to the deal
    let dealId = existing?.deal_id ?? null;
    if (!isMine && !dealId && item.hash) {
      const l = must(await ctx.db.from('compusam_listings').select('id').eq('owner_id', owner).eq('wallapop_id', String(item.hash)).maybeSingle(), 'find listing');
      if (l) dealId = must(await ctx.db.from('compusam_deals').select('id').eq('owner_id', owner).eq('listing_id', l.id).maybeSingle(), 'find deal')?.id ?? null;
    }

    const s = chatState(existing, msgs);
    const later = (a, b) => (!a ? b : !b ? a : Date.parse(a) > Date.parse(b) ? a : b);
    const row = {
      owner_id: owner, hash: c.hash,
      item_hash: item.hash ? String(item.hash) : existing?.item_hash ?? null,
      item_title: item.title ? String(item.title).slice(0, 200) : existing?.item_title ?? null,
      item_price: Number(item.price) > 0 ? Number(item.price) : existing?.item_price ?? null,
      item_status: item.status ? String(item.status) : existing?.item_status ?? null,
      item_slug: item.slug ? String(item.slug).slice(0, 200) : existing?.item_slug ?? null,
      is_mine: isMine,
      with_name: c.with_user?.name ? String(c.with_user.name).slice(0, 60) : existing?.with_name ?? null,
      deal_id: dealId,
      last_in_at: later(existing?.last_in_at, s.lastIn?.sent_at),
      last_out_at: later(existing?.last_out_at, s.lastOut?.sent_at),
      updated_at: new Date().toISOString(),
    };
    if (s.baseline && s.lastIn) row.handled_msg_id = s.lastIn.id;
    row.needs_reply = s.needsReply;

    const newIncoming = s.lastIn && (!existing?.last_in_at || Date.parse(s.lastIn.sent_at) > Date.parse(existing.last_in_at));
    if (newIncoming) row.nudges = 0;
    must(await ctx.db.from('compusam_conversations').upsert(row, { onConflict: 'owner_id,hash' }), 'save chat');
    if (s.needsReply) fresh++;

    // A queued reply is out of date if they wrote again, or someone (you) already answered
    const stale = must(await ctx.db.from('compusam_decisions').select('id, created_at, status')
      .eq('owner_id', owner).eq('kind', 'chat').eq('payload->>conv_hash', c.hash)
      .or('status.eq.pending,send_status.eq.queued'), 'load queued replies') || [];
    for (const d of stale) {
      const made = Date.parse(d.created_at);
      const superseded = (newIncoming && Date.parse(s.lastIn.sent_at) > made) || (s.lastOut && Date.parse(s.lastOut.sent_at) > made);
      if (!superseded) continue;
      must(await ctx.db.from('compusam_decisions').update({ status: 'expired', processed: true, send_status: null }).eq('id', d.id), 'expire old reply');
      await ctx.telegram?.markAnswered(company, d.id, '↩ Out of date — the chat moved on');
    }
  }
  return { ok: true, chats: convs.length, toAnswer: fresh };
}

// ─── The extension checks in every minute ───────────────────
// body: { mode: 'live'|'dry', inbox: error message or null, paused: bool }
// A problem reading your inbox is logged and sent to Telegram once, and only if it
// lasts: Wallapop's 5-minute login pass sometimes lapses for a minute while it
// renews, which isn't worth a message.
const EXT_ERROR_GRACE_MS = 5 * 60000;
const extState = new Map(); // owner → { err, since, announced }
// The newest extension in the repo; an older one gets one note in the team chat
export const EXT_LATEST = '1.3.1';
export const olderVersion = (v, than) => {
  const a = String(v || '0').split('.').map(Number), b = String(than).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) < (b[i] || 0);
  return false;
};
const toldAbout = new Map(); // owner → extension version already told about (this run)
async function tellToUpdate(ctx, owner, version) {
  if (!version || !olderVersion(version, EXT_LATEST) || toldAbout.get(owner) === version) return;
  toldAbout.set(owner, version);
  const already = await ctx.count('compusam_chat', q => q.eq('owner_id', owner).eq('author', 'closer').ilike('text', `%version ${version}%${EXT_LATEST}%`)).catch(() => 0);
  if (already) return;
  const text = `Your Chrome extension is version ${version}; ${EXT_LATEST} fixes offers and replies that failed with “chat box not found” or “send button stayed disabled” because your other windows covered its small window: it now sends when you step away from the computer for a minute. To update: open chrome://extensions in Chrome and press ↻ (reload) on CompuSam Auto-send.`;
  await ctx.log(owner, 'closer', text);
  await teamPost(ctx, owner, 'closer', text).catch(e => console.error('[compusam] update note failed:', e.message));
}

export async function extensionHello(ctx, company, body = {}) {
  const owner = company.owner_id;
  await tellToUpdate(ctx, owner, body.version).catch(e => console.error('[compusam] version check failed:', e.message));
  must(await ctx.db.from('compusam_company').update({ ext_seen_at: new Date().toISOString(), ext_live: body.mode === 'live' }).eq('owner_id', owner), 'extension heartbeat');
  const err = body.inbox ? String(body.inbox).slice(0, 200) : null;
  const prev = extState.get(owner);
  if (!prev) {
    extState.set(owner, { err, since: Date.now(), announced: false });
    if (!err) await ctx.log(owner, 'inbox', `Chrome extension connected (${body.mode === 'live' ? 'sending for real' : 'dry run'}).`);
    return { ok: true };
  }
  if (!err) {
    if (prev.announced) await ctx.log(owner, 'inbox', 'The Chrome extension is reading your inbox again.');
    extState.set(owner, { err: null, since: Date.now(), announced: false });
    return { ok: true };
  }
  const since = prev.err ? prev.since : Date.now();   // when this run of problems began
  const announce = !prev.announced && (body.paused || Date.now() - since >= EXT_ERROR_GRACE_MS);
  extState.set(owner, { err, since, announced: prev.announced || announce });
  if (announce) {
    const text = `⚠ The Chrome extension can't read your Wallapop inbox: ${err}.${body.paused ? ' It has paused itself: log in to Wallapop in that Chrome, then switch Auto-send back on.' : ' It has been trying for 5 minutes and keeps trying every minute; you\'ll see here when it\'s back.'}`;
    await ctx.log(owner, 'inbox', text);
    await ctx.telegram?.send(company, text.replace(/&/g, '&amp;').replace(/</g, '&lt;')).catch(() => {});
  }
  return { ok: true };
}

// ─── The employee ────────────────────────────────────────────
const failures = new Map(); // conv hash → { n, until }
const keyOk = new Map();    // owner → last AI key check result

export const inbox = {
  name: 'inbox',
  every: 20_000,
  startDelay: 40_000,
  async run(ctx, company) {
    const owner = company.owner_id;
    if (!company.inbox_autopilot) return { line: 'Off: you answer your chats yourself', stats: {} };

    // Is the AI key good? (free check, hourly) Tell you once if it isn't.
    const brain = brainReady() ? await checkBrain() : { ok: false };
    if (brainReady() && brain.ok !== keyOk.get(owner)) {
      if (!brain.ok) {
        await ctx.log(owner, 'inbox', `⚠ AI replies are off: ${brain.error}. New chats come to you until it's fixed.`);
        await ctx.telegram?.send(company, `⚠ AI replies are off: ${brain.error}. New chats come to you until it's fixed.`).catch(() => {});
      } else if (keyOk.has(owner)) {
        await ctx.log(owner, 'inbox', 'AI replies are working again.');
      } else {
        await ctx.log(owner, 'inbox', 'AI key checked: replies are on.');
      }
      keyOk.set(owner, brain.ok);
    }

    // This month's AI spend lives in the employee's own stats (capped by AI_BUDGET_USD)
    const month = new Date().toISOString().slice(0, 7);
    const prev = must(await ctx.db.from('compusam_agent_status').select('stats').eq('owner_id', owner).eq('agent', 'inbox').maybeSingle(), 'load inbox stats');
    const spend = { month, usd: prev?.stats?.ai_month === month ? Number(prev.stats.ai_usd) || 0 : 0, base: prev?.stats || {} };
    spend.chat = await chatSpend(ctx, owner, month); // the team chat uses the same monthly budget

    const todo = must(await ctx.db.from('compusam_conversations').select('*')
      .eq('owner_id', owner).eq('needs_reply', true).eq('mode', 'auto')
      .order('last_in_at', { ascending: true }).limit(6), 'load chats to answer') || [];
    let answered = 0;
    for (const conv of todo) {
      const f = failures.get(conv.hash);
      if (f && Date.now() < f.until) continue;
      try {
        await answerChat(ctx, company, conv, spend);
        failures.delete(conv.hash);
        answered++;
      } catch (e) {
        const n = (f?.n || 0) + 1;
        failures.set(conv.hash, { n, until: Date.now() + Math.min(30, 2 ** n) * 60000 });
        console.error('[compusam] inbox reply failed:', e.message);
        if (n >= 3) {
          await toYou(ctx, company, conv, await historyOf(ctx, owner, conv.hash), { reply: '', why: `the team couldn't answer it (${String(e.message).slice(0, 120)})` });
          await markHandled(ctx, conv, await historyOf(ctx, owner, conv.hash));
          failures.delete(conv.hash);
        }
      }
    }
    const followed = await followUps(ctx, company);

    const waitingOnThem = await ctx.count('compusam_conversations', q => q.eq('owner_id', owner).eq('needs_reply', false).gte('updated_at', new Date(Date.now() - 7 * 86400000).toISOString()));
    const yours = await ctx.count('compusam_decisions', q => q.eq('owner_id', owner).eq('kind', 'chat').eq('status', 'pending'));
    const repliedToday = await ctx.count('compusam_decisions', q => q.eq('owner_id', owner).eq('kind', 'chat').eq('send_status', 'sent').gte('sent_at', ctx.todayStartIso()));
    return {
      line: !brainReady() ? 'Reading chats; AI replies need ANTHROPIC_API_KEY on the server'
        : !brain.ok ? `⚠ AI replies off: ${brain.error}`
        : spend.usd + spend.chat >= AI_BUDGET_USD ? `AI budget for this month used ($${AI_BUDGET_USD}); new chats come to you`
        : answered || followed ? `Answered ${answered} chat${answered === 1 ? '' : 's'}${followed ? `, ${followed} follow-up${followed === 1 ? '' : 's'}` : ''}`
        : yours ? `${yours} chat${yours === 1 ? '' : 's'} need${yours === 1 ? 's' : ''} you` : 'Inbox under control',
      stats: { replied_today: repliedToday, needs_you: yours, active_chats: waitingOnThem, ai_month: month, ai_usd: Math.round(spend.usd * 10000) / 10000,
        ai_chat_usd: Math.round(spend.chat * 10000) / 10000, ai_total_usd: Math.round((spend.usd + spend.chat) * 10000) / 10000, ai_budget_usd: AI_BUDGET_USD },
    };
  },
};

async function historyOf(ctx, owner, hash) {
  const rows = must(await ctx.db.from('compusam_messages').select('id, from_self, type, text, sent_at')
    .eq('owner_id', owner).eq('conv_hash', hash).order('sent_at', { ascending: false }).limit(20), 'load chat history') || [];
  return rows.reverse();
}

async function markHandled(ctx, conv, history, patch = {}) {
  const lastIn = [...history].reverse().find(m => !m.from_self && (m.type || 'text') === 'text');
  must(await ctx.db.from('compusam_conversations').update({ needs_reply: false, handled_msg_id: lastIn?.id ?? conv.handled_msg_id, updated_at: new Date().toISOString(), ...patch })
    .eq('owner_id', conv.owner_id).eq('hash', conv.hash), 'mark chat handled');
}

const theirLatest = (history) => {
  const out = [];
  for (const m of [...history].reverse()) {
    if (m.from_self) break;
    if ((m.type || 'text') === 'text') out.unshift(m.text);
  }
  return out.join(' / ').slice(0, 400);
};

async function answerChat(ctx, company, conv, spend = null) {
  const owner = company.owner_id;
  const history = await historyOf(ctx, owner, conv.hash);
  const deal = conv.deal_id ? await ctx.deal(owner, conv.deal_id) : null;
  const listing = deal ? await ctx.listing(owner, deal.listing_id) : null;

  // Chats the team has no brief for: yours
  if (!conv.is_mine && (!deal || !OPEN_DEALS.includes(deal.status))) {
    const why = !deal ? 'a chat about something you\'re buying that the team didn\'t start'
      : `the deal is already “${deal.status}”, so this is about pickup or delivery`;
    await toYou(ctx, company, conv, history, { reply: '', why });
    return markHandled(ctx, conv, history);
  }
  if (conv.is_mine && conv.item_status === 'sold') {
    await toYou(ctx, company, conv, history, { reply: '', why: 'a buyer writing about an item that\'s already sold' });
    return markHandled(ctx, conv, history);
  }
  const brain = brainReady() ? await checkBrain() : { ok: false, error: 'no ANTHROPIC_API_KEY on the server' };
  if (!brain.ok) {
    await toYou(ctx, company, conv, history, { reply: '', why: `AI replies are off (${brain.error})` });
    return markHandled(ctx, conv, history);
  }
  if (spend && spend.usd + (spend.chat || 0) >= AI_BUDGET_USD) {
    await toYou(ctx, company, conv, history, { reply: '', why: `this month's AI budget ($${AI_BUDGET_USD}) is used up` });
    return markHandled(ctx, conv, history);
  }

  // Selling: read the listing once, so questions can be answered from it
  if (conv.is_mine && !conv.item_description && conv.item_slug) {
    const page = await fetchWallapopItemPage(`https://es.wallapop.com/item/${conv.item_slug}`).catch(() => null);
    const description = [page?.description, page?.characteristics, page?.conditionText].filter(Boolean).join(' · ').slice(0, 2000);
    if (description) {
      conv.item_description = description;
      must(await ctx.db.from('compusam_conversations').update({ item_description: description }).eq('owner_id', owner).eq('hash', conv.hash), 'save item description');
    }
  }

  const facts = factsFor(company, conv, deal, listing);
  const drafted = await draftReply({ facts, history });
  if (spend) {
    // Save the spend straight away, so a crash later in this run can't lose it
    spend.usd += drafted.cost;
    await ctx.status(owner, 'inbox', { stats: { ...spend.base, ai_month: spend.month, ai_usd: Math.round(spend.usd * 10000) / 10000, ai_total_usd: Math.round((spend.usd + (spend.chat || 0)) * 10000) / 10000, ai_budget_usd: AI_BUDGET_USD } });
  }
  const out = checkReply(drafted.out, facts);
  const their = theirLatest(history);

  if (out.action === 'needs_you') {
    await toYou(ctx, company, conv, history, out);
  } else if (out.action === 'reply' && await overLimit(ctx, company, conv, deal, out)) {
    // A seller saying yes commits your money: past your limit, that's your call
    const agreed = Math.round(Number(out.agreed_price));
    await toYou(ctx, company, conv, history, { ...out, why: `the seller agreed at €${agreed}, but your agreed deals would go past your €${company.max_stock_value} limit. The reply is ready if you want it` });
  } else if (out.action === 'reply') {
    await queueReply(ctx, company, conv, { message: out.reply, outcome: out.outcome, agreed_price: out.agreed_price, our_price: out.our_price, their_price: out.their_price, their, note: out.note });
  } else if (out.outcome === 'lost' && deal && !conv.is_mine) {
    await ctx.updateDeal(owner, deal.id, { status: 'lost', lost_reason: out.note || 'seller said no' });
    await ctx.log(owner, 'inbox', `“${shortName(conv.item_title)}”: ${out.note || 'the seller is out'}. Deal closed.`, { deal_id: deal.id });
  }
  return markHandled(ctx, conv, history, { note: String(out.note || out.why || '').slice(0, 300) || null });
}

// Buying, the seller says yes, and the deals already agreed + this one would go
// past your money limit
export async function overLimit(ctx, company, conv, deal, out) {
  if (conv.is_mine || !deal || out.outcome !== 'agreed') return false;
  const tied = await agreedSpend(ctx, company.owner_id);
  return tied + (Number(out.agreed_price) || 0) > Number(company.max_stock_value);
}

function factsFor(company, conv, deal, listing) {
  if (!conv.is_mine) {
    const offer = Math.round(Number(deal.offer_price) || 0);
    const max = Math.round(Number(deal.walk_away_price) || offer);
    const close = Math.round(max * 1.08);
    return {
      side: 'buying', max,
      item: `${listing?.title || conv.item_title} — seller's asking price €${Math.round(Number(listing?.price ?? conv.item_price) || 0)}${listing?.city ? `, in ${listing.city}` : ''}. Description: ${(listing?.description || '').slice(0, 800) || '(none)'}`,
      priceRules: [
        `Our current offer: €${offer}. The most we will pay: €${max}.`,
        `- They accept €${offer} → confirm the deal at €${offer} (outcome agreed).`,
        `- They ask a price of €${max} or less → accept their price (outcome agreed).`,
        `- They ask between €${max} and €${close} → offer €${max} once, saying it's the most you can do. If they already refused €${max}, thank them and leave it (outcome lost).`,
        `- They ask more than €${close} → say politely that €${max} is your limit (outcome lost if they clearly won't come down).`,
        `- Never write an amount above €${max}.`,
      ].join('\n'),
      extra: [
        `Plan: ${deal.logistics === 'pickup' ? `collect in person around ${company.home_label}, paying cash or Bizum`
          : deal.logistics === 'ship' ? 'buy with Wallapop shipping' : 'buy with Wallapop shipping, or collect in person if they prefer'}.`,
        'When a price is agreed, confirm it warmly and say you\'ll confirm the details (shipping or pickup) shortly. Do not arrange them yourself.',
        inboxOrders(company.orders),
      ].filter(Boolean).join('\n'),
    };
  }
  const p = sellingPrices(conv.item_price, Number(company.sell_floor_pct) || 0.9, conv.floor_price);
  return {
    side: 'selling', floor: p.floor,
    item: `${conv.item_title} — listed at €${p.price}. Status: ${conv.item_status || 'published'}. Listing details: ${(conv.item_description || '').slice(0, 1500) || '(not available)'}`,
    priceRules: [
      `Listed at €${p.price}. The lowest the owner accepts: €${p.floor}.`,
      `- They offer €${p.floor} or more → accept (outcome agreed at their price).`,
      `- They offer less than €${p.floor} → counter at whichever is higher: €${p.floor}, or halfway between their offer and €${p.price} rounded to 5.`,
      `- They ask for a discount or "your best price" without a number → offer €${p.discount}.`,
      `- Never write an amount below €${p.floor}.`,
    ].join('\n'),
    extra: [
      `The owner ships with Wallapop shipping (the buyer buys or sends an offer from the listing, and the owner accepts it) or hands over in person around ${company.home_label}.`,
      conv.item_status === 'reserved' ? 'The item is RESERVED for someone else right now: say so, and offer to let them know if it frees up.' : '',
      'When a price is agreed: confirm it, and say that for shipping they can send that offer from the listing with shipping and you\'ll accept it, or ask which day suits them to meet.',
      inboxOrders(company.orders),
    ].filter(Boolean).join('\n'),
  };
}

// Put a reply straight into the send queue (approved by the house rules)
async function queueReply(ctx, company, conv, r) {
  const now = new Date().toISOString();
  must(await ctx.db.from('compusam_decisions').insert({
    owner_id: company.owner_id, kind: 'chat', agent: 'inbox', deal_id: conv.deal_id ?? null,
    title: `${conv.with_name || (conv.is_mine ? 'Buyer' : 'Seller')} · ${shortName(conv.item_title)}`,
    summary: r.their ? `They said: “${r.their}”` : null,
    payload: {
      conv_hash: conv.hash, side: conv.is_mine ? 'selling' : 'buying', message: r.message, their: r.their || null,
      outcome: r.outcome || 'none', agreed_price: r.agreed_price ?? null, our_price: r.our_price ?? null, their_price: r.their_price ?? null,
      note: r.note || null, nudge: r.nudge ?? null,
      listing: { title: conv.item_title, url: chatUrl(conv.hash) },
    },
    status: 'approved', decided_at: now, send_status: 'queued', notified: true,
  }), 'queue reply');
}

// Something the team shouldn't decide alone: a card on your desk / in Telegram
async function toYou(ctx, company, conv, history, out) {
  const their = theirLatest(history);
  must(await ctx.db.from('compusam_decisions').insert({
    owner_id: company.owner_id, kind: 'chat', agent: 'inbox', deal_id: conv.deal_id ?? null,
    title: `${conv.with_name || (conv.is_mine ? 'Buyer' : 'Seller')} · ${shortName(conv.item_title)}`,
    summary: `Needs you: ${out.why || out.note || 'the team isn\'t sure'}`,
    payload: {
      conv_hash: conv.hash, side: conv.is_mine ? 'selling' : 'buying', message: out.reply || '', their: their || null,
      outcome: out.outcome || 'none', agreed_price: out.agreed_price ?? null, our_price: out.our_price ?? null, their_price: out.their_price ?? null,
      why: out.why || out.note || null, needs_you: true,
      listing: { title: conv.item_title, url: chatUrl(conv.hash) },
    },
  }), 'chat to you');
  await ctx.log(company.owner_id, 'inbox', `Sent you the chat with ${conv.with_name || 'someone'} about “${shortName(conv.item_title)}”: ${out.why || out.note || 'needs your call'}.`, conv.deal_id ? { deal_id: conv.deal_id } : null);
}

async function followUps(ctx, company) {
  const owner = company.owner_id;
  const convs = must(await ctx.db.from('compusam_conversations').select('*')
    .eq('owner_id', owner).eq('mode', 'auto').eq('needs_reply', false).not('last_out_at', 'is', null)
    .gte('last_out_at', new Date(Date.now() - 10 * 86400000).toISOString()).limit(200), 'load chats waiting') || [];
  let n = 0;
  for (const conv of convs) {
    const deal = conv.deal_id ? await ctx.deal(owner, conv.deal_id) : null;
    const due = followUpDue(conv, { dealStatus: deal?.status });
    if (!due) continue;
    const queued = await ctx.count('compusam_decisions', q => q.eq('owner_id', owner).eq('kind', 'chat').eq('payload->>conv_hash', conv.hash).or('status.eq.pending,send_status.eq.queued'));
    if (queued) continue;
    if (conv.is_mine && due === 'nudge') {
      // Only chase a buyer the team was mid-conversation with (a question or a price
      // on the table), not one we already turned down or settled with
      const last = must(await ctx.db.from('compusam_decisions').select('payload')
        .eq('owner_id', owner).eq('kind', 'chat').eq('payload->>conv_hash', conv.hash).eq('send_status', 'sent')
        .order('sent_at', { ascending: false }).limit(1).maybeSingle(), 'load last reply');
      const lp = last?.payload;
      if (!lp || lp.nudge || lp.outcome !== 'none' || !/[?€]/.test(lp.message || '')) continue;
    }
    if (due === 'give_up') {
      await ctx.updateDeal(owner, deal.id, { status: 'lost', lost_reason: 'no reply after 2 follow-ups' });
      must(await ctx.db.from('compusam_conversations').update({ mode: 'done', updated_at: new Date().toISOString() }).eq('owner_id', owner).eq('hash', conv.hash), 'close chat');
      await ctx.log(owner, 'inbox', `No answer from the seller of “${shortName(conv.item_title)}” after 2 follow-ups. Deal closed.`, { deal_id: deal.id });
      continue;
    }
    await queueReply(ctx, company, conv, { message: nudgeMessage(conv, deal, conv.nudges), nudge: conv.nudges + 1, their: null, note: `follow-up ${conv.nudges + 1}` });
    must(await ctx.db.from('compusam_conversations').update({ nudges: conv.nudges + 1 }).eq('owner_id', owner).eq('hash', conv.hash), 'count follow-up');
    n++;
  }
  return n;
}

// ─── Your answers on chat cards ─────────────────────────────

// "I'll handle this chat": the team stops answering it
export async function takeOverChat(ctx, ownerId, decisionId) {
  const d = must(await ctx.db.from('compusam_decisions').select('*').eq('owner_id', ownerId).eq('id', decisionId).maybeSingle(), 'load decision');
  const hash = d?.payload?.conv_hash;
  if (!hash) return { ok: false, error: 'not a chat card' };
  must(await ctx.db.from('compusam_conversations').update({ mode: 'you', needs_reply: false, updated_at: new Date().toISOString() }).eq('owner_id', ownerId).eq('hash', hash), 'take over chat');
  if (d.status === 'pending') must(await ctx.db.from('compusam_decisions').update({ status: 'skipped', processed: true, decided_at: new Date().toISOString() }).eq('id', d.id), 'close card');
  await ctx.log(ownerId, 'inbox', `You're handling the chat about “${shortName(d.payload?.listing?.title)}” yourself; the team won't answer it.`);
  return { ok: true };
}

// Your own words on a chat card: they replace the draft, then go out via Auto-send
export async function setOwnReply(ctx, ownerId, decisionId, text) {
  const message = String(text || '').trim();
  if (!message) return { ok: false, error: 'empty message' };
  if (message.length > MAX_REPLY) return { ok: false, error: `too long (${message.length}/${MAX_REPLY} characters)` };
  const d = must(await ctx.db.from('compusam_decisions').select('*').eq('owner_id', ownerId).eq('id', decisionId).maybeSingle(), 'load decision');
  if (!d || d.kind !== 'chat') return { ok: false, error: 'not a chat card' };
  if (d.status !== 'pending') return { ok: false, error: `already ${d.status}` };
  must(await ctx.db.from('compusam_decisions').update({ payload: { ...d.payload, message, own_words: true, outcome: 'none', agreed_price: null } })
    .eq('id', d.id).eq('status', 'pending'), 'save your reply');
  return { ok: true };
}
