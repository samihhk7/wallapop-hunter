// TEAM CHAT — you and the eight employees in one group chat (HQ › Team chat).
// Ask how it's going or why something happened, or give an order in plain words:
// the employee whose job it is answers from the live numbers, and the orders the
// code knows how to carry out are applied at once, each with an Undo.
//
// The team also reports back by itself: what the searches you asked for turn up,
// and a wrap-up every evening at 21:00 (that one is written by code, free).
//
// Replies are written by Claude from the same monthly AI budget as the inbox
// ($5 by default, COMPUSAM_AI_BUDGET_USD): the two together never go past it.
// Each reply's cost is stored on its message, so the spend can't get lost.
import { z } from 'zod';
import { brainReady, AI_BUDGET_USD, askTeam } from './brain.js';
import { must } from './context.js';
import { gemsOf } from './valuation.js';
import { fold, focused, chatSearch } from './orders.js';
import { queueWait, answerDecision, unqueueDecision } from './actions.js';
import { offerOnListing, offerOnCard, withdrawOffer, offerLabel } from './offers.js';

export const TEAM = ['scout', 'appraiser', 'fixer', 'closer', 'inbox', 'dispatch', 'lister', 'ledger'];
const NAME = { scout: 'Scout', appraiser: 'Appraiser', fixer: 'Fixer', closer: 'Closer', inbox: 'Inbox', dispatch: 'Dispatch', lister: 'Lister', ledger: 'Ledger' };

// Settings the chat may change, and the range each value must stay in
export const SETTINGS = {
  min_net_flip:     { label: 'minimum profit per flip', min: 10, max: 1000, unit: '€', agent: 'closer' },
  min_net_repair:   { label: 'minimum profit per repair', min: 10, max: 1000, unit: '€', agent: 'fixer' },
  max_buy_price:    { label: 'most paid for one item', min: 20, max: 5000, unit: '€', agent: 'closer' },
  max_stock_value:  { label: 'money limit for agreed deals', min: 0, max: 20000, unit: '€', agent: 'ledger' },
  messages_per_day: { label: 'new offers sent per day', min: 0, max: 200, agent: 'closer' },
  max_pickup_km:    { label: 'furthest pickup', min: 0, max: 300, unit: 'km', agent: 'dispatch' },
  monthly_goal:     { label: 'monthly profit goal', min: 100, max: 50000, unit: '€', agent: 'ledger' },
  quiet_start_hour: { label: 'quiet hours start', min: 0, max: 23, unit: 'h', agent: 'closer' },
  quiet_end_hour:   { label: 'quiet hours end', min: 0, max: 23, unit: 'h', agent: 'closer' },
  sell_floor_pct:   { label: 'lowest selling price (share of your listed price)', min: 50, max: 100, unit: '%', scale: 100, agent: 'inbox' },
  autopilot_offers: { label: 'offers go out by themselves', bool: true, agent: 'closer' },
  inbox_autopilot:  { label: 'the team answers your Wallapop chats', bool: true, agent: 'inbox' },
};
const show = (key, v) => {
  const s = SETTINGS[key];
  if (s.bool) return v ? 'on' : 'off';
  if (s.unit === '€') return `€${Number(v).toLocaleString('en-GB')}`;
  if (s.unit === 'h') return `${String(v).padStart(2, '0')}:00`;
  if (s.unit === '%') return `${v}%`;
  if (s.unit === 'km') return `${v} km`;
  return String(v);
};
const capFirst = (s) => s.charAt(0).toUpperCase() + s.slice(1);

export const ACTIONS = ['make_offer', 'send_card', 'skip_card', 'add_search', 'pause_search', 'resume_search', 'set_setting', 'pause_agent', 'resume_agent',
  'avoid', 'unavoid', 'inbox_note', 'remove_inbox_note', 'focus', 'unfocus'];

export const ChatSchema = z.object({
  replies: z.array(z.object({ agent: z.enum(TEAM), text: z.string(), show: z.array(z.string()) })),
  choices: z.array(z.string()),          // tap-to-answer options when the team asks a question
  actions: z.array(z.object({
    type: z.enum(ACTIONS),
    keyword: z.string().nullable(),
    text: z.string().nullable(),
    setting: z.enum(Object.keys(SETTINGS)).nullable(),
    value: z.number().nullable(),
    agent: z.enum(TEAM).nullable(),
    max_price: z.number().nullable(),
    kind: z.enum(['flip', 'repair']).nullable(),
    ref: z.string().nullable(),           // a listing or card from the snapshot: D1, L2…
    send: z.boolean().nullable(),
  })),
});

// ─── Orders: checked here, carried out by applyOp ────────────────────────
const LISTS = {
  avoid: { list: 'avoid', agent: 'appraiser', min: 2, max: 40, label: (t) => `Skipping listings that mention “${t}”` },
  inbox_note: { list: 'inbox', agent: 'inbox', min: 3, max: 200, label: (t) => `Keeping this in mind with buyers and sellers: “${t}”` },
  focus: { list: 'focus', agent: 'scout', min: 2, max: 40, label: (t) => `Scanning searches with “${t}” twice as often` },
};
const REMOVE = { unavoid: 'avoid', remove_inbox_note: 'inbox_note', unfocus: 'focus' };
const MAX_ORDERS = 20;
const norm = (s) => String(s ?? '').trim().replace(/\s+/g, ' ');
const yes = (agent, label, op) => ({ ok: true, agent, label, op });
const no = (agent, why) => ({ ok: false, agent, why });

function findSearch(searches, keyword) {
  const k = fold(keyword);
  if (!k) return { error: 'which search?' };
  const exact = searches.filter(s => fold(s.keyword) === k);
  if (exact.length === 1) return { found: exact[0] };
  const loose = searches.filter(s => fold(s.keyword).includes(k) || k.includes(fold(s.keyword)));
  if (loose.length === 1) return { found: loose[0] };
  if (!loose.length) return { error: `there's no search called “${norm(keyword)}”` };
  return { error: `“${norm(keyword)}” matches ${loose.length} searches (${loose.slice(0, 4).map(s => `“${s.keyword}”`).join(', ')}): which one?` };
}

