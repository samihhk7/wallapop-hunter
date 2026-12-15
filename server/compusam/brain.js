// The inbox's brain: reads a Wallapop chat and drafts the next reply in Spanish,
// within the price limits the code hands it. The model only writes words; every
// number it writes is checked against those limits afterwards (inbox.js), and
// anything it shouldn't decide alone goes to you instead.
//
// Needs ANTHROPIC_API_KEY on the server. COMPUSAM_AI_MODEL picks the model
// (default: the small, cheap one — about €1–2 a month for a busy inbox), and
// COMPUSAM_AI_BUDGET_USD caps the monthly spend (default $5, under €5); past it,
// new messages come to you instead.
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';

const MODEL = process.env.COMPUSAM_AI_MODEL || 'claude-haiku-5-5';
export const AI_BUDGET_USD = Number(process.env.COMPUSAM_AI_BUDGET_USD) || 5;

// $ per million tokens (input, output) — Claude API list prices
const PRICES = { 'claude-haiku-5-5': [0.10, 0.50], 'claude-sonnet-5-5': [2, 10], 'claude-opus-5-5': [4, 20] };
export function costUsd(usage, model = MODEL) {
  const [inp, out] = PRICES[model] || [4, 20];
  const u = usage || {};
  const input = (u.input_tokens || 0) + 1.25 * (u.cache_creation_input_tokens || 0) + 0.1 * (u.cache_read_input_tokens || 0);
  return (input * inp + (u.output_tokens || 0) * out) / 1e6;
}
// Haiku has no server-side refusal fallback; the others do.
const FALLBACKS = !/haiku/i.test(MODEL);

let client = null;
export const brainReady = () => !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
const getClient = () => (client ||= new Anthropic());

// Is the key usable? A free call (model info), at most once an hour.
// → { ok: true } | { ok: false, error }
let lastCheck = null;
export async function checkBrain() {
  if (!brainReady()) return { ok: false, error: 'no ANTHROPIC_API_KEY on the server' };
  if (lastCheck && Date.now() - lastCheck.at < 3600000) return lastCheck.result;
  let result;
  try {
    await getClient().models.retrieve(MODEL);
    result = { ok: true };
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) result = { ok: false, error: 'the AI key was rejected: check ANTHROPIC_API_KEY in Railway' };
    else if (e instanceof Anthropic.PermissionDeniedError) result = { ok: false, error: 'the AI key has no access to this model' };
    else if (e instanceof Anthropic.NotFoundError) result = { ok: false, error: `model ${MODEL} not found` };
    else return { ok: true, unchecked: true }; // network hiccup: don't raise an alarm, retry next run
  }
  lastCheck = { at: Date.now(), result };
  return result;
}

export const ReplySchema = z.object({
  intent: z.enum([
    'accepts_our_price', 'counter_offer', 'declines', 'item_gone', 'buyer_offer', 'question',
    'logistics', 'thanks_or_smalltalk', 'suspicious', 'other',
  ]),
  their_price: z.number().nullable(),   // a price THEY named in their latest message(s)
  action: z.enum(['reply', 'no_reply', 'needs_you']),
  reply: z.string(),                    // Spanish; '' when no reply
  our_price: z.number().nullable(),     // the price OUR reply proposes or accepts, if any
  outcome: z.enum(['none', 'agreed', 'lost']),
  agreed_price: z.number().nullable(),
  note: z.string(),                     // one short English line for the owner
});

