// The CompuSam Telegram bot: your desk in your pocket.
//  - Every new decision arrives as a message with Approve / Skip buttons
//    (quiet hours respected, except deals worth €100+).
//  - Deals ask for the things only you know: "seller said yes", "countered €X",
//    "bought for €X", "repaired", "sold for €X".
//  - /status, /pause <agent>, /resume <agent>, /goal <€>, /help.
// Link it once from HQ › Settings: send the bot  /start <your code>.
// Only the linked chat can act; everything else is ignored.
import { answerDecision, dealAction, changeOffer } from './actions.js';
import { takeOverChat, setOwnReply } from './inbox.js';
import { ledgerSnapshot, summaryText } from './agents/ledger.js';
import { shortName } from './negotiation.js';
import { must } from './context.js';

const AGENTS = ['scout', 'appraiser', 'fixer', 'closer', 'inbox', 'dispatch', 'lister', 'ledger'];
const BIG_DEAL = 100; // € net — pings even during quiet hours

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const euro = (n) => (n == null || Number.isNaN(Number(n)) ? '?' : `€${Math.round(Number(n))}`);

export function createTelegram(token, { appUrl = '' } = {}) {
  if (!token) return null;
  const api = async (method, body) => {
    const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(method === 'getUpdates' ? 40_000 : 15_000),
    });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) throw new Error(`telegram ${method}: ${j.description || r.status}`);
    return j.result;
  };

  // message_id → { ownerId, dealId, action } for "reply with the price" prompts
  const pricePrompts = new Map();
  // message_id → { ownerId, decisionId } for "write your own reply" prompts
  const textPrompts = new Map();
  let ctx = null;
  let offset = 0;
  let stopped = false;

  const bot = {
    enabled: true,

    async send(company, text, keyboard) {
      if (!company?.telegram_chat_id) return null;
      return api('sendMessage', {
        chat_id: company.telegram_chat_id, text, parse_mode: 'HTML', disable_web_page_preview: true,
        ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
      });
    },

    // Replace a decision's buttons with its outcome
    // Re-draw a card after you changed its offer
    async refreshDecision(company, d) {
      if (!company?.telegram_chat_id || !d?.telegram_message_id) return;
      await api('editMessageText', {
        chat_id: company.telegram_chat_id, message_id: d.telegram_message_id,
        text: decisionText(d), parse_mode: 'HTML', disable_web_page_preview: true,
        reply_markup: { inline_keyboard: decisionButtons(d) },
      }).catch(e => console.error('[telegram] refresh failed:', e.message));
    },

    async markAnswered(company, decisionId, label) {
      if (!company?.telegram_chat_id || !ctx) return;
      const d = must(await ctx.db.from('compusam_decisions').select('telegram_message_id').eq('id', decisionId).maybeSingle(), 'load decision');
      if (!d?.telegram_message_id) return;
      await api('editMessageReplyMarkup', {
        chat_id: company.telegram_chat_id, message_id: d.telegram_message_id,
        reply_markup: { inline_keyboard: [[{ text: label, callback_data: 'noop' }]] },
      }).catch(() => {});
    },

    // Ask for the next real-world step of a deal
    async dealPrompt(company, dealId, stage) {
      if (!company?.telegram_chat_id || !ctx) return;
      const deal = await ctx.deal(company.owner_id, dealId);
      if (!deal) return;
      const l = await ctx.listing(company.owner_id, deal.listing_id);
      const name = esc(shortName(l?.title));
      const link = l?.url ? ` · <a href="${esc(l.url)}">open</a>` : '';
      const prompts = {
        offered: [`💬 Offer sent for <b>${name}</b> (${euro(deal.offer_price)})${link}.
When the seller <b>replies in Wallapop</b>, tell me what they said:`,
          [[{ text: '✅ Seller accepted', callback_data: `x:${dealId}:accepted` }, { text: '💬 Seller countered', callback_data: `p:${dealId}:counter` }],
           [{ text: '❌ Seller said no / gone', callback_data: `x:${dealId}:lost` }, { text: '↩ I didn’t send it', callback_data: `x:${dealId}:undo` }]]],
        pickup: [`📦 <b>${name}</b> (${euro(deal.agreed_price ?? deal.offer_price)}). Once you have it:`,
          [[{ text: '📦 Bought it', callback_data: `p:${dealId}:bought` }, { text: '❌ Fell through', callback_data: `x:${dealId}:lost` }],
           [{ text: '↩ Seller hasn’t accepted (undo)', callback_data: `x:${dealId}:undo` }]]],
        repairing: [`🔧 <b>${name}</b> is on the repair bench. When it works:`,
          [[{ text: '🔧 Repaired', callback_data: `x:${dealId}:repaired` }]]],
        listed: [`🏷 <b>${name}</b> is listed at ${euro(deal.listed_price)}. When it sells:`,
          [[{ text: '💶 Sold', callback_data: `p:${dealId}:sold` }]]],
      };
      const [text, keyboard] = prompts[stage] || [];
      if (text) await bot.send(company, text, keyboard).catch(e => console.error('[telegram]', e.message));
    },

    start(context) {
      ctx = context;
      poll();
      setInterval(() => notifyPending().catch(e => console.error('[telegram] notify:', e.message)), 20_000);
      console.log('[telegram] bot running');
    },

    stop() { stopped = true; },
  };

  // ─── Outgoing: decisions → messages ──────────────────────
  function decisionText(d) {
    const p = d.payload || {};
    const n = p.numbers || {};
    const head = {
      buy: '🛒 BUY', repair: '🔧 REPAIR', reply: '💬 REPLY', pickup_run: '🚗 PICKUP RUN', ship: '📮 SHIP', list: '🏷 LIST', reprice: '📉 REPRICE',
      chat: p.side === 'selling' ? '💬 BUYER CHAT' : '💬 SELLER CHAT',
    }[d.kind] || d.kind.toUpperCase();
    if (d.kind === 'chat') {
      const lines = [`<b>${head}</b> · ${esc(d.title)}`];
      if (p.their) lines.push(`They said: <i>“${esc(p.their)}”</i>`);
      if (p.why) lines.push(`Why you: ${esc(p.why)}`);
      if (p.message) lines.push(`${p.own_words ? 'Your reply' : 'Suggested reply'}:`, `<code>${esc(p.message)}</code>`);
      else lines.push('<i>No reply drafted. Write your own, or answer in the app.</i>');
      if (p.listing?.url) lines.push(`<a href="${esc(p.listing.url)}">Open the chat</a>`);
      return lines.join('\n');
    }
    const lines = [`<b>${head}</b> · from ${esc(d.agent[0].toUpperCase() + d.agent.slice(1))}`, `<b>${esc(d.title)}</b>`];
    for (const w of p.warnings || []) lines.push(`<b>${esc(w)}</b>`);
    if (p.custom_offer) lines.push(`✏️ Your own offer: ${euro(p.numbers?.offer)}${p.numbers?.offer > p.numbers?.walk_away ? ` (above the suggested max of ${euro(p.numbers?.walk_away)})` : ''}`);
    if (d.kind === 'buy' || d.kind === 'repair') {
      lines.push(`Asking ${euro(n.asking)} · offer ${euro(n.offer)} · resells ${euro(n.resale)}`);
      lines.push(`<b>+${euro(n.net)} net</b> · ${p.logistics === 'pickup' ? `pickup, ${p.km} km` : 'shipping'} · ${n.comparables} comps`);
      if (p.repair) lines.push(`Fix: ${esc(p.repair.defect)}, part ~${euro(p.repair.part_cost)}, ~${p.repair.minutes} min (difficulty ${p.repair.difficulty}/5)`);
    } else if (d.summary) lines.push(esc(d.summary));
    if (d.kind === 'pickup_run') {
      for (const s of p.stops || []) lines.push(`• ${esc(s.eta_label)} — ${esc(s.city || '?')}: ${esc(shortName(s.title))}\n  <code>${esc(s.message)}</code>`);
    } else if (d.kind === 'list') {
      lines.push(`Price ${euro(p.price)} (accept down to ${euro(p.floor_price)})`, `<code>${esc(p.title)}</code>`, `<code>${esc(p.description)}</code>`);
    } else if (p.message) {
      lines.push(`<code>${esc(p.message)}</code>`);
      lines.push('<i>1) Open the listing → Chat · 2) paste the message · 3) tap “I sent it”</i>');
    }
    const url = p.listing?.url;
    if (url) lines.push(`<a href="${esc(url)}">Open listing</a>`);
    if (appUrl) lines.push(`<a href="${esc(appUrl)}">HQ</a>`);
    return lines.join('\n');
  }

  // Message cards: the first row opens the listing (Telegram url button); the
  // answer buttons say what actually happened — "I sent it", not "approve".
  function decisionButtons(d) {
    const p = d.payload || {};
    if (d.kind === 'chat') {
      const rows = [];
      if (p.listing?.url) rows.push([{ text: '📨 Open the chat in Wallapop', url: p.listing.url }]);
      if (p.message) rows.push([{ text: '🤖 Send this reply', callback_data: `d:${d.id}:q` }]);
      rows.push([{ text: '✍️ Write my own reply', callback_data: `w:${d.id}` }]);
      rows.push([{ text: p.message ? '✅ I replied myself' : '✅ Done', callback_data: `d:${d.id}:a` }, { text: '⏭ No reply', callback_data: `d:${d.id}:s` }]);
      rows.push([{ text: '🙋 I’ll handle this chat from now on', callback_data: `m:${d.id}` }]);
      return rows;
    }
    const yes = {
      buy: `✅ I sent it (${euro(p.numbers?.offer)})`, repair: `✅ I sent it (${euro(p.numbers?.offer)})`, reply: '✅ I sent it',
      pickup_run: '✅ Book the run', ship: '✅ I asked for shipping', list: '✅ I’ve listed it', reprice: `✅ Dropped to ${euro(p.to)}`,
    }[d.kind] || '✅ Done';
    const rows = [];
    if (p.listing?.url && ['buy', 'repair', 'reply', 'ship'].includes(d.kind)) rows.push([{ text: '📨 Open listing in Wallapop', url: p.listing.url }]);
    rows.push([{ text: yes, callback_data: `d:${d.id}:a` }, { text: d.kind === 'ship' ? '🚗 Pick up instead' : '⏭ Skip', callback_data: `d:${d.id}:s` }]);
    if (['buy', 'repair', 'reply', 'ship'].includes(d.kind) && p.message) rows.push([{ text: '🤖 Auto-send from my Chrome', callback_data: `d:${d.id}:q` }]);
    if (['buy', 'repair', 'reply'].includes(d.kind)) rows.push([{ text: '✏️ Change offer', callback_data: `o:${d.id}` }]);
    return rows;
  }

  async function notifyPending() {
    if (!ctx) return;
    const companies = (await ctx.companies()).filter(c => c.telegram_chat_id);
    for (const company of companies) {
      const hour = ctx.madridHour();
      const quiet = company.quiet_start_hour > company.quiet_end_hour
        ? hour >= company.quiet_start_hour || hour < company.quiet_end_hour
        : hour >= company.quiet_start_hour && hour < company.quiet_end_hour;
      const pending = must(await ctx.db.from('compusam_decisions').select('*')
        .eq('owner_id', company.owner_id).eq('status', 'pending').eq('notified', false)
        .order('created_at', { ascending: true }).limit(10), 'load unsent decisions') || [];
      for (const d of pending) {
        if (quiet && !(Number(d.expected_net) >= BIG_DEAL)) continue;
        try {
          const msg = await bot.send(company, decisionText(d), decisionButtons(d));
          must(await ctx.db.from('compusam_decisions').update({ notified: true, telegram_message_id: msg?.message_id ?? null }).eq('id', d.id), 'mark notified');
        } catch (e) {
          console.error('[telegram] send failed:', e.message);
        }
      }
    }
  }

  // ─── Incoming: buttons, replies, commands ────────────────
  async function companyForChat(chatId) {
    const c = must(await ctx.db.from('compusam_company').select('*').eq('telegram_chat_id', String(chatId)).maybeSingle(), 'company for chat');
    return c || null;
  }

  async function onCallback(q) {
    const chatId = q.message?.chat?.id;
    const company = await companyForChat(chatId);
    const ack = (text) => api('answerCallbackQuery', { callback_query_id: q.id, text }).catch(() => {});
    if (!company) return ack('This chat is not linked to CompuSam.');
    const [kind, id, what] = String(q.data || '').split(':');
    if (kind === 'd') {
      const answer = what === 'a' ? 'approve' : what === 'q' ? 'autosend' : 'skip';
      const r = await answerDecision(ctx, company.owner_id, id, answer);
      return ack(r.ok ? ({ approve: 'Noted', autosend: 'Queued — your Chrome will send it', skip: 'Skipped' })[answer] : r.error);
    }
    if (kind === 'x') {
      const r = await dealAction(ctx, company.owner_id, id, what);
      if (r.ok) await api('editMessageReplyMarkup', { chat_id: chatId, message_id: q.message.message_id, reply_markup: { inline_keyboard: [[{ text: `✔ ${what}`, callback_data: 'noop' }]] } }).catch(() => {});
      return ack(r.ok ? 'Done' : r.error);
    }
    if (kind === 'o') {
      const d = must(await ctx.db.from('compusam_decisions').select('payload, kind, status').eq('owner_id', company.owner_id).eq('id', id).maybeSingle(), 'load decision');
      if (!d || d.status !== 'pending') return ack('That card is already answered');
      const n = d.payload?.numbers || {};
      const hint = d.kind === 'reply' ? `They asked ${euro(d.payload?.their_price)}.` : `Suggested ${euro(n.offer)}, most the team would pay ${euro(n.walk_away)}, resells ~${euro(n.resale)}.`;
      const m = await api('sendMessage', { chat_id: chatId, text: `How much do you want to offer? ${hint} Reply with the amount in € — any amount, lower or higher.`, reply_markup: { force_reply: true, input_field_placeholder: 'e.g. 240' } });
      pricePrompts.set(m.message_id, { ownerId: company.owner_id, decisionId: id, action: 'offer', chatId, at: Date.now() });
      return ack();
    }
    if (kind === 'w') {
      const m = await api('sendMessage', { chat_id: chatId, text: 'Type the reply exactly as it should be sent (max 300 characters). I’ll send it from your Chrome.', reply_markup: { force_reply: true, input_field_placeholder: 'Hola! …' } });
      textPrompts.set(m.message_id, { ownerId: company.owner_id, decisionId: id, chatId, at: Date.now() });
      return ack();
    }
    if (kind === 'm') {
      const r = await takeOverChat(ctx, company.owner_id, id);
      if (r.ok) await api('editMessageReplyMarkup', { chat_id: chatId, message_id: q.message.message_id, reply_markup: { inline_keyboard: [[{ text: '🙋 Yours now', callback_data: 'noop' }]] } }).catch(() => {});
      return ack(r.ok ? 'The team won’t answer this chat any more' : r.error);
    }
    if (kind === 'p') {
      const question = { counter: 'What price did they ask for?', bought: 'How much did you pay?', sold: 'What did it sell for?' }[what] || 'Price?';
      const m = await api('sendMessage', { chat_id: chatId, text: `${question} Reply with the amount in €.`, reply_markup: { force_reply: true, input_field_placeholder: 'e.g. 150' } });
      pricePrompts.set(m.message_id, { ownerId: company.owner_id, dealId: id, action: what, chatId, at: Date.now() });
      return ack();
    }
    return ack();
  }

  async function onMessage(m) {
    const chatId = m.chat?.id;
    const text = (m.text || '').trim();

    // Linking: /start <code> (or /link <code>)
    const link = text.match(/^\/(?:start|link)\s+([a-z0-9]{6,12})$/i);
    if (link) {
      const c = must(await ctx.db.from('compusam_company').select('*').eq('telegram_link_code', link[1].toLowerCase()).maybeSingle(), 'find link code');
      if (!c) return api('sendMessage', { chat_id: chatId, text: 'That code doesn’t match. Copy it from HQ › Settings.' });
      must(await ctx.db.from('compusam_company').update({ telegram_chat_id: String(chatId), updated_at: new Date().toISOString() }).eq('owner_id', c.owner_id), 'link chat');
      await ctx.log(c.owner_id, 'ledger', 'Telegram linked — deals will arrive there.');
      return api('sendMessage', { chat_id: chatId, text: '✅ CompuSam linked. Deals and decisions will arrive here.\n/status · /pause <agent> · /resume <agent> · /goal <€> · /help' });
    }

    const company = await companyForChat(chatId);
    if (!company) return api('sendMessage', { chat_id: chatId, text: 'Send /start <code> with the code from CompuSam HQ › Settings.' });

    // Your own words for a chat
    const own = m.reply_to_message && textPrompts.get(m.reply_to_message.message_id);
    if (own && text && !text.startsWith('/')) {
      textPrompts.delete(m.reply_to_message.message_id);
      const r = await setOwnReply(ctx, own.ownerId, own.decisionId, text);
      if (!r.ok) return api('sendMessage', { chat_id: chatId, text: `Couldn’t use that: ${r.error}` });
      const s = await answerDecision(ctx, own.ownerId, own.decisionId, 'autosend');
      return api('sendMessage', { chat_id: chatId, text: s.ok ? '🤖 Queued: your Chrome will send it.' : `Saved, but couldn’t queue it: ${s.error}` });
    }

    // Price replies
    const prompt = m.reply_to_message ? pricePrompts.get(m.reply_to_message.message_id)
      : [...pricePrompts.values()].filter(p => p.chatId === chatId).sort((a, b) => b.at - a.at)[0];
    const amount = text.match(/^€?\s*(\d+(?:[.,]\d+)?)\s*€?$/);
    if (prompt && amount) {
      for (const [k, v] of pricePrompts) if (v === prompt) pricePrompts.delete(k);
      if (prompt.action === 'offer') {
        const r = await changeOffer(ctx, prompt.ownerId, prompt.decisionId, amount[1]);
        return api('sendMessage', { chat_id: chatId, text: r.ok ? `✏️ Offer set to €${Math.round(Number(amount[1].replace(',', '.')))} (≈ ${r.expectedNet >= 0 ? '+' : ''}€${r.expectedNet} net). The card above has your new price and message.` : `Couldn’t change it: ${r.error}` });
      }
      const r = await dealAction(ctx, prompt.ownerId, prompt.dealId, prompt.action, amount[1]);
      const done = { counter: 'Closer is working out a reply — it’ll appear as a new card.', bought: 'Filed in the Vault. Lister is writing the listing.', sold: `Sold${r.profit != null ? ` — +€${r.profit}` : ''} 🎉` }[prompt.action];
      return api('sendMessage', { chat_id: chatId, text: r.ok ? done : `Couldn’t save that: ${r.error}` });
    }

    const [cmd, arg] = text.split(/\s+/, 2);
    switch ((cmd || '').toLowerCase()) {
      case '/status': {
        const s = await ledgerSnapshot(ctx, company);
        return api('sendMessage', { chat_id: chatId, text: summaryText(s) });
      }
      case '/pause':
      case '/resume': {
        const agent = (arg || '').toLowerCase();
        if (!AGENTS.includes(agent)) return api('sendMessage', { chat_id: chatId, text: `Which one? ${AGENTS.join(', ')}` });
        const set = new Set(company.paused_agents || []);
        if (cmd.toLowerCase() === '/pause') set.add(agent); else set.delete(agent);
        must(await ctx.db.from('compusam_company').update({ paused_agents: [...set], updated_at: new Date().toISOString() }).eq('owner_id', company.owner_id), 'pause');
        return api('sendMessage', { chat_id: chatId, text: `${agent} ${cmd.toLowerCase() === '/pause' ? 'paused' : 'back to work'}.` });
      }
      case '/goal': {
        const goal = Math.round(Number(arg));
        if (!(goal > 0)) return api('sendMessage', { chat_id: chatId, text: 'Usage: /goal 1500' });
        must(await ctx.db.from('compusam_company').update({ monthly_goal: goal, updated_at: new Date().toISOString() }).eq('owner_id', company.owner_id), 'goal');
        return api('sendMessage', { chat_id: chatId, text: `Monthly goal set to €${goal}.` });
      }
      default:
        return api('sendMessage', { chat_id: chatId, text: 'Commands: /status · /pause <agent> · /resume <agent> · /goal <€>\nAgents: ' + AGENTS.join(', ') });
    }
  }

  async function poll() {
    while (!stopped) {
      try {
        const updates = await api('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] });
        for (const u of updates) {
          offset = u.update_id + 1;
          try {
            if (u.callback_query) await onCallback(u.callback_query);
            else if (u.message) await onMessage(u.message);
          } catch (e) {
            console.error('[telegram] update failed:', e.message);
          }
        }
        // Forget unanswered price prompts after a day
        for (const [k, v] of pricePrompts) if (Date.now() - v.at > 86400000) pricePrompts.delete(k);
        for (const [k, v] of textPrompts) if (Date.now() - v.at > 86400000) textPrompts.delete(k);
      } catch (e) {
        console.error('[telegram] poll:', e.message);
        await new Promise(r => setTimeout(r, 5000));
      }
    }
  }

  return bot;
}
