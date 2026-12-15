// Hidden gems (misspelled and vague ads, price typos, sellers who don't know the
// value) and the team chat. Run with: npm test (from server/)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  productTypeOf, modelAndVariant, fixTypos, misspelling, isVagueTitle, modelFromDescription, storageFromDescription,
  withSpecsFrom, priceTypo, sellerClue, untested, attention, extrasIn, gemsOf, gemBoost,
} from '../compusam/valuation.js';
import { classify } from '../compusam/listings.js';
import { avoidHit, focused, inboxOrders } from '../compusam/orders.js';
import { checkAction, inverse, applyOp, teamChat, undoOrder, dailyWrapUp } from '../compusam/chat.js';
import { config as wallapopConfig, _resetForTests as resetWallapop } from '../wallapop.js';

// ─── Reading the ad ─────────────────────────────────────────
test('misspelled names are read as the real product, and flagged', () => {
  assert.deepEqual(modelAndVariant('ipone 13 128gb'), { model: 'iphone 13', variant: 'iphone 13 128GB' });
  assert.equal(modelAndVariant('Airpod pro 2').model, 'airpods pro 2');
  assert.equal(modelAndVariant('Mac book air m1 13"').variant, 'macbook air m1 13in');
  assert.equal(modelAndVariant('Nintendo swich oled').model, 'switch oled');
  assert.equal(modelAndVariant('play 5 slim').model, 'ps5 slim');
  assert.equal(productTypeOf('Steam dek 512GB'), 'steamdeck');
  assert.equal(misspelling('ipone 13 128gb'), 'ipone');
  assert.equal(misspelling('Airpod pro 2'), 'Airpod');
  assert.equal(misspelling('iPhone 13 Pro'), null, 'the usual name is not a misspelling');
  assert.equal(misspelling('MacbookPro M1'), null, 'a missing space is not a misspelling');
  assert.equal(fixTypos('iPhone 15 Pro'), 'iPhone 15 Pro', 'correct names are left alone');
  assert.equal(modelAndVariant('Pantalla ipone 12').model, null, 'a part is still a part');
});

test('a vague title is read from the description when it names exactly one model', () => {
  assert.deepEqual(classify('Móvil Apple', 'Es un iPhone 14 Pro de 256 GB, batería 88%'),
    { product_type: 'iphone', model: 'iphone 14 pro', variant: 'iphone 14 pro 256GB', condition: 'working' });
  assert.equal(classify('Portátil Apple', 'MacBook Air M1 13 pulgadas, 8GB').variant, 'macbook air m1 13in');
  assert.equal(classify('Consola Nintendo', 'Switch OLED blanca con juegos').model, 'switch oled');
  assert.equal(classify('Consola Sony', 'PlayStation 5 slim con lector, 1TB').model, 'ps5 slim');
  assert.equal(classify('Móvil Apple', 'Apple · iPhone 15 Pro · 256 GB · Blanco').variant, 'iphone 15 pro 256GB', "Wallapop's own fields");
  assert.equal(classify('Teléfono en buen estado', 'iphone 13 o iphone 14, no sé').model, null, 'two models: not sure');
  assert.equal(classify('Móvil', 'funda compatible con iPhone 12').model, null, 'only mentioned as compatible');
  assert.equal(classify('Apple Watch Series 8', 'vinculado a mi iPhone 14 Pro').model, null, 'the title names another product');
  assert.equal(isVagueTitle('Móvil Apple'), true);
  assert.equal(isVagueTitle('iPhone 13'), false);
  assert.equal(modelFromDescription('Auriculares Apple', 'AirPods Pro 2 con estuche USB-C').model, 'airpods pro 2');
});

test('the exact storage or chip comes from the description when the title leaves it out', () => {
  assert.equal(classify('iPhone 14 Pro', 'Capacidad 256GB, color morado').variant, 'iphone 14 pro 256GB');
  assert.equal(classify('iPhone 13', 'De 128gb o 256gb, no recuerdo').variant, null, 'two sizes: not sure');
  assert.equal(classify('MacBook Pro', 'Chip M1 Pro, 14 pulgadas, 16GB RAM 512GB').variant, 'macbook pro m1 pro 14in');
  assert.equal(storageFromDescription('le quedan 50gb libres de 128 GB'), '128GB');
  assert.deepEqual(withSpecsFrom('M2 y M1', { title: 'MacBook Air', type: 'macbook', model: 'macbook air', variant: null }), { model: 'macbook air', variant: null });
});

// ─── Hidden gems ────────────────────────────────────────────
test('price typos: a different price in the description, or a missing zero', () => {
  assert.deepEqual(priceTypo({ asking: 45, market: 450, description: 'iPhone 13 perfecto. Precio 450€ negociables' }), { kind: 'description', real: 450 });
  assert.deepEqual(priceTypo({ asking: 45, market: 450, description: 'Perfecto estado' }), { kind: 'zero', real: 450 });
  assert.equal(priceTypo({ asking: 45, market: 450, description: 'Me costó 1100€ hace un año' })?.kind, 'zero', 'what it cost new is not the price');
  assert.equal(priceTypo({ asking: 300, market: 450, description: 'Precio 450€' }), null, 'not cheap enough to be a typo');
  assert.equal(priceTypo({ asking: 120, market: 450, description: 'nada' }), null, 'cheap, but not a tenth');
});