// Is this order something the code can do, within its limits? → yes(...) | no(...)
export function checkAction(company, searches, a, refs = {}) {
  const orders = company.orders || {};
  switch (a.type) {
    case 'make_offer':
    case 'send_card':
    case 'skip_card': {
      const r = refs[String(a.ref || '').trim().toUpperCase()];
      if (!r) return no('closer', a.ref ? `I can’t find ${a.ref} any more` : 'which listing?');
      if (a.type !== 'make_offer' && !r.decisionId) return no('closer', `“${r.title}” has no card yet: ask me to make an offer on it`);
      if (a.type === 'skip_card') return yes('closer', `Skipped “${r.title}”`, { kind: 'skip', decisionId: r.decisionId, title: r.title });
      const price = a.type === 'send_card' || a.value == null ? null : Math.round(Number(a.value));
      if (price != null && !(price >= 5 && price <= 20000)) return no('closer', `€${a.value} doesn’t look like a price`);
      return yes('closer', `Offer on “${r.title}”`, {
        kind: 'offer', listingId: r.listingId ?? null, decisionId: r.decisionId ?? null, price,
        send: a.type === 'send_card' ? true : a.send !== false, title: r.title,
      });
    }
    case 'add_search': {
      const keyword = norm(a.keyword).toLowerCase();
      if (keyword.length < 2 || keyword.length > 60) return no('scout', 'a search needs a keyword (2 to 60 characters)');
      const existing = searches.find(s => fold(s.keyword) === fold(keyword));
      if (existing?.active) return no('scout', `there's already a “${existing.keyword}” search`);
      if (existing) return yes('scout', `Turned the “${existing.keyword}” search back on`, { kind: 'search_active', id: existing.id, keyword: existing.keyword, active: true });
      const max = a.max_price == null ? null : Math.round(Number(a.max_price));
      if (max != null && !(max >= 10 && max <= 5000)) return no('scout', `a top price of €${a.max_price} is outside €10–€5,000`);
      return yes('scout', `Added the search “${keyword}”${max ? ` (up to €${max})` : ''}`,
        { kind: 'insert_search', row: { keyword, kind: a.kind === 'repair' ? 'repair' : 'flip', max_price: max, min_price: null, active: true } });
    }
    case 'pause_search':
    case 'resume_search': {
      const on = a.type === 'resume_search';
      const s = findSearch(searches, a.keyword ?? a.text);
      if (s.error) return no('scout', s.error);
      if (!!s.found.active === on) return no('scout', `the “${s.found.keyword}” search is already ${on ? 'on' : 'paused'}`);
      return yes('scout', `${on ? 'Turned on' : 'Paused'} the “${s.found.keyword}” search`, { kind: 'search_active', id: s.found.id, keyword: s.found.keyword, active: on });
    }
    case 'set_setting': {
      const s = SETTINGS[a.setting];
      if (!s) return no('ledger', 'that setting can’t be changed from the chat');
      let v = Number(a.value);
      if (a.value == null || !Number.isFinite(v)) return no(s.agent, `no value given for the ${s.label}`);
      if (s.bool) v = !!v;
      else {
        v = Math.round(v);
        if (v < s.min || v > s.max) return no(s.agent, `${show(a.setting, v)} is outside what the ${s.label} allows (${show(a.setting, s.min)} to ${show(a.setting, s.max)})`);
      }
      const raw = company[a.setting];
      const prev = s.bool ? !!raw : s.scale ? Math.round(Number(raw) * s.scale) : Number(raw);
      if (prev === v) return no(s.agent, `the ${s.label} is already ${show(a.setting, v)}`);
      return yes(s.agent, `${capFirst(s.label)}: ${show(a.setting, prev)} → ${show(a.setting, v)}`, { kind: 'setting', key: a.setting, value: v, prev });
    }
    case 'pause_agent':
    case 'resume_agent': {
      if (!TEAM.includes(a.agent)) return no('ledger', 'which employee?');
      const pause = a.type === 'pause_agent';
      const paused = (company.paused_agents || []).includes(a.agent);
      if (paused === pause) return no(a.agent, `${NAME[a.agent]} is already ${pause ? 'paused' : 'working'}`);
      return yes(a.agent, pause ? `Paused ${NAME[a.agent]}` : `${NAME[a.agent]} is back on shift`, { kind: 'agent', agent: a.agent, paused: pause });
    }
    case 'avoid':
    case 'inbox_note':
    case 'focus': {
      const L = LISTS[a.type];
      const text = norm(a.type === 'focus' ? (a.keyword ?? a.text) : (a.text ?? a.keyword));
      if (text.length < L.min || text.length > L.max) return no(L.agent, `that order needs ${L.min} to ${L.max} characters`);
      const items = orders[L.list] || [];
      if (items.some(i => fold(i.text) === fold(text))) return no(L.agent, `that order is already in place`);
      if (items.length >= MAX_ORDERS) return no(L.agent, `there are already ${MAX_ORDERS} of those orders: remove one first`);
      if (a.type === 'focus' && !searches.some(s => s.active && focused({ focus: [{ text }] }, s.keyword))) {
        return no('scout', `none of your active searches mention “${text}”: ask me to add one first`);
      }
      return yes(L.agent, L.label(text), { kind: 'order_add', list: L.list, item: { text, at: new Date().toISOString() } });
    }
    case 'unavoid':
    case 'remove_inbox_note':
    case 'unfocus': {
      const L = LISTS[REMOVE[a.type]];
      const want = fold(a.type === 'unfocus' ? (a.keyword ?? a.text) : (a.text ?? a.keyword));
      const items = orders[L.list] || [];
      const hits = items.filter(i => fold(i.text) === want);
      const loose = hits.length ? hits : items.filter(i => want && (fold(i.text).includes(want) || want.includes(fold(i.text))));
      if (loose.length !== 1) return no(L.agent, loose.length ? 'that matches more than one order: which one?' : 'there\'s no such order');
      return yes(L.agent, `Dropped the order “${loose[0].text}”`, { kind: 'order_remove', list: L.list, item: loose[0] });
    }
    default:
      return no('ledger', 'the team can’t do that from the chat');
  }
}

