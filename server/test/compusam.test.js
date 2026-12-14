// CompuSam's decision logic. Run with: npm test (from server/)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { productTypeOf, modelAndVariant, isBroken, redFlag, marketValue, damageIn, negotiationCue, dealScore } from '../compusam/valuation.js';
import { diagnose } from '../compusam/repairs.js';
import { priceDeal, evaluateCounter, firstOfferMessage, shortName, withOwnOffer } from '../compusam/negotiation.js';
import { haversineKm, logisticsFor, planRun, nextPickupSlot } from '../compusam/routing.js';
import { monthSummary, parseVaultDate, bestProducts, averageNet } from '../compusam/money.js';
import { isAccessoryListing } from '../wallapop.js';

// ─── Valuation ──────────────────────────────────────────────
test('recognises products, models and variants', () => {
  assert.equal(productTypeOf('Nintendo Switch OLED blanca'), 'switch');
  assert.equal(productTypeOf('PS5 digital'), 'ps5');
  assert.deepEqual(modelAndVariant('iPhone 13 Pro 256GB grafito'), { model: 'iphone 13 pro', variant: 'iphone 13 pro 256GB' });
  assert.deepEqual(modelAndVariant('MacBook Air M1 13" 8GB 256GB'), { model: 'macbook air m1', variant: 'macbook air m1 13in' });
  assert.deepEqual(modelAndVariant('AirPods Pro 2ª generación USB-C'), { model: 'airpods pro 2', variant: 'airpods pro 2' });
  assert.deepEqual(modelAndVariant('Steam Deck OLED 512GB'), { model: 'steam deck oled', variant: 'steam deck oled 512GB' });
  assert.equal(modelAndVariant('Lenovo ThinkPad T480 i5').model, 'thinkpad t480');
});

test('the title decides what a listing is — not the search that found it', () => {
  // All three came from the "ps5" search and were valued as PS5s
  assert.equal(modelAndVariant('Consolas PlayStation 3 y 4 con accesorios').model, null);
  assert.equal(modelAndVariant('Volante logitech').model, null);
  assert.equal(modelAndVariant('Volante logitech', 'ps5').model, null, 'a forced type still needs the title to name it');
  assert.equal(modelAndVariant('PS5 digital con 2 mandos').model, 'ps5 digital');
});

test('console accessories are filtered; consoles with extras are not', () => {
  assert.equal(isAccessoryListing('Tarjeta Memoria WD-BLACK SN850 1 TB compatible PS5'), true);
  assert.equal(isAccessoryListing('Volante logitech G29'), true);
  assert.equal(isAccessoryListing('Mando DualSense PS5'), true);
  assert.equal(isAccessoryListing('Juegos PS5 lote'), true);
  assert.equal(isAccessoryListing('PS5 con 2 mandos y 3 juegos'), false);
  assert.equal(isAccessoryListing('Nintendo Switch OLED con dock y juegos'), false);
  assert.equal(isAccessoryListing('iPhone 13 128GB'), false);
});

test('damage hidden in the description is found', () => {
  const d = damageIn('90 de salud. Pantalla delantera rota que necesita cambio. Parte de atras poco rota');
  assert.equal(d.broken, true);
  assert.deepEqual(d.defects, ['screen', 'back']);
  assert.equal(d.battery, 90);
  assert.equal(damageIn('Sin golpes ni rayas, pantalla perfecta, batería al 88%').broken, false);
  assert.equal(damageIn('sufrió un golpe por detrás, requiere cambio de carcasa').broken, true);
});

