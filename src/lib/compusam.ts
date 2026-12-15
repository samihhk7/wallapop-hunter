// CompuSam HQ data. Reads go straight to Supabase (row-level security keeps them to
// your own rows); anything that sets the team in motion — answering a decision,
// "seller said yes", "sold" — goes through the API so the server runs the same
// code it runs for Telegram.
import { supabase } from './supabase';
import { reportDbError } from './db';

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:3001';

export const AGENT_NAMES = ['scout', 'appraiser', 'fixer', 'closer', 'inbox', 'dispatch', 'lister', 'ledger'] as const;
export type AgentName = typeof AGENT_NAMES[number];

export interface Company {
  owner_id: string;
  monthly_goal: number;
  min_net_flip: number;
  min_net_repair: number;
  max_buy_price: number;
  max_stock_value: number;
  home_label: string;
  home_lat: number;
  home_lng: number;
  max_pickup_km: number;
  messages_per_day: number;
  sell_costs: number;
  pickup_cost: number;
  ship_buy_cost: number;
  paused_agents: string[];
  quiet_start_hour: number;
  quiet_end_hour: number;
  telegram_chat_id: string | null;
  telegram_link_code: string;
  send_key?: string | null;
  autopilot_offers?: boolean;     // offers go out by themselves (risk-flagged ones still come to you)
  inbox_autopilot?: boolean;      // the team answers your Wallapop chats
  sell_floor_pct?: number;        // selling: lowest price as a share of the listed price
  ext_seen_at?: string | null;    // the Chrome extension last checked in
  ext_live?: boolean;             // …sending for real (not dry run)
  orders?: Orders;                // standing orders from the team chat
}

// Standing orders given in the team chat (server/compusam/orders.js)
export interface OrderItem { text: string; at?: string }
export interface Orders {
  avoid?: OrderItem[];            // listings that mention it are skipped
  inbox?: OrderItem[];            // the Inbox keeps these in mind
  focus?: OrderItem[];            // matching searches scanned twice as often
  added_searches?: { id: string; keyword: string; at?: string }[];
}

// The team chat: you and the employees
export interface AppliedOrder { ok: boolean; agent: string; label: string; undone?: boolean; undo?: boolean }
// A listing shown in the team chat, with Offer buttons
export interface ChatListing {
  listing_id: string | null; decision_id: string | null; title: string; price: number | null; image: string | null; url: string | null;
  city: string | null; offer: number | null; net: number | null; state: string | null;
}
export interface ChatMessage {
  id: number;
  author: string;                 // 'you' or an employee
  text: string;
  data: { applied?: AppliedOrder[]; kind?: string; listings?: ChatListing[]; choices?: string[] } | null;
  cost_usd: number;
  created_at: string;
}

export interface Numbers { asking?: number; offer?: number; walk_away?: number; resale?: number; costs?: number; net?: number; comparables?: number; market?: number }
export interface Stop { deal_id: string; title: string; city: string; km: number; url: string; eta: string; eta_label: string; message: string }
export interface DecisionPayload {
  listing?: { url?: string; title?: string; price?: number; image?: string; city?: string; listed_at?: string };
  numbers?: Numbers;
  logistics?: string;
  km?: number | null;
  repair?: { defect: string; part_cost: number; minutes: number; difficulty: number } | null;
  confidence?: string;
  message?: string;
  stops?: Stop[];
  total_km?: number;
  minutes?: number;
  start?: string;
  shipping_instead?: number;
  price?: number;
  floor_price?: number;
  title?: string;
  description?: string;
  photos?: string[];
  from?: number;
  to?: number;
  days?: number;
  action?: string;
  their_price?: number;
  expected_net?: number;
  warnings?: string[];
  custom_offer?: boolean;
  snipe?: boolean;          // offered the full asking price to win a fresh deal
  typo?: boolean;           // a possible price typo: offered the asking price, never auto-sent
  gems?: string[];          // hidden-gem signals: misspelled, vague, typo, clueless, quiet, hot, cut, extras
  // chat cards
  conv_hash?: string;
  side?: 'buying' | 'selling';
  their?: string | null;
  why?: string | null;
  own_words?: boolean;
}

export interface Decision {
  id: string;
  kind: 'buy' | 'repair' | 'reply' | 'pickup_run' | 'ship' | 'list' | 'reprice' | 'chat';
  agent: string;
  deal_id: string | null;
  title: string;
  summary: string | null;
  payload: DecisionPayload;
  expected_net: number | null;
  status: string;
  created_at: string;
  send_status?: string | null;
  send_error?: string | null;
  decided_at?: string | null;
  sent_at?: string | null;
}

