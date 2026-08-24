import { supabase } from './supabase';

// ─── TYPES ─────────────────────────────────────────────────
export interface SearchTab {
  tab_id: string;
  name: string;
  keyword: string;
  must_include: string;
  min_price: string;
  max_price: string;
  depth: number;
  deep_scan: boolean;
  search_mode: 'relevance' | 'newest';
  view_mode: string;
  items: any[];
  last_scan: number;
  sort_order: number;
}

export interface HistoryItem {
  url: string;
  title: string;
  first_price: number;
  last_price: number;
  lowest_price: number;
  first_seen: number;
  last_seen: number;
  keywords: string[];
  is_sold: boolean;
  price_drops: { date: number; old: number; new: number }[];
}

export interface WatchlistItem {
  url: string;
  title: string;
  price: string;
  image: string;
  status: 'inbox' | 'negotiating' | 'bought';
  added_at: number;
}

export interface ScanLog {
  keyword: string;
  timestamp: number;
  items_found: number;
  price_drops: any[];
}

export interface UserSettings {
  scan_settings: Record<string, any>;
  seller_blacklist: string[];
  visited_urls: string[];
  weight_price: number;
  weight_freshness: number;
  weight_demand: number;
}

// ─── SEARCH TABS ────────────────────────────────────────────

export async function loadSearchTabs(): Promise<SearchTab[]> {
  const { data, error } = await supabase
    .from('search_tabs')
    .select('*')
    .order('sort_order', { ascending: true });
  if (error) { console.error('loadSearchTabs', error); return []; }
  return (data || []).map(row => ({
    tab_id: row.tab_id,
    name: row.name,
    keyword: row.keyword,
    must_include: row.must_include,
    min_price: row.min_price,
    max_price: row.max_price,
    depth: row.depth,
    deep_scan: row.deep_scan,
    search_mode: row.search_mode,
    view_mode: row.view_mode,
    items: row.items || [],
    last_scan: row.last_scan || 0,
    sort_order: row.sort_order || 0,
  }));
}

export async function saveSearchTabs(tabs: SearchTab[]): Promise<void> {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return;

  const rows = tabs.map((tab, i) => ({
    user_id: user.id,
    tab_id: tab.tab_id,
    name: tab.name,
    keyword: tab.keyword,
    must_include: tab.must_include,
    min_price: tab.min_price,
    max_price: tab.max_price,
    depth: tab.depth,
    deep_scan: tab.deep_scan,
    search_mode: tab.search_mode,
    view_mode: tab.view_mode,
    items: tab.items,
    last_scan: tab.last_scan,
    sort_order: i,
    updated_at: new Date().toISOString(),
  }));

  const { error } = await supabase
    .from('search_tabs')
    .upsert(rows, { onConflict: 'user_id,tab_id' });
  if (error) console.error('saveSearchTabs', error);

  // Delete tabs that were removed (not in the current list)
  const keepIds = tabs.map(t => t.tab_id);
  await supabase
    .from('search_tabs')
    .delete()
    .eq('user_id', user.id)
    .not('tab_id', 'in', `(${keepIds.map(id => `'${id}'`).join(',')})`);
}

// ─── HISTORY ────────────────────────────────────────────────

export async function loadHistory(): Promise<Record<string, HistoryItem>> {
  const { data, error } = await supabase
    .from('history_items')
    .select('*');
  if (error) { console.error('loadHistory', error); return {}; }
  const result: Record<string, HistoryItem> = {};
  for (const row of data || []) {
    result[row.url] = {
      url: row.url,
      title: row.title,
      first_price: row.first_price,
      last_price: row.last_price,
      lowest_price: row.lowest_price,
      first_seen: row.first_seen,
      last_seen: row.last_seen,
      keywords: row.keywords || [],
      is_sold: row.is_sold,
      price_drops: row.price_drops || [],
    };
  }
  return result;
}

export async function batchUpsertHistory(items: Record<string, HistoryItem>): Promise<void> {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return;

  const rows = Object.values(items).map(h => ({
    user_id: user.id,
    url: h.url,
    title: h.title,
    first_price: h.first_price,
    last_price: h.last_price,
    lowest_price: h.lowest_price,
    first_seen: h.first_seen,
    last_seen: h.last_seen,
    keywords: h.keywords,
    is_sold: h.is_sold,
    price_drops: h.price_drops,
    updated_at: new Date().toISOString(),
  }));

  if (rows.length === 0) return;

  // Upsert in batches of 100 to avoid request size limits
  for (let i = 0; i < rows.length; i += 100) {
    const batch = rows.slice(i, i + 100);
    const { error } = await supabase
      .from('history_items')
      .upsert(batch, { onConflict: 'user_id,url' });
    if (error) console.error('batchUpsertHistory', error);
  }
}