// What undoes an applied order
export function inverse(op) {
  switch (op.kind) {
    case 'insert_search': return { kind: 'delete_search', id: op.id, keyword: op.row?.keyword };
    case 'search_active': return { ...op, active: !op.active };
    case 'setting': return { kind: 'setting', key: op.key, value: op.prev, prev: op.value };
    case 'agent': return { ...op, paused: !op.paused };
    case 'order_add': return { kind: 'order_remove', list: op.list, item: op.item };
    case 'order_remove': return { kind: 'order_add', list: op.list, item: op.item };
    case 'offer': return op.decisionId ? { kind: 'withdraw', decisionId: op.decisionId, listingId: op.listingId, created: !!op.created, prevOffer: op.prevOffer ?? null, prevQueued: !!op.prevQueued, price: op.price, title: op.title } : null;
    default: return null;
  }
}

async function setCompany(ctx, company, patch) {
  must(await ctx.db.from('compusam_company').update({ ...patch, updated_at: new Date().toISOString() }).eq('owner_id', company.owner_id), 'save company');
  Object.assign(company, patch);
}
const setOrders = (ctx, company, change) => setCompany(ctx, company, { orders: change({ ...(company.orders || {}) }) });

// Carry out one checked order. → the op, with what's needed to undo it
export async function applyOp(ctx, company, op) {
  const owner = company.owner_id;
  switch (op.kind) {
    case 'insert_search': {
      const row = must(await ctx.db.from('compusam_searches').insert({ owner_id: owner, ...op.row }).select('id').single(), 'add search');
      await setOrders(ctx, company, o => ({ ...o, added_searches: [...(o.added_searches || []), { id: row.id, keyword: op.row.keyword, at: new Date().toISOString() }].slice(-30) }));
      return { ...op, id: row.id };
    }
    case 'delete_search':
      must(await ctx.db.from('compusam_searches').delete().eq('owner_id', owner).eq('id', op.id), 'delete search');
      await setOrders(ctx, company, o => ({ ...o, added_searches: (o.added_searches || []).filter(s => s.id !== op.id) }));
      return op;
    case 'search_active':
      must(await ctx.db.from('compusam_searches').update({ active: op.active }).eq('owner_id', owner).eq('id', op.id), 'switch search');
      return op;
    case 'setting': {
      const s = SETTINGS[op.key];
      await setCompany(ctx, company, { [op.key]: s.scale ? op.value / s.scale : op.value });
      return op;
    }
    case 'agent': {
      const paused = new Set(company.paused_agents || []);
      if (op.paused) paused.add(op.agent); else paused.delete(op.agent);
      await setCompany(ctx, company, { paused_agents: [...paused] });
      return op;
    }
    case 'order_add':
      await setOrders(ctx, company, o => ({ ...o, [op.list]: [...(o[op.list] || []).filter(i => fold(i.text) !== fold(op.item.text)), op.item] }));
      return op;
    case 'order_remove':
      await setOrders(ctx, company, o => ({ ...o, [op.list]: (o[op.list] || []).filter(i => fold(i.text) !== fold(op.item.text)) }));
      return op;
    case 'offer': {
      const r = op.decisionId ? await offerOnCard(ctx, company, op.decisionId, op) : await offerOnListing(ctx, company, op.listingId, op);
      return { ...op, ...r, label: offerLabel(r) };
    }
    case 'withdraw':
      await withdrawOffer(ctx, company, op);
      return op;
    case 'skip': {
      // A card queued to send (not sent yet) comes off the queue first
      const d = must(await ctx.db.from('compusam_decisions').select('status, send_status').eq('owner_id', company.owner_id).eq('id', op.decisionId).maybeSingle(), 'load card');
      if (d?.send_status === 'sent') throw new Error('that offer was already sent; the Inbox handles the reply');
      if (d?.status === 'approved' && d.send_status === 'queued') await unqueueDecision(ctx, company.owner_id, op.decisionId);
      const r = await answerDecision(ctx, company.owner_id, op.decisionId, 'skip');
      if (!r.ok) throw new Error(r.error);
      return op;
    }
    default:
      throw new Error(`unknown order ${op.kind}`);
  }
}

// ─── Messages ────────────────────────────────────────────────
export async function teamPost(ctx, owner, author, text, data = null, cost = 0) {
  return must(await ctx.db.from('compusam_chat').insert({ owner_id: owner, author, text, data, cost_usd: cost || 0 })
    .select('id, author, text, data, cost_usd, created_at').single(), 'post in team chat');
}

// This month's AI spend: inbox replies + team chat
export async function chatSpend(ctx, owner, month = new Date().toISOString().slice(0, 7)) {
  try {
    const rows = must(await ctx.db.from('compusam_chat').select('cost_usd').eq('owner_id', owner).gt('cost_usd', 0)
      .gte('created_at', `${month}-01T00:00:00Z`).limit(5000), 'load chat AI spend') || [];
    return rows.reduce((a, r) => a + (Number(r.cost_usd) || 0), 0);
  } catch (e) {
    console.error('[compusam] chat spend:', e.message);
    return 0;
  }
}
export async function aiSpend(ctx, owner, now = new Date()) {
  const month = now.toISOString().slice(0, 7);
  const row = must(await ctx.db.from('compusam_agent_status').select('stats').eq('owner_id', owner).eq('agent', 'inbox').maybeSingle(), 'load AI spend');
  const inbox = row?.stats?.ai_month === month ? Number(row.stats.ai_usd) || 0 : 0;
  const chat = await chatSpend(ctx, owner, month);
  return { month, inbox, chat, total: inbox + chat, budget: AI_BUDGET_USD };
}