export interface Deal {
  id: string;
  kind: 'flip' | 'repair';
  status: string;
  offer_price: number | null;
  agreed_price: number | null;
  walk_away_price: number | null;
  resale_price: number | null;
  expected_net: number | null;
  logistics: string | null;
  listed_price: number | null;
  sold_price: number | null;
  lost_reason: string | null;
  updated_at: string;
  listing: { title: string; url: string; image: string | null; city: string | null; price: number } | null;
}

export interface AgentStatus {
  agent: string;
  status_line: string | null;
  stats: Record<string, number | string | null | string[] | { model: string; avgProfit: number; sold: number }[]>;
  last_run_at: string | null;
  last_ok_at: string | null;
  last_error: string | null;
}

export interface CsEvent { id: number; agent: string; message: string; created_at: string }

export interface Search { id: string; keyword: string; kind: 'flip' | 'repair'; min_price: number | null; max_price: number | null; active: boolean; last_run_at: string | null }

export interface HQData {
  company: Company | null;
  decisions: Decision[];
  queue: Decision[];                                   // approved, waiting for the Chrome extension
  sentRecent: Pick<Decision, 'kind' | 'sent_at'>[];    // sent by the extension in the last 24 h
  deals: Deal[];
  agents: AgentStatus[];
  events: CsEvent[];
  searches: Search[];
  chat: ChatMessage[];                                 // team chat, oldest first
}

async function userId(): Promise<string | null> {
  const { data } = await supabase.auth.getSession();
  return data.session?.user.id ?? null;
}

export async function loadHQ(): Promise<HQData> {
  const uid = await userId();
  if (!uid) return { company: null, decisions: [], queue: [], sentRecent: [], deals: [], agents: [], events: [], searches: [], chat: [] };

  const loaded = await supabase.from('compusam_company').select('*').maybeSingle();
  const companyError = loaded.error;
  let company = loaded.data;
  if (companyError) reportDbError('loadCompany', companyError);
  if (!company && !companyError) {
    // First visit: open the company with the default house rules
    const { data, error } = await supabase.from('compusam_company').insert({ owner_id: uid }).select().single();
    if (error) reportDbError('saveCompany', error);
    company = data;
  }

  const monthAgo = new Date(Date.now() - 30 * 86400000).toISOString();
  const dayAgo = new Date(Date.now() - 86400000).toISOString();
  const [decisions, queue, sentRecent, deals, agents, events, searches, chat] = await Promise.all([
    supabase.from('compusam_decisions').select('*').eq('status', 'pending').order('created_at', { ascending: false }).limit(60),
    supabase.from('compusam_decisions').select('*').eq('status', 'approved').eq('send_status', 'queued').order('decided_at', { ascending: true }).limit(40),
    supabase.from('compusam_decisions').select('kind, sent_at').eq('send_status', 'sent').gte('sent_at', dayAgo).limit(500),
    supabase.from('compusam_deals').select('*, listing:compusam_listings(title, url, image, city, price)')
      .or(`status.not.in.(sold,lost),updated_at.gte."${monthAgo}"`).order('updated_at', { ascending: false }).limit(150),
    supabase.from('compusam_agent_status').select('*'),
    supabase.from('compusam_events').select('id, agent, message, created_at').order('created_at', { ascending: false }).limit(40),
    supabase.from('compusam_searches').select('*').order('kind').order('keyword'),
    supabase.from('compusam_chat').select('*').order('created_at', { ascending: false }).limit(80),
  ]);
  for (const [ctx, r] of [['loadDecisions', decisions], ['loadQueue', queue], ['loadSent', sentRecent], ['loadDeals', deals], ['loadAgents', agents], ['loadEvents', events], ['loadSearches', searches], ['loadChat', chat]] as const) {
    if (r.error) reportDbError(ctx, r.error);
  }
  return {
    company: (company as Company) ?? null,
    decisions: (decisions.data as Decision[]) ?? [],
    queue: (queue.data as Decision[]) ?? [],
    sentRecent: (sentRecent.data as HQData['sentRecent']) ?? [],
    deals: (deals.data as Deal[]) ?? [],
    agents: (agents.data as AgentStatus[]) ?? [],
    events: (events.data as CsEvent[]) ?? [],
    searches: (searches.data as Search[]) ?? [],
    chat: ((chat.data as ChatMessage[]) ?? []).reverse(),
  };
}