// ─── WATCHLIST ───────────────────────────────────────────────

export async function loadWatchlist(): Promise<WatchlistItem[]> {
  const { data, error } = await supabase
    .from('watchlist')
    .select('*')
    .order('added_at', { ascending: true });
  if (error) { console.error('loadWatchlist', error); return []; }
  return (data || []).map(row => ({
    url: row.url,
    title: row.title,
    price: row.price,
    image: row.image,
    status: row.status,
    added_at: row.added_at,
  }));
}

export async function upsertWatchlistItem(item: WatchlistItem): Promise<void> {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return;

  const { error } = await supabase
    .from('watchlist')
    .upsert({ user_id: user.id, ...item }, { onConflict: 'user_id,url' });
  if (error) console.error('upsertWatchlistItem', error);
}

export async function removeWatchlistItem(url: string): Promise<void> {
  const { error } = await supabase
    .from('watchlist')
    .delete()
    .eq('url', url);
  if (error) console.error('removeWatchlistItem', error);
}

// ─── SCAN LOGS ───────────────────────────────────────────────

export async function loadScanLogs(): Promise<ScanLog[]> {
  const { data, error } = await supabase
    .from('scan_logs')
    .select('*')
    .order('timestamp', { ascending: false })
    .limit(50);
  if (error) { console.error('loadScanLogs', error); return []; }
  return (data || []).map(row => ({
    keyword: row.keyword,
    timestamp: row.timestamp,
    items_found: row.items_found,
    price_drops: row.price_drops || [],
  }));
}

export async function addScanLog(log: ScanLog): Promise<void> {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return;

  const { error } = await supabase.from('scan_logs').insert({
    user_id: user.id,
    keyword: log.keyword,
    timestamp: log.timestamp,
    items_found: log.items_found,
    price_drops: log.price_drops,
  });
  if (error) console.error('addScanLog', error);
}

// ─── VAULT ───────────────────────────────────────────────────

export async function loadVaultItems(): Promise<any[]> {
  const { data, error } = await supabase
    .from('vault_items')
    .select('*')
    .order('created_at', { ascending: false });
  if (error) { console.error('loadVaultItems', error); return []; }
  return (data || []).map(row => ({
    id: row.id,
    description: row.description,
    date: row.date,
    quarter: row.quarter,
    units: row.units,
    purchasePrice: row.purchase_price,
    parts: row.parts,
    resellPrice: row.resell_price,
    profit: row.profit,
    status: row.status,
    wallapopUrl: row.wallapop_url,
    notes: row.notes,
  }));
}

export async function addVaultItem(item: any): Promise<{ success: boolean }> {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { success: false };

  const price = parseFloat(item.price?.replace(/[^0-9,.]/g, '').replace(',', '.') || '0');
  const { error } = await supabase.from('vault_items').insert({
    user_id: user.id,
    description: item.title,
    wallapop_url: item.url,
    purchase_price: price,
    resell_price: price,
    status: 'Pending',
    date: new Date().toLocaleDateString('es-ES'),
    quarter: `${new Date().getFullYear()}-Q${Math.ceil((new Date().getMonth() + 1) / 3)}`,
    units: 1,
  });
  return { success: !error };
}

// ─── USER SETTINGS ───────────────────────────────────────────

export async function loadUserSettings(): Promise<Partial<UserSettings>> {
  const { data, error } = await supabase
    .from('user_settings')
    .select('*')
    .single();
  if (error || !data) return {};
  return {
    scan_settings: data.scan_settings,
    seller_blacklist: data.seller_blacklist || [],
    visited_urls: data.visited_urls || [],
    weight_price: data.weight_price,
    weight_freshness: data.weight_freshness,
    weight_demand: data.weight_demand,
  };
}

export async function saveUserSettings(settings: Partial<UserSettings>): Promise<void> {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return;

  const { error } = await supabase
    .from('user_settings')
    .upsert({ user_id: user.id, ...settings, updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
  if (error) console.error('saveUserSettings', error);
}