// ─── What the team knows when it answers ─────────────────────
const hm = (iso) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Madrid' });
const dayHm = (iso) => new Date(iso).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Madrid' });
const PRODUCT_WORDS = /^(iphone|ipad|macbook|airpods|ps5|playstation|switch|steam|deck|thinkpad|pro|max|mini|plus|air|oled|lite|slim|digital|\d{1,4}(gb|tb)?|m[1-4])$/;

// Listings whose title matches the product named in your message ("why did you
// skip the iPhone 15 Pro?"), from the last 3 days, with what happened to them
async function listingsNamed(ctx, owner, text) {
  const words = fold(text).split(/[^a-z0-9]+/).filter(Boolean);
  const start = words.findIndex(w => /^(iphone|ipad|macbook|airpods|ps5|playstation|switch|steam|thinkpad)$/.test(w));
  if (start < 0) return [];
  const phrase = [];
  for (const w of words.slice(start)) { if (!PRODUCT_WORDS.test(w) || phrase.length >= 4) break; phrase.push(w); }
  return must(await ctx.db.from('compusam_listings')
    .select('id, title, price, status, reject_reason, city, first_seen_at, url, image')
    .eq('owner_id', owner).neq('kind', 'comp').ilike('title', `%${phrase.join('%')}%`)
    .gte('first_seen_at', new Date(Date.now() - 3 * 86400000).toISOString())
    .order('first_seen_at', { ascending: false }).limit(12), 'look up listings') || [];
}