test('sellers who may not know the value, and untested items', () => {
  assert.equal(sellerClue('Era de mi padre, no sé mucho de móviles'), 'era de mi padre');
  assert.equal(sellerClue('No sé el modelo exacto, lo encontré limpiando'), 'no se el modelo');
  assert.equal(sellerClue('Vaciando el piso de mi abuela'), 'vaciando el piso');
  assert.equal(sellerClue('Perfecto estado, con factura'), null);
  assert.equal(untested('Sin probar, no tengo cargador'), 'sin probar');
  assert.equal(untested('Precintado, sin probar'), null, 'sealed is not untested');
});

test('few views means few competing buyers; many saves means it goes fast', () => {
  const now = Date.parse('2026-12-15T12:00:00Z');
  const at = (h) => new Date(now - h * 3600000).toISOString();
  assert.equal(attention({ views: 9, likes: 0, listedAt: at(5), now }).quiet, true);
  assert.match(attention({ views: 9, likes: 0, listedAt: at(5), now }).note, /^👀 Only 9 views in 5 h/);
  assert.equal(attention({ views: 80, likes: 7, listedAt: at(1), now }).hot, true);
  assert.equal(attention({ views: 9, likes: 0, listedAt: at(1), now }), null, 'too soon to tell');
  assert.equal(attention({ views: 200, likes: 2, listedAt: at(10), now }), null);
});

test('extras in the box add a little resale value, capped', () => {
  assert.deepEqual(extrasIn('PS5 slim con 2 mandos y 4 juegos', 'ps5', 450), { value: 31, note: '🎁 Comes with 1 extra controller and 4 games: about +€31 resale' });
  assert.equal(extrasIn('iPhone 15 Pro con AppleCare+ hasta 2027', 'iphone', 800).value, 32);
  assert.equal(extrasIn('iPhone 15 Pro sin AppleCare', 'iphone', 800), null);
  assert.equal(extrasIn('Switch OLED con mando pro y 10 juegos', 'switch', 200).value, 30, 'capped at 15% of resale');
  assert.equal(extrasIn('PS5 con un mando', 'ps5', 450), null, 'one controller is the normal box');
});

test('gems are read back from the notes and rank deals higher, within reason', () => {
  const notes = ['⚠ HIGH RISK: x', '💎 The seller may not know…', '🔤 Misspelled “ipone”…', '3 comparable listings'];
  assert.deepEqual(gemsOf(notes), ['clueless', 'misspelled']);
  assert.ok(Math.abs(gemBoost(['clueless', 'misspelled']) - 1.265) < 1e-9);
  assert.equal(gemBoost(['clueless', 'misspelled', 'vague', 'quiet', 'hot', 'cut']), 1.4, 'capped');
  assert.equal(gemBoost([]), 1);
});

// ─── Standing orders ────────────────────────────────────────
test('standing orders: avoid, focus and inbox notes', () => {
  const orders = { avoid: [{ text: 'iPhone 11' }, { text: 'reacondicionado' }], focus: [{ text: 'switch' }], inbox: [{ text: 'Solo quedo los fines de semana' }] };
  assert.equal(avoidHit(orders, { title: 'iPhone 11 128GB', description: '' }), 'iPhone 11');
  assert.equal(avoidHit(orders, { title: 'iPhone 12', description: 'mejor que el iphone 11' }), null, 'a model is matched in the title only');
  assert.equal(avoidHit(orders, { title: 'iPhone 13', description: 'Reacondicionado por Apple' }), 'reacondicionado');
  assert.equal(avoidHit(orders, { title: 'iPhone 110', description: '' }), null, 'whole words only');
  assert.equal(focused(orders, 'nintendo switch oled'), true);
  assert.equal(focused(orders, 'ps5'), false);
  assert.match(inboxOrders(orders), /standing instructions[\s\S]*- Solo quedo los fines de semana/);
  assert.equal(inboxOrders({}), '');
});

// ─── Team chat: orders ──────────────────────────────────────
const company = () => ({
  owner_id: 'o1', min_net_flip: 50, min_net_repair: 60, max_buy_price: 400, max_stock_value: 2500, messages_per_day: 100, max_pickup_km: 30,
  monthly_goal: 1500, quiet_start_hour: 23, quiet_end_hour: 9, sell_floor_pct: 0.9, autopilot_offers: true, inbox_autopilot: true, paused_agents: [],
  home_label: 'Madrid', orders: { avoid: [{ text: 'iphone 11' }] },
});
const searches = () => [{ id: 's1', keyword: 'nintendo switch oled', kind: 'flip', active: true }, { id: 's2', keyword: 'ps5', kind: 'flip', active: false }];
const act = (a) => ({ keyword: null, text: null, setting: null, value: null, agent: null, max_price: null, kind: null, ...a });

