// Team chat: you and the eight employees in one conversation. Ask how it's going
// or why something happened, or give an order in plain words: the employee whose
// job it is answers, and orders the team can carry out are applied at once, each
// with an Undo. Listings come as cards with Offer buttons; when the team asks a
// question, the likely answers are one tap. Replies use the same monthly AI
// credit as the inbox (the Offer buttons use none).
import { useEffect, useMemo, useRef, useState } from 'react';
import { ExternalLink, Send, Undo2, X } from 'lucide-react';
import {
  sendTeamChat, undoTeamOrder, updateCompany, offerFromChat,
  type ChatMessage, type ChatListing, type Company, type AgentStatus, type Orders,
} from '../../lib/compusam';

export interface AgentLook { role: string; color: string }
interface Props {
  company: Company;
  messages: ChatMessage[];
  agents: Record<string, AgentStatus>;
  look: Record<string, AgentLook>;
  onChanged: () => void;
  onToast: (text: string) => void;
}

const SUGGESTIONS = [
  'How’s today going?',
  'Why no offers in the last hour?',
  'Look for Nintendo Switch OLED under €180',
  'Skip anything that says “reacondicionado”',
  'Tell buyers I can only meet at weekends',
  'Focus on iPhones for now',
];
const ORDER_LISTS: [keyof Orders, string, string][] = [
  ['avoid', '🚫 Skip', 'Appraiser and Closer skip listings that mention it'],
  ['focus', '⭐ Focus', 'Scout scans matching searches twice as often'],
  ['inbox', '💬 Inbox', 'The Inbox keeps it in mind when writing to buyers and sellers'],
];
const CAN_DO = [
  'How things are going, and why (no offers? a deal skipped?)',
  'Offer an amount on a deal: “offer him €1,500 for the M2 Max”',
  'Send or skip a card on your desk',
  'Add, pause or turn back on a search',
  'Change a house rule: minimum profit, offers per day, money limit…',
  'Pause or bring back an employee',
  'Skip listings that mention a word',
  'Tell the Inbox how to talk to buyers and sellers',
  'Focus Scout on a product',
];

const name = (a: string) => a[0].toUpperCase() + a.slice(1);
const clock = (iso: string) => new Date(iso).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Madrid' });
const euro = (n: number | null | undefined) => (n == null ? '—' : `€${Math.round(Number(n)).toLocaleString('es-ES')}`);
const dayOf = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Europe/Madrid' });