export async function teamSnapshot(ctx, company, searches, text, shownIds = []) {
  const owner = company.owner_id;
  const [agents, events, desk, waiting, otherCards, deals, named, spend, shown] = await Promise.all([
    ctx.db.from('compusam_agent_status').select('agent, status_line, stats, last_ok_at, last_error').eq('owner_id', owner),
    ctx.db.from('compusam_events').select('agent, message, created_at').eq('owner_id', owner).order('created_at', { ascending: false }).limit(30),
    ctx.db.from('compusam_decisions').select('id, kind, title, status, send_status, expected_net, created_at, payload, deal:compusam_deals(listing_id)')
      .eq('owner_id', owner).in('kind', ['buy', 'repair']).or('status.eq.pending,and(status.eq.approved,send_status.eq.queued)')
      .order('expected_net', { ascending: false, nullsFirst: false }).limit(12),
    ctx.db.from('compusam_appraisals').select('score, offer_price, walk_away_price, expected_net, listing:compusam_listings!inner(id, title, price, city, url, image, listed_at, status)')
      .eq('owner_id', owner).eq('listing.status', 'shortlisted').order('score', { ascending: false, nullsFirst: false }).limit(12),
    ctx.count('compusam_decisions', q => q.eq('owner_id', owner).eq('status', 'pending').not('kind', 'in', '(buy,repair)')).catch(() => 0),
    ctx.db.from('compusam_deals').select('status, offer_price, agreed_price, expected_net, updated_at, listing:compusam_listings(title)')
      .eq('owner_id', owner).in('status', ['offered', 'negotiating', 'accepted', 'ready', 'repairing', 'listed']).order('updated_at', { ascending: false }).limit(12),
    listingsNamed(ctx, owner, text).catch(() => []),
    aiSpend(ctx, owner),
    shownIds.length
      ? ctx.db.from('compusam_appraisals').select('offer_price, walk_away_price, expected_net, listing:compusam_listings!inner(id, title, price, city, url, image, listed_at, status, reject_reason)')
        .eq('owner_id', owner).in('listing_id', shownIds.slice(0, 12))
      : { data: [] },
  ]);
  const c = company;
  const o = c.orders || {};
  const statusOf = Object.fromEntries((agents.data || []).map(a => [a.agent, a]));
  const lines = [];
  lines.push(`NOW: ${dayHm(new Date())} (Madrid)`);
  lines.push(`HOUSE RULES: minimum profit €${c.min_net_flip} per flip, €${c.min_net_repair} per repair; most paid for one item €${c.max_buy_price}; money limit for agreed deals €${c.max_stock_value}; new offers sent per day: ${c.messages_per_day}; pickups up to ${c.max_pickup_km} km from ${c.home_label}; quiet hours ${String(c.quiet_start_hour).padStart(2, '0')}:00–${String(c.quiet_end_hour).padStart(2, '0')}:00; offers autopilot ${c.autopilot_offers ? 'on' : 'off'}; inbox autopilot ${c.inbox_autopilot ? 'on' : 'off'}; lowest selling price ${Math.round((Number(c.sell_floor_pct) || 0.9) * 100)}% of the listed price; monthly goal €${c.monthly_goal}.`);
  // Whether messages are actually going out (the Chrome extension sends them)
  const wait = queueWait(c, { hour: ctx.madridHour(), offersToday: Number(statusOf.closer?.stats?.offers_sent_today) || 0 });
  lines.push(`SENDING: ${wait ? `offers and replies are NOT going out right now, because ${wait}` : 'the Chrome extension is running and sending'}. Extension last checked in: ${c.ext_seen_at ? dayHm(c.ext_seen_at) : 'never'}${c.ext_live ? '' : ' (dry run)'}.`);
  lines.push(`PAUSED EMPLOYEES: ${(c.paused_agents || []).join(', ') || 'none'}`);
  lines.push(`STANDING ORDERS: avoid: ${(o.avoid || []).map(i => `“${i.text}”`).join(', ') || 'none'} | inbox notes: ${(o.inbox || []).map(i => `“${i.text}”`).join(', ') || 'none'} | focus: ${(o.focus || []).map(i => `“${i.text}”`).join(', ') || 'none'}`);
  lines.push(`SEARCHES (${searches.length}): ${searches.map(s => `“${s.keyword}”${s.kind === 'repair' ? ' [repair]' : ''}${s.max_price ? ` ≤€${s.max_price}` : ''}${s.active ? '' : ' (paused)'}`).join(', ')}`);
  lines.push('EMPLOYEES NOW:');
  for (const a of TEAM) {
    const s = statusOf[a];
    if (!s) { lines.push(`- ${a}: no report yet`); continue; }
    const stats = Object.entries(s.stats || {}).filter(([, v]) => v != null && typeof v !== 'object').map(([k, v]) => `${k}=${v}`).join(', ');
    lines.push(`- ${a}: “${s.status_line || ''}”${stats ? ` · ${stats}` : ''}${s.last_ok_at ? ` · last ok ${hm(s.last_ok_at)}` : ''}${s.last_error ? ` · ERROR: ${String(s.last_error).slice(0, 160)}` : ''}`);
  }
  const ledger = statusOf.ledger?.stats || {};
  if (ledger.profit != null) lines.push(`MONEY THIS MONTH: €${ledger.profit} profit of €${ledger.goal} goal, pace €${ledger.pace}; stock €${ledger.stock_value} in ${ledger.stock_count} items; pipeline +€${ledger.pipeline} in ${ledger.pipeline_deals} deals.`);
  lines.push(`AI CREDIT: $${spend.total.toFixed(2)} of $${spend.budget} used this month (inbox replies $${spend.inbox.toFixed(2)}, team chat $${spend.chat.toFixed(2)}).`);
  // Listings and offer cards get short refs (D1 = a card, L1 = a valued listing with
  // no card yet), so the team can act on "that one" and show it in the chat
  const refs = {};
  const byListing = new Map();
  let nd = 0, nl = 0;
  const euroOf = (n) => (n == null ? '?' : `€${Math.round(Number(n))}`);
  lines.push(`OFFER CARDS ON THE OWNER'S DESK OR IN THE SEND QUEUE (${(desk.data || []).length}, best first):`);
  for (const d of desk.data || []) {
    const p = d.payload || {};
    const r = {
      ref: `D${++nd}`, decisionId: d.id, listingId: d.deal?.listing_id ?? null, title: p.listing?.title || d.title, price: p.listing?.price ?? p.numbers?.asking ?? null,
      image: p.listing?.image ?? null, url: p.listing?.url ?? null, city: p.listing?.city ?? null, offer: p.numbers?.offer ?? null, net: d.expected_net,
      state: d.status === 'pending' ? 'on your desk' : 'queued to send',
    };
    refs[r.ref] = r;
    if (r.listingId) byListing.set(r.listingId, r);
    const flags = [...(p.gems || []), ...((p.warnings || []).length ? ['risk-flagged'] : []), ...(p.typo ? ['price typo?'] : [])];
    lines.push(`- [${r.ref}] “${r.title}” · asking ${euroOf(r.price)} · offer ${euroOf(r.offer)} · ${r.net != null ? `+€${Math.round(r.net)}` : ''} · ${r.state} since ${hm(d.created_at)}${flags.length ? ` [${flags.join(', ')}]` : ''}`);
  }
  if (!(desk.data || []).length) lines.push('- none');
  lines.push(`OTHER CARDS WAITING FOR THE OWNER (chats, pickups, listings): ${otherCards}`);
  const listingRef = (l, extra) => {
    if (byListing.has(l.id)) return byListing.get(l.id);
    const r = { ref: `L${++nl}`, listingId: l.id, title: l.title, price: l.price, image: l.image ?? null, url: l.url ?? null, city: l.city ?? null, ...extra };
    refs[r.ref] = r;
    byListing.set(l.id, r);
    return r;
  };
  lines.push('WAITING FOR A SPOT (valued and worth it, but not offered yet: the desk or the daily limit is full):');
  for (const a of waiting.data || []) {
    const r = listingRef(a.listing, { offer: a.offer_price, net: a.expected_net, state: 'waiting for a spot' });
    lines.push(`- [${r.ref}] “${r.title}” · asking ${euroOf(r.price)} · suggested offer ${euroOf(a.offer_price)} (most the team would pay ${euroOf(a.walk_away_price)}) · +€${Math.round(Number(a.expected_net) || 0)}${r.city ? ` · ${r.city}` : ''}${a.listing.listed_at ? ` · posted ${dayHm(a.listing.listed_at)}` : ''}`);
  }
  if (!(waiting.data || []).length) lines.push('- none');
  // Listings shown in the chat lately, so "the 14-inch one" still points somewhere
  if ((shown.data || []).length) {
    lines.push('LISTINGS SHOWN IN THE CHAT RECENTLY:');
    for (const a of shown.data) {
      const l = a.listing;
      const open = ['shortlisted', 'proposed'].includes(l.status);
      const r = open ? listingRef(l, { offer: a.offer_price, net: a.expected_net, state: l.status === 'proposed' ? 'has an offer' : 'waiting for a spot' }) : null;
      lines.push(`- ${r ? `[${r.ref}] ` : ''}“${l.title}” · asking ${euroOf(l.price)} · ${open ? `suggested offer ${euroOf(a.offer_price)} · +€${Math.round(Number(a.expected_net) || 0)}` : `${l.status}${l.reject_reason ? ` (${l.reject_reason})` : ''}`}`);
    }
  }
  lines.push('DEALS IN PROGRESS:');
  for (const d of deals.data || []) lines.push(`- “${d.listing?.title || '?'}” · ${d.status}${d.agreed_price ? ` · agreed €${d.agreed_price}` : d.offer_price ? ` · offered €${d.offer_price}` : ''}${d.expected_net ? ` · +€${Math.round(d.expected_net)}` : ''} · ${hm(d.updated_at)}`);
  if (!(deals.data || []).length) lines.push('- none');
  if (named.length) {
    lines.push('LISTINGS MATCHING THE PRODUCT IN THE MESSAGE (last 3 days):');
    for (const l of named) {
      const r = ['shortlisted', 'proposed'].includes(l.status) ? listingRef(l, { state: l.status === 'proposed' ? 'has an offer' : 'waiting for a spot' }) : null;
      lines.push(`- ${r ? `[${r.ref}] ` : ''}“${l.title}” €${l.price}${l.city ? `, ${l.city}` : ''} · ${l.status}${l.reject_reason ? ` (${l.reject_reason})` : ''} · seen ${dayHm(l.first_seen_at)}`);
    }
  }
  lines.push('RECENT LOG (newest first):');
  for (const e of events.data || []) lines.push(`[${hm(e.created_at)}] ${e.agent}: ${String(e.message).slice(0, 220)}`);
  return { text: lines.join('\n'), spend, refs };
}