test('team chat: orders are checked against what the code allows', () => {
  const c = company(), s = searches();
  const add = checkAction(c, s, act({ type: 'add_search', keyword: 'Steam Deck OLED', max_price: 380 }));
  assert.equal(add.ok, true);
  assert.equal(add.label, 'Added the search “steam deck oled” (up to €380)');
  assert.equal(checkAction(c, s, act({ type: 'add_search', keyword: 'nintendo switch oled' })).ok, false, 'already there');
  assert.equal(checkAction(c, s, act({ type: 'add_search', keyword: 'PS5' })).op.kind, 'search_active', 'a paused one is turned back on');
  assert.equal(checkAction(c, s, act({ type: 'pause_search', keyword: 'switch' })).label, 'Paused the “nintendo switch oled” search');
  const min = checkAction(c, s, act({ type: 'set_setting', setting: 'min_net_flip', value: 70 }));
  assert.equal(min.label, 'Minimum profit per flip: €50 → €70');
  assert.equal(min.agent, 'closer');
  assert.match(checkAction(c, s, act({ type: 'set_setting', setting: 'messages_per_day', value: 900 })).why, /outside/);
  assert.equal(checkAction(c, s, act({ type: 'set_setting', setting: 'sell_floor_pct', value: 85 })).label, 'Lowest selling price (share of your listed price): 90% → 85%');
  assert.equal(checkAction(c, s, act({ type: 'set_setting', setting: 'autopilot_offers', value: 0 })).label, 'Offers go out by themselves: on → off');
  assert.equal(checkAction(c, s, act({ type: 'pause_agent', agent: 'fixer' })).label, 'Paused Fixer');
  assert.equal(checkAction(c, s, act({ type: 'avoid', text: 'iPhone 11' })).ok, false, 'already an order');
  assert.equal(checkAction(c, s, act({ type: 'focus', keyword: 'macbook' })).ok, false, 'no search to focus on');
  assert.equal(checkAction(c, s, act({ type: 'focus', keyword: 'switch' })).ok, true);
  assert.equal(checkAction(c, s, act({ type: 'unavoid', text: 'iphone 11' })).op.kind, 'order_remove');
  assert.deepEqual(inverse(min.op), { kind: 'setting', key: 'min_net_flip', value: 50, prev: 70 });
});

// A stand-in for Supabase: records every query, answers from `answer(query)`.
function fakeDb(answer, queries) {
  return {
    _answer: answer,
    from(table) {
      const q = { table, op: 'select', sel: null, body: null, filters: [], single: false };
      queries.push(q);
      const b = new Proxy({}, {
        get(_, prop) {
          if (prop === 'then') return (ok, ko) => Promise.resolve().then(() => ({ data: answer(q) ?? null, error: null })).then(ok, ko);
          return (...args) => {
            if (prop === 'select' && q.op === 'select') q.sel = args[0];
            else if (['insert', 'update', 'upsert', 'delete'].includes(prop)) { q.op = prop; q.body = args[0]; }
            else if (prop === 'single' || prop === 'maybeSingle') q.single = true;
            else if (prop !== 'select') q.filters.push([prop, ...args]);
            return b;
          };
        },
      });
      return b;
    },
  };
}

function chatCtx(c, { stored = [] } = {}) {
  const queries = [];
  let nextId = 100;
  const answer = (q) => {
    if (q.table === 'compusam_chat' && q.op === 'insert') { const row = { id: nextId++, created_at: new Date().toISOString(), ...q.body }; stored.push(row); return row; }
    if (q.table === 'compusam_chat' && q.op === 'select' && q.single) return stored.find(r => q.filters.some(([p, k, v]) => p === 'eq' && k === 'id' && v === r.id)) || null;
    if (q.table === 'compusam_searches' && q.op === 'insert') return { id: 'new-search' };
    if (q.table === 'compusam_searches' && q.op === 'select') return searches();
    if (q.table === 'compusam_agent_status' && q.single) return { stats: { ai_month: new Date().toISOString().slice(0, 7), ai_usd: 0.4 } };
    return [];
  };
  const ctx = { db: fakeDb(answer, queries), company: async () => c, log: async () => {}, count: async () => 0, todayStartIso: () => new Date(Date.now() - 3600000).toISOString(), madridHour: () => 12 };
  return { ctx, queries, stored };
}