async function callApi(path: string, body: unknown): Promise<{ ok: boolean; error?: string; [k: string]: unknown }> {
  const { data: { session } } = await supabase.auth.getSession();
  try {
    const resp = await fetch(`${API_URL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token}` },
      body: JSON.stringify(body),
    });
    const json = await resp.json().catch(() => ({ ok: false, error: `HTTP ${resp.status}` }));
    if (!resp.ok || !json.ok) reportDbError('saveCompusamAction', { message: json.error || `HTTP ${resp.status}` });
    return json;
  } catch (e) {
    reportDbError('saveCompusamAction', { message: e instanceof Error ? e.message : 'Network error' });
    return { ok: false, error: 'network' };
  }
}

export const answerDecision = (id: string, answer: 'approve' | 'skip' | 'autosend') =>
  callApi(`/api/compusam/decisions/${id}`, { answer });

// "Back to desk": take a queued message out of the Chrome extension's queue
export const unqueueDecision = (id: string) => callApi(`/api/compusam/decisions/${id}/unqueue`, {});

// Why the queue isn't moving, in plain words (null = sending). Same rules as the
// server's queueWait (server/compusam/actions.js).
const madridHour = () => Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: 'Europe/Madrid' }).format(new Date()));
export const madridDay = (iso: string | Date) => new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Europe/Madrid' });
export function queueWait(c: Company, offersToday: number, kind: string = 'buy'): string | null {
  const seen = c.ext_seen_at && Date.now() - Date.parse(c.ext_seen_at) < 10 * 60000;
  if (!seen) return 'the Chrome extension isn’t running: messages go out once Chrome is open with the extension on';
  if (!c.ext_live) return 'the extension is in dry run: it fills messages in but doesn’t send them';
  const h = madridHour();
  const quiet = c.quiet_start_hour > c.quiet_end_hour ? h >= c.quiet_start_hour || h < c.quiet_end_hour : h >= c.quiet_start_hour && h < c.quiet_end_hour;
  if (quiet) return `quiet hours: messages go out at ${String(c.quiet_end_hour).padStart(2, '0')}:00`;
  if (['buy', 'repair'].includes(kind) && offersToday >= c.messages_per_day) return `today’s new-offer limit is reached (${offersToday}/${c.messages_per_day}): offers go out tomorrow, replies still go`;
  return null;
}

// Chat cards: "I'll handle this chat" (the team stops answering it), or your own words
export const takeOverChat = (id: string) => callApi(`/api/compusam/decisions/${id}/takeover`, {});
export const sendOwnReply = (id: string, text: string) => callApi(`/api/compusam/decisions/${id}/reply`, { text });

// Your own offer on a card — any amount, lower or higher than suggested
export const changeOffer = (id: string, price: number) =>
  callApi(`/api/compusam/decisions/${id}/offer`, { price });

// Team chat: write to the team (the right employee answers and carries out
// orders); undo an order it carried out
export const sendTeamChat = (text: string) =>
  callApi('/api/compusam/chat', { text }) as Promise<{ ok: boolean; error?: string; messages?: ChatMessage[]; spend?: number }>;
// The Offer buttons on a listing card in the chat (no AI): send = queue it for your Chrome now
export const offerFromChat = (body: { listing_id: string | null; decision_id: string | null; price: number | null; send: boolean; title: string }) =>
  callApi('/api/compusam/chat/offer', body) as Promise<{ ok: boolean; error?: string; messages?: ChatMessage[] }>;
export const undoTeamOrder = (id: number, index: number) =>
  callApi('/api/compusam/chat/undo', { id, index }) as Promise<{ ok: boolean; error?: string; messages?: ChatMessage[] }>;

export const dealAction = (id: string, action: string, price?: number) =>
  callApi(`/api/compusam/deals/${id}`, { action, price });

export async function updateCompany(patch: Partial<Company>): Promise<boolean> {
  const uid = await userId();
  const { error } = await supabase.from('compusam_company').update({ ...patch, updated_at: new Date().toISOString() }).eq('owner_id', uid);
  if (error) { reportDbError('saveCompany', error); return false; }
  return true;
}

export async function addSearch(s: Pick<Search, 'keyword' | 'kind' | 'min_price' | 'max_price'>): Promise<boolean> {
  const uid = await userId();
  const { error } = await supabase.from('compusam_searches').insert({ ...s, owner_id: uid });
  if (error) { reportDbError('saveSearch', error); return false; }
  return true;
}

export async function updateSearch(id: string, patch: Partial<Search>): Promise<boolean> {
  const { error } = await supabase.from('compusam_searches').update(patch).eq('id', id);
  if (error) { reportDbError('saveSearch', error); return false; }
  return true;
}

export async function deleteSearch(id: string): Promise<boolean> {
  const { error } = await supabase.from('compusam_searches').delete().eq('id', id);
  if (error) { reportDbError('deleteSearch', error); return false; }
  return true;
}