test('the €300 "iphone 15 pro" (broken screen + broken back) is not a flip and not an easy repair', () => {
  const desc = '90 de salud. Pantalla delantera rota que necesita cambio. Parte de atras poco rota yo no lo combiaria ya que no se nota tanto. 256 Gb';
  assert.equal(damageIn(desc).broken, true);
  const r = diagnose({ title: 'iphone 15 pro', description: desc, productType: 'iphone', model: 'iphone 15 pro' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /back glass/);
  // A clean screen-only job is still fine
  assert.equal(diagnose({ title: 'iPhone 13 pantalla rota', description: 'solo la pantalla, todo lo demás perfecto', productType: 'iphone', model: 'iphone 13' }).ok, true);
});

test('negotiation cues from the description change the opening offer', () => {
  assert.equal(negotiationCue('Precio fijo, no acepto ofertas'), 'firm');
  assert.equal(negotiationCue('Urge vender, me mudo'), 'urgent');
  assert.equal(negotiationCue('Precio negociable'), 'flexible');
  assert.equal(negotiationCue('Perfecto estado'), null);
  const base = { asking: 300, resale: 400, costs: 12, minNet: 50, maxBuy: 400 };
  assert.equal(priceDeal({ ...base, cue: 'urgent' }).offer, 255);   // 15% under
  assert.equal(priceDeal(base).offer, 270);                         // 10% under
  assert.equal(priceDeal({ ...base, cue: 'firm' }).offer, 290);     // barely under
  // Fixed price above our ceiling: no point offering
  assert.equal(priceDeal({ asking: 360, resale: 400, costs: 12, minNet: 50, maxBuy: 400, cue: 'firm' }).ok, false);
});

test('one vote per seller per price, and demand sets the sell speed', () => {
  const shop = Array.from({ length: 10 }, () => ({ price: 200, sellerId: 'shop' }));
  const privates = [380, 390, 400, 410, 420].map((price, i) => ({ price, sellerId: `p${i}` }));
  const v = marketValue([...shop, ...privates]);
  assert.equal(v.comparables, 6, 'ten identical shop listings count once (15 → 6)');
  assert.equal(v.market, Math.round(395 * 0.95), 'so the shop no longer drags the median to €200');
  assert.equal(v.liquidity, 'normal', 'no listing dates: assume normal');
  const day = 86400000, now = Date.now();
  const fresh = [380, 390, 400, 410, 420, 430].map((price, i) => ({ price, sellerId: `s${i}`, listedAt: new Date(now - (i + 1) * day).toISOString() }));
  const stale = fresh.map(c => ({ ...c, listedAt: new Date(now - 40 * day).toISOString() }));
  assert.equal(marketValue(fresh).liquidity, 'fast', 'most listings are days old: they turn over');
  assert.equal(marketValue(stale).liquidity, 'slow', 'listings sitting for weeks');
  assert.equal(marketValue(fresh).resale, marketValue(stale).resale, 'speed ranks deals; it does not change the price');
});

test('deal score prefers fast-selling, capital-light deals', () => {
  const phone = dealScore({ expectedNet: 80, buyPrice: 250, daysToSell: 4, confidence: 'high' });
  const laptop = dealScore({ expectedNet: 90, buyPrice: 400, daysToSell: 18, confidence: 'medium' });
  assert.ok(phone > laptop, `phone ${phone} should beat laptop ${laptop}`);
});

test('your own offer recalculates the profit, lower or higher than suggested', () => {
  const n = { asking: 320, offer: 290, walk_away: 305, resale: 375, costs: 17, net: 68 };
  const lower = withOwnOffer(n, 250);
  assert.equal(lower.offer, 250);
  assert.equal(lower.net, 108);
  assert.equal(lower.aboveMax, false);
  const higher = withOwnOffer(n, 320);
  assert.equal(higher.net, 38);
  assert.equal(higher.aboveMax, true, 'allowed, but flagged as above the suggested max');
  assert.equal(n.offer, 290, 'does not change the original numbers');
});

test('broken and red-flag listings', () => {
  assert.equal(isBroken('MacBook Air M1 pantalla rota'), true);
  assert.equal(isBroken('iPhone 13 impecable'), false);
  assert.equal(redFlag('iPhone 12 bloqueado por iCloud'), 'locked or reported');
  assert.equal(redFlag('AirPods Pro réplica'), 'not genuine');
  assert.equal(redFlag('Busco iPhone 13'), 'wanted ad or swap');
  assert.equal(redFlag('iPhone 13 128GB', 'Libre de operador, perfecto estado'), null);
});

test('market value prefers reserved listings and needs enough comparables', () => {
  assert.equal(marketValue([{ price: 300 }, { price: 310 }]), null);
  const asks = [380, 390, 400, 400, 410, 420].map(price => ({ price, isReserved: false }));
  const v1 = marketValue(asks);
  assert.equal(v1.market, Math.round(400 * 0.95));
  const withReserved = [...asks, ...[360, 365, 370].map(price => ({ price, isReserved: true }))];
  const v2 = marketValue(withReserved);
  assert.equal(v2.reservedCount, 3, 'reserved listings count as demand');
  assert.ok(v2.market > 340, 'but do not drag the price down to the cheapest reserved ones');
  // Junk tails don't move the median
  const v3 = marketValue([...asks, { price: 20 }, { price: 2000 }]);
  assert.equal(v3.comparables, 6);
});

// ─── Repairs ────────────────────────────────────────────────
test('Fixer only takes easy, priced repairs', () => {
  const ok = diagnose({ title: 'iPhone 13 pantalla rota', description: '', productType: 'iphone', model: 'iphone 13' });
  assert.equal(ok.ok, true);
  assert.equal(ok.defect, 'screen');
  assert.ok(ok.part_cost > 0);
  assert.equal(diagnose({ title: 'MacBook Pro no enciende', productType: 'macbook', model: 'macbook pro m1' }).ok, false);
  assert.equal(diagnose({ title: 'iPhone 12 roto', description: 'se mojó', productType: 'iphone', model: 'iphone 12' }).ok, false);
  assert.equal(diagnose({ title: 'iPhone 11 para piezas', description: '', productType: 'iphone', model: 'iphone 11' }).ok, false, 'unknown fault is not an easy fix');
});

// ─── Negotiation ────────────────────────────────────────────
test('offers ~10% under asking, never above the walk-away price', () => {
  const d = priceDeal({ asking: 310, resale: 380, costs: 12, minNet: 50, maxBuy: 400 });
  assert.equal(d.ok, true);
  assert.equal(d.walkAway, 315);          // floor5(380 - 12 - 50)
  assert.equal(d.offer, 280);             // round5(310 * 0.9)
  assert.equal(d.expectedNet, 88);
  const tight = priceDeal({ asking: 340, resale: 380, costs: 12, minNet: 50, maxBuy: 400 });
  assert.equal(tight.ok, true);
  assert.ok(tight.offer <= tight.walkAway);
  assert.ok(tight.expectedNet >= 50);
  const hopeless = priceDeal({ asking: 450, resale: 380, costs: 12, minNet: 50, maxBuy: 400 });
  assert.equal(hopeless.ok, false);
  assert.match(hopeless.reason, /above the most we'd pay/);
  const capped = priceDeal({ asking: 600, resale: 900, costs: 12, minNet: 50, maxBuy: 400 });
  assert.equal(capped.ok, false, 'never above the per-item maximum');
});

test('counter-offers: accept, meet at the ceiling, or walk away', () => {
  const base = { offer: 280, walkAway: 315, resale: 380, costs: 12 };
  assert.deepEqual(evaluateCounter({ ...base, counter: 300 }), { action: 'accept', price: 300, expectedNet: 68 });
  assert.equal(evaluateCounter({ ...base, counter: 335 }).action, 'counter');
  assert.equal(evaluateCounter({ ...base, counter: 335 }).price, 315);
  assert.equal(evaluateCounter({ ...base, counter: 400 }).action, 'walk');
});

test('messages are Spanish, mention the price and the logistics', () => {
  const pickup = firstOfferMessage({ id: 'a1', title: 'iPhone 13 128GB azul', offer: 290, logistics: 'pickup', city: 'Getafe', kind: 'flip' });
  assert.match(pickup, /290 €/);
  const ship = firstOfferMessage({ id: 'a1', title: 'iPhone 13 128GB azul', offer: 290, logistics: 'ship', kind: 'flip' });
  assert.match(ship, /envío/);
  const repair = firstOfferMessage({ id: 'b2', title: 'MacBook Air M1 pantalla rota', offer: 230, logistics: 'pickup', kind: 'repair' });
  assert.match(repair, /reparar|avería/);
  assert.equal(shortName('iPhone 13 Pro 256GB - Libre - Impecable!!'), 'iPhone 13 Pro 256GB');
});

// ─── Routing ────────────────────────────────────────────────
const company = { home_lat: 40.4168, home_lng: -3.7038, max_pickup_km: 30 };
const getafe = { lat: 40.3083, lng: -3.7327 }, leganes = { lat: 40.3272, lng: -3.7635 }, alcorcon = { lat: 40.3458, lng: -3.8249 };
const valencia = { lat: 39.4699, lng: -0.3763 };

test('distances and drive-or-ship', () => {
  const km = haversineKm({ lat: 40.4168, lng: -3.7038 }, getafe);
  assert.ok(km > 11 && km < 13, `Madrid–Getafe ~12 km straight line, got ${km}`);
  assert.equal(logisticsFor({ ...getafe, allows_shipping: false }, company).mode, 'pickup');
  assert.equal(logisticsFor({ ...valencia, allows_shipping: true }, company).mode, 'ship');
  assert.equal(logisticsFor({ ...valencia, allows_shipping: false }, company).mode, 'unreachable');
});

test('pickup run visits stops nearest-first and comes back', () => {
  const start = new Date('2026-12-12T09:30:00Z');
  const plan = planRun({ lat: 40.4168, lng: -3.7038 }, [
    { id: 'alcorcon', ...alcorcon }, { id: 'getafe', ...getafe }, { id: 'leganes', ...leganes },
  ], start);
  // Leganés (~11 km) is a little closer to central Madrid than Getafe (~12 km)
  assert.deepEqual(plan.order.map(s => s.id), ['leganes', 'getafe', 'alcorcon']);
  assert.ok(plan.totalKm > 30 && plan.totalKm < 70, `run of ~${plan.totalKm} km`);
  assert.ok(plan.order[1].eta > plan.order[0].eta);
});

test('next pickup slot is a Saturday morning or a weekday evening, in the future', () => {
  const tuesday = new Date('2026-12-08T12:00:00Z');
  const slot = nextPickupSlot(tuesday);
  assert.ok(slot > tuesday);
  const madrid = new Date(slot.toLocaleString('en-US', { timeZone: 'Europe/Madrid' }));
  assert.equal(madrid.getDay(), 6);
  assert.equal(madrid.getHours(), 10);
  const sunday = new Date('2026-12-13T12:00:00Z');
  const s2 = new Date(nextPickupSlot(sunday).toLocaleString('en-US', { timeZone: 'Europe/Madrid' }));
  assert.equal(s2.getDay(), 1);
  assert.equal(s2.getHours(), 18);
});

// ─── Money ──────────────────────────────────────────────────
test('month profit counts this month’s sales, stock counts the unsold', () => {
  const now = new Date('2026-12-10T12:00:00Z');
  const vault = [
    { id: 'a', description: 'iPhone 13 128GB', status: 'SOLD', profit: 70, date: '02/12/2026', purchase_price: 290, parts: 0 },
    { id: 'b', description: 'iPhone 13 64GB', status: 'SOLD', profit: 55, date: '28/11/2026', purchase_price: 250, parts: 0 },
    { id: 'c', description: 'MacBook Air M1', status: 'Pending', profit: 0, date: '05/12/2026', purchase_price: 300, parts: 120 },
    { id: 'd', description: 'iPhone 13 Pro', status: 'SOLD', profit: 90, date: '20/11/2026', purchase_price: 400, parts: 0 },
  ];
  // d was bought in November but CompuSam recorded the sale in December
  const s = monthSummary(vault, { goal: 1500, now, soldDates: { d: '2026-12-09T10:00:00Z' } });
  assert.equal(s.profit, 160);
  assert.equal(s.sales, 2);
  assert.equal(s.stockValue, 420);
  assert.equal(s.day, 10);
  assert.equal(s.pace, Math.round(160 / 10 * 31));
  assert.equal(s.onTrack, false);
  assert.equal(parseVaultDate('01-04-2025').toISOString().slice(0, 10), '2025-04-01');
  assert.equal(bestProducts([...vault, { id: 'e', description: 'iPhone 13 256GB', status: 'SOLD', profit: 60, date: '01/12/2026' }])[0].model, 'iphone 13');
  assert.equal(averageNet(vault), 62, 'falls back with fewer than 5 sales');
});

// ─── Inbox ──────────────────────────────────────────────────
import { chatState, sellingPrices, eurosIn, checkReply, followUpDue, nudgeMessage } from '../compusam/inbox.js';

test('inbox: a chat seen for the first time only picks up recent unanswered messages', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  const fresh = [{ id: 'a', from_self: true, sent_at: '2026-12-11T09:00:00Z' }, { id: 'b', from_self: false, type: 'text', sent_at: '2026-12-11T10:00:00Z' }];
  assert.equal(chatState(null, fresh, now).needsReply, true);
  const old = [{ id: 'b', from_self: false, type: 'text', sent_at: '2026-12-09T10:00:00Z' }];
  const s = chatState(null, old, now);
  assert.equal(s.needsReply, false);
  assert.equal(s.baseline, true);
  // already answered by us, or already handled → nothing to do
  assert.equal(chatState({ handled_msg_id: null }, [...fresh, { id: 'c', from_self: true, sent_at: '2026-12-11T11:00:00Z' }], now).needsReply, false);
  assert.equal(chatState({ handled_msg_id: 'b' }, fresh, now).needsReply, false);
  // Wallapop's own notices are not messages to answer
  assert.equal(chatState(null, [{ id: 'n', from_self: false, type: 'delivery_generic', sent_at: '2026-12-11T11:00:00Z' }], now).needsReply, false);
});

test('inbox: selling floor and "best price"', () => {
  assert.deepEqual(sellingPrices(100, 0.9), { price: 100, floor: 90, discount: 95 });
  assert.equal(sellingPrices(100, 0.9, 80).floor, 80);
  assert.deepEqual(eurosIn('Te lo dejo en 95 €, o 100euros, €105 y 110 pavos. 128 GB'), [95, 100, 105, 110]);
});

test('inbox: replies outside your price limits go to you', () => {
  const ok = { action: 'reply', reply: '¿Te vale 180 €?', our_price: 180, outcome: 'none', agreed_price: null };
  assert.equal(checkReply(ok, { side: 'buying', max: 200 }).action, 'reply');
  assert.equal(checkReply({ ...ok, reply: 'Te doy 210 €', our_price: 210 }, { side: 'buying', max: 200 }).action, 'needs_you');
  assert.equal(checkReply({ ...ok, reply: 'Vale, 85 € y es tuyo', our_price: 85, outcome: 'agreed', agreed_price: 85 }, { side: 'selling', floor: 90 }).action, 'needs_you');
  assert.equal(checkReply({ ...ok, reply: 'Escríbeme al 612345678' }, { side: 'buying', max: 200 }).action, 'needs_you');
  assert.equal(checkReply({ ...ok, outcome: 'agreed', agreed_price: null }, { side: 'buying', max: 200 }).action, 'needs_you');
  // repeating their price while declining or countering is fine
  assert.equal(checkReply({ ...ok, reply: '250 € se me va, lo máximo son 200 €', their_price: 250, our_price: 200 }, { side: 'buying', max: 200 }).action, 'reply');
  assert.equal(checkReply({ ...ok, reply: '70 € es poco, te lo dejo en 90 €', their_price: 70, our_price: 90 }, { side: 'selling', floor: 90 }).action, 'reply');
  // …but not agreeing to it
  assert.equal(checkReply({ ...ok, reply: 'Vale, 250 €', their_price: 250, our_price: 250, outcome: 'agreed', agreed_price: 250 }, { side: 'buying', max: 200 }).action, 'needs_you');
});

test('inbox: follow-ups at 24 h and 48 h, then give up', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  const conv = (h, nudges, extra = {}) => ({ mode: 'auto', needs_reply: false, is_mine: false, nudges, last_out_at: new Date(now - h * 3600000).toISOString(), last_in_at: null, ...extra });
  assert.equal(followUpDue(conv(10, 0), { dealStatus: 'offered', now }), null);
  assert.equal(followUpDue(conv(25, 0), { dealStatus: 'offered', now }), 'nudge');
  assert.equal(followUpDue(conv(30, 1), { dealStatus: 'offered', now }), null);
  assert.equal(followUpDue(conv(49, 1), { dealStatus: 'offered', now }), 'nudge');
  assert.equal(followUpDue(conv(73, 2), { dealStatus: 'negotiating', now }), 'give_up');
  assert.equal(followUpDue(conv(49, 1), { dealStatus: 'accepted', now }), null);
  assert.equal(followUpDue(conv(30, 0, { last_in_at: new Date(now - 3600000).toISOString() }), { dealStatus: 'offered', now }), null);
  // selling: one nudge, 24–72 h after we wrote, only while the item is for sale
  const sell = conv(30, 0, { is_mine: true, item_status: 'published', last_in_at: new Date(now - 40 * 3600000).toISOString() });
  assert.equal(followUpDue(sell, { now }), 'nudge');
  assert.equal(followUpDue({ ...sell, nudges: 1 }, { now }), null);
  assert.equal(followUpDue({ ...sell, item_status: 'reserved' }, { now }), null);
  assert.match(nudgeMessage({ is_mine: false, item_title: 'iPhone 13 128GB' }, { offer_price: 210 }, 0), /210 €/);
});

