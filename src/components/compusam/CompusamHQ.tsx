// CompuSam HQ — the Empire, reimagined as a company. Your desk (decisions waiting
// for a yes/no), the team chat, the deals in flight, the team, and the house rules.
// Phase 1 messaging: approving a message copies it and opens the Wallapop listing,
// so you press send from your own profile.
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft, Check, Copy, ExternalLink, Pause, Play, RefreshCw, SkipForward, Trash2, Plus, Archive, Send, Pencil, Bot, Hand, MessageSquare,
} from 'lucide-react';
import {
  loadHQ, answerDecision, dealAction, changeOffer, updateCompany, addSearch, updateSearch, deleteSearch, takeOverChat, sendOwnReply,
  unqueueDecision, queueWait, madridDay, AGENT_NAMES, type HQData, type Decision, type Deal, type AgentStatus, type Company, type Search, type CsEvent,
} from '../../lib/compusam';
import TeamChat from './TeamChat';

const AGENTS: Record<string, { role: string; color: string; job: string; stats: [string, string][] }> = {
  scout:     { role: 'Searcher', color: '#8b7cf6', job: 'Runs your saved searches newest-first, around the clock. Searches that found deals this week come round up to 3× as often (about every 2 minutes), so good deals are seen minutes after they go up. Also searches misspelled names (“ipone”, “airpod”, “nintendo swich”) that normal searches miss.', stats: [['new_today', 'new today'], ['searches', 'searches'], ['typo_searches', 'misspelling searches']] },
  appraiser: { role: 'Scanner', color: '#5eb3f6', job: 'Values each listing against the same model, storage and condition, and keeps the ones that clear your floor. Hunts hidden gems from sellers who may not know the price: misspelled or vague titles (model only in the description), price typos, “it was my dad’s”, few views, price cuts, extras in the box. Those rank higher.', stats: [['appraised_today', 'valued today'], ['worth_it_today', 'worth it']] },
  fixer:     { role: 'Repair hunter', color: '#f5b14c', job: 'Broken listings with an easy fix and a known part price. No board work, no locked devices.', stats: [['broken_today', 'broken seen'], ['easy_repairs_today', 'easy repairs']] },
  closer:    { role: 'Negotiator', color: '#4ade80', job: 'Writes offers in Spanish, never above the walk-away price, freshest deals first. A deal posted minutes ago that still pays well at the asking price gets offered full price (🎯), so nobody beats you to it. Checks every offer is still for sale, and flags the same ad posted by several sellers. On autopilot clean offers go out by themselves, up to your daily limit of sent offers; risk-flagged ones come to you.', stats: [['offers_sent_today', 'sent today'], ['queued', 'queued to send'], ['negotiating', 'negotiating']] },
  inbox:     { role: 'Chat manager', color: '#facc15', job: 'Runs your Wallapop inbox: answers sellers and buyers within your price limits, follows up when they go quiet, and sends you only what needs you.', stats: [['replied_today', 'replies today'], ['ai_total_usd', '$ AI this month, with the team chat (cap $5)']] },
  dispatch:  { role: 'Logistics', color: '#2dd4bf', job: 'Groups pickups near each other in Madrid into one run, or tells you to buy with shipping instead.', stats: [['waiting', 'to group'], ['to_ship', 'to ship']] },
  lister:    { role: 'Seller', color: '#f472b6', job: 'Files what you buy in the Vault, writes the resale listing, and suggests a price drop when stock sits.', stats: [['listed', 'listed'], ['preparing', 'preparing']] },
  ledger:    { role: 'CFO', color: '#cbd5e1', job: 'Profit against the goal, money tied up in stock, best earners. Morning summary at 07:30, and a wrap-up in the team chat at 21:00.', stats: [['profit', '€ this month'], ['pace', '€ pace']] },
};

const KIND_LABEL: Record<Decision['kind'], string> = {
  buy: 'Buy', repair: 'Repair', reply: 'Reply', pickup_run: 'Pickup run', ship: 'Ship', list: 'List', reprice: 'Reprice', chat: 'Chat',
};
const KIND_COLOR: Record<Decision['kind'], string> = {
  buy: '#8b7cf6', repair: '#f5b14c', reply: '#4ade80', pickup_run: '#2dd4bf', ship: '#2dd4bf', list: '#f472b6', reprice: '#f472b6', chat: '#facc15',
};
type Answer = 'approve' | 'skip' | 'autosend' | 'takeover' | 'own';