const SYSTEM = `You are the team of CompuSam, a small business in Madrid that flips second-hand electronics (iPhones, MacBooks, iPads, AirPods, consoles) bought on Wallapop, Spain's second-hand marketplace. You talk with the owner in the team's group chat. The team is eight AI employees, each with one job:
- scout (Searcher): runs the owner's saved Wallapop searches around the clock.
- appraiser (Scanner): values each listing against comparable listings, reads the description and the item page, flags risks, and keeps the ones that clear the profit floor. Spots hidden gems: misspelled or vague titles, price typos, sellers who don't know the value.
- fixer (Repair hunter): broken listings with an easy, priced repair.
- closer (Negotiator): turns good deals into offers with a Spanish message, within the daily limit and the money limit; offers full price on fresh big-margin deals.
- inbox (Chat manager): answers the owner's Wallapop chats with buyers and sellers within the price limits, and follows up.
- dispatch (Logistics): plans pickups around Madrid, or shipping.
- lister (Seller): lists bought items for resale and suggests price drops.
- ledger (CFO): profit against the monthly goal, stock, money tied up; daily summaries.

How to answer
- Answer as the employee or employees whose job it is: usually one, at most three. Write like a colleague in a work group chat: short, plain words, concrete numbers, no filler, no bullet lists unless asked. Keep each message under about 400 characters. Use the owner's language (English unless they write in Spanish).
- Use only the facts in the TEAM SNAPSHOT. Never invent numbers, listings, sellers or events. If the snapshot doesn't show something, say so and say what you'd look at.
- When asked why something happened (no offers, a listing skipped), explain it from the log, the house rules and the listing matches.
- Times are Madrid time. Don't bring up taxes.
- Listings and offer cards in the snapshot have short refs: [D1] is an offer card on the owner's desk or in the send queue, [L1] is a listing the team valued that has no card yet. To show the owner listings, put their refs in that reply's "show" list: each appears under your message as a card with its photo, price and buttons. Never write refs in your text; name listings by title and price.
- When you ask the owner something with a few clear answers (which listing? which amount?), put 2 to 4 short answers in "choices", written as the owner's reply (e.g. "The 14-inch at €1,899"); the owner taps one. Otherwise leave "choices" empty. If the owner's words match more than one listing, show them and ask which with choices.

Orders
- When the owner asks for a change the team can make, put it in "actions". The code checks and applies each one after your reply and shows a ✅ line with an Undo button under it, or explains why it couldn't. So in your words just acknowledge the order briefly; don't repeat the details.
- Supported actions (leave the fields an action doesn't use as null):
  - make_offer: ref (a D or L ref) + value (the offer in €; null = the suggested offer) + send (true = queue it now for the Chrome extension to send, which is what "offer him X" means; false = put it on the owner's desk to approve). On a D card it changes that card's offer.
  - send_card: ref of a D card, sent with its current offer. skip_card: ref of a D card, dropped.
  - add_search: keyword (what to search on Wallapop, e.g. "nintendo switch oled"), optional max_price (€), kind "flip" (default) or "repair".
  - pause_search / resume_search: keyword of an existing search.
  - set_setting: setting + value. Settings: min_net_flip, min_net_repair, max_buy_price, max_stock_value, messages_per_day, max_pickup_km, monthly_goal, quiet_start_hour, quiet_end_hour (0-23), sell_floor_pct (percent, e.g. 85), autopilot_offers / inbox_autopilot (1 = on, 0 = off).
  - pause_agent / resume_agent: agent.
  - avoid: text = a word or phrase; listings that mention it are skipped (e.g. "iphone 11", "reacondicionado"). unavoid removes one.
  - inbox_note: text = an instruction for how the inbox talks to buyers and sellers (e.g. "I can only meet on weekends"). remove_inbox_note removes one.
  - focus: keyword; searches that match it are scanned twice as often. unfocus removes one.
- Anything else (paying, writing a custom message to a seller, offers on listings with no ref, changing the Chrome extension, new kinds of rules) can't be done from the chat: say so plainly and suggest the closest supported action or where in HQ to do it. Never pretend something was done.
- Only take actions the owner asked for. If an order is unclear (which search? what amount?), ask a short question and take no action. Only change a money limit when the owner gives the number.`;

const transcriptOf = (msgs) => msgs.map(m => {
  const shown = (m.data?.listings || []).map(l => `“${l.title}” €${l.price}`).join('; ');
  const done = (m.data?.applied || []).map(a => `${a.ok ? '✅' : '⚠'} ${a.label}${a.undone ? ' (undone)' : ''}`).join('; ');
  return `[${hm(m.created_at)}] ${m.author === 'you' ? 'OWNER' : m.author}: ${m.text}${shown ? ` (showed: ${shown})` : ''}${done ? ` (${done})` : ''}`;
}).join('\n');