test('team chat: the right employee answers, orders are carried out and can be undone', async () => {
  const c = company();
  const { ctx, queries, stored } = chatCtx(c);
  let asked = null;
  const ask = async (req) => {
    asked = req;
    return {
      cost: 0.0012,
      out: {
        replies: [{ agent: 'scout', text: 'On it: I’ll look for Steam Decks.' }, { agent: 'closer', text: 'And €70 minimum from now on.' }],
        actions: [act({ type: 'add_search', keyword: 'steam deck oled', max_price: 380 }), act({ type: 'set_setting', setting: 'min_net_flip', value: 70 }), act({ type: 'set_setting', setting: 'max_buy_price', value: 99999 })],
      },
    };
  };
  const r = await teamChat(ctx, 'o1', 'Look for Steam Deck OLED under 380 and raise the minimum profit to 70', { ask, ready: () => true });
  assert.equal(r.ok, true);
  assert.deepEqual(r.messages.map(m => m.author), ['you', 'scout', 'closer']);
  assert.equal(r.messages[1].cost_usd, 0.0012, 'the cost is stored once, on the first reply');
  const applied = r.messages[2].data.applied;
  assert.deepEqual(applied.map(a => a.ok), [true, true, false]);
  assert.match(applied[2].label, /^Couldn’t do that: €99,999 is outside/);
  assert.match(asked.userText, /TEAM SNAPSHOT[\s\S]*HOUSE RULES: minimum profit €50[\s\S]*THE OWNER'S NEW MESSAGE\nLook for Steam Deck/);
  assert.match(asked.userText, /SENDING: offers and replies are NOT going out right now, because the Chrome extension isn't running/, 'so it can say why nothing goes out');
  assert.equal(c.min_net_flip, 70);
  const added = queries.find(q => q.table === 'compusam_searches' && q.op === 'insert');
  assert.deepEqual(added.body, { owner_id: 'o1', keyword: 'steam deck oled', kind: 'flip', max_price: 380, min_price: null, active: true });
  assert.deepEqual(c.orders.added_searches.map(s => s.keyword), ['steam deck oled'], 'so Scout can report back what it finds');

  const u = await undoOrder(ctx, 'o1', r.messages[2].id, 1);
  assert.equal(u.ok, true);
  assert.equal(c.min_net_flip, 50, 'back to what it was');
  assert.equal(u.messages[0].text, '↩ Undone: Minimum profit per flip: €50 → €70');
  assert.equal((await undoOrder(ctx, 'o1', r.messages[2].id, 2)).ok, false, 'nothing to undo on a failed order');
  assert.ok(stored.length >= 4);
});

test('team chat: no AI key, or the month’s AI credit used up → the Ledger says so, no AI call', async () => {
  const c = company();
  let called = false;
  const ask = async () => { called = true; return { cost: 0, out: null }; };
  const noKey = await teamChat(chatCtx(c).ctx, 'o1', 'how is it going?', { ask, ready: () => false });
  assert.match(noKey.messages[1].text, /AI key/);
  const { ctx } = chatCtx(c, { stored: [] });
  ctx.db = fakeDb((q) => {
    if (q.table === 'compusam_chat' && q.op === 'insert') return { id: 1, ...q.body };
    if (q.table === 'compusam_chat' && q.sel === 'cost_usd') return [{ cost_usd: 1.0 }];
    if (q.table === 'compusam_agent_status') return { stats: { ai_month: new Date().toISOString().slice(0, 7), ai_usd: 4.2 } };
    return [];
  }, []);
  const broke = await teamChat(ctx, 'o1', 'how is it going?', { ask, ready: () => true });
  assert.match(broke.messages[1].text, /AI credit is used up \(\$5\.20 of \$5\)/);
  assert.equal(called, false);
});

test('team chat: the evening wrap-up, once a day from 21:00', async () => {
  const c = company();
  const posted = [];
  const ctx = {
    db: fakeDb((q) => {
      if (q.table === 'compusam_chat' && q.op === 'insert') { posted.push(q.body); return { id: 1, ...q.body }; }
      if (q.table === 'compusam_agent_status' && !q.single) return [{ agent: 'scout', stats: { new_today: 1047 } }, { agent: 'appraiser', stats: { worth_it_today: 92 } }, { agent: 'closer', stats: { offers_sent_today: 7, negotiating: 3 } }];
      if (q.table === 'compusam_agent_status') return { stats: { ai_month: new Date().toISOString().slice(0, 7), ai_usd: 0.42 } };
      if (q.table === 'compusam_appraisals') return [{ notes: ['🔤 Misspelled', '💎 Seller'] }, { notes: ['🔤 Misspelled'] }];
      if (q.table === 'compusam_decisions') return [{ title: 'iPhone 16', expected_net: 253 }];
      return [];
    }, []),
    count: async (table) => (table === 'compusam_listings' ? 4 : 0),
    todayStartIso: () => '2026-12-14T23:00:00.000Z',
  };
  assert.equal(await dailyWrapUp(ctx, c, new Date('2026-12-15T18:30:00Z')), false, '19:30 in Madrid: not yet');
  assert.equal(await dailyWrapUp(ctx, c, new Date('2026-12-15T20:05:00Z')), true);
  const text = posted[0].text;
  assert.match(text, /1,047 new listings seen, 92 worth it, 7 offers sent \(limit 100\), 3 talking/);
  assert.match(text, /Hidden gems found: 2 misspelled ads, 1 seller who may not know the value/);
  assert.match(text, /Skipped 4 listings because of your “avoid” orders/);
  assert.match(text, /Best on your desk: “iPhone 16” \+€253/);
  assert.deepEqual(posted[0].data, { kind: 'wrapup', day: '2026-12-14' });
});

// ─── The Closer with gems ───────────────────────────────────
async function withWallapop(route, fn) {
  const realFetch = globalThis.fetch;
  const saved = { ...wallapopConfig };
  Object.assign(wallapopConfig, { retries: 0, backoffMs: 1, timeoutMs: 500 });
  resetWallapop();
  globalThis.fetch = async (url) => route(String(url));
  try { return await fn(); } finally { globalThis.fetch = realFetch; Object.assign(wallapopConfig, saved); resetWallapop(); }
}
const itemPage = () => `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
  props: { pageProps: { item: { title: 'x', flags: { reserved: false, sold: false, expired: false } }, itemSeller: {} } },
})}</script></html>`;

test('closer: a price typo is offered at the asking price and comes to you; an "avoid" order skips a deal', async () => {
  const { closer } = await import('../compusam/agents/closer.js');
  const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
  const mk = (id, title, price) => ({ id, url: `https://es.wallapop.com/item/${id}`, title, description: '', model: classify(title).model, condition: 'working',
    product_type: classify(title).product_type, price, city: 'Madrid', lat: 40.42, lng: -3.70, shippable: true, allows_shipping: true, seller_id: `s-${id}`, listed_at: ago(300), status: 'shortlisted' });
  const typo = mk('typo', 'iPhone 13 128GB', 45);
  const eleven = mk('eleven', 'iPhone 11 64GB', 120);
  const appraisal = (l, notes) => ({ listing_id: l.id, agent: 'appraiser', score: 300, expected_net: 300, offer_price: 40, walk_away_price: 300, resale_price: 380, costs: 17, comparables: 50, market_price: 400, confidence: 'high', notes, listing: l });
  const candidates = [
    appraisal(typo, ['⚠ HIGH RISK: only 11% of the usual price', '💥 Possible missing zero: €45 for a ~€400 item. If they meant €450: not worth it', '🔤 Misspelled “ipone”']),
    appraisal(eleven, []),
  ];
  const queries = [], decided = [], queued = [], rejected = [];
  const answer = (q) => {
    if (q.table === 'compusam_appraisals' && q.op === 'select' && q.sel?.startsWith('*')) return candidates;
    if (q.table === 'compusam_deals' && q.op === 'insert') return { id: `deal-${decided.length}` };
    if (q.table === 'compusam_decisions' && q.op === 'update' && q.body.send_status === 'queued') queued.push(q);
    return [];
  };
  const ctx = {
    db: fakeDb(answer, queries), log: async () => {}, rejectListing: async (_o, id, why) => rejected.push([id, why]), updateDeal: async () => {},
    decide: async (_o, d) => { decided.push(d); return { id: `card-${decided.length}` }; }, todayStartIso: () => ago(600), count: async () => 0,
  };
  const c = { owner_id: 'o1', messages_per_day: 100, max_stock_value: 2500, max_buy_price: 400, min_net_flip: 50, home_lat: 40.4168, home_lng: -3.7038, max_pickup_km: 30,
    autopilot_offers: true, ext_live: true, ext_seen_at: new Date().toISOString(), orders: { avoid: [{ text: 'iphone 11' }] } };
  await withWallapop(() => new Response(itemPage(), { status: 200 }), () => closer.run(ctx, c));
  assert.deepEqual(rejected, [['eleven', 'you asked the team to avoid “iphone 11”']]);
  assert.equal(decided.length, 1);
  const card = decided[0];
  assert.equal(card.payload.numbers.offer, 45, 'the asking price, not a haggle');
  assert.equal(card.payload.typo, true);
  assert.deepEqual(card.payload.gems, ['typo', 'misspelled']);
  assert.match(card.payload.message, /45 € que pides/);
  assert.equal(card.expectedNet, 318);
  assert.equal(queued.length, 0, 'a price typo is never sent by itself');
});

test('appraiser: a misspelled ad from a seller who inherited it, seen by few, shows its gems and ranks higher', async () => {
  const { shortlistIfProfitable } = await import('../compusam/agents/appraiser.js');
  const page = `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: { pageProps: { item: { title: 'ipone 13', views: 9, favorites: 0, flags: {}, condition: { value: 'good', text: 'En buen estado' },
      description: { original: 'Era de mi padre, no sé mucho de móviles. Funciona bien.' }, characteristics: '' },
    itemSeller: { stats: { counters: { reviews: 12 }, ratingAverage: 5 } } } },
  })}</script></html>`;
  const listing = { id: 'L1', url: 'https://es.wallapop.com/item/L1', title: 'ipone 13 128gb', description: 'Era de mi padre', price: 260, first_price: 300,
    model: 'iphone 13', variant: 'iphone 13 128GB', product_type: 'iphone', condition: 'working', city: 'Madrid', lat: 40.42, lng: -3.70,
    shippable: true, allows_shipping: true, seller_id: 'x', listed_at: new Date(Date.now() - 5 * 3600000).toISOString(), search_id: null };
  const saved = [];
  const ctx = { db: fakeDb((q) => { if (q.table === 'compusam_appraisals' && q.op === 'upsert') saved.push(q.body); return []; }, []), log: async () => {}, rejectListing: async () => {}, todayStartIso: () => new Date().toISOString() };
  const c = { owner_id: 'o1', sell_costs: 12, pickup_cost: 5, ship_buy_cost: 5, max_buy_price: 400, home_lat: 40.4168, home_lng: -3.7038, max_pickup_km: 30, orders: {} };
  const value = { market: 380, resale: 370, comparables: 40, confidence: 'high', liquidity: 'fast', daysToSell: 4, label: 'iphone 13 128GB' };
  const deal = await withWallapop(() => new Response(page, { status: 200 }), () => shortlistIfProfitable(ctx, c, listing, { agent: 'appraiser', value, minNet: 50 }));
  assert.ok(deal?.ok);
  const notes = saved[0].notes;
  assert.deepEqual(gemsOf(notes), ['misspelled', 'cut', 'clueless', 'quiet']);
  assert.match(notes.find(n => n.startsWith('🔤')), /Misspelled “ipone”/);
  assert.match(notes.find(n => n.startsWith('📉')), /Price cut from €300 to €260 \(−13%\)/);
  assert.match(notes.find(n => n.startsWith('💎')), /era de mi padre/);
  assert.match(notes.find(n => n.startsWith('👀')), /Only 9 views in 5 h/);
  assert.equal(deal.offer, 220, 'a price cut of 10%+ opens 15% under asking');
});

// ─── Team chat: offers on specific listings ─────────────────
test('team chat: offers on a listing or a card are checked against the refs the team was shown', () => {
  const refs = { L1: { ref: 'L1', listingId: 'l-1', title: 'MacBook Pro 14 M2 Max', offer: 1710 }, D1: { ref: 'D1', decisionId: 'd-1', listingId: 'l-2', title: 'iPhone 16', offer: 270 } };
  const offer = checkAction(company(), [], act({ type: 'make_offer', ref: 'l1', value: 1500, send: true }), refs);
  assert.deepEqual(offer.op, { kind: 'offer', listingId: 'l-1', decisionId: null, price: 1500, send: true, title: 'MacBook Pro 14 M2 Max' });
  assert.equal(checkAction(company(), [], act({ type: 'make_offer', ref: 'L9', value: 1500 }), refs).ok, false, 'unknown ref');
  assert.equal(checkAction(company(), [], act({ type: 'send_card', ref: 'L1' }), refs).ok, false, 'no card yet to send');
  assert.deepEqual(checkAction(company(), [], act({ type: 'send_card', ref: 'D1' }), refs).op.price, null, 'sent at its current offer');
  assert.equal(checkAction(company(), [], act({ type: 'skip_card', ref: 'D1' }), refs).op.kind, 'skip');
  assert.equal(inverse({ kind: 'skip', decisionId: 'd-1' }), null, 'a skip can’t be undone');
  assert.equal(inverse({ kind: 'offer', decisionId: 'd-9', created: true, price: 1500 }).kind, 'withdraw');
});

test('offers from the chat: a card for a listing waiting for a spot, queued to send, and withdrawn on Undo', async () => {
  const { offerOnListing, withdrawOffer, offerLabel } = await import('../compusam/offers.js');
  const l = { id: 'l-1', url: 'https://es.wallapop.com/item/l-1', title: 'MacBook Pro 14" M2 Max 32GB 1TB', price: 1899, city: 'Madrid', lat: 40.42, lng: -3.7, shippable: true, allows_shipping: true, status: 'shortlisted', listed_at: new Date().toISOString() };
  const a = { listing_id: 'l-1', agent: 'appraiser', offer_price: 1710, walk_away_price: 1710, resale_price: 2150, costs: 25, expected_net: 415, comparables: 30, market_price: 2200, confidence: 'high', notes: ['💎 The seller may not know…'], listing: l };
  const queries = [], decided = [];
  let card = null;
  const answer = (q) => {
    if (q.table === 'compusam_appraisals' && q.single) return a;
    if (q.table === 'compusam_deals' && q.op === 'insert') return { id: 'deal-1' };
    if (q.table === 'compusam_decisions' && q.op === 'select' && q.single) return card;
    if (q.table === 'compusam_decisions' && q.op === 'update' && q.body.send_status === 'queued') { card = { ...card, ...q.body }; return card; }
    return [];
  };
  const c = { ...company(), ext_seen_at: null };
  const ctx = {
    db: fakeDb(answer, queries), log: async () => {}, rejectListing: async () => {}, updateDeal: async (_o, id, patch) => queries.push({ table: 'deal-update', id, patch }),
    decide: async (_o, d) => { decided.push(d); card = { id: 'card-1', status: 'pending', kind: d.kind, payload: d.payload, deal_id: d.dealId }; return card; },
    company: async () => c, count: async () => 0, madridHour: () => 12, todayStartIso: () => new Date().toISOString(),
  };
  const r = await withWallapop(() => new Response(itemPage(), { status: 200 }), () => offerOnListing(ctx, c, 'l-1', { price: 1500, send: true }));
  assert.equal(r.created, true);
  assert.equal(r.queued, true);
  assert.equal(r.net, 625, '2,150 resale − 25 costs − 1,500');
  assert.equal(decided[0].payload.numbers.offer, 1500);
  assert.equal(decided[0].payload.from_chat, true);
  assert.match(decided[0].payload.message, /1500/);
  assert.match(offerLabel(r), /^Offer €1,500 on “MacBook Pro 14" M2 Max 32GB 1TB” — queued, but not going out yet: the Chrome extension isn't running/);
  await assert.rejects(withWallapop(() => new Response(itemPage(), { status: 200 }), () => offerOnListing(ctx, c, 'l-1', { price: 2000 })), /more than they’re asking/);

  await withdrawOffer(ctx, c, { decisionId: 'card-1', listingId: 'l-1', created: true, price: 1500 });
  assert.ok(queries.some(q => q.table === 'compusam_decisions' && q.op === 'update' && q.body.status === 'expired'), 'the card is withdrawn');
  assert.ok(queries.some(q => q.table === 'compusam_listings' && q.op === 'update' && q.body.status === 'shortlisted'), 'the listing waits for a spot again');
  card = { ...card, send_status: 'sent' };
  await assert.rejects(withdrawOffer(ctx, c, { decisionId: 'card-1', created: true }), /already sent/);
});

test('team chat: listings it mentions come as cards, and a question comes with tap-to-answer choices', async () => {
  const c = company();
  const { ctx } = chatCtx(c);
  const base = ctx.db;
  ctx.db = fakeDb((q) => {
    if (q.table === 'compusam_appraisals' && q.sel?.startsWith('score')) {
      return [
        { score: 500, offer_price: 1710, walk_away_price: 1710, expected_net: 415, listing: { id: 'l-14', title: 'MacBook Pro 14" M2 Max', price: 1899, city: 'Madrid', url: 'u14', image: 'i14' } },
        { score: 400, offer_price: 1795, walk_away_price: 1795, expected_net: 300, listing: { id: 'l-16', title: 'MacBook Pro 16" M2 Max', price: 1995, city: 'Getafe', url: 'u16', image: null } },
      ];
    }
    return base._answer(q);
  }, []);
  let asked;
  const ask = async (req) => {
    asked = req;
    return { cost: 0.001, out: { replies: [{ agent: 'closer', text: 'Two M2 Max are waiting [L1]: which one should get €1,500?', show: ['L1', 'L2', 'L7'] }], choices: ['The 14-inch at €1,899', 'The 16-inch at €1,995'], actions: [] } };
  };
  const r = await teamChat(ctx, 'o1', 'm2 max offer him 1500', { ask, ready: () => true });
  assert.match(asked.userText, /WAITING FOR A SPOT[^\n]*\n- \[L1\] “MacBook Pro 14" M2 Max” · asking €1899 · suggested offer €1710/);
  const m = r.messages[1];
  assert.equal(m.text, 'Two M2 Max are waiting: which one should get €1,500?', 'refs are taken out of the text');
  assert.deepEqual(m.data.listings.map(x => [x.listing_id, x.offer, x.state]), [['l-14', 1710, 'waiting for a spot'], ['l-16', 1795, 'waiting for a spot']]);
  assert.deepEqual(m.data.choices, ['The 14-inch at €1,899', 'The 16-inch at €1,995']);
});

test('team chat: “the 14-inch one” after a question still points at the listings it showed', async () => {
  const c = company();
  const { ctx } = chatCtx(c);
  const base = ctx.db;
  const shownCard = { listing_id: 'l-14', title: 'MacBook Pro 14" M2 Max', price: 1899, offer: 1710 };
  ctx.db = fakeDb((q) => {
    if (q.table === 'compusam_chat' && q.op === 'select' && !q.single) return [{ author: 'closer', text: 'Which one should get €1,500?', data: { listings: [shownCard] }, created_at: new Date().toISOString() }];
    if (q.table === 'compusam_appraisals' && q.filters.some(([p, k]) => p === 'in' && k === 'listing_id')) {
      return [{ offer_price: 1710, walk_away_price: 1710, expected_net: 415, listing: { id: 'l-14', title: 'MacBook Pro 14" M2 Max', price: 1899, city: 'Madrid', url: 'u', image: null, status: 'shortlisted' } }];
    }
    return base._answer(q);
  }, []);
  let asked;
  await teamChat(ctx, 'o1', 'The 14-inch at €1,899', { ask: async (req) => { asked = req; return { cost: 0, out: { replies: [{ agent: 'closer', text: 'On it.', show: [] }], choices: [], actions: [] } }; }, ready: () => true });
  assert.match(asked.userText, /LISTINGS SHOWN IN THE CHAT RECENTLY:\n- \[L1\] “MacBook Pro 14" M2 Max” · asking €1899 · suggested offer €1710/);
  assert.match(asked.userText, /closer: Which one should get €1,500\? \(showed: “MacBook Pro 14" M2 Max” €1899\)/);
});

test('team chat: skipping a card that is queued to send takes it off the queue first; a sent one can’t be skipped', async () => {
  let card = { id: 'd-1', status: 'approved', send_status: 'queued', kind: 'buy', payload: {} };
  const queries = [];
  const ctx = {
    db: fakeDb((q) => {
      if (q.table === 'compusam_decisions' && q.op === 'select' && q.single) return card;
      if (q.table === 'compusam_decisions' && q.op === 'update') { card = { ...card, ...q.body }; return card; }
      return [];
    }, queries),
    company: async () => company(), count: async () => 0, madridHour: () => 12, todayStartIso: () => new Date().toISOString(), log: async () => {},
    updateDeal: async () => {}, rejectListing: async () => {}, deal: async () => null, listing: async () => null,
  };
  await applyOp(ctx, company(), { kind: 'skip', decisionId: 'd-1' });
  const updates = queries.filter(q => q.table === 'compusam_decisions' && q.op === 'update').map(q => q.body);
  assert.equal(updates[0].send_status, null, 'off the send queue');
  assert.equal(updates[1].status, 'skipped');
  card = { ...card, status: 'approved', send_status: 'sent' };
  await assert.rejects(applyOp(ctx, company(), { kind: 'skip', decisionId: 'd-1' }), /already sent/);
});

// ─── Auto-send: a covered send window ───────────────────────
test('auto-send: a send window covered by other windows is retried every minute, without using up the normal retry', async () => {
  const { reportSend, COVERED_RETRIES } = await import('../compusam/actions.js');
  let d = { id: 'd-1', kind: 'buy', title: 'MacBook Pro 14', send_status: 'queued', deal_id: null, payload: { listing: { url: 'u', title: 'MacBook Pro 14' } } };
  const queries = [], logs = [];
  const ctx = {
    db: fakeDb((q) => {
      if (q.table === 'compusam_decisions' && q.op === 'select') return d;
      if (q.table === 'compusam_decisions' && q.op === 'update') { d = { ...d, ...q.body }; return d; }
      return [];
    }, queries),
    log: async (_o, _a, m) => logs.push(m), updateDeal: async () => {},
  };
  const covered = { ok: false, hidden: true, error: 'chat box not found — the send window was covered by other windows' };
  for (let i = 0; i < COVERED_RETRIES; i++) assert.equal((await reportSend(ctx, { owner_id: 'o1' }, 'd-1', covered)).retry, true);
  assert.equal(d.payload.covered_tries, COVERED_RETRIES);
  assert.equal(d.payload.send_tries, undefined, 'the normal retry is still there');
  assert.equal(logs.length, 1, 'said once, not every minute');
  assert.match(logs[0], /covered the extension's small window.*leave the computer/);
  const r = await reportSend(ctx, { owner_id: 'o1' }, 'd-1', covered);
  assert.equal(r.retry, true, 'then the normal retry');
  assert.equal(d.payload.send_tries, 1);
});

test('extension: an older version gets one note in the team chat asking for a reload', async () => {
  const { extensionHello, olderVersion, EXT_LATEST } = await import('../compusam/inbox.js');
  assert.equal(olderVersion('1.2.2', '1.3.0'), true);
  assert.equal(olderVersion('1.3.0', '1.3.0'), false);
  assert.equal(olderVersion('1.10.0', '1.3.0'), false);
  const posted = [];
  const ctx = {
    db: fakeDb((q) => { if (q.table === 'compusam_chat' && q.op === 'insert') { posted.push(q.body); return { id: 1, ...q.body }; } return []; }, []),
    log: async () => {}, count: async () => 0,
  };
  await extensionHello(ctx, { owner_id: 'o-ext' }, { mode: 'live', version: '1.2.2' });
  await extensionHello(ctx, { owner_id: 'o-ext' }, { mode: 'live', version: '1.2.2' });
  await extensionHello(ctx, { owner_id: 'o-ext' }, { mode: 'live', version: EXT_LATEST });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].author, 'closer');
  assert.match(posted[0].text, /version 1\.2\.2; 1\.3\.1 fixes .*chat box not found.*step away.*chrome:\/\/extensions.*↻/);
});
