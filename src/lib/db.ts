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
  is_reserved: boolean;
  price_drops: { date: number; old: number; new: number }[];
}

export interface WatchlistItem {
  url: string;
  title: string;
  price: string;
  image: string;
  status: 'inbox' | 'negotiating' | 'bought';
  added_at: number;
  note?: string;
  tag?: string;
  // Snapshot of Hunter's scored data at the moment this was pinned — carried
  // through to the Vault record if this item is later moved to "Bought".
  hunter_score?: number;
  seller_rating?: number;
  seller_reviews?: number;
  views?: number;
  likes?: number;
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
  mobile_quick_search: Record<string, any>;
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
  if (error) { console.error('saveSearchTabs', error); return; }

  // Delete tabs that were removed (not in the current list). Guarded against ever
  // running with an empty/failed payload: an empty `keepIds` turns the `.not(...in...)`
  // filter into a vacuous "not in ()", which PostgREST/Postgres treats as true for
  // every row — i.e. it would delete ALL of this user's tabs. That's exactly what
  // happens if tabs ever load back empty on a slow/failed request right after page
  // load, since the app's local state then falls back to one blank default tab and
  // this function gets called with just that. The app also never legitimately calls
  // this with zero tabs (closing the last tab is blocked in the UI), so skipping the
  // delete step whenever the list is empty is always safe.
  const keepIds = tabs.map(t => t.tab_id).filter(Boolean);
  if (keepIds.length === 0) return;
  const { error: deleteError } = await supabase
    .from('search_tabs')
    .delete()
    .eq('user_id', user.id)
    .not('tab_id', 'in', `(${keepIds.map(id => `'${id}'`).join(',')})`);
  if (deleteError) console.error('saveSearchTabs delete', deleteError);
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
      is_reserved: row.is_reserved,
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
    is_reserved: h.is_reserved,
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
    note: row.note || '',
    tag: row.tag || '',
    hunter_score: row.hunter_score ?? undefined,
    seller_rating: row.seller_rating ?? undefined,
    seller_reviews: row.seller_reviews ?? undefined,
    views: row.views ?? undefined,
    likes: row.likes ?? undefined,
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
    // Hunter context captured at the moment this was bought — carried through so
    // the Vault record remembers *why* it looked like a good buy, not just the price.
    image: row.image || '',
    hunterScore: row.hunter_score ?? null,
    sellerRating: row.seller_rating ?? null,
    sellerReviews: row.seller_reviews ?? null,
    views: row.views ?? null,
    likes: row.likes ?? null,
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
    image: item.image || null,
    hunter_score: item.hunterScore ?? null,
    seller_rating: item.sellerRating ?? null,
    seller_reviews: item.sellerReviews ?? null,
    views: item.views ?? null,
    likes: item.likes ?? null,
  });
  return { success: !error };
}

export async function saveVaultItems(items: any[]): Promise<void> {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return;

  const toRow = (item: any) => ({
    user_id: user.id,
    id: item.id || undefined,
    description: item.description || '',
    date: item.date || '',
    quarter: item.quarter || '',
    units: parseInt(item.units) || 1,
    purchase_price: parseFloat(item.purchasePrice) || 0,
    parts: parseFloat(item.parts || item.partsPrice) || 0,
    resell_price: parseFloat(item.resellPrice || item.expectedResellPrice) || 0,
    profit: parseFloat(item.profit) || 0,
    status: item.status || 'Pending',
    wallapop_url: item.wallapopUrl || item.url || null,
    notes: item.notes || null,
    image: item.image || null,
    hunter_score: item.hunterScore ?? null,
    seller_rating: item.sellerRating ?? null,
    seller_reviews: item.sellerReviews ?? null,
    views: item.views ?? null,
    likes: item.likes ?? null,
    updated_at: new Date().toISOString(),
  });

  const rows = items.map(toRow);
  for (let i = 0; i < rows.length; i += 50) {
    const batch = rows.slice(i, i + 50);
    const { error } = await supabase
      .from('vault_items')
      .upsert(batch, { onConflict: 'id' });
    if (error) console.error('saveVaultItems', error);
  }
}

export async function insertVaultItem(item: any): Promise<any> {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;

  const { data, error } = await supabase.from('vault_items').insert({
    user_id: user.id,
    description: item.description || '',
    date: item.date || '',
    quarter: item.quarter || '',
    units: parseInt(item.units) || 1,
    purchase_price: parseFloat(item.purchasePrice) || 0,
    parts: parseFloat(item.parts || item.partsPrice) || 0,
    resell_price: parseFloat(item.resellPrice || item.expectedResellPrice) || 0,
    profit: parseFloat(item.profit) || 0,
    status: item.status || 'Pending',
    wallapop_url: item.wallapopUrl || null,
    notes: item.notes || null,
  }).select().single();
  if (error) { console.error('insertVaultItem', error); return null; }
  return { ...item, id: data?.id };
}

export async function updateVaultItem(id: string, updates: any): Promise<void> {
  const patch: any = { updated_at: new Date().toISOString() };
  if (updates.description !== undefined) patch.description = updates.description;
  if (updates.date !== undefined) patch.date = updates.date;
  if (updates.quarter !== undefined) patch.quarter = updates.quarter;
  if (updates.units !== undefined) patch.units = parseInt(updates.units) || 1;
  if (updates.purchasePrice !== undefined) patch.purchase_price = parseFloat(updates.purchasePrice) || 0;
  if (updates.parts !== undefined) patch.parts = parseFloat(updates.parts) || 0;
  if (updates.partsPrice !== undefined) patch.parts = parseFloat(updates.partsPrice) || 0;
  if (updates.resellPrice !== undefined) patch.resell_price = parseFloat(updates.resellPrice) || 0;
  if (updates.expectedResellPrice !== undefined) patch.resell_price = parseFloat(updates.expectedResellPrice) || 0;
  if (updates.profit !== undefined) patch.profit = parseFloat(updates.profit) || 0;
  if (updates.status !== undefined) patch.status = updates.status;
  if (updates.notes !== undefined) patch.notes = updates.notes;

  const { error } = await supabase.from('vault_items').update(patch).eq('id', id);
  if (error) console.error('updateVaultItem', error);
}

export async function deleteVaultItem(id: string): Promise<void> {
  const { error } = await supabase.from('vault_items').delete().eq('id', id);
  if (error) console.error('deleteVaultItem', error);
}

export async function deleteAllVaultItems(): Promise<void> {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return;
  const { error } = await supabase.from('vault_items').delete().eq('user_id', user.id);
  if (error) console.error('deleteAllVaultItems', error);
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
    mobile_quick_search: data.mobile_quick_search || {},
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