const euro = (n: number | null | undefined) => (n == null || Number.isNaN(Number(n)) ? '—' : `€${Math.round(Number(n)).toLocaleString('es-ES')}`);
const ago = (iso: string | null) => {
  if (!iso) return 'never';
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h} h ago` : `${Math.round(h / 24)} d ago`;
};
const time = (iso: string) => new Date(iso).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Madrid' });
const queuedToast = (wait: unknown) => typeof wait === 'string' && wait
  ? `Queued. Not yet: ${wait}. See “Sending queue” on your desk.`
  : 'Queued — your Chrome extension sends it in a minute or two';

type Tab = 'desk' | 'chat' | 'deals' | 'team' | 'settings';
const TAB_LABEL: Record<Tab, string> = { desk: 'Your desk', chat: 'Team chat', deals: 'Deals', team: 'Team', settings: 'Settings' };
const CHAT_SEEN = 'cs-chat-seen';

interface Props { onBack: () => void; onOpenVault: () => void }

export default function CompusamHQ({ onBack, onOpenVault }: Props) {
  const [data, setData] = useState<HQData | null>(null);
  const [tab, setTab] = useState<Tab>('desk');
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const refresh = useCallback(async () => setData(await loadHQ()), []);
  // The browser tab shows how much is waiting for you: "(19) CompuSam HQ"
  useEffect(() => {
    const before = document.title;
    return () => { document.title = before; };
  }, []);
  const waiting = data?.decisions.length ?? 0;
  // Team chat: messages from the team since you last looked
  const [chatSeen, setChatSeen] = useState(() => localStorage.getItem(CHAT_SEEN) || '');
  const lastChat = data?.chat.length ? data.chat[data.chat.length - 1].created_at : '';
  useEffect(() => {
    if (tab === 'chat' && lastChat && lastChat > chatSeen) { setChatSeen(lastChat); localStorage.setItem(CHAT_SEEN, lastChat); }
  }, [tab, lastChat, chatSeen]);
  const unread = tab === 'chat' ? 0 : (data?.chat ?? []).filter(m => m.author !== 'you' && m.created_at > chatSeen).length;
  useEffect(() => { document.title = `${waiting ? `(${waiting}) ` : ''}CompuSam HQ`; }, [waiting]);
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 20_000);
    return () => clearInterval(t);
  }, [refresh]);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 5000);
    return () => clearTimeout(t);
  }, [toast]);

  const agentsByName = useMemo(() => Object.fromEntries((data?.agents ?? []).map(a => [a.agent, a])), [data?.agents]);
  const ledger = agentsByName.ledger?.stats ?? {};
  const company = data?.company ?? null;
  const goal = Number(company?.monthly_goal ?? 1500);
  const profit = Number(ledger.profit ?? 0);
  const paused = new Set(company?.paused_agents ?? []);
  const onShift = AGENT_NAMES.filter(a => !paused.has(a)).length;
  const alive = AGENT_NAMES.some(a => agentsByName[a]?.last_run_at && Date.now() - new Date(agentsByName[a].last_run_at!).getTime() < 10 * 60000);

  const copy = async (text?: string) => {
    if (!text) return;
    try { await navigator.clipboard.writeText(text); setToast('Copied — paste it in the Wallapop chat'); } catch { setToast('Could not copy — select the text instead'); }
  };

  const answer = async (d: Decision, a: Answer) => {
    if (a === 'takeover' || a === 'own') {
      let text = '';
      if (a === 'own') {
        const raw = window.prompt('Your reply, exactly as it should be sent (max 300 characters):', d.payload.message ?? '');
        if (raw == null || !raw.trim()) return;
        text = raw.trim();
      }
      setBusy(d.id);
      const r = a === 'own' ? await sendOwnReply(d.id, text) : await takeOverChat(d.id);
      setBusy(null);
      if (r.ok) {
        setData(prev => prev ? { ...prev, decisions: prev.decisions.filter(x => x.id !== d.id) } : prev);
        setToast(a === 'own' ? queuedToast(r.wait) : 'The team won’t answer this chat any more');
      }
      refresh();
      return;
    }
    setBusy(d.id);
    // Phase 1: you send messages from your own profile
    if (a === 'approve' && d.payload.message && ['buy', 'repair', 'reply', 'ship'].includes(d.kind)) {
      await copy(d.payload.message);
      if (d.payload.listing?.url) window.open(d.payload.listing.url, '_blank', 'noopener');
    }
    const r = await answerDecision(d.id, a);
    setBusy(null);
    if (r.ok) setData(prev => prev ? { ...prev, decisions: prev.decisions.filter(x => x.id !== d.id) } : prev);
    if (r.ok && a === 'autosend') setToast(queuedToast(r.wait));
    if (!r.ok) setToast(`Didn’t work: ${r.error ?? 'unknown error'}`);
    refresh();
  };

  const unqueue = async (d: Decision) => {
    setBusy(d.id);
    const r = await unqueueDecision(d.id);
    setBusy(null);
    setToast(r.ok ? 'Back on your desk — not sent' : `Didn’t work: ${r.error ?? 'unknown error'}`);
    refresh();
  };

  const ownOffer = async (d: Decision) => {
    const n = d.payload.numbers ?? {};
    const hint = d.kind === 'reply' ? `They asked ${euro(d.payload.their_price)}.` : `Suggested ${euro(n.offer)}, most the team would pay ${euro(n.walk_away)}.`;
    const raw = window.prompt(`Your offer in € — any amount. ${hint}`);
    if (raw == null) return;
    const price = Math.round(Number(raw.replace(',', '.').replace(/[^0-9.]/g, '')));
    if (!(price > 0)) { setToast('That doesn’t look like a price'); return; }
    setBusy(d.id);
    const r = await changeOffer(d.id, price);
    setBusy(null);
    if (r.ok) setToast(`Offer set to €${price} — message updated`);
    refresh();
  };

  const act = async (deal: Deal, action: string, question?: string) => {
    let price: number | undefined;
    if (question) {
      const raw = window.prompt(question);
      if (raw == null) return;
      price = Math.round(Number(raw.replace(',', '.').replace(/[^0-9.]/g, '')));
      if (!(price > 0)) { setToast('That doesn’t look like a price'); return; }
    }
    setBusy(deal.id);
    const r = await dealAction(deal.id, action, price);
    setBusy(null);
    if (r.ok) setToast(action === 'counter' ? 'Closer is drafting a reply — it’ll appear on your desk' : action === 'sold' ? `Sold${r.profit != null ? ` — +€${r.profit}` : ''}` : action === 'undo' ? 'Undone' : 'Saved');
    refresh();
  };

  const togglePause = async (agent: string) => {
    if (!company) return;
    const next = new Set(company.paused_agents ?? []);
    if (next.has(agent)) next.delete(agent); else next.add(agent);
    if (await updateCompany({ paused_agents: [...next] })) refresh();
  };

  return (
    <div className="min-h-full bg-void text-ink font-sans">
      {/* Header */}
      <header className="border-b border-line bg-panel">
        <div className="max-w-7xl mx-auto px-4 sm:px-8 py-3 flex flex-wrap items-center gap-x-6 gap-y-3">
          <button type="button" onClick={onBack} className="flex items-center gap-2 text-ink2 hover:text-ink min-h-[44px]">
            <ArrowLeft size={16} /> Hunt
          </button>
          <div className="flex items-center gap-2.5">
            <div aria-hidden="true" className="w-8 h-8 rounded-lg bg-accent text-void font-display font-bold text-sm flex items-center justify-center">CS</div>
            <div className="font-display font-bold text-lg">CompuSam <span className="text-inksoft font-medium">HQ</span></div>
          </div>
          <nav aria-label="HQ sections" className="flex flex-wrap gap-1">
            {(['desk', 'chat', 'deals', 'team', 'settings'] as Tab[]).map(t => (
              <button key={t} type="button" onClick={() => setTab(t)}
                className={`px-3 py-2 rounded-lg text-sm min-h-[40px] flex items-center gap-1.5 ${tab === t ? 'bg-line text-ink font-semibold' : 'text-ink2 hover:bg-line/50'}`}>
                {t === 'chat' && <MessageSquare size={14} />}
                {TAB_LABEL[t]}{t === 'desk' && data?.decisions.length ? ` (${data.decisions.length})` : ''}
                {t === 'chat' && unread > 0 && <span aria-label={`${unread} new`} className="ml-0.5 min-w-[18px] h-[18px] px-1 rounded-full bg-accent text-void text-[11px] font-bold flex items-center justify-center">{unread}</span>}
              </button>
            ))}
            <button type="button" onClick={onOpenVault} className="px-3 py-2 rounded-lg text-sm min-h-[40px] text-ink2 hover:bg-line/50 flex items-center gap-1.5">
              <Archive size={14} /> Vault
            </button>
          </nav>
          <div className="ml-auto flex flex-wrap items-center gap-3 text-sm text-inksoft">
            <span className="flex items-center gap-1.5">
              <span aria-hidden="true" className={`w-2 h-2 rounded-full ${alive ? 'bg-green-400' : 'bg-amber-400'}`} />
              {alive ? `${onShift} of ${AGENT_NAMES.length} on shift · 24/7` : 'Team not reporting'}
            </span>
            <span>{company?.telegram_chat_id ? 'Telegram linked' : 'Telegram not linked'}</span>
            <button type="button" onClick={refresh} aria-label="Refresh" className="p-2 rounded-lg hover:bg-line/50"><RefreshCw size={14} /></button>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 sm:px-8 py-6 flex flex-col gap-6">
        {!data ? (
          <div className="text-inksoft">Loading HQ…</div>
        ) : !company ? (
          <div className="rounded-xl border border-amber-700 bg-amber-900/20 p-4 text-amber-200">
            CompuSam isn’t set up in the database yet. Run <code>supabase/migrations/2026-12-compusam-agents.sql</code> in Supabase.
          </div>
        ) : (
          <>
            <GoalBar goal={goal} profit={profit} ledger={ledger} alive={alive} />
            {tab === 'desk' && <Desk data={data} agents={agentsByName} busy={busy} onAnswer={answer} onCopy={copy} onOwnOffer={ownOffer} onUnqueue={unqueue} />}
            {tab === 'chat' && <TeamChat company={company} messages={data.chat} agents={agentsByName} look={AGENTS} onChanged={refresh} onToast={setToast} />}
            {tab === 'deals' && <Deals deals={data.deals} busy={busy} onAct={act} />}
            {tab === 'team' && <Team agents={agentsByName} paused={paused} onToggle={togglePause} />}
            {tab === 'settings' && <Settings company={company} searches={data.searches} onSaved={refresh} />}
          </>
        )}
      </main>

      {toast && (
        <div role="status" className="fixed bottom-4 left-1/2 -translate-x-1/2 z-[60] rounded-xl bg-panel border border-line2 px-4 py-3 text-sm shadow-2xl">{toast}</div>
      )}
    </div>
  );
}

// ─── Goal bar ───────────────────────────────────────────────
function GoalBar({ goal, profit, ledger, alive }: { goal: number; profit: number; ledger: AgentStatus['stats']; alive: boolean }) {
  const num = (k: string): number | null => (typeof ledger[k] === 'number' ? (ledger[k] as number) : null);
  const pct = Math.min(100, (profit / goal) * 100);
  const pace = num('pace');
  const flips = num('flips_needed');
  return (
    <section className="flex flex-wrap gap-4">
      <div className="flex-[999_1_520px] min-w-0 rounded-2xl bg-panel border border-line p-5">
        <div className="flex flex-wrap justify-between gap-2 text-xs font-semibold uppercase tracking-wider text-inksoft">
          <span>Monthly goal{num('day') ? ` · day ${num('day')} of ${num('days_in_month')}` : ''}</span>
          <span className="normal-case tracking-normal font-normal">{pace != null ? <>On pace for <b className="text-ink">{euro(pace)}</b></> : alive ? 'Ledger is counting…' : 'Waiting for the team to start'}</span>
        </div>
        <div className="mt-2 font-display font-bold text-4xl">{euro(profit)} <span className="text-inksoft font-medium text-2xl">of {euro(goal)} profit</span></div>
        <div role="img" aria-label={`${Math.round(pct)} percent of the monthly goal`} className="mt-4 h-3 rounded-full bg-line overflow-hidden">
          <div className="h-full bg-green-400" style={{ width: `${pct}%` }} />
        </div>
        <div className="mt-2 text-sm text-inksoft">
          {flips != null && profit < goal
            ? <>{flips} more flip{flips === 1 ? '' : 's'} at about {euro(num('avg_net'))} net, {num('days_left')} days left.</>
            : profit >= goal ? 'Goal reached this month.' : ' '}
        </div>
      </div>
      <div className="flex-[1_1_280px] min-w-0 rounded-2xl bg-panel border border-line p-5 flex flex-col gap-2 text-sm">
        <div className="text-xs font-semibold uppercase tracking-wider text-inksoft">Money at work</div>
        <div className="font-display font-bold text-2xl">{euro(num('stock_value') ?? 0)} <span className="text-inksoft text-sm font-medium">in {num('stock_count') ?? 0} items</span></div>
        <div className="flex justify-between text-ink2"><span>Pipeline ({num('pipeline_deals') ?? 0} deals)</span><span className="text-green-400">+{euro(num('pipeline') ?? 0)}</span></div>
        <div className="flex justify-between text-ink2"><span>Sales this month</span><span>{num('sales') ?? 0}</span></div>
      </div>
    </section>
  );
}

// ─── Desk ───────────────────────────────────────────────────
type DeskFilter = 'all' | 'offers' | 'gems' | 'chats' | 'other' | 'failed';
type DeskSort = 'best' | 'newest' | 'fresh';
const DESK_FILTERS: [DeskFilter, string, (d: Decision) => boolean][] = [
  ['all', 'All', () => true],
  ['offers', 'Offers', d => d.kind === 'buy' || d.kind === 'repair'],
  ['gems', '💎 Hidden gems', d => (d.payload?.gems ?? []).length > 0],
  ['chats', 'Chats', d => d.kind === 'chat' || d.kind === 'reply'],
  ['other', 'Pickups & listings', d => ['pickup_run', 'ship', 'list', 'reprice'].includes(d.kind)],
  ['failed', 'Didn’t send', d => d.send_status === 'failed'],
];
const DESK_SORTS: [DeskSort, string][] = [['best', 'Best first'], ['newest', 'Newest card'], ['fresh', 'Newest listing']];
const minutesSince = (iso?: string | null) => (iso ? (Date.now() - new Date(iso).getTime()) / 60000 : Infinity);
// Same weighting as the Closer: profit, boosted when the listing went up recently
const freshness = (min: number) => (min < 30 ? 1.5 : min < 120 ? 1.25 : min < 720 ? 1 : 0.8);
// A possible price typo is a long shot (the seller will likely correct it): it counts for less
const worth = (d: Decision) => (Number(d.expected_net) || 0) * freshness(minutesSince(d.payload?.listing?.listed_at ?? d.created_at)) * (d.payload?.typo ? 0.3 : 1);
const SORTERS: Record<DeskSort, (a: Decision, b: Decision) => number> = {
  best: (a, b) => worth(b) - worth(a),
  newest: (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
  fresh: (a, b) => minutesSince(a.payload?.listing?.listed_at) - minutesSince(b.payload?.listing?.listed_at),
};
const LOG_FILTERS: [string, string, (e: CsEvent) => boolean][] = [
  ['all', 'All', () => true],
  ['deals', 'Deals found', e => ['scout', 'appraiser', 'fixer'].includes(e.agent)],
  ['offers', 'Offers', e => e.agent === 'closer'],
  ['chats', 'Chats', e => e.agent === 'inbox'],
  ['problems', 'Problems', e => /⚠|failed|hiccup|couldn[’']t|not reporting/i.test(e.message)],
];
// Remembered between visits
function useSaved<T extends string>(key: string, initial: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => (localStorage.getItem(key) as T) || initial);
  return [v, (next: T) => { setV(next); localStorage.setItem(key, next); }];
}
const chip = (on: boolean) => `px-3 min-h-[32px] rounded-full text-xs border ${on ? 'bg-line border-line2 text-ink font-semibold' : 'border-line text-inksoft hover:text-ink hover:border-line2'}`;

function Desk({ data, agents, busy, onAnswer, onCopy, onOwnOffer, onUnqueue }: { data: HQData; agents: Record<string, AgentStatus>; busy: string | null; onAnswer: (d: Decision, a: Answer) => void; onCopy: (t?: string) => void; onOwnOffer: (d: Decision) => void; onUnqueue: (d: Decision) => void }) {
  const [filter, setFilter] = useSaved<DeskFilter>('cs-desk-filter', 'all');
  const [sort, setSort] = useSaved<DeskSort>('cs-desk-sort', 'best');
  const [logFilter, setLogFilter] = useSaved<string>('cs-log-filter', 'all');
  const test = DESK_FILTERS.find(f => f[0] === filter)?.[2] ?? (() => true);
  const shown = useMemo(() => data.decisions.filter(test).sort(SORTERS[sort] ?? SORTERS.best), [data.decisions, filter, sort]); // eslint-disable-line react-hooks/exhaustive-deps
  const logTest = LOG_FILTERS.find(f => f[0] === logFilter)?.[2] ?? (() => true);
  const events = data.events.filter(logTest);
  const closer = agents.closer?.stats ?? {};
  // "Holding new offers: today's limit of 30 is used up (30 sent). …" → the reason, as a sentence
  const holding = typeof closer.holding === 'string' ? closer.holding.replace(/^Holding (new )?offers: /, '').replace(/^./, c => c.toUpperCase()) : null;
  const waitingDeals = typeof closer.shortlisted === 'number' ? closer.shortlisted : null;
  return (
    <section className="flex flex-wrap gap-5 items-start">
      <div className="flex-[999_1_560px] min-w-0 flex flex-col gap-3">
        {holding && (
          <div role="status" className="rounded-2xl border border-amber-700 bg-amber-950/40 p-4 text-sm text-amber-100">
            <b className="text-amber-200">Closer has stopped making new offers.</b> {holding}.{waitingDeals ? ` ${waitingDeals} good deal${waitingDeals === 1 ? ' is' : 's are'} waiting for a spot.` : ''}
          </div>
        )}
        {data.company && <TodayFunnel agents={agents} deals={data.deals} sentRecent={data.sentRecent} limit={data.company.messages_per_day} />}
        <div className="flex flex-wrap justify-between items-baseline gap-2 mt-1">
          <h2 className="font-display text-xl font-bold">Your desk</h2>
          <span className="text-sm text-inksoft">{data.decisions.length} waiting · +{euro(data.decisions.reduce((a, d) => a + (Number(d.expected_net) || 0), 0))} if you approve all</span>
        </div>
        <p className="text-sm text-inksoft -mt-1">Nothing is bought, sent or listed until you tap. “Auto-send” hands the message to your Chrome extension; “Copy & open chat” lets you send it yourself.</p>
        {data.company && <SendQueue company={data.company} queue={data.queue} sentRecent={data.sentRecent} busy={busy} onUnqueue={onUnqueue} />}
        {data.decisions.length > 0 && (
          <div className="flex flex-wrap items-center gap-2" aria-label="Filter your desk">
            {DESK_FILTERS.map(([key, label, f]) => {
              const n = data.decisions.filter(f).length;
              if (key !== 'all' && n === 0) return null;
              return <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)} className={chip(filter === key)}>{label} · {n}</button>;
            })}
            <label className="ml-auto flex items-center gap-2 text-xs text-inksoft">Sort
              <select value={sort} onChange={e => setSort(e.target.value as DeskSort)} className="bg-void border border-line2 rounded-lg px-2 py-1.5 text-ink text-xs">
                {DESK_SORTS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </select>
            </label>
          </div>
        )}
        {data.decisions.length === 0 && (
          <div className="rounded-xl border border-dashed border-line2 p-6 text-center text-inksoft">Nothing waiting. The team will put deals here as they find them.</div>
        )}
        {data.decisions.length > 0 && shown.length === 0 && (
          <div className="rounded-xl border border-dashed border-line2 p-6 text-center text-inksoft">Nothing here. <button type="button" className="text-accent-light underline" onClick={() => setFilter('all')}>Show everything</button></div>
        )}
        {shown.map(d => <DecisionCard key={d.id} d={d} busy={busy === d.id} onAnswer={onAnswer} onCopy={onCopy} onOwnOffer={onOwnOffer} />)}
      </div>
      <aside aria-label="Night shift log" className="flex-[1_1_300px] min-w-0 rounded-2xl bg-panel border border-line p-5">
        <h2 className="font-display text-lg font-bold">Night shift</h2>
        <p className="text-sm text-inksoft mb-3">What the team has been doing.</p>
        <div className="flex flex-wrap gap-1.5 mb-4" aria-label="Filter the log">
          {LOG_FILTERS.map(([key, label]) => (
            <button key={key} type="button" aria-pressed={logFilter === key} onClick={() => setLogFilter(key)} className={chip(logFilter === key)}>{label}</button>
          ))}
        </div>
        {events.length === 0 && <p className="text-sm text-inksoft">{data.events.length ? 'Nothing of this kind lately.' : 'No activity yet.'}</p>}
        <ol className="flex flex-col gap-3">
          {events.map(e => (
            <li key={e.id} className="flex gap-3 text-sm">
              <span className="w-11 flex-none text-inksoft font-display text-xs pt-0.5">{time(e.created_at)}</span>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 font-semibold text-xs"><span aria-hidden="true" className="w-2 h-2 rounded-full" style={{ background: AGENTS[e.agent]?.color ?? '#888' }} />{e.agent[0].toUpperCase() + e.agent.slice(1)}</div>
                <div className="text-ink2 break-words">{e.message}</div>
              </div>
            </li>
          ))}
        </ol>
      </aside>
    </section>
  );
}

// Today, from listing seen to deal agreed: where the day's deals are, and where they stop
function TodayFunnel({ agents, deals, sentRecent, limit }: { agents: Record<string, AgentStatus>; deals: Deal[]; sentRecent: HQData['sentRecent']; limit: number }) {
  const stat = (a: string, k: string) => { const v = agents[a]?.stats?.[k]; return typeof v === 'number' ? v : null; };
  const today = madridDay(new Date());
  const sentByChrome = sentRecent.filter(s => (s.kind === 'buy' || s.kind === 'repair') && s.sent_at && madridDay(s.sent_at) === today).length;
  const steps: { label: string; value: number | null; hint: string }[] = [
    { label: 'Seen', value: stat('scout', 'new_today'), hint: 'new listings' },
    { label: 'Worth it', value: stat('appraiser', 'worth_it_today'), hint: 'cleared your floor' },
    { label: 'Offers sent', value: stat('closer', 'offers_sent_today') ?? sentByChrome, hint: `of ${limit} a day` },
    { label: 'Talking', value: deals.filter(d => d.status === 'negotiating').length, hint: 'sellers answering' },
    { label: 'Agreed', value: deals.filter(d => d.status === 'accepted').length, hint: 'to pick up or buy' },
  ];
  return (
    <div className="rounded-2xl bg-panel border border-line p-4" aria-label="Today">
      <div className="text-xs font-semibold uppercase tracking-wider text-inksoft mb-2">Today</div>
      <ol className="flex flex-wrap items-stretch gap-1.5">
        {steps.map((s, i) => (
          <li key={s.label} className="flex items-center gap-1.5 flex-[1_1_100px] min-w-0">
            <div className="flex-1 min-w-0 rounded-lg bg-void px-3 py-2">
              <div className="font-display font-bold text-lg">{s.value ?? '—'}</div>
              <div className="text-[11px] text-ink2 font-semibold">{s.label}</div>
              <div className="text-[11px] text-inksoft truncate">{s.hint}</div>
            </div>
            {i < steps.length - 1 && <span aria-hidden="true" className="text-inkfaint">›</span>}
          </li>
        ))}
      </ol>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex-1 min-w-[96px] rounded-lg bg-void px-3 py-2">
      <div className="text-[11px] text-inksoft">{label}</div>
      <div className="font-semibold">{value}</div>
    </div>
  );
}

function MessageBox({ label, text, onCopy }: { label: string; text?: string; onCopy: (t?: string) => void }) {
  if (!text) return null;
  return (
    <div className="rounded-lg border border-dashed border-line2 bg-void p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-inksoft">{label}</span>
        <button type="button" onClick={() => onCopy(text)} className="flex items-center gap-1 text-xs text-accent-light hover:text-ink px-2 py-1"><Copy size={12} /> Copy</button>
      </div>
      <p className="text-sm mt-1 whitespace-pre-line">{text}</p>
    </div>
  );
}

// What's waiting for the Chrome extension, and why it isn't moving if it isn't.
function SendQueue({ company, queue, sentRecent, busy, onUnqueue }: { company: Company; queue: Decision[]; sentRecent: HQData['sentRecent']; busy: string | null; onUnqueue: (d: Decision) => void }) {
  const today = madridDay(new Date());
  const sentToday = sentRecent.filter(s => s.sent_at && madridDay(s.sent_at) === today);
  const offersToday = sentToday.filter(s => s.kind === 'buy' || s.kind === 'repair').length;
  if (queue.length === 0 && sentToday.length === 0) return null;
  const offersQueued = queue.some(q => q.kind === 'buy' || q.kind === 'repair');
  const wait = queueWait(company, offersToday, offersQueued && queue.every(q => q.kind === 'buy' || q.kind === 'repair') ? 'buy' : 'chat');
  return (
    <div className="rounded-2xl border border-line bg-panel p-4 flex flex-col gap-3" aria-label="Sending queue">
      <div className="flex flex-wrap justify-between items-baseline gap-2">
        <h3 className="font-display font-bold flex items-center gap-2"><Bot size={16} /> Sending queue</h3>
        <span className="text-sm text-inksoft">{queue.length} waiting · {sentToday.length} sent today · {offersToday}/{company.messages_per_day} new offers</span>
      </div>
      {queue.length > 0 && (
        <p className={`text-sm rounded-lg px-3 py-2 ${wait ? 'bg-amber-950/40 border border-amber-800 text-amber-200' : 'bg-green-950/30 border border-green-900 text-green-300'}`}>
          {wait ? <>On hold: {wait}.</> : <>Sending now: one message about every minute, replies first.</>}
        </p>
      )}
      {queue.length > 0 && (
        <ul className="flex flex-col divide-y divide-line">
          {queue.map(q => (
            <li key={q.id} className="py-2 flex items-center gap-3">
              <span className="text-[11px] font-semibold uppercase tracking-wider px-2 py-0.5 rounded" style={{ background: `${KIND_COLOR[q.kind]}22`, color: KIND_COLOR[q.kind] }}>{KIND_LABEL[q.kind]}</span>
              <div className="min-w-0 flex-1">
                <div className="text-sm truncate">{q.payload?.snipe ? '🎯 ' : ''}{q.payload?.listing?.title ?? q.title}</div>
                <div className="text-xs text-inksoft truncate">“{q.payload?.message}”{q.decided_at ? ` · queued ${time(q.decided_at)}` : ''}</div>
              </div>
              <button type="button" disabled={busy === q.id} onClick={() => onUnqueue(q)} className="shrink-0 min-h-[36px] px-3 rounded-lg border border-line2 text-xs text-ink2 hover:text-ink disabled:opacity-50">
                Back to desk
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// Hidden gems: why this deal may be better than it looks (server/compusam/valuation.js)
const GEM_BADGE: Record<string, [string, string]> = {
  misspelled: ['🔤 Misspelled ad', 'The product name is misspelled, so buyers searching the usual name may never see it'],
  vague: ['🔎 Vague title', 'The title doesn’t name the model; the description does. Few buyers will find it'],
  typo: ['💥 Price typo?', 'The price looks like a typo. Offered at the asking price; never sent by itself'],
  clueless: ['💎 Seller may not know its value', 'The description suggests the seller doesn’t know what it’s worth (e.g. it was someone else’s)'],
  quiet: ['👀 Few views', 'Few people have seen it, so few competing buyers'],
  hot: ['🔥 Going fast', 'Many people saved it already: it will go soon'],
  cut: ['📉 Price cut', 'The seller has already lowered the price: they want it gone'],
  extras: ['🎁 Extras', 'Comes with extras that resell too'],
};

function DecisionCard({ d, busy, onAnswer, onCopy, onOwnOffer }: { d: Decision; busy: boolean; onAnswer: (d: Decision, a: Answer) => void; onCopy: (t?: string) => void; onOwnOffer: (d: Decision) => void }) {
  const p = d.payload ?? {};
  const n = p.numbers ?? {};
  const approveLabel = {
    buy: `Copy & open chat · ${euro(n.offer)}`, repair: `Copy & open chat · ${euro(n.offer)}`, reply: 'Copy & open chat', pickup_run: 'Book the run',
    ship: 'Copy & open chat', list: 'I’ve listed it', reprice: `Dropped to ${euro(p.to)}`, chat: p.message ? 'I replied myself' : 'Done',
  }[d.kind];
  const net = d.expected_net != null ? (d.kind === 'pickup_run' ? `saves ~${euro(d.expected_net)}` : p.typo ? `+${euro(d.expected_net)} if the price is real` : `+${euro(d.expected_net)} net`) : null;
  const isOffer = d.kind === 'buy' || d.kind === 'repair';
  // How far under the going price it's listed, and what's left if the seller won't come down
  const under = isOffer && n.market && n.asking ? Math.round((1 - Number(n.asking) / Number(n.market)) * 100) : null;
  const atAsking = isOffer && !p.snipe && !p.typo && n.asking != null && n.resale != null && n.costs != null ? Math.round(Number(n.resale) - Number(n.costs) - Number(n.asking)) : null;
  return (
    <article className={`rounded-2xl bg-panel border border-line p-4 sm:p-5 flex flex-col gap-3 ${busy ? 'opacity-60' : ''}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-[11px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-md text-void" style={{ background: KIND_COLOR[d.kind] }}>{KIND_LABEL[d.kind]}</span>
        <span className="text-sm text-ink2">from <b className="text-ink">{d.agent[0].toUpperCase() + d.agent.slice(1)}</b></span>
        {p.listing?.city && <span className="text-sm text-inksoft">{p.listing.city}{p.km != null ? ` · ${p.km} km` : ''}</span>}
        {p.listing?.listed_at && (d.kind === 'buy' || d.kind === 'repair') ? (
          // How long the listing has been up: the fresh ones are the ones that sell
          <span className={`text-sm ${Date.now() - new Date(p.listing.listed_at).getTime() < 3600000 ? 'text-green-400 font-semibold' : 'text-inksoft'}`}>
            posted {ago(p.listing.listed_at)}
          </span>
        ) : <span className="text-sm text-inksoft">{ago(d.created_at)}</span>}
        {p.snipe && <span title="Posted minutes ago and still well worth it at the asking price: offering full price so nobody beats you to it" className="text-[11px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-md bg-green-400/15 text-green-300 border border-green-700">🎯 Full-price snipe</span>}
        {under != null && under >= 10 && <span className="text-[11px] font-semibold px-2 py-0.5 rounded-md bg-line text-ink2">{under}% under market</span>}
        {(p.gems ?? []).map(g => GEM_BADGE[g] && (
          <span key={g} title={GEM_BADGE[g][1]} className={`text-[11px] font-semibold px-2 py-0.5 rounded-md border ${g === 'typo' ? 'bg-amber-400/15 text-amber-200 border-amber-700' : 'bg-accent/15 text-accent-light border-accent/40'}`}>{GEM_BADGE[g][0]}</span>
        ))}
        {net && <span className="ml-auto font-display font-bold text-lg text-green-400">{net}</span>}
      </div>
      <div className="flex gap-3">
        {p.listing?.image && <img src={p.listing.image} alt="" className="w-16 h-16 rounded-lg object-cover flex-none bg-void" />}
        <div className="min-w-0">
          <div className="font-display font-semibold">{d.title}</div>
          {d.summary && <div className="text-sm text-inksoft mt-0.5">{d.summary}</div>}
        </div>
      </div>
      {d.send_status === 'failed' && d.send_error && (
        <div className="rounded-lg border border-amber-700 bg-amber-950/40 p-3 text-sm text-amber-200">Auto-send didn’t work last time: {d.send_error}</div>
      )}
      {(p.warnings ?? []).length > 0 && (
        <div className="rounded-lg border border-red-700 bg-red-950/40 p-3 text-sm text-red-200 flex flex-col gap-1">
          {(p.warnings ?? []).map(w => <div key={w}>{w}</div>)}
        </div>
      )}
      {(d.kind === 'buy' || d.kind === 'repair') && (
        <div className="flex flex-wrap gap-2">
          <Stat label="Asking" value={euro(n.asking)} />
          <Stat label={p.custom_offer ? 'Your own offer' : 'Your offer'} value={euro(n.offer)} />
          <Stat label="Most you pay" value={euro(n.walk_away)} />
          <Stat label="Resells at" value={euro(n.resale)} />
        </div>
      )}
      {atAsking != null && (
        <div className={`text-sm -mt-1 ${atAsking > 0 ? 'text-inksoft' : 'text-amber-300'}`}>
          If they won’t come down: <b className={atAsking > 0 ? 'text-ink2' : ''}>{atAsking >= 0 ? '+' : '−'}{euro(Math.abs(atAsking))}</b> at the asking price.
        </div>
      )}
      {p.repair && <div className="text-sm text-amber-300">Fix: {p.repair.defect} · part ~{euro(p.repair.part_cost)} · ~{p.repair.minutes} min · difficulty {p.repair.difficulty}/5</div>}
      {d.kind === 'pickup_run' && (
        <ol className="flex flex-col gap-2">
          {(p.stops ?? []).map((s, i) => (
            <li key={s.deal_id} className="rounded-lg bg-void p-3 text-sm">
              <div className="flex flex-wrap justify-between gap-2"><b>{i + 1}. {s.eta_label} — {s.city || '?'}</b><span className="text-inksoft">{s.km} km</span></div>
              <div className="text-ink2">{s.title}</div>
              <div className="flex flex-wrap gap-2 mt-2">
                <button type="button" onClick={() => onCopy(s.message)} className="flex items-center gap-1 text-xs text-accent-light px-2 py-1 rounded border border-line2"><Copy size={12} /> Copy message</button>
                {s.url && <a href={s.url} target="_blank" rel="noopener noreferrer" className="flex items-center gap-1 text-xs text-accent-light px-2 py-1 rounded border border-line2"><ExternalLink size={12} /> Open chat</a>}
              </div>
            </li>
          ))}
        </ol>
      )}
      {d.kind === 'list' && (
        <>
          <div className="flex flex-wrap gap-2"><Stat label="List at" value={euro(p.price)} /><Stat label="Accept down to" value={euro(p.floor_price)} /></div>
          <MessageBox label="Title" text={p.title} onCopy={onCopy} />
          <MessageBox label="Description" text={p.description} onCopy={onCopy} />
          {p.photos && <div className="text-sm text-inksoft">Photos: {p.photos.join(' · ')}</div>}
        </>
      )}
      {d.kind === 'chat' && (
        <div className="flex flex-col gap-1.5 text-sm">
          {p.their && <div className="rounded-lg bg-void p-3"><span className="text-inksoft">{p.side === 'selling' ? 'Buyer' : 'Seller'}:</span> “{p.their}”</div>}
          {p.why && <div className="text-amber-300">Why you: {p.why}</div>}
        </div>
      )}
      {d.kind !== 'list' && d.kind !== 'pickup_run' && (d.kind !== 'chat' || p.message) && <MessageBox label={d.kind === 'chat' ? (p.own_words ? 'Your reply' : 'Suggested reply') : d.kind === 'reply' ? 'Draft reply' : 'Draft message'} text={p.message} onCopy={onCopy} />}
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={busy} onClick={() => onAnswer(d, 'approve')} className="min-h-[44px] px-4 rounded-xl bg-accent hover:bg-accent-light text-void font-bold flex items-center gap-2 disabled:opacity-50">
          <Check size={16} /> {approveLabel}
        </button>
        <button type="button" disabled={busy} onClick={() => onAnswer(d, 'skip')} className="min-h-[44px] px-4 rounded-xl border border-line2 text-ink2 hover:bg-line/50 flex items-center gap-2 disabled:opacity-50">
          <SkipForward size={16} /> {d.kind === 'ship' ? 'Pick up instead' : 'Skip'}
        </button>
        {['buy', 'repair', 'reply', 'ship', 'chat'].includes(d.kind) && p.message && (
          <button type="button" disabled={busy} onClick={() => onAnswer(d, 'autosend')} className="min-h-[44px] px-4 rounded-xl border border-accent text-accent-light hover:bg-accent/10 flex items-center gap-2 disabled:opacity-50">
            <Bot size={16} /> {d.kind === 'chat' ? 'Send this reply' : 'Auto-send'}
          </button>
        )}
        {d.kind === 'chat' && (
          <>
            <button type="button" disabled={busy} onClick={() => onAnswer(d, 'own')} className="min-h-[44px] px-4 rounded-xl border border-line2 text-ink2 hover:bg-line/50 flex items-center gap-2 disabled:opacity-50">
              <MessageSquare size={16} /> Write my own
            </button>
            <button type="button" disabled={busy} onClick={() => onAnswer(d, 'takeover')} className="min-h-[44px] px-4 rounded-xl border border-line2 text-ink2 hover:bg-line/50 flex items-center gap-2 disabled:opacity-50">
              <Hand size={16} /> I’ll handle this chat
            </button>
          </>
        )}
        {['buy', 'repair', 'reply'].includes(d.kind) && (
          <button type="button" disabled={busy} onClick={() => onOwnOffer(d)} className="min-h-[44px] px-4 rounded-xl border border-line2 text-ink2 hover:bg-line/50 flex items-center gap-2 disabled:opacity-50">
            <Pencil size={16} /> Change offer
          </button>
        )}
        {p.listing?.url && <a href={p.listing.url} target="_blank" rel="noopener noreferrer" className="min-h-[44px] px-3 rounded-xl text-inksoft hover:text-ink flex items-center gap-1.5 text-sm"><ExternalLink size={14} /> {d.kind === 'chat' ? 'Chat' : 'Listing'}</a>}
      </div>
    </article>
  );
}

