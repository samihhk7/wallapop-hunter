import { supabase } from './supabase';

// ─── ERROR REPORTING ───────────────────────────────────────
// Every failed read/write used to go to console.error only, so the UI kept showing
// optimistic state that silently never saved (see PROJECT_CHECKPOINT incident 3).
// Failures now go through reportDbError(), which still logs to the console AND
// notifies any subscriber (App shows a banner), so a failed save is visible.

export interface DbError { context: string; message: string; at: number }
type DbErrorListener = (e: DbError) => void;
const dbErrorListeners = new Set<DbErrorListener>();

export function onDbError(listener: DbErrorListener): () => void {
  dbErrorListeners.add(listener);
  return () => { dbErrorListeners.delete(listener); };
}

export function reportDbError(context: string, error: { message?: string } | null | undefined): void {
  console.error(context, error);
  const e: DbError = { context, message: error?.message || 'Unknown database error', at: Date.now() };
  dbErrorListeners.forEach(fn => { try { fn(e); } catch { /* a broken listener must not break saving */ } });
}

// The signed-in user's id from the locally stored session. supabase.auth.getUser()
// makes a network round-trip to Supabase Auth on every call, and every save used
// to call it. Row-level security still checks the JWT on the server either way.
async function currentUserId(): Promise<string | null> {
  const { data } = await supabase.auth.getSession();
  return data.session?.user.id ?? null;
}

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
  if (error) { reportDbError('loadSearchTabs', error); return []; }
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
  const userId = await currentUserId();
  if (!userId) return;

  const rows = tabs.map((tab, i) => ({
    user_id: userId,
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
  if (error) reportDbError('saveSearchTabs', error);
  // No delete-orphans step here on purpose: diffing against whatever tab list
  // happens to be in THIS save call is unsafe with more than one browser tab/window
  // of the app open — an older window's stale (shorter) local list would delete
  // tabs a newer window just opened. Deletions are explicit only, via
  // deleteSearchTab(), fired when the user actually closes a tab.
}

export async function deleteSearchTab(tabId: string): Promise<void> {
  const userId = await currentUserId();
  if (!userId) return;
  const { error } = await supabase
    .from('search_tabs')
    .delete()
    .eq('user_id', userId)
    .eq('tab_id', tabId);
  if (error) reportDbError('deleteSearchTab', error);
}

// ─── HISTORY ────────────────────────────────────────────────

const toHistoryItem = (row: any): HistoryItem => ({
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
});

// Pages through the whole table. A plain select('*') only ever returned the first
// 1,000 rows (Supabase's default API row cap), so past 1,000 tracked listings the
// rest silently never loaded — and a listing that didn't load looked "new" the next
// time it was seen, overwriting its first price and price-drop log.
// Paging by however many rows each request actually returned (not an assumed page
// size) keeps this correct even if the project's max-rows setting is changed.
export async function loadHistory(): Promise<Record<string, HistoryItem>> {
  const result: Record<string, HistoryItem> = {};
  let from = 0;
  for (;;) {
    const { data, error } = await supabase
      .from('history_items')
      .select('*')
      .order('id', { ascending: true })
      .range(from, from + 999);
    if (error) { reportDbError('loadHistory', error); break; }
    if (!data || data.length === 0) break;
    for (const row of data) result[row.url] = toHistoryItem(row);
    from += data.length;
  }
  return result;
}

// Saves only the history rows passed in (callers pass what changed, not the whole
// history). insertOnly: true is for listings seen for the first time — if a row for
// that url already exists in the database (e.g. a load failed half-way), it is left
// untouched instead of having its first price and drop log overwritten.
export async function upsertHistoryItems(items: HistoryItem[], opts: { insertOnly?: boolean } = {}): Promise<void> {
  if (items.length === 0) return;
  const userId = await currentUserId();
  if (!userId) return;

  const rows = items.map(h => ({
    user_id: userId,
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

  // Batches of 100 to stay well under request size limits
  for (let i = 0; i < rows.length; i += 100) {
    const batch = rows.slice(i, i + 100);
    const { error } = await supabase
      .from('history_items')
      .upsert(batch, { onConflict: 'user_id,url', ignoreDuplicates: !!opts.insertOnly });
    if (error) reportDbError('upsertHistoryItems', error);
  }
}

// ─── WATCHLIST ───────────────────────────────────────────────

export async function loadWatchlist(): Promise<WatchlistItem[]> {
  const { data, error } = await supabase
    .from('watchlist')
    .select('*')
    .order('added_at', { ascending: true });
  if (error) { reportDbError('loadWatchlist', error); return []; }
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
  const userId = await currentUserId();
  if (!userId) return;

  const { error } = await supabase
    .from('watchlist')
    .upsert({ user_id: userId, ...item }, { onConflict: 'user_id,url' });
  if (error) reportDbError('upsertWatchlistItem', error);
}

export async function removeWatchlistItem(url: string): Promise<void> {
  const { error } = await supabase
    .from('watchlist')
    .delete()
    .eq('url', url);
  if (error) reportDbError('removeWatchlistItem', error);
}

// ─── SCAN LOGS ───────────────────────────────────────────────

export async function loadScanLogs(): Promise<ScanLog[]> {
  const { data, error } = await supabase
    .from('scan_logs')
    .select('*')
    .order('timestamp', { ascending: false })
    .limit(50);
  if (error) { reportDbError('loadScanLogs', error); return []; }
  return (data || []).map(row => ({
    keyword: row.keyword,
    timestamp: row.timestamp,
    items_found: row.items_found,
    price_drops: row.price_drops || [],
  }));
}

export async function addScanLog(log: ScanLog): Promise<void> {
  const userId = await currentUserId();
  if (!userId) return;

  const { error } = await supabase.from('scan_logs').insert({
    user_id: userId,
    keyword: log.keyword,
    timestamp: log.timestamp,
    items_found: log.items_found,
    price_drops: log.price_drops,
  });
  if (error) reportDbError('addScanLog', error);
}

// ─── VAULT ───────────────────────────────────────────────────

// Every Vault item needs its id from the moment it exists. Items created without
// one were sent to the upsert below with no id: mixed into a batch with saved rows
// that made Postgres reject the whole batch (null primary key), and on their own
// they were inserted again on every autosave — duplicates — because the local copy
// never learned the id the database had generated.
export function newVaultId(): string {
  return crypto.randomUUID();
}

// Safety net for any code path that still hands over an item without an id: give it
// one ON THE OBJECT ITSELF (the same object React state holds), so the next save
// reuses that id instead of inserting a duplicate.
function ensureVaultId(item: any): string {
  if (!item.id) item.id = newVaultId();
  return item.id;
}

export async function loadVaultItems(): Promise<any[]> {
  const { data, error } = await supabase
    .from('vault_items')
    .select('*')
    .order('created_at', { ascending: false });
  if (error) { reportDbError('loadVaultItems', error); return []; }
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
    // Lot details (multi-unit purchases). Columns added by
    // supabase/migrations/2026-12-compusam-foundations.sql
    lotId: row.lot_id || '',
    lotName: row.lot_name || '',
    vendor: row.vendor || '',
    lotDate: row.lot_date || '',
    lotTotalAmount: row.lot_total_amount ?? undefined,
  }));
}

export async function addVaultItem(item: any): Promise<{ success: boolean }> {
  const userId = await currentUserId();
  if (!userId) return { success: false };

  const price = parseFloat(item.price?.replace(/[^0-9,.]/g, '').replace(',', '.') || '0');
  const { error } = await supabase.from('vault_items').insert({
    id: newVaultId(),
    user_id: userId,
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
  if (error) reportDbError('addVaultItem', error);
  return { success: !error };
}

// Upserts the given items (by id). Never deletes: removing a Vault item is explicit
// via deleteVaultItem()/deleteVaultItems(). Throws if any batch fails, so the
// caller can show it.
export async function saveVaultItems(items: any[]): Promise<void> {
  const userId = await currentUserId();
  if (!userId) return;

  const toRow = (item: any) => {
    const hasLot = !!(item.lotId || item.lotName || item.vendor || item.lotDate || item.lotTotalAmount != null);
    return {
      user_id: userId,
      id: ensureVaultId(item),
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
      // Only sent when the item actually has lot details, so items without them
      // keep saving even before the lot columns migration has been run.
      ...(hasLot ? {
        lot_id: item.lotId || null,
        lot_name: item.lotName || null,
        vendor: item.vendor || null,
        lot_date: item.lotDate || null,
        lot_total_amount: item.lotTotalAmount ?? null,
      } : {}),
      updated_at: new Date().toISOString(),
    };
  };

  const rows = items.map(toRow);
  let firstError: { message?: string } | null = null;
  for (let i = 0; i < rows.length; i += 50) {
    const batch = rows.slice(i, i + 50);
    const { error } = await supabase
      .from('vault_items')
      .upsert(batch, { onConflict: 'id' });
    if (error) { reportDbError('saveVaultItems', error); firstError = firstError || error; }
  }
  if (firstError) throw new Error(firstError.message || 'Saving the Vault failed');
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
  if (error) reportDbError('updateVaultItem', error);
}

export async function deleteVaultItem(id: string): Promise<boolean> {
  const { error } = await supabase.from('vault_items').delete().eq('id', id);
  if (error) { reportDbError('deleteVaultItem', error); return false; }
  return true;
}

export async function deleteVaultItems(ids: string[]): Promise<boolean> {
  let ok = true;
  for (let i = 0; i < ids.length; i += 100) {
    const { error } = await supabase.from('vault_items').delete().in('id', ids.slice(i, i + 100));
    if (error) { reportDbError('deleteVaultItems', error); ok = false; }
  }
  return ok;
}

export async function deleteAllVaultItems(): Promise<boolean> {
  const userId = await currentUserId();
  if (!userId) return false;
  const { error } = await supabase.from('vault_items').delete().eq('user_id', userId);
  if (error) { reportDbError('deleteAllVaultItems', error); return false; }
  return true;
}

// ─── USER SETTINGS ───────────────────────────────────────────

export async function loadUserSettings(): Promise<Partial<UserSettings>> {
  // maybeSingle: a brand-new account has no settings row yet — that's not an error.
  const { data, error } = await supabase
    .from('user_settings')
    .select('*')
    .maybeSingle();
  if (error) { reportDbError('loadUserSettings', error); return {}; }
  if (!data) return {};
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
  const userId = await currentUserId();
  if (!userId) return;

  const { error } = await supabase
    .from('user_settings')
    .upsert({ user_id: userId, ...settings, updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
  if (error) reportDbError('saveUserSettings', error);
}