// You wrote in the team chat. → { ok, messages: [your message, the replies…], spend }
export async function teamChat(ctx, ownerId, raw, { ask = askTeam, ready = brainReady } = {}) {
  const text = norm(raw).slice(0, 1000);
  if (!text) return { ok: false, error: 'empty message' };
  const company = await ctx.company(ownerId);
  if (!company) return { ok: false, error: 'no company' };
  const before = must(await ctx.db.from('compusam_chat').select('author, text, data, created_at').eq('owner_id', ownerId)
    .order('created_at', { ascending: false }).limit(12), 'load team chat') || [];
  const out = [await teamPost(ctx, ownerId, 'you', text)];
  const say = async (agent, t, data = null, cost = 0) => out.push(await teamPost(ctx, ownerId, agent, t, data, cost));

  if (!ready()) {
    await say('ledger', 'I can’t answer in the chat yet: the AI key (ANTHROPIC_API_KEY) isn’t set on the server. The rest of the team keeps working as normal.');
    return { ok: true, messages: out };
  }
  const spent = await aiSpend(ctx, ownerId);
  if (spent.total >= AI_BUDGET_USD) {
    await say('ledger', `This month’s AI credit is used up ($${spent.total.toFixed(2)} of $${AI_BUDGET_USD}), so we can’t chat until the 1st. The rest of the team keeps working; new Wallapop chats come to you.`);
    return { ok: true, messages: out, spend: spent.total };
  }

  const searches = must(await ctx.db.from('compusam_searches').select('id, keyword, kind, max_price, active').eq('owner_id', ownerId), 'load searches') || [];
  const shownIds = [...new Set(before.flatMap(m => (m.data?.listings || []).map(l => l.listing_id)).filter(Boolean))];
  const snap = await teamSnapshot(ctx, company, searches, text, shownIds);
  const userText = `TEAM SNAPSHOT\n${snap.text}\n\nRECENT CHAT (oldest first)\n${transcriptOf([...before].reverse()) || '(none)'}\n\nTHE OWNER'S NEW MESSAGE\n${text}`;
  let res;
  try {
    res = await ask({ system: SYSTEM, userText, schema: ChatSchema });
  } catch (e) {
    console.error('[compusam] team chat failed:', e.message);
    await say('ledger', `Sorry, we couldn’t answer just now (${String(e.message).slice(0, 120)}). Try again in a minute.`);
    return { ok: true, messages: out, spend: spent.total };
  }
  if (!res.out) {
    await say('ledger', 'I couldn’t put an answer together for that one. Could you say it another way?', null, res.cost);
    return { ok: true, messages: out, spend: spent.total + res.cost };
  }

  // Carry out the orders, each checked against what the code allows
  const applied = [];
  for (const a of (res.out.actions || []).slice(0, 6)) {
    const c = checkAction(company, searches, a, snap.refs);
    if (!c.ok) { applied.push({ ok: false, agent: c.agent, label: `Couldn’t do that: ${c.why}` }); continue; }
    try {
      const op = await applyOp(ctx, company, c.op);
      if (op.kind === 'insert_search') searches.push({ id: op.id, ...op.row });
      if (op.kind === 'search_active') { const s = searches.find(x => x.id === op.id); if (s) s.active = op.active; }
      const label = op.label || c.label;
      applied.push({ ok: true, agent: c.agent, label, op, undo: !!inverse(op) });
      if (op.kind !== 'offer') await ctx.log(ownerId, c.agent, `From the team chat: ${label}.`);
    } catch (e) {
      applied.push({ ok: false, agent: c.agent, label: `Couldn’t do that: ${String(e.message).slice(0, 120)}` });
    }
  }
  const replies = (res.out.replies || []).filter(r => TEAM.includes(r.agent) && norm(r.text)).slice(0, 3);
  if (!replies.length) replies.push({ agent: applied[0]?.agent || 'ledger', text: applied.some(x => x.ok) ? 'On it.' : 'OK.' });
  const choices = (res.out.choices || []).map(norm).filter(Boolean).slice(0, 4).map(x => x.slice(0, 80));
  for (let i = 0; i < replies.length; i++) {
    const last = i === replies.length - 1;
    const data = {};
    const listings = listingCards(snap.refs, replies[i].show);
    if (listings.length) data.listings = listings;
    if (last && applied.length) data.applied = applied;
    if (last && choices.length) data.choices = choices;
    const text = String(replies[i].text).replace(/\s*\[(?:D|L)\d+\]/g, '').trim().slice(0, 1200);
    await say(replies[i].agent, text, Object.keys(data).length ? data : null, i === 0 ? res.cost : 0);
  }
  return { ok: true, messages: out, spend: spent.total + res.cost };
}

// The listing cards shown under a reply (refs from the snapshot → what the chat draws)
function listingCards(refs, show) {
  const keys = [...new Set((show || []).map(s => String(s).trim().toUpperCase()))];
  return keys.map(k => refs[k]).filter(Boolean).slice(0, 4).map(r => ({
    listing_id: r.listingId ?? null, decision_id: r.decisionId ?? null, title: r.title, price: r.price == null ? null : Number(r.price),
    image: r.image ?? null, url: r.url ?? null, city: r.city ?? null, offer: r.offer == null ? null : Number(r.offer),
    net: r.net == null ? null : Math.round(Number(r.net)), state: r.state ?? null,
  }));
}

// The Offer buttons on a listing card in the chat: no AI involved, free.
// → { ok, messages: [your line, the Closer's line with Undo] }
export async function chatOffer(ctx, ownerId, { listingId = null, decisionId = null, price = null, send = true, title = '' } = {}) {
  const company = await ctx.company(ownerId);
  if (!company) return { ok: false, error: 'no company' };
  if (!listingId && !decisionId) return { ok: false, error: 'which listing?' };
  const p = price == null || price === '' ? null : Math.round(Number(price));
  if (p != null && !(p >= 5 && p <= 20000)) return { ok: false, error: 'that doesn’t look like a price' };
  const name = norm(title).slice(0, 120) || 'this one';
  const out = [await teamPost(ctx, ownerId, 'you', `${send ? 'Offer' : 'Put on my desk:'} ${p != null ? `€${p.toLocaleString('en-GB')}` : 'the suggested price'} for “${name}”`)];
  try {
    const op = await applyOp(ctx, company, { kind: 'offer', listingId, decisionId, price: p, send: send !== false, title: name });
    const applied = [{ ok: true, agent: 'closer', label: op.label, op, undo: !!inverse(op) }];
    out.push(await teamPost(ctx, ownerId, 'closer', op.queued ? 'Sending it.' : 'It’s on your desk.', { applied }));
  } catch (e) {
    out.push(await teamPost(ctx, ownerId, 'closer', `Couldn’t do that: ${String(e.message).slice(0, 200)}`));
  }
  return { ok: true, messages: out };
}