// ─── Deals ──────────────────────────────────────────────────
const STAGES: { title: string; statuses: string[] }[] = [
  { title: 'Offered', statuses: ['offered', 'negotiating'] },
  { title: 'Agreed', statuses: ['accepted'] },
  { title: 'In hand', statuses: ['repairing', 'ready'] },
  { title: 'Listed', statuses: ['listed'] },
  { title: 'Closed (30 days)', statuses: ['sold', 'lost'] },
];

function Deals({ deals, busy, onAct }: { deals: Deal[]; busy: string | null; onAct: (d: Deal, action: string, question?: string) => void }) {
  return (
    <section className="flex flex-col gap-3">
      <div>
        <h2 className="font-display text-xl font-bold">Deals</h2>
        <p className="text-sm text-inksoft">The steps only you can report: the seller’s answer, buying, repairing, selling.</p>
      </div>
      <div className="flex gap-4 overflow-x-auto pb-2">
        {STAGES.map(stage => {
          const list = deals.filter(d => stage.statuses.includes(d.status));
          return (
            <div key={stage.title} className="w-72 flex-none flex flex-col gap-2">
              <div className="text-xs font-semibold uppercase tracking-wider text-inksoft">{stage.title} · {list.length}</div>
              {list.length === 0 && <div className="rounded-xl border border-dashed border-line2 p-4 text-sm text-inksoft">None</div>}
              {list.map(d => <DealCard key={d.id} d={d} busy={busy === d.id} onAct={onAct} />)}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function DealCard({ d, busy, onAct }: { d: Deal; busy: boolean; onAct: (d: Deal, action: string, question?: string) => void }) {
  const btn = 'min-h-[40px] px-3 rounded-lg text-sm border border-line2 hover:bg-line/50 disabled:opacity-50';
  const logistics = { pickup: 'Pickup booked', ship: 'Buying with shipping', run_proposed: 'Run on your desk', ship_proposed: 'Shipping on your desk', manual: 'You arrange it' }[d.logistics ?? ''] ?? 'Dispatch is planning';
  return (
    <article className={`rounded-xl bg-panel border border-line p-3 flex flex-col gap-2 text-sm ${busy ? 'opacity-60' : ''}`}>
      <div className="font-semibold leading-snug">{d.listing?.title ?? 'Listing'}</div>
      <div className="text-inksoft">
        {d.kind === 'repair' ? 'Repair · ' : ''}{d.status === 'sold' ? `Sold ${euro(d.sold_price)}` : d.status === 'lost' ? `Lost — ${d.lost_reason ?? ''}` : `${d.agreed_price ? `Agreed ${euro(d.agreed_price)}` : `Offer ${euro(d.offer_price)}`} · max ${euro(d.walk_away_price)}`}
        {d.status === 'listed' && ` · listed at ${euro(d.listed_price)}`}
      </div>
      {d.expected_net != null && !['sold', 'lost'].includes(d.status) && <div className="text-green-400">+{euro(d.expected_net)} expected</div>}
      {d.status === 'accepted' && <div className="text-ink2">{logistics}</div>}
      <div className="flex flex-wrap gap-2">
        {['offered', 'negotiating'].includes(d.status) && <>
          <button type="button" disabled={busy} className={btn} onClick={() => onAct(d, 'accepted')}>Seller accepted</button>
          <button type="button" disabled={busy} className={btn} onClick={() => onAct(d, 'counter', 'What price did the seller ask for? (€)')}>Seller countered…</button>
          <button type="button" disabled={busy} className={btn} onClick={() => onAct(d, 'lost')}>Seller said no</button>
          <button type="button" disabled={busy} className={btn} onClick={() => onAct(d, 'undo')}>↩ Not sent</button>
        </>}
        {d.status === 'accepted' && <>
          <button type="button" disabled={busy} className={btn} onClick={() => onAct(d, 'bought', `How much did you pay? (€)`)}>Bought it…</button>
          <button type="button" disabled={busy} className={btn} onClick={() => onAct(d, 'lost')}>Fell through</button>
          <button type="button" disabled={busy} className={btn} onClick={() => onAct(d, 'undo')}>↩ Undo</button>
        </>}
        {d.status === 'repairing' && <button type="button" disabled={busy} className={btn} onClick={() => onAct(d, 'repaired')}>Repaired</button>}
        {d.status === 'listed' && <button type="button" disabled={busy} className={btn} onClick={() => onAct(d, 'sold', 'What did it sell for? (€)')}>Sold…</button>}
        {d.listing?.url && <a href={d.listing.url} target="_blank" rel="noopener noreferrer" className="min-h-[40px] px-2 flex items-center text-inksoft hover:text-ink" aria-label="Open listing"><ExternalLink size={14} /></a>}
      </div>
    </article>
  );
}

// ─── Team ───────────────────────────────────────────────────
function Team({ agents, paused, onToggle }: { agents: Record<string, AgentStatus>; paused: Set<string>; onToggle: (a: string) => void }) {
  return (
    <section className="flex flex-col gap-3">
      <div>
        <h2 className="font-display text-xl font-bold">The team</h2>
        <p className="text-sm text-inksoft">Eight employees, one job each. Pause anyone and the rest keep going.</p>
      </div>
      <div className="flex flex-wrap gap-4">
        {AGENT_NAMES.map(name => {
          const meta = AGENTS[name];
          const s = agents[name];
          const isPaused = paused.has(name);
          const stale = !s?.last_run_at || Date.now() - new Date(s.last_run_at).getTime() > 10 * 60000;
          return (
            <article key={name} className="flex-[1_1_280px] min-w-0 rounded-2xl bg-panel border border-line p-4 flex flex-col gap-3">
              <div className="flex items-center gap-3">
                <div aria-hidden="true" className="w-11 h-11 rounded-xl flex items-center justify-center font-display font-bold text-void" style={{ background: meta.color }}>{name.slice(0, 2).replace(/^./, c => c.toUpperCase())}</div>
                <div>
                  <div className="font-display font-bold">{name[0].toUpperCase() + name.slice(1)} <span className="text-inksoft font-normal">· {meta.role}</span></div>
                  <div className="text-xs text-inksoft">Last ran {ago(s?.last_run_at ?? null)}</div>
                </div>
              </div>
              <p className="text-sm text-ink2">{meta.job}</p>
              {Array.isArray(s?.stats?.hot) && (s.stats.hot as string[]).length > 0 && (
                <p className="text-xs text-inksoft -mt-1">Scanned most often now: <span className="text-ink2">{(s.stats.hot as string[]).join(', ')}</span></p>
              )}
              <div className="flex gap-2">
                {meta.stats.map(([key, label]) => (
                  <div key={key} className="flex-1 rounded-lg bg-void px-3 py-2">
                    <div className="font-display font-bold text-lg">{s?.stats?.[key] != null && !Array.isArray(s.stats[key]) ? String(s.stats[key]) : '—'}</div>
                    <div className="text-[11px] text-inksoft">{label}</div>
                  </div>
                ))}
              </div>
              {s?.last_error && <div className="text-xs text-red-300 break-words">Last error: {s.last_error}</div>}
              <div className="flex items-center gap-2 border-t border-line pt-3">
                <span aria-hidden="true" className={`w-2 h-2 rounded-full flex-none ${isPaused ? 'bg-inkfaint' : stale ? 'bg-amber-400' : 'bg-green-400'}`} />
                <span className="flex-1 min-w-0 text-sm text-ink2 truncate">{isPaused ? 'Paused by you' : stale ? 'Not reporting' : s?.status_line ?? 'Working'}</span>
                <button type="button" onClick={() => onToggle(name)} className="min-h-[40px] px-3 rounded-lg border border-line2 text-sm flex items-center gap-1.5 hover:bg-line/50">
                  {isPaused ? <><Play size={14} /> Resume</> : <><Pause size={14} /> Pause</>}
                </button>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}

// ─── Settings ───────────────────────────────────────────────
function extensionStatus(c: Company): string {
  if (!c.ext_seen_at) return 'Chrome extension not connected yet: everything comes to your desk until it is.';
  const mins = Math.round((Date.now() - new Date(c.ext_seen_at).getTime()) / 60000);
  if (mins > 10) return `Chrome extension last seen ${mins < 120 ? `${mins} min` : `${Math.round(mins / 60)} h`} ago: offers come to your desk until it’s back.`;
  return c.ext_live ? 'Chrome extension connected and sending for real.' : 'Chrome extension connected in dry-run mode: messages are filled in, not sent.';
}

const FIELDS: { key: keyof Company; label: string; hint: string; step?: number }[] = [
  { key: 'monthly_goal', label: 'Monthly profit goal (€)', hint: 'What Ledger measures the month against' },
  { key: 'min_net_flip', label: 'Profit floor per flip (€)', hint: 'Appraiser ignores anything below this' },
  { key: 'min_net_repair', label: 'Profit floor per repair (€)', hint: 'Repairs take your time — keep this higher' },
  { key: 'max_buy_price', label: 'Most you pay for one item (€)', hint: '' },
  { key: 'max_stock_value', label: 'Most money CompuSam ties up (€)', hint: 'Deals a seller agreed to, until they sell. Offers that are only sent don’t count, and a “yes” that would go past this comes to you. Your older Vault stock doesn’t count' },
  { key: 'messages_per_day', label: 'New offers sent per day', hint: 'Counts offers that actually went out, by your Chrome or by you. Cards waiting on your desk and ones you skip don’t count. Replies and follow-ups are unlimited' },
  { key: 'sell_floor_pct', label: 'Lowest selling price (share)', hint: '0.9 = the team may come down 10% from your listed price', step: 0.01 },
  { key: 'max_pickup_km', label: 'Pickup radius (km)', hint: 'Further away → buy with shipping' },
  { key: 'sell_costs', label: 'Cost per resale (€)', hint: 'Cleaning, packaging, a listing bump' },
  { key: 'pickup_cost', label: 'Cost per pickup (€)', hint: 'Fuel / transport' },
  { key: 'ship_buy_cost', label: 'Cost when buying shipped (€)', hint: 'Shipping + buyer protection' },
  { key: 'quiet_start_hour', label: 'Quiet hours start (0–23)', hint: 'Nothing is sent and no pings (except €100+ deals) between these hours. Same start and end = no quiet hours' },
  { key: 'quiet_end_hour', label: 'Quiet hours end (0–23)', hint: '' },
  { key: 'home_lat', label: 'Home latitude', hint: 'Where pickup runs start', step: 0.0001 },
  { key: 'home_lng', label: 'Home longitude', hint: '', step: 0.0001 },
];

function Settings({ company, searches, onSaved }: { company: Company; searches: Search[]; onSaved: () => void }) {
  const [form, setForm] = useState<Record<string, string>>(() => Object.fromEntries(FIELDS.map(f => [f.key, String(company[f.key] ?? '')])));
  const [saved, setSaved] = useState(false);
  const [newSearch, setNewSearch] = useState({ keyword: '', kind: 'flip' as 'flip' | 'repair', min: '', max: '' });

  const save = async () => {
    const patch: Partial<Company> = {};
    for (const f of FIELDS) {
      const v = Number(form[f.key]);
      if (Number.isFinite(v)) (patch as Record<string, number>)[f.key] = v;
    }
    if (await updateCompany(patch)) { setSaved(true); setTimeout(() => setSaved(false), 2500); onSaved(); }
  };

  const add = async () => {
    if (!newSearch.keyword.trim()) return;
    const ok = await addSearch({
      keyword: newSearch.keyword.trim().toLowerCase(), kind: newSearch.kind,
      min_price: newSearch.min ? Number(newSearch.min) : null, max_price: newSearch.max ? Number(newSearch.max) : null,
    });
    if (ok) { setNewSearch({ keyword: '', kind: 'flip', min: '', max: '' }); onSaved(); }
  };

  const input = 'w-full mt-1 bg-void border border-line2 rounded-lg px-3 py-2 text-ink focus:outline-none focus:border-accent';
  return (
    <section className="flex flex-wrap gap-5 items-start">
      <div className="flex-[999_1_520px] min-w-0 rounded-2xl bg-panel border border-line p-5">
        <h2 className="font-display text-xl font-bold">House rules</h2>
        <p className="text-sm text-inksoft mb-4">Every employee follows these.</p>
        <div className="grid gap-4" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))' }}>
          {FIELDS.map(f => (
            <label key={f.key} className="text-sm">
              <span className="text-ink2">{f.label}</span>
              <input type="number" step={f.step ?? 1} className={input} value={form[f.key]} onChange={e => setForm(prev => ({ ...prev, [f.key]: e.target.value }))} />
              {f.hint && <span className="text-xs text-inksoft">{f.hint}</span>}
            </label>
          ))}
        </div>
        <button type="button" onClick={save} className="mt-5 min-h-[44px] px-5 rounded-xl bg-accent hover:bg-accent-light text-void font-bold">{saved ? 'Saved' : 'Save rules'}</button>
      </div>

      <div className="flex-[1_1_320px] min-w-0 flex flex-col gap-5">
        <div className="rounded-2xl bg-panel border border-line p-5 text-sm">
          <h2 className="font-display text-lg font-bold flex items-center gap-2"><Send size={16} /> Telegram</h2>
          {company.telegram_chat_id ? (
            <>
              <p className="text-ink2 mt-2">Linked. Deals and decisions arrive in your Telegram chat with Approve / Skip buttons.</p>
              <button type="button" onClick={async () => { if (await updateCompany({ telegram_chat_id: null })) onSaved(); }} className="mt-3 min-h-[40px] px-3 rounded-lg border border-line2 hover:bg-line/50">Unlink</button>
            </>
          ) : (
            <ol className="list-decimal pl-5 mt-2 flex flex-col gap-1.5 text-ink2">
              <li>In Telegram, open <b>@BotFather</b>, send <code>/newbot</code>, and copy the token it gives you.</li>
              <li>In Railway › wallapop-hunter-api › Variables, add <code>TELEGRAM_BOT_TOKEN</code> with that token.</li>
              <li>Open your new bot and send: <code className="text-accent-light">/start {company.telegram_link_code}</code></li>
            </ol>
          )}
        </div>

        <div className="rounded-2xl bg-panel border border-line p-5 text-sm">
          <h2 className="font-display text-lg font-bold flex items-center gap-2"><Bot size={16} /> Autopilot</h2>
          <p className="text-ink2 mt-2">{extensionStatus(company)}</p>
          <label className="flex items-start gap-2 mt-3">
            <input type="checkbox" className="w-4 h-4 mt-0.5 accent-violet-500" checked={company.inbox_autopilot ?? true} onChange={async e => { if (await updateCompany({ inbox_autopilot: e.target.checked })) onSaved(); }} />
            <span><b>The team runs my inbox</b><br /><span className="text-inksoft">Answers sellers and buyers within your limits, follows up, and sends you only what needs you.</span></span>
          </label>
          <label className="flex items-start gap-2 mt-3">
            <input type="checkbox" className="w-4 h-4 mt-0.5 accent-violet-500" checked={company.autopilot_offers ?? true} onChange={async e => { if (await updateCompany({ autopilot_offers: e.target.checked })) onSaved(); }} />
            <span><b>Send new offers without asking</b><br /><span className="text-inksoft">Up to {company.messages_per_day} sent a day. Offers with a ⚠ risk flag still come to you.</span></span>
          </label>
        </div>

        <div className="rounded-2xl bg-panel border border-line p-5 text-sm">
          <h2 className="font-display text-lg font-bold flex items-center gap-2"><Bot size={16} /> Auto-send (Chrome extension)</h2>
          <p className="text-ink2 mt-2">The CompuSam extension reads your Wallapop inbox for the team and sends their replies and offers from your own logged-in Wallapop in Chrome, one at a time (outside quiet hours, if you set any). It starts in dry-run mode (fills the message, doesn’t send).</p>
          <div className="mt-3 text-xs text-inksoft">Extension key — paste it into the extension once:</div>
          <div className="mt-1 flex gap-2">
            <code className="flex-1 min-w-0 truncate rounded-lg bg-void border border-line2 px-3 py-2">{company.send_key ? `${company.send_key.slice(0, 6)}…${company.send_key.slice(-4)}` : '—'}</code>
            <button type="button" onClick={async () => { if (company.send_key) { await navigator.clipboard.writeText(company.send_key); } }} className="min-h-[40px] px-3 rounded-lg border border-line2 hover:bg-line/50 flex items-center gap-1"><Copy size={14} /> Copy</button>
            <button type="button" onClick={async () => { if (window.confirm('Make a new key? The extension stops working until you paste the new one.') && await updateCompany({ send_key: (crypto.randomUUID() + crypto.randomUUID()).replace(/-/g, '') })) onSaved(); }} className="min-h-[40px] px-3 rounded-lg border border-line2 hover:bg-line/50">New key</button>
          </div>
        </div>

        <div className="rounded-2xl bg-panel border border-line p-5 text-sm">
          <h2 className="font-display text-lg font-bold">Scout’s searches</h2>
          <p className="text-inksoft mb-3">Flip = resell as is. Repair = broken, for Fixer.</p>
          <ul className="flex flex-col gap-1.5 max-h-80 overflow-y-auto pr-1">
            {searches.map(s => (
              <li key={s.id} className="flex items-center gap-2">
                <input type="checkbox" checked={s.active} aria-label={`Search ${s.keyword} active`} onChange={async () => { if (await updateSearch(s.id, { active: !s.active })) onSaved(); }} className="w-4 h-4 accent-violet-500" />
                <span className={`flex-1 min-w-0 truncate ${s.active ? '' : 'text-inksoft line-through'}`}>{s.keyword}</span>
                <span className="text-xs text-inksoft">{s.kind}{s.min_price != null || s.max_price != null ? ` · ${s.min_price ?? 0}–${s.max_price ?? '∞'}€` : ''}</span>
                <button type="button" aria-label={`Delete search ${s.keyword}`} onClick={async () => { if (window.confirm(`Delete the search “${s.keyword}”?`) && await deleteSearch(s.id)) onSaved(); }} className="p-1.5 text-inksoft hover:text-red-300"><Trash2 size={14} /></button>
              </li>
            ))}
          </ul>
          <div className="mt-3 flex flex-wrap gap-2 items-end">
            <label className="flex-[1_1_140px]"><span className="text-xs text-inksoft">Keyword</span><input className={input} value={newSearch.keyword} onChange={e => setNewSearch(p => ({ ...p, keyword: e.target.value }))} placeholder="iphone 13 pro" /></label>
            <label className="w-24"><span className="text-xs text-inksoft">Kind</span>
              <select className={input} value={newSearch.kind} onChange={e => setNewSearch(p => ({ ...p, kind: e.target.value as 'flip' | 'repair' }))}><option value="flip">flip</option><option value="repair">repair</option></select>
            </label>
            <label className="w-20"><span className="text-xs text-inksoft">Min €</span><input type="number" className={input} value={newSearch.min} onChange={e => setNewSearch(p => ({ ...p, min: e.target.value }))} /></label>
            <label className="w-20"><span className="text-xs text-inksoft">Max €</span><input type="number" className={input} value={newSearch.max} onChange={e => setNewSearch(p => ({ ...p, max: e.target.value }))} /></label>
            <button type="button" onClick={add} className="min-h-[42px] px-3 rounded-lg bg-accent text-void font-bold flex items-center gap-1"><Plus size={14} /> Add</button>
          </div>
        </div>
      </div>
    </section>
  );
}
