// Closer's playbook: what to offer, the most we'd ever pay, how to answer a
// counter-offer, and the Spanish messages to send. Pure functions.
import { round5, floor5, OPENING_DISCOUNT } from './valuation.js';

// The numbers behind one possible buy.
//   asking     seller's price
//   resale     what we'd resell a working unit for
//   costs      everything except the purchase: resale costs + pickup/shipping (+ part for repairs)
//   minNet     the profit floor for this kind of deal
//   maxBuy     never pay more than this for one item
// → { ok, offer, walkAway, expectedNet, reason }
//   cue        what the description says: 'firm' | 'flexible' | 'urgent' | null
export function priceDeal({ asking, resale, costs, minNet, maxBuy, cue = null }) {
  const walkAway = floor5(Math.min(resale - costs - minNet, maxBuy));
  if (walkAway <= 0) return { ok: false, reason: 'no margin at any price' };
  // Open under asking — ~10% is normal on Wallapop, more if the seller says
  // "negociable"/"urge", almost nothing if "precio fijo" — never above our ceiling.
  const discount = OPENING_DISCOUNT[cue] ?? OPENING_DISCOUNT.default;
  let offer = round5(asking * (1 - discount));
  if (asking <= walkAway) {
    offer = Math.min(offer, walkAway);
  } else {
    const gap = (asking - walkAway) / asking;
    // How far a seller realistically comes down: barely if "precio fijo".
    const reach = cue === 'firm' ? 0.03 : cue ? 0.2 : 0.15;
    if (gap > reach) return { ok: false, reason: `asking €${asking} is ${Math.round(gap * 100)}% above the most we'd pay (€${walkAway})${cue === 'firm' ? ' and the price is fixed' : ''}` };
    offer = Math.min(offer, walkAway);
  }
  // Don't open so low it reads as an insult
  offer = Math.max(offer, round5(asking * 0.75));
  if (offer > walkAway) offer = walkAway;
  const expectedNet = Math.round(resale - costs - offer);
  if (expectedNet < minNet) return { ok: false, reason: `only €${expectedNet} net at the best offer` };
  return { ok: true, offer, walkAway, expectedNet };
}

// Snipe: a deal posted minutes ago that still pays well at the full asking price.
// Haggling €30 off risks losing it to the next buyer, so offer what they ask.
//   → { offer, expectedNet } or null
export const SNIPE_FRESH_MIN = 45;
export const snipeFloor = (minNet) => Math.max(2 * minNet, 120);
export function snipePrice({ asking, resale, costs, minNet, maxBuy, minutesOld }) {
  if (!(minutesOld < SNIPE_FRESH_MIN) || !(asking > 0) || asking > maxBuy) return null;
  const expectedNet = Math.round(resale - costs - asking);
  return expectedNet >= snipeFloor(minNet) ? { offer: asking, expectedNet } : null;
}

// You set your own offer (any amount, lower or higher than suggested): the card's
// numbers follow. → numbers with offer, net and aboveMax set.
export function withOwnOffer(numbers, price) {
  const n = { ...numbers };
  n.offer = price;
  n.net = Math.round((Number(n.resale) || 0) - (Number(n.costs) || 0) - price);
  n.aboveMax = n.walk_away != null && price > Number(n.walk_away);
  return n;
}

// The seller came back with a price. → { action: 'accept'|'counter'|'walk', price, expectedNet }
export function evaluateCounter({ counter, offer, walkAway, resale, costs }) {
  const net = (p) => Math.round(resale - costs - p);
  if (counter <= walkAway) return { action: 'accept', price: counter, expectedNet: net(counter) };
  if (counter <= walkAway * 1.08) {
    // Close: meet at our ceiling, once
    return { action: 'counter', price: walkAway, expectedNet: net(walkAway) };
  }
  return { action: 'walk', price: null, expectedNet: net(counter), offer };
}

// ─── Messages (Spanish, short, friendly — like a normal buyer) ──────────────

// Short name for a listing in a message: "iPhone 13" rather than the whole title
export function shortName(title) {
  const t = (title || '').replace(/[|·•\-–—,.!¡?¿()[\]]+/g, ' ').replace(/\s+/g, ' ').trim();
  const words = t.split(' ').slice(0, 4).join(' ');
  return words || 'artículo';
}