test('inbox: AI cost per reply stays tiny on the default model', async () => {
  const { costUsd, AI_BUDGET_USD } = await import('../compusam/brain.js');
  const perReply = costUsd({ input_tokens: 2500, output_tokens: 600 });
  assert.ok(perReply < 0.001, `a reply costs ${perReply} USD`);
  assert.ok(AI_BUDGET_USD <= 5);
  assert.ok(costUsd({ input_tokens: 2500, output_tokens: 600 }, 'claude-opus-5-5') > perReply * 20);
});

// ─── Is it the device itself? ───────────────────────────────
import { notTheDevice } from '../compusam/valuation.js';
import { queueWait } from '../compusam/actions.js';

test('look-alikes, games, parts and lots are not the device', () => {
  const not = [
    ['PlayStation Portal ps5', 'ps5'], ['Ps5 portal', 'ps5'], ['PS5 PORTABLE', 'ps5'], ['DualSense Edge PS5', 'ps5'],
    ['(NUEVAS) Gafas VR2 PS5', 'ps5'], ['Logitech G923 (PS5, PS4 y PC)', 'ps5'], ['GTA 6 ps5', 'ps5'],
    ['Lote completo de 24 juegos PS4 y PS5', 'ps5'], ['PS5 mando dualsense blanco', 'ps5'],
    ['Pantalla MacBook Air 13" A2179 (2020) Plata', 'macbook'], ['Pantalla Original iPhone 14 Pro', 'iphone'],
    ['Lote de 50 iPhone 7', 'iphone'], ['2 iPhone 13 128GB Azul', 'iphone'], ['Apple Pencil 2 iPad', 'ipad'],
    ['Apple Magic Keyboard iPad Pro 13" (M4/M5)', 'ipad'], ['Mario Kart 8 Deluxe Nintendo Switch', 'switch'],
    ['Steam Deck Dock oficial', 'steamdeck'],
  ];
  for (const [t, type] of not) assert.equal(notTheDevice(t, type), true, t);
  assert.equal(modelAndVariant('PlayStation Portal ps5').model, null, 'no model: never valued as a console');
});