export default function TeamChat({ company, messages, agents, look, onChanged, onToast }: Props) {
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const [extra, setExtra] = useState<ChatMessage[]>([]);   // replies not yet in the last refresh
  const [spendNow, setSpendNow] = useState<number | null>(null);
  const [undoing, setUndoing] = useState<string | null>(null);
  const [undone, setUndone] = useState<Set<string>>(() => new Set());   // undone here, before the refresh shows it
  const [offering, setOffering] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);

  // What came back from a send stays until the next refresh has it too
  const all = useMemo(() => {
    const ids = new Set(messages.map(m => m.id));
    return [...messages, ...extra.filter(m => !ids.has(m.id))].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  }, [messages, extra]);
  // Newest at the bottom: keep the message list scrolled there (not the whole page)
  useEffect(() => { const el = list.current; if (el) el.scrollTop = el.scrollHeight; }, [all.length, pending]);

  const inbox = agents.inbox?.stats ?? {};
  const budget = Number(inbox.ai_budget_usd ?? 5);
  const used = Math.max(Number(inbox.ai_total_usd ?? inbox.ai_usd ?? 0), spendNow ?? 0);
  const orders = company.orders ?? {};

  const send = async (text: string) => {
    const t = text.trim();
    if (!t || pending) return;
    setPending(t);
    setDraft('');
    const r = await sendTeamChat(t);
    setPending(null);
    if (!r.ok) { setDraft(t); onToast(`Didn’t send: ${r.error ?? 'unknown error'}`); return; }
    setExtra(prev => [...prev, ...(r.messages ?? [])]);
    if (typeof r.spend === 'number') setSpendNow(r.spend);
    onChanged();
  };

  const undo = async (m: ChatMessage, i: number) => {
    setUndoing(`${m.id}:${i}`);
    const r = await undoTeamOrder(m.id, i);
    setUndoing(null);
    if (!r.ok) { onToast(`Couldn’t undo: ${r.error ?? 'unknown error'}`); return; }
    setUndone(prev => new Set(prev).add(`${m.id}:${i}`));
    setExtra(prev => [...prev, ...(r.messages ?? [])]);
    onChanged();
  };

  // Offer buttons on a listing card: queued for your Chrome straight away (no AI)
  const offer = async (l: ChatListing, price: number | null) => {
    if (offering) return;
    setOffering(l.decision_id ?? l.listing_id);
    const r = await offerFromChat({ listing_id: l.listing_id, decision_id: l.decision_id, price, send: true, title: l.title });
    setOffering(null);
    if (!r.ok) { onToast(`Didn’t work: ${r.error ?? 'unknown error'}`); return; }
    setExtra(prev => [...prev, ...(r.messages ?? [])]);
    onChanged();
  };
  const otherAmount = (l: ChatListing) => {
    const raw = window.prompt(`Your offer in € for “${l.title}” (asking ${euro(l.price)}${l.offer != null ? `, suggested ${euro(l.offer)}` : ''}):`);
    if (raw == null) return;
    const price = Math.round(Number(raw.replace(',', '.').replace(/[^0-9.]/g, '')));
    if (!(price > 0)) { onToast('That doesn’t look like a price'); return; }
    offer(l, price);
  };
  const lastId = all.length ? all[all.length - 1].id : null;

  const dropOrder = async (list: keyof Orders, text: string) => {
    const next = { ...orders, [list]: ((orders[list] ?? []) as { text?: string }[]).filter(o => o.text !== text) };
    if (await updateCompany({ orders: next })) { onToast('Order removed'); onChanged(); }
  };

  let lastDay = '';
  return (
    <section className="flex flex-wrap gap-5 items-start">
      <div className="flex-[999_1_560px] min-w-0 rounded-2xl bg-panel border border-line flex flex-col">
        <div className="px-5 pt-4 pb-3 border-b border-line">
          <h2 className="font-display text-xl font-bold">Team chat</h2>
          <p className="text-sm text-inksoft">Ask how it’s going, or give an order in your own words. The right employee answers, and orders are carried out straight away, each with an Undo.</p>
        </div>

        <div ref={list} className="flex flex-col gap-3 px-4 sm:px-5 py-4 max-h-[52vh] min-h-[300px] overflow-y-auto" aria-live="polite">
          {all.length === 0 && !pending && (
            <div className="m-auto text-center text-inksoft text-sm max-w-sm py-10">
              Nobody has said anything yet. Try one of the suggestions below, or just ask “how’s it going?”.
            </div>
          )}
          {all.map(m => {
            const day = dayOf(m.created_at);
            const divider = day !== lastDay ? (lastDay = day) : null;
            return (
              <div key={m.id} className="flex flex-col gap-3">
                {divider && <div className="text-center text-[11px] uppercase tracking-wider text-inksoft">{divider}</div>}
                {m.author === 'you' ? <Mine text={m.text} at={m.created_at} /> : (
                  <Theirs m={m} look={look[m.author]} undoing={undoing} undone={undone} onUndo={undo}
                    offering={offering} onOffer={offer} onOtherAmount={otherAmount}
                    choices={m.id === lastId && !pending ? m.data?.choices ?? [] : []} onChoose={send} />
                )}
              </div>
            );
          })}
          {pending && (
            <>
              <Mine text={pending} at={new Date().toISOString()} />
              <div className="flex items-center gap-2 text-sm text-inksoft pl-11">
                <span className="flex gap-1" aria-hidden="true">
                  <span className="w-1.5 h-1.5 rounded-full bg-inksoft animate-pulse" />
                  <span className="w-1.5 h-1.5 rounded-full bg-inksoft animate-pulse [animation-delay:150ms]" />
                  <span className="w-1.5 h-1.5 rounded-full bg-inksoft animate-pulse [animation-delay:300ms]" />
                </span>
                The team is typing…
              </div>
            </>
          )}
        </div>

        <div className="border-t border-line px-4 sm:px-5 py-3 flex flex-col gap-2">
          <div className="flex flex-wrap gap-1.5" aria-label="Suggestions">
            {SUGGESTIONS.map(s => (
              <button key={s} type="button" disabled={!!pending} onClick={() => send(s)}
                className="px-3 min-h-[30px] rounded-full text-xs border border-line text-inksoft hover:text-ink hover:border-line2 disabled:opacity-50">{s}</button>
            ))}
          </div>
          <form className="flex gap-2 items-end" onSubmit={e => { e.preventDefault(); send(draft); }}>
            <label className="sr-only" htmlFor="team-chat-input">Message to the team</label>
            <textarea id="team-chat-input" value={draft} onChange={e => setDraft(e.target.value)} rows={2} maxLength={1000}
              onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(draft); } }}
              placeholder="Write to the team… (Enter to send)"
              className="flex-1 resize-none bg-void border border-line2 rounded-xl px-3 py-2 text-sm text-ink placeholder:text-inksoft focus:outline-none focus:border-accent" />
            <button type="submit" disabled={!draft.trim() || !!pending}
              className="min-h-[44px] px-4 rounded-xl bg-accent text-void font-semibold text-sm flex items-center gap-1.5 disabled:opacity-40">
              <Send size={14} /> Send
            </button>
          </form>
        </div>
      </div>

      <aside className="flex-[1_1_300px] min-w-0 flex flex-col gap-4">
        <div className="rounded-2xl bg-panel border border-line p-5">
          <h3 className="font-display font-bold">AI credit this month</h3>
          <div className="mt-2 flex items-baseline justify-between text-sm">
            <span className="font-display text-lg font-bold">${used.toFixed(2)} <span className="text-inksoft text-sm font-normal">of ${budget}</span></span>
            <span className="text-inksoft text-xs">{Math.round((used / budget) * 100)}% used</span>
          </div>
          <div className="mt-2 h-2 rounded-full bg-void overflow-hidden" role="progressbar" aria-valuemin={0} aria-valuemax={budget} aria-valuenow={used} aria-label="AI credit used">
            <div className={`h-full rounded-full ${used / budget > 0.85 ? 'bg-amber-400' : 'bg-accent'}`} style={{ width: `${Math.min(100, (used / budget) * 100)}%` }} />
          </div>
          <p className="text-xs text-inksoft mt-2">Shared by inbox replies and this chat. A chat answer costs well under a cent. If it runs out, both stop until the 1st and chats come to you.</p>
        </div>

        <div className="rounded-2xl bg-panel border border-line p-5">
          <h3 className="font-display font-bold">Standing orders</h3>
          <p className="text-xs text-inksoft mb-3">Orders from this chat that stay in force. Remove one here, or ask the team.</p>
          {ORDER_LISTS.every(([k]) => !(orders[k] ?? []).length) && (
            <p className="text-sm text-inksoft">None yet. Tell the team, e.g. “skip anything that says reacondicionado”.</p>
          )}
          <div className="flex flex-col gap-2">
            {ORDER_LISTS.map(([key, label, hint]) => ((orders[key] ?? []) as { text: string }[]).map(o => (
              <div key={`${key}:${o.text}`} title={hint} className="flex items-start gap-2 rounded-lg bg-void border border-line px-3 py-2 text-sm">
                <span className="text-inksoft whitespace-nowrap">{label}</span>
                <span className="flex-1 min-w-0 break-words">“{o.text}”</span>
                <button type="button" aria-label={`Remove the order “${o.text}”`} onClick={() => dropOrder(key, o.text)} className="text-inksoft hover:text-ink p-0.5"><X size={14} /></button>
              </div>
            )))}
          </div>
        </div>

        <div className="rounded-2xl bg-panel border border-line p-5 text-sm">
          <h3 className="font-display font-bold mb-2">What you can ask</h3>
          <ul className="flex flex-col gap-1.5 text-ink2 list-disc pl-4">
            {CAN_DO.map(c => <li key={c}>{c}</li>)}
          </ul>
          <p className="text-xs text-inksoft mt-3">Every evening at 21:00 the Ledger posts a wrap-up here, and Scout tells you when a search you asked for finds a deal.</p>
        </div>
      </aside>
    </section>
  );
}