// "Undo" under an applied order. → { ok, messages: [the team's note] }
export async function undoOrder(ctx, ownerId, messageId, index) {
  const msg = must(await ctx.db.from('compusam_chat').select('id, data').eq('owner_id', ownerId).eq('id', messageId).maybeSingle(), 'load chat message');
  const item = msg?.data?.applied?.[index];
  if (!item?.ok || !item.op) return { ok: false, error: 'nothing to undo' };
  if (item.undone) return { ok: false, error: 'already undone' };
  const company = await ctx.company(ownerId);
  const inv = inverse(item.op);
  if (!inv) return { ok: false, error: 'this one can’t be undone' };
  await applyOp(ctx, company, inv);
  const applied = msg.data.applied.map((x, i) => (i === Number(index) ? { ...x, undone: true } : x));
  must(await ctx.db.from('compusam_chat').update({ data: { ...msg.data, applied } }).eq('owner_id', ownerId).eq('id', msg.id), 'mark undone');
  await ctx.log(ownerId, item.agent, `From the team chat: undid “${item.label}”.`);
  const note = await teamPost(ctx, ownerId, item.agent, `↩ Undone: ${item.label}`);
  return { ok: true, messages: [note] };
}

// ─── The team reports back by itself (no AI, free) ───────────
// A chat-added search turned up a deal: Scout says so (at most 5 a day)
const reported = new Map(); // owner|day → count
export async function reportSearchResult(ctx, company, listing, deal) {
  const s = chatSearch(company.orders, listing.search_id);
  if (!s) return;
  const key = `${company.owner_id}|${ctx.todayStartIso()}`;
  const n = reported.get(key) || 0;
  if (n >= 5) return;
  reported.set(key, n + 1);
  await teamPost(ctx, company.owner_id, 'scout',
    `The “${s.keyword}” search you asked for found one: “${listing.title}”, asking €${Math.round(Number(listing.price))}, about +€${deal.expectedNet} if we buy at €${deal.offer}. Tap Offer to send it now; otherwise the Closer offers it when your desk has room.`,
    { listings: [{ listing_id: listing.id, decision_id: null, title: listing.title, price: Number(listing.price), image: listing.image ?? null, url: listing.url ?? null, city: listing.city ?? null, offer: deal.offer, net: deal.expectedNet, state: 'waiting for a spot' }] })
    .catch(e => console.error('[compusam] chat report failed:', e.message));
}

// Evening wrap-up from the Ledger, once a day from 21:00 Madrid
export const WRAP_UP_AT = '21:00';
export async function dailyWrapUp(ctx, company, now = new Date()) {
  const owner = company.owner_id;
  const at = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
  if (at < WRAP_UP_AT) return false;
  const today = ctx.todayStartIso(now);
  const done = await ctx.count('compusam_chat', q => q.eq('owner_id', owner).eq('author', 'ledger').contains('data', { kind: 'wrapup' }).gte('created_at', today));
  if (done) return false;

  const status = Object.fromEntries((must(await ctx.db.from('compusam_agent_status').select('agent, stats').eq('owner_id', owner), 'load stats') || []).map(r => [r.agent, r.stats || {}]));
  const notes = must(await ctx.db.from('compusam_appraisals').select('notes').eq('owner_id', owner).gte('created_at', today).limit(1000), 'load today\'s appraisals') || [];
  const gems = {};
  for (const r of notes) for (const g of gemsOf(r.notes)) gems[g] = (gems[g] || 0) + 1;
  const avoided = await ctx.count('compusam_listings', q => q.eq('owner_id', owner).ilike('reject_reason', 'you asked the team to avoid%').gte('first_seen_at', today));
  const agreed = await ctx.count('compusam_deals', q => q.eq('owner_id', owner).eq('status', 'accepted').gte('updated_at', today));
  const best = must(await ctx.db.from('compusam_decisions').select('title, expected_net').eq('owner_id', owner).eq('status', 'pending').in('kind', ['buy', 'repair'])
    .order('expected_net', { ascending: false, nullsFirst: false }).limit(1), 'load best card') || [];
  const spend = await aiSpend(ctx, owner, now);
  const n = (v) => Number(v || 0).toLocaleString('en-GB');
  const gemText = [
    gems.misspelled && `${gems.misspelled} misspelled ad${gems.misspelled > 1 ? 's' : ''}`,
    gems.vague && `${gems.vague} vague title${gems.vague > 1 ? 's' : ''}`,
    gems.typo && `${gems.typo} possible price typo${gems.typo > 1 ? 's' : ''}`,
    gems.clueless && `${gems.clueless} seller${gems.clueless > 1 ? 's' : ''} who may not know the value`,
  ].filter(Boolean);
  const lines = [
    `📋 Today’s wrap-up: ${n(status.scout?.new_today)} new listings seen, ${n(status.appraiser?.worth_it_today)} worth it, ${n(status.closer?.offers_sent_today)} offers sent (limit ${company.messages_per_day}), ${n(status.closer?.negotiating)} talking, ${agreed} agreed today.`,
    gemText.length ? `💎 Hidden gems found: ${gemText.join(', ')}.` : '💎 No hidden gems today.',
    avoided ? `🚫 Skipped ${avoided} listing${avoided > 1 ? 's' : ''} because of your “avoid” orders.` : null,
    best[0] ? `⭐ Best on your desk: “${best[0].title}” +€${Math.round(best[0].expected_net)}.` : null,
    `🤖 AI credit: $${spend.total.toFixed(2)} of $${spend.budget} this month.`,
  ].filter(Boolean);
  await teamPost(ctx, owner, 'ledger', lines.join('\n'), { kind: 'wrapup', day: today.slice(0, 10) });
  return true;
}