test('real devices, bundles and damage-first titles still count', () => {
  const ok = [
    ['Ps5 usada un mes', 'ps5'], ['Consola Sony PlayStation 5 (PS5) 1TB + GTA 6', 'ps5'], ['PS5 FAT original + mando DualSense', 'ps5'],
    ['PlayStation 5 Lector de discos + Mando', 'ps5'], ['Ps5 fat sin mando', 'ps5'], ['play station 5 (ps5)', 'ps5'],
    ['SELLADA PS5 Slim Digital', 'ps5'], ['GARANTÍA -> iPhone 14 Pro 128GB 100%', 'iphone'], ['256GB iPhone 13 Pro Max 100%', 'iphone'],
    ['(SOLO ENTREGA EN PERSONA) iPhone 13 mini 128GB', 'iphone'], ['DISPONIBLE!iPhone 13 Pro Max 512GB Verde', 'iphone'],
    ['Pantalla rota iPhone 12', 'iphone'], ['Para piezas iPhone 11', 'iphone'], ['Liquidación iPhone 13', 'iphone'],
    ['2020 MacBook Pro 13 | 16GB / 500 GB Intel i5', 'macbook'], ['Solo hoy!  MacBook Pro 16” i9 (2019)', 'macbook'],
    ['Sin abrir - IPad mini 6 ( Wi-Fi, 64 GB )', 'ipad'], ['iPad Air 5 64GB Apple Pencil', 'ipad'], ['iPad 9 64GB con funda', 'ipad'],
    ['+15 juegos! Nintendo Switch Gris', 'switch'], ['Nintendo Switch OLED + juegos', 'switch'], ['IMPOLUTA Nintendo Switch Azul y Rojo', 'switch'],
    ['SIN USO/ Steam deck 256gb LCD', 'steamdeck'], ['Valve Steam Deck OLED 512GB', 'steamdeck'], ['Iphone 14 Pro IDEAL', 'iphone'],
  ];
  for (const [t, type] of ok) assert.equal(notTheDevice(t, type), false, t);
  assert.equal(modelAndVariant('SELLADA PS5 Slim Digital').model, 'ps5 digital');
});