// Deterministic pick so the same listing always gets the same wording, while
// different listings don't all read like the same template.
const pick = (seed, options) => {
  let h = 0;
  for (const ch of String(seed)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return options[h % options.length];
};

export function firstOfferMessage({ id, title, offer, logistics, city, kind }) {
  const name = shortName(title);
  if (kind === 'repair') {
    return pick(id, [
      `Hola! Busco un ${name} para reparar. ¿Te parecen bien ${offer} € tal como está?${logistics === 'pickup' ? ` Puedo pasar a recogerlo${city ? ` por ${city}` : ''}.` : ' Lo compraría con envío por Wallapop.'}`,
      `Buenas! Me interesa tu ${name} aunque tenga la avería. ¿Lo dejarías en ${offer} €?${logistics === 'pickup' ? ' Pago en efectivo o Bizum al recogerlo.' : ' Con envío por Wallapop si te va bien.'}`,
    ]);
  }
  if (logistics === 'pickup') {
    return pick(id, [
      `Hola! Me interesa tu ${name}. ¿Lo dejarías en ${offer} €? Puedo pasar a recogerlo${city ? ` por ${city}` : ''} y pago en efectivo o Bizum.`,
      `Buenas! ¿Sigue disponible el ${name}? Si te parecen bien ${offer} € me acerco a por él esta semana.`,
      `Hola! Te ofrezco ${offer} € por el ${name}, lo recojo en mano cuando te venga bien.`,
    ]);
  }
  return pick(id, [
    `Hola! Me interesa tu ${name}. ¿Aceptarías ${offer} € con envío por Wallapop? Si te va bien lo compro ahora.`,
    `Buenas! ¿Lo dejarías en ${offer} € con envío? Lo pago en cuanto me digas.`,
  ]);
}

// Full asking price, said plainly: the point is to be the first clear yes.
export function snipeMessage({ id, title, offer, logistics, city }) {
  const name = shortName(title);
  if (logistics === 'pickup') {
    return pick(id, [
      `Hola! Me quedo tu ${name} por los ${offer} € que pides. Puedo pasar a recogerlo hoy${city ? ` por ${city}` : ''} y pago en efectivo o Bizum.`,
      `Buenas! Te compro el ${name} al precio que pides, ${offer} €. ¿Cuándo te viene bien que pase a por él?`,
    ]);
  }
  return pick(id, [
    `Hola! Me quedo tu ${name} por los ${offer} € que pides, con envío por Wallapop. Si te va bien lo compro ahora mismo.`,
    `Buenas! Te compro el ${name} al precio que pides, ${offer} € con envío por Wallapop. ¿Te va bien?`,
  ]);
}

export function counterReplyMessage({ id, action, price }) {
  if (action === 'accept') {
    return pick(id, [`¡Perfecto! Trato hecho por ${price} €. ¿Cuándo te viene bien?`, `Genial, ${price} € me vale. ¿Cómo lo hacemos?`]);
  }
  if (action === 'counter') {
    return pick(id, [`Entiendo. ¿Lo dejamos en ${price} € y lo cerramos hoy?`, `Te puedo llegar a ${price} €, es lo máximo que puedo. ¿Te vale?`]);
  }
  return pick(id, [`Gracias igualmente, se me escapa del presupuesto. ¡Suerte con la venta!`, `Vale, gracias por responder. Se me va de precio, ¡suerte!`]);
}

export function pickupMessage({ id, time, meetingPoint }) {
  return pick(id, [
    `Hola! ¿Te viene bien que pase el ${time}${meetingPoint ? ` por ${meetingPoint}` : ''}? Pago en efectivo o Bizum.`,
    `Buenas! Para recogerlo, ¿te va bien el ${time}${meetingPoint ? ` en ${meetingPoint}` : ''}?`,
  ]);
}

// Resale listing draft
export function listingDraft({ title, description, model, kind, repair }) {
  const name = model ? model.replace(/\b\w/g, c => c.toUpperCase()).replace(/Gb\b/g, 'GB').replace(/Tb\b/g, 'TB') : shortName(title);
  const lines = [
    `${name} en buen estado, revisado y funcionando al 100%.`,
    kind === 'repair' && repair?.defect ? `${repair.defect === 'screen' ? 'Pantalla' : repair.defect === 'battery' ? 'Batería' : 'Reparación'} nueva recién cambiada.` : null,
    'Se entrega limpio y probado. Envío por Wallapop o entrega en mano en Madrid.',
    'Cualquier duda, pregúntame.',
  ].filter(Boolean);
  return { title: name, description: lines.join('\n'), sourceTitle: title, sourceDescription: (description || '').slice(0, 300) };
}