const SYSTEM = `You manage Wallapop chats (Spain's second-hand marketplace) for the owner of a small reselling business in Spain. You write the owner's next chat message, in their name, as if typed by them.

How to write:
- Spanish from Spain, informal "tú", short: one or two sentences, never more than 250 characters.
- Friendly and natural, like a normal person on Wallapop. No signature, no lists, no formal phrases, at most one emoji.
- Answer what they asked. Do not repeat information already given in the chat.

Hard rules (break one and the owner loses money or trust):
1. Prices: follow the PRICE RULES in the facts exactly. Never write any amount outside them. If you are unsure, choose action "needs_you".
2. Never invent facts about the item (condition, battery, accessories, invoice, warranty, reason for selling, defects). Use only the listing description and the facts given. If they ask something those don't answer, choose "needs_you" and draft the reply you would send if the owner confirms.
3. Never share or ask for phone numbers, e-mail, addresses, bank details or links, and never suggest moving the conversation or payment off Wallapop.
4. Do not fix a specific day, time or meeting place yourself. You may ask what day suits them; once they propose a time or place, choose "needs_you" (draft a reply that accepts it).
5. Questions about a sale already in progress (shipping status, returns, disputes, delivery codes) → "needs_you".
6. If they ask whether they are talking to a bot or a person, or anything feels like a scam (paying outside Wallapop, links, WhatsApp, a courier "agent"), choose "needs_you" and leave reply empty.
7. If their latest message needs no answer ("ok", "gracias", a thumbs up after the deal is settled), choose "no_reply".

Outcomes:
- "agreed": both sides clearly agree on a price in this exchange (they accept our price, or your reply accepts theirs). Set agreed_price.
- "lost": the item is sold or no longer available, or they clearly refuse our maximum (buying) / we refuse their final price (selling).
- otherwise "none".

Fill every field. "note" is one short line in English telling the owner what happened.`;

function transcript(history) {
  return history.map(m => {
    const when = new Date(m.sent_at).toLocaleString('es-ES', { timeZone: 'Europe/Madrid', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    if (m.type && m.type !== 'text') return `[${when}] (Wallapop notice) ${m.text}`;
    return `[${when}] ${m.from_self ? 'OWNER' : 'THEM'}: ${m.text}`;
  }).join('\n');
}

// facts: { side, item, priceRules, extra } (strings, built in inbox.js)
// → { out: ReplySchema object (or a needs_you stand-in when the model declined), cost: $ spent }
export async function draftReply({ facts, history }) {
  const userText = [
    `SIDE: the owner is the ${facts.side === 'selling' ? 'SELLER (this is the owner\'s listing)' : 'BUYER (the owner wants to buy this)'}.`,
    `ITEM: ${facts.item}`,
    `PRICE RULES:\n${facts.priceRules}`,
    facts.extra ? `MORE FACTS:\n${facts.extra}` : '',
    `CHAT (oldest first):\n${transcript(history)}`,
    'Write the owner\'s next message for the latest message(s) from THEM.',
  ].filter(Boolean).join('\n\n');

  const response = await getClient().beta.messages.parse({
    model: MODEL,
    max_tokens: 4000,
    ...(FALLBACKS ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {}),
    output_config: { effort: 'low', format: betaZodOutputFormat(ReplySchema) },
    system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: userText }],
  });
  const cost = costUsd(response.usage, MODEL);
  if (response.stop_reason === 'refusal' || !response.parsed_output) {
    return { cost, out: { action: 'needs_you', reply: '', note: 'The AI could not answer this one.', outcome: 'none', intent: 'other', their_price: null, our_price: null, agreed_price: null } };
  }
  return { cost, out: response.parsed_output };
}

// The team chat (chat.js): one structured answer — who replies, what they say,
// and which orders to carry out. → { out: parsed object or null, cost: $ spent }
export async function askTeam({ system, userText, schema }) {
  const response = await getClient().beta.messages.parse({
    model: MODEL,
    max_tokens: 3000,
    ...(FALLBACKS ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {}),
    output_config: { effort: 'low', format: betaZodOutputFormat(schema) },
    system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: userText }],
  });
  const cost = costUsd(response.usage, MODEL);
  if (response.stop_reason === 'refusal' || !response.parsed_output) return { cost, out: null };
  return { cost, out: response.parsed_output };
}
