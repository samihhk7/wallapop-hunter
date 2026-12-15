// Standing orders you give the team in the team chat, as the code reads them.
// They live on the company row (compusam_company.orders):
//   avoid           [{ text, at }]  Appraiser and Closer skip listings that mention it
//   inbox           [{ text, at }]  the Inbox keeps these in mind when writing to people
//   focus           [{ text, at }]  Scout scans searches that match twice as often
//   added_searches  [{ id, keyword, at }]  searches added from the chat (Scout reports what they find)
// Pure functions: no database.

const ACCENTS = new RegExp('[\\u0300-\\u036f]', 'g');
export const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(ACCENTS, '').replace(/\s+/g, ' ').trim();
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The "avoid" order a listing runs into, or null. A phrase with a number in it
// ("iphone 11") is a model, matched in the title only — descriptions often name
// other models ("compatible con iPhone 11"). Plain words ("icloud", "reacondicionado")
// are matched in the description too.
export function avoidHit(orders, listing) {
  const title = ` ${fold(listing?.title)} `;
  const all = ` ${fold(`${listing?.title || ''} ${listing?.description || ''}`)} `;
  for (const a of orders?.avoid || []) {
    const w = fold(a.text);
    if (w.length < 2) continue;
    const re = new RegExp(`(^|[^a-z0-9])${escapeRe(w)}($|[^a-z0-9])`);
    if (re.test(/\d/.test(w) ? title : all)) return a.text;
  }
  return null;
}
export const avoidReason = (phrase) => `you asked the team to avoid “${phrase}”`;

// Does a focus order match this search? ("switch" matches "nintendo switch oled")
export function focused(orders, keyword) {
  const k = fold(keyword);
  return (orders?.focus || []).some(f => { const w = fold(f.text); return w.length >= 2 && (k.includes(w) || w.includes(k)); });
}

// What the Inbox is told, as extra facts for every reply it writes
export function inboxOrders(orders) {
  const notes = (orders?.inbox || []).map(n => String(n.text || '').trim()).filter(Boolean);
  return notes.length ? `The owner's standing instructions (follow them unless they break a hard rule):\n${notes.map(n => `- ${n}`).join('\n')}` : '';
}

// The search a chat-added listing came from, if you added it from the chat
export const chatSearch = (orders, searchId) => (searchId ? (orders?.added_searches || []).find(s => s.id === searchId) : null) || null;