// ─── Auto-send queue ────────────────────────────────────────
test('auto-send says why a queued message is waiting', () => {
  const now = Date.parse('2026-12-11T22:10:00Z');
  const company = { quiet_start_hour: 23, quiet_end_hour: 8, messages_per_day: 30, ext_live: true, ext_seen_at: '2026-12-11T22:09:00Z' };
  assert.match(queueWait(company, { hour: 23, now }), /quiet hours: it goes out at 08:00/);
  assert.match(queueWait(company, { hour: 2, now }), /08:00/);
  assert.equal(queueWait(company, { hour: 10, now }), null, 'sends now');
  assert.match(queueWait(company, { hour: 10, offersToday: 30, now }), /limit is reached \(30\/30\)/);
  assert.equal(queueWait(company, { hour: 10, offersToday: 30, kind: 'chat', now }), null, 'replies have no daily limit');
  assert.match(queueWait({ ...company, ext_live: false }, { hour: 10, now }), /dry run/);
  assert.match(queueWait({ ...company, ext_seen_at: '2026-12-11T20:00:00Z' }, { hour: 10, now }), /isn't running/);
});

test('extension: a short inbox hiccup is not announced, a lasting one is (once)', async () => {
  const { extensionHello } = await import('../compusam/inbox.js');
  const logs = [], tg = [];
  const db = { from: () => ({ update: () => ({ eq: async () => ({ data: null, error: null }) }) }) };
  const ctx = { db, log: async (_o, _a, m) => { logs.push(m); }, telegram: { send: async (_c, m) => { tg.push(m); } } };
  const company = { owner_id: 'test-hiccup' };
  const realNow = Date.now; let t = Date.parse('2026-12-11T22:00:00Z'); Date.now = () => t;
  try {
    const hello = (inbox) => extensionHello(ctx, company, { mode: 'live', inbox });
    await hello(null);                                   // connected
    t += 60000; await hello('logged out');               // a 1-minute lapse while the pass renews
    t += 60000; await hello(null);
    assert.deepEqual(tg, [], 'no Telegram for a hiccup');
    assert.equal(logs.length, 1, 'only "connected" logged');
    for (let i = 0; i < 6; i++) { t += 60000; await hello('logged out'); }   // a real problem
    assert.equal(tg.length, 1, 'announced once after 5 minutes');
    t += 60000; await hello(null);
    assert.match(logs.at(-1), /reading your inbox again/);
  } finally { Date.now = realNow; }
});

test('a console banned from online play is never a candidate', () => {
  assert.match(redFlag('PS5 SLIM DIGITAL 825GB BANEADA 14.1') || '', /banned/);
  assert.equal(redFlag('PS5 Slim Digital 825GB como nueva'), null);
});

test('words in another script before the product name: not the device', () => {
  assert.equal(notTheDevice('金属丝 ps5', 'ps5'), true);
  assert.equal(notTheDevice('Liquidación iPhone 13', 'iphone'), false, 'accents are fine');
});

// ─── Still for sale? ────────────────────────────────────────
import { stillForSale, classify } from '../compusam/listings.js';
import { config as wallapopConfig, _resetForTests as resetWallapop } from '../wallapop.js';

const itemPage = (flags = {}) => `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
  props: { pageProps: { item: { title: 'x', flags: { reserved: false, sold: false, expired: false, ...flags } }, itemSeller: {} } },
})}</script></html>`;

async function withWallapop(route, fn) {
  const realFetch = globalThis.fetch;
  const saved = { ...wallapopConfig };
  Object.assign(wallapopConfig, { retries: 0, backoffMs: 1, timeoutMs: 500 });
  resetWallapop();
  globalThis.fetch = async (url) => route(String(url));
  try { return await fn(); } finally { globalThis.fetch = realFetch; Object.assign(wallapopConfig, saved); resetWallapop(); }
}

test('still for sale: deleted, sold, reserved and expired listings are gone; an unanswered check is not', async () => {
  await withWallapop((url) => {
    if (url.endsWith('/deleted')) return new Response('', { status: 404 });
    if (url.endsWith('/sold')) return new Response(itemPage({ sold: true }), { status: 200 });
    if (url.endsWith('/reserved')) return new Response(itemPage({ reserved: true }), { status: 200 });
    if (url.endsWith('/expired')) return new Response(itemPage({ expired: true }), { status: 200 });
    if (url.endsWith('/down')) return new Response('', { status: 503 });
    return new Response(itemPage(), { status: 200 });
  }, async () => {
    const at = (p) => stillForSale(`https://es.wallapop.com/item/${p}`);
    assert.deepEqual(await at('deleted'), { up: false, why: 'deleted' });
    assert.equal((await at('sold')).why, 'sold');
    assert.equal((await at('reserved')).why, 'reserved');
    assert.equal((await at('expired')).why, 'expired');
    assert.equal((await at('down')).up, null, 'Wallapop not answering is not "gone"');
    assert.equal((await at('live')).up, true);
  });
});

// A stand-in for Supabase: records every query, answers from `answer(query)`.
function fakeDb(answer, queries) {
  return {
    from(table) {
      const q = { table, op: 'select', sel: null, body: null, filters: [], returning: false, single: false };
      queries.push(q);
      const b = new Proxy({}, {
        get(_, prop) {
          if (prop === 'then') return (ok, ko) => Promise.resolve().then(() => ({ data: answer(q) ?? null, error: null })).then(ok, ko);
          return (...args) => {
            if (prop === 'select' && q.op === 'select') q.sel = args[0];
            else if (prop === 'select') q.returning = true;
            else if (['insert', 'update', 'upsert', 'delete'].includes(prop)) { q.op = prop; q.body = args[0]; }
            else if (prop === 'single' || prop === 'maybeSingle') q.single = true;
            else q.filters.push([prop, ...args]);
            return b;
          };
        },
      });
      return b;
    },
  };
}

test('closer: sold listings leave the desk, and a fresh deal replaces a stale card on a full desk', async () => {
  const { closer } = await import('../compusam/agents/closer.js');
  const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
  const title = 'PlayStation 5 Slim 1TB';
  const { model } = classify(title);
  const listing = (id, minutesOld) => ({ id, url: `https://es.wallapop.com/item/${id}`, title, description: '', model, condition: 'working',
    product_type: 'ps5', price: 300, city: 'Madrid', lat: 40.42, lng: -3.70, shippable: true, allows_shipping: true, seller_id: `seller-${id}`, listed_at: ago(minutesOld), status: 'shortlisted' });
  const appraisal = (l, score) => ({ listing_id: l.id, agent: 'appraiser', score, expected_net: 60, offer_price: 270, walk_away_price: 290, resale_price: 380, costs: 20, comparables: 30, market_price: 400, confidence: 'high', notes: ['⚠ 30% under the usual price'], listing: l });
  const onDesk = [
    { id: 'card-dead', deal_id: 'deal-dead', kind: 'buy', status: 'pending', autopilot: null, deal: { kind: 'flip', listing: listing('dead', 300) } },
    { id: 'card-live', deal_id: 'deal-live', kind: 'buy', status: 'pending', autopilot: null, deal: { kind: 'flip', listing: listing('live', 300) } },
  ];
  const candidates = [
    appraisal(listing('old-deal', 600), 600),       // 10 h old: no room for it on a full desk
    appraisal(listing('fresh-sold', 10), 500),      // fresh but already sold: skipped
    appraisal(listing('fresh-live', 12), 400),      // fresh and live: replaces the stale card
  ];
  const stale = [{ id: 'card-stale', deal_id: 'deal-stale', title: 'Old card', created_at: ago(240), expected_net: 60, listed_at: ago(600), deal: { listing_id: 'stale-listing' } }];
  const queries = [];
  const answer = (q) => {
    if (q.table === 'compusam_decisions' && q.op === 'select') {
      if (q.sel?.startsWith('id, deal_id, kind, status, autopilot')) return onDesk;
      if (q.sel?.includes('deal:compusam_deals(listing_id)')) return stale;
      return [];
    }
    if (q.table === 'compusam_decisions' && q.op === 'update' && q.returning) return [{ id: 'x' }];
    if (q.table === 'compusam_appraisals' && q.op === 'select' && q.sel?.startsWith('*')) return candidates;
    if (q.table === 'compusam_deals' && q.op === 'insert') return { id: 'deal-new' };
    return [];
  };
  const logs = [], rejected = [], decided = [], deals = [];
  const ctx = {
    db: fakeDb(answer, queries),
    log: async (_o, _a, m) => { logs.push(m); },
    rejectListing: async (_o, id, why) => { rejected.push([id, why]); },
    updateDeal: async (_o, id, patch) => { deals.push([id, patch]); },
    decide: async (_o, d) => { decided.push(d); return { id: 'card-new' }; },
    todayStartIso: () => ago(600),
    // desk: 8 waiting (full), nothing queued, 3 made today
    count: async (_t, fn) => {
      const f = []; const b = new Proxy({}, { get: (_, p) => (...a) => { f.push([p, ...a]); return b; } }); fn(b);
      if (f.some(([p, k, v]) => p === 'gte' && k === 'created_at')) return 3;
      if (f.some(([p, k, v]) => p === 'eq' && k === 'status' && v === 'pending')) return 8;
      return 0;
    },
  };
  const company = { owner_id: 'o1', messages_per_day: 30, max_stock_value: 2500, max_buy_price: 400, home_lat: 40.4168, home_lng: -3.7038, max_pickup_km: 30, autopilot_offers: true, ext_live: false };
  const fetched = [];
  await withWallapop((url) => {
    fetched.push(url.split('/').pop());
    return /dead|sold/.test(url) ? new Response('', { status: 404 }) : new Response(itemPage(), { status: 200 });
  }, () => closer.run(ctx, company));

  // the sold card on the desk is withdrawn; the live one stays
  const withdrawn = queries.filter(q => q.table === 'compusam_decisions' && q.op === 'update' && q.body.status === 'expired');
  assert.ok(withdrawn.some(q => q.filters.some(([p, k, v]) => p === 'eq' && k === 'id' && v === 'card-dead')), 'sold card withdrawn');
  assert.ok(!withdrawn.some(q => q.filters.some(([p, k, v]) => p === 'eq' && k === 'id' && v === 'card-live')), 'live card stays');
  assert.ok(logs.some(m => /was deleted on Wallapop — took it off your desk/.test(m)), logs.join('\n'));
  assert.deepEqual(deals.find(([id]) => id === 'deal-dead')?.[1], { status: 'lost', lost_reason: 'listing deleted on Wallapop' });
  // the 10-hour-old deal was never even looked up: no room for it
  assert.ok(!fetched.includes('old-deal'));
  // the fresh-but-sold deal is rejected, the fresh live one replaces the stale card
  assert.ok(rejected.some(([id, why]) => id === 'fresh-sold' && /no longer for sale/.test(why)));
  assert.ok(withdrawn.some(q => q.filters.some(([p, k, v]) => p === 'eq' && k === 'id' && v === 'card-stale')), 'stale card replaced');
  assert.ok(logs.some(m => /to make way for/.test(m)));
  assert.equal(decided.length, 1);
  assert.equal(decided[0].payload.listing.url, 'https://es.wallapop.com/item/fresh-live');
});

test('money limit: only deals a seller agreed to count; a "yes" past the limit goes to you', async () => {
  const { overLimit } = await import('../compusam/inbox.js');
  const { agreedSpend } = await import('../compusam/context.js');
  const queries = [];
  const ctx = { db: fakeDb((q) => q.table === 'compusam_deals' ? [{ agreed_price: 300 }, { agreed_price: null, offer_price: 2000 }] : [], queries) };
  assert.equal(await agreedSpend(ctx, 'o1'), 2300);
  const statusFilter = queries[0].filters.find(([p, k]) => p === 'in' && k === 'status');
  assert.deepEqual(statusFilter[2], ['accepted', 'ready', 'repairing', 'listed'], 'sent offers are not counted');
  const company = { owner_id: 'o1', max_stock_value: 2500 };
  const buying = { is_mine: false };
  assert.equal(await overLimit(ctx, company, buying, { id: 'd' }, { outcome: 'agreed', agreed_price: 300 }), true, '€2,600 > €2,500: to you');
  assert.equal(await overLimit(ctx, company, buying, { id: 'd' }, { outcome: 'agreed', agreed_price: 150 }), false, '€2,450 fits');
  assert.equal(await overLimit(ctx, company, buying, { id: 'd' }, { outcome: 'none' }), false, 'not a yes');
  assert.equal(await overLimit(ctx, company, { is_mine: true }, { id: 'd' }, { outcome: 'agreed', agreed_price: 900 }), false, 'selling never counts');
});

// ─── Sprint: limits, snipes, desk swaps, scam rings, Scout, send retries ───────

test('closer: the daily limit counts offers sent, not cards drafted', async () => {
  const { closer } = await import('../compusam/agents/closer.js');
  const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
  const title = 'iPhone 14 Pro 256GB';
  const { model } = classify(title);
  const l = { id: 'p1', url: 'https://es.wallapop.com/item/p1', title, description: '', model, condition: 'working', product_type: 'iphone',
    price: 330, city: 'Madrid', lat: 40.42, lng: -3.70, shippable: true, allows_shipping: true, seller_id: 's1', listed_at: ago(200), status: 'shortlisted' };
  const candidates = [{ listing_id: 'p1', agent: 'appraiser', score: 120, expected_net: 90, offer_price: 300, walk_away_price: 320, resale_price: 410, costs: 20, comparables: 30, market_price: 420, confidence: 'high', notes: [], listing: l }];
  const run = async (counts) => {
    const queries = [], decided = [];
    const answer = (q) => {
      if (q.table === 'compusam_appraisals' && q.op === 'select' && q.sel?.startsWith('*')) return candidates;
      if (q.table === 'compusam_deals' && q.op === 'insert') return { id: 'deal-new' };
      return [];
    };
    const ctx = {
      db: fakeDb(answer, queries), log: async () => {}, rejectListing: async () => {}, updateDeal: async () => {},
      decide: async (_o, d) => { decided.push(d); return { id: 'card-new' }; }, todayStartIso: () => ago(600),
      count: async (_t, fn) => {
        const f = []; const b = new Proxy({}, { get: (_, p) => (...a) => { f.push([p, ...a]); return b; } }); fn(b);
        const has = (p, k, v) => f.some(x => x[0] === p && x[1] === k && (v === undefined || x[2] === v));
        if (has('gte', 'created_at')) return counts.drafted;
        if (has('gte', 'sent_at')) return counts.sent;
        if (has('gte', 'decided_at')) return counts.byYou;
        if (has('eq', 'status', 'pending')) return counts.pending;
        return 0;
      },
    };
    const company = { owner_id: 'o1', messages_per_day: 30, max_stock_value: 2500, max_buy_price: 400, min_net_flip: 50, home_lat: 40.4168, home_lng: -3.7038, max_pickup_km: 30, autopilot_offers: false };
    const out = await withWallapop(() => new Response(itemPage(), { status: 200 }), () => closer.run(ctx, company));
    return { out, decided };
  };
  // Tonight: 30 cards drafted, only 7 actually sent → it keeps going
  const tonight = await run({ drafted: 30, sent: 6, byYou: 1, pending: 3 });
  assert.equal(tonight.decided.length, 1, 'a new offer is drafted');
  assert.equal(tonight.out.stats.offers_sent_today, 7);
  assert.equal(tonight.out.stats.holding, null);
  // 30 really sent → holding, and it says why
  const full = await run({ drafted: 30, sent: 25, byYou: 5, pending: 3 });
  assert.equal(full.decided.length, 0);
  assert.match(full.out.stats.holding, /today's limit of 30 is used up \(30 sent\)/);
  assert.match(full.out.line, /Holding new offers/);
});

test('snipe: a fresh deal still well worth it at the asking price gets offered the asking price', async () => {
  const { snipePrice, snipeMessage, SNIPE_FRESH_MIN } = await import('../compusam/negotiation.js');
  const ps5 = { asking: 370, resale: 675, costs: 17, minNet: 50, maxBuy: 400 };
  assert.deepEqual(snipePrice({ ...ps5, minutesOld: 4 }), { offer: 370, expectedNet: 288 });
  assert.equal(snipePrice({ ...ps5, minutesOld: SNIPE_FRESH_MIN + 1 }), null, 'not fresh: haggle as usual');
  assert.equal(snipePrice({ ...ps5, minutesOld: 4, asking: 420 }), null, 'above the most you pay for one item');
  assert.equal(snipePrice({ asking: 320, resale: 450, costs: 42, minNet: 50, maxBuy: 400, minutesOld: 4 }), null, '+€88 at asking: not enough to skip haggling');
  const ship = snipeMessage({ id: 'a', title: 'PlayStation 5 Slim 1TB nueva', offer: 370, logistics: 'ship' });
  const pickup = snipeMessage({ id: 'b', title: 'iPhone 16', offer: 300, logistics: 'pickup', city: 'Madrid' });
  for (const m of [ship, pickup]) { assert.match(m, /pides/); assert.ok(m.length <= 300); }
  assert.match(ship, /370 €/); assert.match(ship, /envío/);
  assert.match(pickup, /300 €/);
});

test('desk swap: a 3-hour-old card goes first, else the weakest card if the new deal is 1.5× better', async () => {
  const { pickBump } = await import('../compusam/agents/closer.js');
  const now = new Date();
  const ago = (min) => new Date(now - min * 60000).toISOString();
  const card = (id, waitedMin, net, postedMin) => ({ id, created_at: ago(waitedMin), expected_net: net, listed_at: ago(postedMin) });
  const desk = [card('a', 120, 53, 300), card('b', 90, 140, 200), card('c', 10, 20, 15)];
  // value of a = 53 × 1 (posted 5 h ago) = 53; c is too new to be swapped
  assert.equal(pickBump(desk, 70, now), null, '70 < 1.5 × 53');
  assert.deepEqual(pickBump(desk, 288 * 1.5, now), { card: desk[0], why: 'weaker' });
  const withStale = [...desk, card('old', 200, 300, 400)];
  assert.equal(pickBump(withStale, 10, now).card.id, 'old', 'a card waiting 3+ h always makes way');
  assert.equal(pickBump(withStale, 10, now).why, 'stale');
});

test('scam ring: the same ad from 3+ sellers within hours is flagged', async () => {
  const { sameAdSellers, ringWarning, RING_SELLERS } = await import('../compusam/listings.js');
  const queries = [];
  const others = [{ seller_id: 's2' }, { seller_id: 's3' }, { seller_id: 's2' }];
  const ctx = { db: fakeDb(() => others, queries) };
  const l = { title: 'iPhone 14 Pro Dorado', price: 250, seller_id: 's1', listed_at: '2026-12-14T18:25:00Z' };
  assert.equal(await sameAdSellers(ctx, 'o1', l), 3);
  assert.ok(3 >= RING_SELLERS);
  const f = queries[0].filters;
  assert.ok(f.some(([p, k, v]) => p === 'eq' && k === 'title' && v === l.title));
  assert.ok(f.some(([p, k, v]) => p === 'eq' && k === 'price' && v === 250));
  assert.ok(f.some(([p, k, v]) => p === 'gte' && k === 'listed_at' && v === '2026-12-14T15:25:00.000Z'), 'within 3 hours of it');
  assert.equal(await sameAdSellers({ db: fakeDb(() => [], []) }, 'o1', l), 1, 'just this seller');
  assert.match(ringWarning(4), /^⚠ HIGH RISK: the same ad .* 4 different sellers/);
});

test('scout: searches that find deals come round more often', async () => {
  const { searchWeights, pickSearches } = await import('../compusam/agents/scout.js');
  const w = searchWeights(new Map([['ps5', 30], ['iphone 14', 15]]));
  assert.equal(w.get('ps5'), 3);
  assert.equal(w.get('iphone 14'), 2);
  assert.equal(w.get('ipad 9') ?? 1, 1);
  const now = Date.parse('2026-12-14T22:00:00Z');
  const at = (min) => new Date(now - min * 60000).toISOString();
  const searches = [{ id: 'ipad 9', last_run_at: at(4) }, { id: 'ps5', last_run_at: at(2) }, { id: 'iphone 14', last_run_at: at(2.5) }, { id: 'new', last_run_at: null }];
  // never run first; then ps5 (2 min × 3 = 6) beats iphone 14 (2.5 × 2 = 5) and ipad 9 (4 × 1 = 4)
  assert.deepEqual(pickSearches(searches, w, now, 3).map(s => s.id), ['new', 'ps5', 'iphone 14']);
  assert.deepEqual(searchWeights(new Map()).size, 0);
});

test('auto-send: a hiccup is retried once; a gone listing is dropped; an unconfirmed send never repeats', async () => {
  const { reportSend } = await import('../compusam/actions.js');
  const decision = (extra = {}) => ({ id: 'd1', owner_id: 'o1', kind: 'buy', deal_id: 'deal1', title: 'iPhone 15', send_status: 'queued', status: 'approved',
    payload: { message: 'Hola', listing: { url: 'https://es.wallapop.com/item/live', title: 'iPhone 15' }, ...extra } });
  const go = async (d, result, route = () => new Response(itemPage(), { status: 200 })) => {
    const queries = [], logs = [], deals = [];
    const ctx = {
      db: fakeDb((q) => (q.table === 'compusam_decisions' && q.op === 'select' ? d : null), queries),
      log: async (_o, _a, m) => { logs.push(m); }, updateDeal: async (_o, id, p) => { deals.push([id, p]); }, telegram: null,
    };
    const out = await withWallapop(route, () => reportSend(ctx, { owner_id: 'o1' }, 'd1', result));
    const update = queries.find(q => q.table === 'compusam_decisions' && q.op === 'update');
    return { out, update, logs, deals };
  };
  // 1st hiccup: stays queued, tried again
  const first = await go(decision(), { ok: false, error: 'Frame with ID 0 was removed.' });
  assert.equal(first.out.retry, true);
  assert.equal(first.update.body.payload.send_tries, 1);
  assert.equal(first.update.body.status, undefined, 'not back on the desk');
  // 2nd hiccup: back on your desk as before
  const second = await go(decision({ send_tries: 1 }), { ok: false, error: 'Frame with ID 0 was removed.' });
  assert.equal(second.update.body.status, 'pending');
  assert.equal(second.update.body.send_status, 'failed');
  // chat box missing and the listing is gone: dropped, not brought back
  const gone = await go(decision(), { ok: false, error: 'chat box not found (listing gone, or Wallapop changed its page)' }, () => new Response('', { status: 404 }));
  assert.equal(gone.out.dropped, true);
  assert.equal(gone.update.body.status, 'expired');
  assert.deepEqual(gone.deals[0], ['deal1', { status: 'lost', lost_reason: 'listing deleted on Wallapop' }]);
  // maybe sent: never retried by itself
  const unsure = await go(decision(), { ok: false, error: 'could not confirm the message was sent — check the chat' });
  assert.equal(unsure.update.body.status, 'pending');
  // blocked (CAPTCHA): never retried
  const blocked = await go(decision(), { ok: false, blocked: true, error: 'Wallapop is asking for a CAPTCHA / human check' });
  assert.equal(blocked.update.body.status, 'pending');
});

test('closer: a fresh big-margin deal is offered at asking; a scam-ring copy is flagged and never auto-sent', async () => {
  const { closer } = await import('../compusam/agents/closer.js');
  const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
  const mk = (id, title, price, seller) => ({ id, url: `https://es.wallapop.com/item/${id}`, title, description: '', model: classify(title).model, condition: 'working',
    product_type: classify(title).product_type, price, city: 'Madrid', lat: 40.42, lng: -3.70, shippable: true, allows_shipping: true, seller_id: seller, listed_at: ago(5), status: 'shortlisted' });
  const ps5 = mk('ps5', 'PlayStation 5 Slim 1TB nueva', 370, 'sA');
  const ring = mk('gold', 'iPhone 14 Pro Dorado', 250, 'sB');
  const appraisal = (l, resale, score) => ({ listing_id: l.id, agent: 'appraiser', score, expected_net: Math.round(resale - 17 - l.price * 0.9), offer_price: Math.round(l.price * 0.9), walk_away_price: 400, resale_price: resale, costs: 17, comparables: 100, market_price: resale + 20, confidence: 'high', notes: [], listing: l });
  const candidates = [appraisal(ps5, 675, 560), appraisal(ring, 370, 160)];
  const queries = [], decided = [], queued = [];
  const answer = (q) => {
    if (q.table === 'compusam_appraisals' && q.op === 'select' && q.sel?.startsWith('*')) return candidates;
    if (q.table === 'compusam_listings' && q.sel === 'seller_id') return q.filters.some(([p, k, v]) => k === 'title' && v === ring.title) ? [{ seller_id: 's2' }, { seller_id: 's3' }] : [];
    if (q.table === 'compusam_deals' && q.op === 'insert') return { id: `deal-${decided.length}` };
    if (q.table === 'compusam_decisions' && q.op === 'update' && q.body.send_status === 'queued') queued.push(q);
    return [];
  };
  const ctx = {
    db: fakeDb(answer, queries), log: async () => {}, rejectListing: async () => {}, updateDeal: async () => {},
    decide: async (_o, d) => { decided.push(d); return { id: `card-${decided.length}` }; }, todayStartIso: () => ago(600), count: async () => 0,
  };
  const company = { owner_id: 'o1', messages_per_day: 30, max_stock_value: 2500, max_buy_price: 400, min_net_flip: 50, home_lat: 40.4168, home_lng: -3.7038, max_pickup_km: 30,
    autopilot_offers: true, ext_live: true, ext_seen_at: new Date().toISOString() };
  await withWallapop(() => new Response(itemPage(), { status: 200 }), () => closer.run(ctx, company));
  const snipe = decided.find(d => d.title === ps5.title);
  assert.equal(snipe.payload.snipe, true);
  assert.equal(snipe.payload.numbers.offer, 370, 'full asking price');
  assert.equal(snipe.expectedNet, 288);
  assert.match(snipe.payload.message, /370 € que pides/);
  assert.match(snipe.summary, /^🎯 Still \+€288 at the asking price/);
  const gold = decided.find(d => d.title === ring.title);
  assert.match(gold.payload.warnings[0], /same ad .* 3 different sellers/);
  assert.equal(queued.length, 1, 'only the clean snipe goes to the send queue');
  assert.equal(queued[0].body.payload.listing.title, ps5.title);
});