function Mine({ text, at }: { text: string; at: string }) {
  return (
    <div className="flex justify-end">
      <div className="max-w-[80%] rounded-2xl rounded-br-md bg-accent/15 border border-accent/40 px-3.5 py-2 text-sm">
        <div className="whitespace-pre-wrap break-words">{text}</div>
        <div className="text-[10px] text-inksoft text-right mt-1">{clock(at)}</div>
      </div>
    </div>
  );
}

function Theirs({ m, look, undoing, undone, onUndo, offering, onOffer, onOtherAmount, choices, onChoose }: {
  m: ChatMessage; look?: AgentLook; undoing: string | null; undone: Set<string>; onUndo: (m: ChatMessage, i: number) => void;
  offering: string | null; onOffer: (l: ChatListing, price: number | null) => void; onOtherAmount: (l: ChatListing) => void;
  choices: string[]; onChoose: (text: string) => void;
}) {
  const color = look?.color ?? '#94a3b8';
  const wrap = m.data?.kind === 'wrapup';
  return (
    <div className="flex gap-2.5 items-start">
      <div aria-hidden="true" className="w-8 h-8 flex-none rounded-full flex items-center justify-center text-void font-display font-bold text-sm" style={{ background: color }}>{m.author[0].toUpperCase()}</div>
      <div className="min-w-0 max-w-[85%] flex flex-col gap-1.5">
        <div className="text-xs"><b style={{ color }}>{name(m.author)}</b>{look ? <span className="text-inksoft"> · {look.role}</span> : null}<span className="text-inksoft"> · {clock(m.created_at)}</span></div>
        <div className={`rounded-2xl rounded-tl-md px-3.5 py-2 text-sm whitespace-pre-wrap break-words ${wrap ? 'bg-void border border-line2' : 'bg-line/60'}`}>{m.text}</div>
        {(m.data?.listings ?? []).map(l => (
          <ListingCard key={`${l.decision_id ?? ''}${l.listing_id ?? ''}`} l={l} busy={offering === (l.decision_id ?? l.listing_id)} onOffer={onOffer} onOtherAmount={onOtherAmount} />
        ))}
        {(m.data?.applied ?? []).map((x, i) => ({ ...x, undone: x.undone || undone.has(`${m.id}:${i}`) })).map((a, i) => (
          <div key={i} className={`flex items-center gap-2 text-xs rounded-lg px-2.5 py-1.5 border ${!a.ok ? 'border-amber-700 bg-amber-950/40 text-amber-200' : a.undone ? 'border-line text-inksoft' : 'border-green-800 bg-green-950/40 text-green-200'}`}>
            <span className={`flex-1 ${a.undone ? 'line-through' : ''}`}>{a.ok ? '✅' : '⚠'} {a.label}</span>
            {a.ok && !a.undone && a.undo !== false && (
              <button type="button" disabled={undoing === `${m.id}:${i}`} onClick={() => onUndo(m, i)}
                className="flex items-center gap-1 px-2 py-0.5 rounded-md border border-green-800 hover:bg-green-900/40 disabled:opacity-50"><Undo2 size={12} /> Undo</button>
            )}
            {a.undone && <span>undone</span>}
          </div>
        ))}
        {choices.length > 0 && (
          <div className="flex flex-wrap gap-1.5" aria-label="Quick answers">
            {choices.map(c => (
              <button key={c} type="button" onClick={() => onChoose(c)}
                className="px-3 min-h-[32px] rounded-full text-xs border border-accent/50 text-accent-light hover:bg-accent/15">{c}</button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// A listing in the chat: photo, price, what it would make, and Offer buttons
function ListingCard({ l, busy, onOffer, onOtherAmount }: { l: ChatListing; busy: boolean; onOffer: (l: ChatListing, price: number | null) => void; onOtherAmount: (l: ChatListing) => void }) {
  return (
    <div className={`flex gap-3 rounded-xl border border-line2 bg-void p-2.5 ${busy ? 'opacity-60' : ''}`}>
      {l.image
        ? <img src={l.image} alt="" className="w-14 h-14 rounded-lg object-cover flex-none bg-panel" />
        : <div aria-hidden="true" className="w-14 h-14 rounded-lg flex-none bg-panel" />}
      <div className="min-w-0 flex-1">
        <div className="text-sm font-semibold leading-snug break-words">{l.title}</div>
        <div className="text-xs text-inksoft">Asking {euro(l.price)}{l.city ? ` · ${l.city}` : ''}{l.state ? ` · ${l.state}` : ''}</div>
        {l.offer != null && (
          <div className="text-xs text-ink2 mt-0.5">Offer {euro(l.offer)}{l.net != null ? <> → <b className="text-green-400">{l.net >= 0 ? '+' : '−'}{euro(Math.abs(l.net))}</b> if they accept</> : null}</div>
        )}
        <div className="flex flex-wrap items-center gap-1.5 mt-2">
          {l.offer != null && (
            <button type="button" disabled={busy} onClick={() => onOffer(l, l.offer)}
              className="px-3 min-h-[32px] rounded-lg bg-accent text-void text-xs font-semibold disabled:opacity-50">Offer {euro(l.offer)}</button>
          )}
          <button type="button" disabled={busy} onClick={() => onOtherAmount(l)}
            className="px-3 min-h-[32px] rounded-lg border border-line2 text-xs text-ink2 hover:text-ink disabled:opacity-50">Other amount…</button>
          {l.url && (
            <a href={l.url} target="_blank" rel="noopener noreferrer" className="px-2 min-h-[32px] flex items-center gap-1 text-xs text-inksoft hover:text-ink">
              <ExternalLink size={12} /> Listing
            </a>
          )}
        </div>
      </div>
    </div>
  );
}
