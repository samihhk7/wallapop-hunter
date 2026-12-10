import { useState, useMemo, useEffect, useRef, useCallback, lazy, Suspense } from 'react';
import {
  Crosshair, Crown, Settings, X, Menu, Eye, EyeOff, Star, Radar, Loader2, Pause, Plus, LogOut,
  Zap, Target, Euro, Clock, Search, Trash2, Pin, History, Coffee, ArrowUp, ArrowDown,
  Bell, Scale, Command,
} from 'lucide-react';
import { supabase } from '../lib/supabase';
import * as db from '../lib/db';
import { computeHunterScores, liveAgeMinutes, detectProductType } from '../lib/scoring';

// Lazy-loaded: recharts (HistoryPriceChart, VisualsPanel) and the Empire/Investment
// Tracker section are all sizeable and only needed once you actually open that tab —
// keeping them out of the initial bundle speeds up first load, especially on mobile.
const HistoryPriceChart = lazy(() => import('./components/charts/HistoryPriceChart'));
const VisualsPanel = lazy(() => import('./components/charts/VisualsPanel'));
// @ts-ignore
const InvestmentTracker = lazy(() => import('../components/tracker/InvestmentTracker'));
// CompuSam HQ — the Empire reimagined as a team of AI employees (desk, deals, team, rules)
const CompusamHQ = lazy(() => import('../components/compusam/CompusamHQ'));

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:3001';
// How many "vanished from this scan" listings get their real status re-checked per scan
const MAX_GHOST_CHECKS_PER_SCAN = 150;
// A scan that sends no progress for this long is treated as dead
const SCAN_STALL_MS = 90_000;

// --- TYPES ---
interface HistoryItem {
  url: string;
  title: string;
  firstPrice: number;
  lastPrice: number;
  lowestPrice: number;
  lastSeen: number;
  firstSeen?: number;
  keywords?: string[];
  isSold?: boolean;
  isReserved?: boolean;
  priceDrops: { date: number, old: number, new: number }[];
}

// Add this new interface below HistoryItem
interface ScanLog {
    keyword: string;
    timestamp: number;
    itemsFound: number;
  priceDrops: { date: number, old: number, new: number }[];
}

interface WatchlistItem {
  url: string;
  title: string;
  price: string;
  image: string;
  status: 'inbox' | 'negotiating' | 'bought';
  addedAt: number;
  note?: string;
  tag?: string;
  // Snapshot of Hunter's scored data at the moment this was pinned — carried
  // through to Empire's Vault if this item is later moved to "Bought".
  hunterScore?: number;
  sellerRating?: number;
  sellerReviews?: number;
  views?: number;
  likes?: number;
}

  // --- TABS STATE ---
interface SearchTab {
  id: string;
  name: string;
  keyword: string;
  mustInclude: string;
  minPrice: string;
  maxPrice: string;
  depth: number;
  deepScan: boolean;
  searchMode: 'relevance' | 'newest';
  items: any[];
  lastScan: number;
  monitoring: boolean;  // <-- ADD THIS LINE
  viewMode: 'grid' | 'table' | 'fresh' | 'kanban' | 'history' | 'visuals' | 'settings' | 'intel'; 
  unread?: boolean;
}


// --- HELPER: Merges new scan results with existing items ---
const mergeScanResults = (oldItems: any[], newItems: any[]) => {
  // 1. Safety: If the new scan failed (empty), keep the old list!
  if (!newItems || newItems.length === 0) return oldItems;

  const itemMap = new Map();
  
  // 2. Put all OLD items into a map
  oldItems.forEach(item => itemMap.set(item.url, item));

  // 3. Update with NEW items (Smart Merge)
  newItems.forEach(newItem => {
    const existing = itemMap.get(newItem.url);
    
    // ✨ TIME AWARE FIX: Mark exactly when we found this data
    newItem.fetchedAt = Date.now(); 

    if (existing) {
        // Protection against bad scrapes (999999)
        if (newItem.minutes_ago === 999999 && existing.minutes_ago < 999999) {
            newItem.minutes_ago = existing.minutes_ago;
            newItem.time_ago = existing.time_ago;
            // If we are reusing old data, keep the old timestamp so math stays correct
            newItem.fetchedAt = existing.fetchedAt || Date.now();
        }
        
        newItem.firstSeen = existing.firstSeen || Date.now();
    }
    
    itemMap.set(newItem.url, newItem); 
  });

  // 4. Return the combined list
  return Array.from(itemMap.values());
};

function App() {
  // --- STATE ---
  const [keyword, setKeyword] = useState("Macbook piezas");
  const [mustInclude, setMustInclude] = useState("macbook");
  const [minPrice, setMinPrice] = useState("");
  const [maxPrice, setMaxPrice] = useState("");
  const [depth, setDepth] = useState(3);
  const [deepScan, setDeepScan] = useState(true);
  const [insomnia, setInsomnia] = useState(false);
  const [isHydrated, setIsHydrated] = useState(false); // New flag to track loading
  const [showSettings, setShowSettings] = useState(false); // ⚙️ Global Settings Toggle
  const [sellerBlacklist, setSellerBlacklist] = useState<string[]>([]);
  const [visitedUrls, setVisitedUrls] = useState<Set<string>>(new Set());
  // Toggle between 'hunter' (Scraping) and 'empire' (CRM/Vault)
  const [activeSection, setActiveSection] = useState<'hunter' | 'empire'>('hunter');
  // Inside the Empire: CompuSam HQ (default) or the Vault (the investment ledger)
  const [empireTab, setEmpireTab] = useState<'hq' | 'vault'>('hq');
  // Bridge for "Send to Empire" — Empire used to have its own separate (weaker)
  // scraper to find things to buy; this replaces that with a handoff from Hunter's
  // own scored results straight into Empire's "Add Investment" form.
  const [pendingEmpireItem, setPendingEmpireItem] = useState<any | null>(null);
  // Lightweight mirror of Empire's vault_items, loaded once at hydrate and refreshed
  // whenever you come back from Empire — powers the profit loop-back (Intel) and
  // inventory-aware warnings on Hunter's own cards.
  const [vaultItems, setVaultItems] = useState<any[]>([]);
  useEffect(() => {
    if (!isHydrated || activeSection !== 'hunter') return;
    db.loadVaultItems().then(setVaultItems);
  }, [activeSection, isHydrated]);
  // "View price history" link-back from a Vault record — jumps into Hunter's own
  // History view and highlights the matching row instead of leaving it a dead end.
  // (scroll-into-view effect declared further below, once generalView exists)
  const [historyFocusUrl, setHistoryFocusUrl] = useState<string | null>(null);
  // Sidebar is an off-canvas drawer below the lg breakpoint
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  // Below the lg breakpoint, Hunt renders the Quick Search screen instead of the desktop dashboard
  const [isMobile, setIsMobile] = useState(() => typeof window !== 'undefined' ? window.innerWidth < 1024 : false);
  useEffect(() => {
    const onResize = () => setIsMobile(window.innerWidth < 1024);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  // Hydrated from Supabase (user_settings.mobile_quick_search) once loadUserSettings()
  // resolves in the init effect below — starts empty, not from any device-local storage.
  const [mobileKeyword, setMobileKeyword] = useState<string>('');
  const [mobileDeepScan, setMobileDeepScan] = useState<boolean>(true);
  const [mobilePages, setMobilePages] = useState<number>(1); // ~40 results per page
  const [mobileSearching, setMobileSearching] = useState(false);
  const [mobileResults, setMobileResults] = useState<any[]>([]);
  const [mobileError, setMobileError] = useState('');
  const [mobileRecentSearches, setMobileRecentSearches] = useState<string[]>([]);
  const [mobileMinPrice, setMobileMinPrice] = useState<string>('');
  const [mobileMaxPrice, setMobileMaxPrice] = useState<string>('');
  const [mobileSortKey, setMobileSortKey] = useState<'score' | 'price_asc' | 'price_desc' | 'newest' | 'views'>('score');
  const [mobileReservedOnly, setMobileReservedOnly] = useState<boolean>(false);
  // 1. Add these refs to track what is being dragged
const dragItem = useRef<number | null>(null);
const dragOverItem = useRef<number | null>(null);

// 2. Add this function to handle the reordering
const handleSort = () => {
  // Create a copy
  let _searchTabs = [...searchTabs];
  
  if (dragItem.current === null || dragOverItem.current === null) return;
  const draggedItemContent = _searchTabs.splice(dragItem.current, 1)[0];
  _searchTabs.splice(dragOverItem.current, 0, draggedItemContent);
  
  // Reset refs
  dragItem.current = null;
  dragOverItem.current = null;
  
  // Update State
  setSearchTabs(_searchTabs);
};
  

  // Hands a Hunter result straight to Empire's "Add Investment" form, pre-filled —
  // the replacement for Empire's old, weaker built-in scraper.
  const sendToEmpire = (item: any) => {
    setPendingEmpireItem({
      description: item.title,
      price: item.cleanPrice ?? parseFloat((item.price || '0').replace(/[^0-9,.]/g, '').replace(',', '.') || '0'),
      url: item.url,
      image: item.image,
      hunterScore: item.hunterScore,
      sellerRating: item.sellerRating,
      sellerReviews: item.sellerReviews,
      views: item.views,
      likes: item.likes,
    });
    setEmpireTab('vault');
    setActiveSection('empire');
  };

  // Vault -> Hunter link-back: a Vault record isn't a dead end, it's the same URL
  // Hunter has been tracking in history_items since the day it was first seen.
  const viewPriceHistory = (url: string) => {
    setActiveSection('hunter');
    setGeneralView('history');
    setSelectedHistoryKeyword('ALL');
    setHistoryFocusUrl(url);
  };

  const handleMoveToStock = async (item: any) => {
    if (!confirm(`💸 SOLD! \n\nConfirm purchase of "${item.title}" for ${item.price}?`)) return;

    const result = await db.addVaultItem(item);

    if (result.success) {
      setWatchlist(prev => prev.filter(w => w.url !== item.url));
      await db.removeWatchlistItem(item.url);
      alert("✅ Item moved to Vault Assets!");
    } else {
      alert("❌ Error writing to Vault database.");
    }
  };

  

  // Blacklist is loaded as part of user settings in the main init effect below.
  // Save blacklist debounced via settings save (see saveSettingsDebounced).


  // 3. The Nuke Handler
  const handleBlockSeller = (sellerName: string) => {
    if (!sellerName || sellerName === "Unknown") return;
    // Ask for confirmation so you don't misclick
    if (confirm(`🚫 NUKE MODE\n\nBlock "${sellerName}" forever?`)) {
        setSellerBlacklist(prev => [...prev, sellerName]);
    }
  };

  // Visited URLs loaded and saved as part of user settings (see main init effect).


  // 3. The Handler (Updates the list)
  const markAsVisited = (url: string) => {
      setVisitedUrls(prev => {
          const next = new Set(prev);
          next.add(url);
          return next;
      });
  };
  
  // ✅ PASTE HERE (Inside the function)
  const [pinnedSearches, setPinnedSearches] = useState<SearchTab[]>([]);
  const [renamingTabId, setRenamingTabId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');

  // --- LIVE CLOCK (Updates "Time Ago" every minute) ---
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 60000); // Tick every 60s
    return () => clearInterval(interval);
  }, []);

  // --- DYNAMIC TIME CALCULATOR ---
  const getDynamicTimeAgo = (item: any) => {
    // Real age right now (from the listing's creation time when the API gave it)
    const age = liveAgeMinutes(item, now);
    if (age == null) return item.time_ago || "Just now";
    const totalMinutes = Math.floor(age);

    // Format nicely
    if (totalMinutes < 1) return "Just now";
    if (totalMinutes < 60) return `${totalMinutes}m ago`;
    const hours = Math.floor(totalMinutes / 60);
    const mins = totalMinutes % 60;
    if (hours < 24) return `${hours}h ${mins}m ago`;
    return `${Math.floor(hours / 24)}d ago`;
  };

  // Same "Xm/h/d ago" formatting as getDynamicTimeAgo, but for a raw timestamp
  // (used by the Notification Center, which has no scraped item attached).
  const getRelativeTime = (ts: number) => {
    const minutes = Math.floor((Date.now() - ts) / 60000);
    if (minutes < 1) return "just now";
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    return `${Math.floor(hours / 24)}d ago`;
  };

  // Deterministic tag -> color hue so the same tag text always renders the same
  // pill color across Board cards, without needing a fixed tag palette to manage.
  const tagHue = (tag: string) => {
    let hash = 0;
    for (let i = 0; i < tag.length; i++) hash = (hash * 31 + tag.charCodeAt(i)) % 360;
    return hash;
  };

  // Search Mode
  const [searchMode, setSearchMode] = useState<'relevance' | 'newest'>('newest'); 
  const [loading, setLoading] = useState(false);
  const [scanLogs, setScanLogs] = useState<ScanLog[]>([]); // New State
  const [selectedHistoryKeyword, setSelectedHistoryKeyword] = useState<string | "ALL">("ALL"); // New State

  // Add this inside your Initialization useEffect (where you load localstorage):
  // const savedLogs = localStorage.getItem('hunter_scan_logs');
  // if (savedLogs) { try { setScanLogs(JSON.parse(savedLogs)); } catch (e) {} }

  // Scan logs are written to Supabase individually via addScanLog() in updateHistory().

  
  
  const seenItemsRef = useRef<Set<string>>(new Set());
  // Rolling log of scan start times, for the maxScansPerHour safety cap below.
  const scanTimestampsRef = useRef<number[]>([]);

  // PERSISTENT STATE (History & Watchlist)
  const [history, setHistory] = useState<Record<string, HistoryItem>>({});
  // History updates are computed from this ref, synchronously, and committed with
  // commitHistory(). They used to be computed inside a setHistory(prev => …) updater,
  // which React runs later (during the next render) — so the "vanished from this
  // scan" list and the price-drop list that were read right after that call were
  // still empty: ghost verification and price-drop alerts never actually ran.
  const historyRef = useRef<Record<string, HistoryItem>>(history);
  const commitHistory = (next: Record<string, HistoryItem>) => {
      historyRef.current = next;
      setHistory(next);
  };
  const [watchlist, setWatchlist] = useState<WatchlistItem[]>([]);
  // Live reserved/sold status for watchlist items, refreshed periodically. Not persisted
  // to Supabase — it's a "current state" check, cheap to redo, not worth another migration.
  const [watchlistStatus, setWatchlistStatus] = useState<Record<string, string>>({});

  const [cancelRequested, setCancelRequested] = useState(false);
  // processQueue's wait loop runs inside one long async call, so it only ever saw
  // the value of cancelRequested from when it started: cancel during the cooldown
  // wait was ignored. The loop reads this ref instead.
  const cancelRequestedRef = useRef(false);
  useEffect(() => { cancelRequestedRef.current = cancelRequested; }, [cancelRequested]);
  // PROGRESS & TIMER STATE
  const [progressMsg, setProgressMsg] = useState("Ready");
  const [progressPct, setProgressPct] = useState(0);
  const [startTime, setStartTime] = useState<number | null>(null);
  const [elapsedTime, setElapsedTime] = useState("00:00");
  const [remainingTime, setRemainingTime] = useState("--:--");

  // Filters
  const [localFilterText, setLocalFilterText] = useState("");
  const [searchDescription, setSearchDescription] = useState(false);
  const [showHot, setShowHot] = useState(true);
  const [showReserved, setShowReserved] = useState(true);
  const [showGoodOnly, setShowGoodOnly] = useState(false); // Toggle to hide scores < 7
  
  const [sortKey, setSortKey] = useState<string>('hunter_score'); 
  const [sortAsc, setSortAsc] = useState(false);

  // Algorithm Weights
  const [weightPrice, setWeightPrice] = useState(40);
  const [weightFreshness, setWeightFreshness] = useState(30);
  const [weightDemand, setWeightDemand] = useState(30);

  // --- BRAIN SCAN SETTINGS ---
  const [scanSettings, setScanSettings] = useState({
    waitBetweenScans: 30, // seconds — pacing only; overlap is already prevented by the loading lock
    reQueueInterval: 300, // seconds (5 minutes)
    maxQueueSize: 10,
    batchSize: 15,
    batchDelay: 2, // seconds
    itemTimeout: 30, // seconds
    antiBanMode: true,
    notifyOnCompletion: true,
    notifyOnErrors: true,
    notifyOnNewItems: true,
    maxScansPerHour: 300
  });



const [searchTabs, setSearchTabs] = useState<SearchTab[]>([
  {
    id: '1',
    name: 'Search 1',
    keyword: keyword,
    mustInclude: mustInclude,
    minPrice: minPrice,
    maxPrice: maxPrice,
    depth: depth,
    deepScan: deepScan,
    searchMode: searchMode,
    items: [],
    lastScan: 0,
    monitoring: false,
    viewMode: 'grid' // <--- Cleanly added here
  }
]);
const [activeTabId, setActiveTabId] = useState('1');

// ⚡ FIX: Create a live reference to searchTabs
  const searchTabsRef = useRef(searchTabs);
  useEffect(() => { searchTabsRef.current = searchTabs; }, [searchTabs]);

  // 👇 ADD THIS NEW REF 👇
  const activeTabIdRef = useRef(activeTabId);
  useEffect(() => { activeTabIdRef.current = activeTabId; }, [activeTabId]);

  // Keep it updated every time state changes
  useEffect(() => { searchTabsRef.current = searchTabs; }, [searchTabs]);

  // Vault data is now managed entirely inside InvestmentTracker component
// Helper to get active tab
const currentSearchTab = searchTabs.find(t => t.id === activeTabId) || searchTabs[0];
// 🌉 BRIDGE: This makes the rest of your UI work without rewriting everything
// Default to 'grid' if the tab doesn't have a mode set yet
const activeTab = currentSearchTab.viewMode || 'grid';
// Board and History are global (one watchlist, one history store — not scoped to any
// search tab), so they live outside the per-tab viewMode instead of being one of its options.
const [generalView, setGeneralView] = useState<'board' | 'history' | null>(null);
useEffect(() => {
  if (!historyFocusUrl) return;
  const el = document.getElementById(`history-row-${encodeURIComponent(historyFocusUrl)}`);
  el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}, [historyFocusUrl, generalView]);
// Quick-look modal (desktop + mobile share this) — opens in place instead of every
// click leaving straight to Wallapop.
const [quickLookItem, setQuickLookItem] = useState<any | null>(null);
// Bulk select mode (desktop Grid/Table/Fresh)
const [bulkSelectMode, setBulkSelectMode] = useState(false);
const [selectedUrls, setSelectedUrls] = useState<Set<string>>(new Set());
// Bulk select mode (mobile quick search)
const [mobileBulkMode, setMobileBulkMode] = useState(false);
const [mobileSelectedUrls, setMobileSelectedUrls] = useState<Set<string>>(new Set());
// Notification Center — in-memory event inbox (mirrors the OS notify() calls plus
// price-drop events); intentionally not persisted, same lifetime as a browser toast.
const [notifications, setNotifications] = useState<{ id: string; type: 'new' | 'drop' | 'complete' | 'error'; title: string; sub: string; ts: number; read: boolean }[]>([]);
const [showNotifCenter, setShowNotifCenter] = useState(false);
  // Database failures (from src/lib/db.ts) — shown on screen instead of only in the
  // console, so an optimistic update that never saved doesn't look saved.
  // One entry per kind of failure, newest message wins.
  const [dbErrors, setDbErrors] = useState<db.DbError[]>([]);
  useEffect(() => db.onDbError(e => {
      setDbErrors(prev => [e, ...prev.filter(x => x.context !== e.context)].slice(0, 3));
  }), []);
  const describeDbError = (e: db.DbError) => {
      const what = /^load/.test(e.context) ? 'load your data'
          : /^(delete|remove)/.test(e.context) ? 'delete that'
          : 'save your changes';
      const why = /failed to fetch|network/i.test(e.message)
          ? "Can't reach the database. Check your connection; if it keeps happening, the Supabase project may be paused."
          : e.message;
      return { title: `Couldn't ${what}`, why };
  };
// Compare Mode — reuses the bulk-select checkboxes; opens once 2+ are selected.
// Holds the actual item objects (not just urls) so both desktop (sortedItems) and
// mobile (mobileResults) can feed the same modal without it knowing which list.
const [compareItems, setCompareItems] = useState<any[] | null>(null);
// Command Palette (desktop ⌘K) / mobile action sheet
const [showCommandPalette, setShowCommandPalette] = useState(false);
const [paletteQuery, setPaletteQuery] = useState('');
const [paletteIndex, setPaletteIndex] = useState(0);
const [showMobileActions, setShowMobileActions] = useState(false);
// Score Breakdown popover — holds the url of the card whose bubble was clicked
const [scoreBreakdownFor, setScoreBreakdownFor] = useState<string | null>(null);

// ⌘K / Ctrl+K opens the command palette from anywhere on desktop; Escape closes it.
useEffect(() => {
  const handler = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      setPaletteQuery('');
      setPaletteIndex(0);
      setShowCommandPalette(v => !v);
    } else if (e.key === 'Escape') {
      setShowCommandPalette(false);
    }
  };
  window.addEventListener('keydown', handler);
  return () => window.removeEventListener('keydown', handler);
}, []);
// --- SCAN QUEUE STATE ---
const [scanQueue, setScanQueue] = useState<string[]>([]); // Array of tab IDs to scan
const [currentlyScanning, setCurrentlyScanning] = useState<string | null>(null); // Which tab is scanning now
const [queueProcessing, setQueueProcessing] = useState(false); // Is queue active


// --- ATC (AIR TRAFFIC CONTROL) STATE ---
const [lastScanTimestamp, setLastScanTimestamp] = useState<number>(0); // When last scan finished
const [runwayStatus, setRunwayStatus] = useState<'clear' | 'active' | 'cooldown'>('clear');
const [countdownTime, setCountdownTime] = useState<number>(0); // Live countdown in seconds


// --- ATC (AIR TRAFFIC CONTROL) ENGINE ---
const getRunwayClearance = (): { canTakeoff: boolean; waitTime: number } => {
  const now = Date.now();
  const timeSinceLastScan = (now - lastScanTimestamp) / 1000; // seconds
  const requiredWait = scanSettings.waitBetweenScans;

  // Hourly safety cap — previously a Settings toggle that nothing enforced.
  const oneHourAgo = now - 60 * 60 * 1000;
  const recentScans = scanTimestampsRef.current.filter(t => t > oneHourAgo);
  if (recentScans.length >= scanSettings.maxScansPerHour) {
    const oldestInWindow = Math.min(...recentScans);
    const waitForSlot = Math.ceil((oldestInWindow + 60 * 60 * 1000 - now) / 1000);
    return { canTakeoff: false, waitTime: Math.max(waitForSlot, 1) };
  }

  // If actively scanning, can't take off
  if (loading) {
    // Calculate actual remaining time even while scanning
    if (timeSinceLastScan < requiredWait) {
      const remaining = Math.ceil(requiredWait - timeSinceLastScan);
      return { canTakeoff: false, waitTime: remaining };
    }
    return { canTakeoff: false, waitTime: requiredWait };
  }
  
  // If queue is processing but not loading, check cooldown
  if (queueProcessing) {
    if (timeSinceLastScan < requiredWait) {
      const remaining = Math.ceil(requiredWait - timeSinceLastScan);
      return { canTakeoff: false, waitTime: remaining };
    }
    // Cooldown expired but queue is processing
    return { canTakeoff: true, waitTime: 0 };
  }
  
  // Normal clearance check
  if (timeSinceLastScan < requiredWait) {
    const remaining = Math.ceil(requiredWait - timeSinceLastScan);
    return { canTakeoff: false, waitTime: remaining };
  }
  
  return { canTakeoff: true, waitTime: 0 };
};

const updateRunwayStatus = () => {
  // Only show ACTIVE when actually scanning
  if (loading) {
    setRunwayStatus('active');
  } 
  // If queue is processing but not loading, check if waiting for clearance
  else if (queueProcessing) {
    const clearance = getRunwayClearance();
    setRunwayStatus(clearance.canTakeoff ? 'active' : 'cooldown');
  }
  // If nothing is happening, check global clearance
  else {
    const clearance = getRunwayClearance();
    setRunwayStatus(clearance.canTakeoff ? 'clear' : 'cooldown');
  }
};

// Update runway status every second
// Update runway status AND countdown every second
useEffect(() => {
  const interval = setInterval(() => {
    updateRunwayStatus();
    
    // Update countdown time
    const clearance = getRunwayClearance();
    setCountdownTime(clearance.waitTime);
  }, 1000);
  return () => clearInterval(interval);
}, [loading, queueProcessing, lastScanTimestamp, scanSettings.waitBetweenScans]);

  // Replace your existing processQueue function with this one
  // Fires a real browser notification, gated on the matching scanSettings toggle.
  // Previously these toggles existed in Settings but nothing ever called Notification()
  // except the standalone "Test Notification" button.
  // In-app Notification Center feed — separate from the OS-level Notification() call
  // below so price-drop events (frequent, per-item) can log here without also
  // spamming the native notification tray.
  const addNotification = (type: 'new' | 'drop' | 'complete' | 'error', title: string, sub: string) => {
    setNotifications(prev => [
      { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, type, title, sub, ts: Date.now(), read: false },
      ...prev,
    ].slice(0, 50));
  };
  const markAllNotifsRead = () => setNotifications(prev => prev.map(n => ({ ...n, read: true })));
  const unreadNotifCount = notifications.filter(n => !n.read).length;

  const notify = (enabled: boolean, title: string, body: string) => {
    if (!enabled) return;
    const type = /fail|error/i.test(title) ? 'error' : /new/i.test(title) ? 'new' : 'complete';
    addNotification(type, title, body);
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    try { new Notification(title, { body }); } catch { /* ignore */ }
  };

  const processQueue = async () => {
    if (queueProcessing || scanQueue.length === 0 || cancelRequested) return;
    
    setQueueProcessing(true);
    const tabId = scanQueue[0]; // Grab the ID of what we are about to scan
    
    // ⚡ FIX: Lock onto the specific tab ID
    const tabToScan = searchTabsRef.current.find(t => t.id === tabId); 

    if (!tabToScan) {
        setScanQueue(prev => prev.slice(1));
        setQueueProcessing(false);
        return;
    }

    setCurrentlyScanning(tabId);

    // ... (ATC Clearance Logic stays same) ...
    let clearance = getRunwayClearance();
    while (!clearance.canTakeoff && !cancelRequestedRef.current) {
      await new Promise(resolve => setTimeout(resolve, 250));
      clearance = getRunwayClearance();
    }

    if (cancelRequestedRef.current) {
       setQueueProcessing(false);
       setCurrentlyScanning(null);
       return;
    }

    try {
      setLoading(true);
      scanTimestampsRef.current.push(Date.now());
      setProgressPct(0);
      setStartTime(Date.now());

      const results = await runSSEScrape(tabToScan);

      updateHistory(results, tabToScan.keyword);

      const existingUrls = new Set(tabToScan.items.map((i: any) => i.url));
      const newCount = results.filter((r: any) => !existingUrls.has(r.url)).length;

      setSearchTabs(tabs => tabs.map(t =>
        t.id === tabId ? {
            ...t,
            items: mergeScanResults(t.items, results),
            lastScan: Date.now(),
            // ✨ HIGHLIGHT LOGIC: Mark unread if I'm NOT looking at it right now
            unread: t.id !== activeTabIdRef.current
        } : t
      ));

      if (newCount > 0) {
        notify(scanSettings.notifyOnNewItems, 'New items found', `${newCount} new item(s) for "${tabToScan.keyword}"`);
      }
      notify(scanSettings.notifyOnCompletion, 'Scan complete', `Found ${results.length} item(s) for "${tabToScan.keyword}"`);

    } catch (e) {
      console.error(e);
      if (!isCancelError(e)) notify(scanSettings.notifyOnErrors, 'Scan failed', `Error scanning "${tabToScan.keyword}"`);
    } finally {
      setLoading(false);
      setStartTime(null);
      setLastScanTimestamp(Date.now()); 
      setCurrentlyScanning(null);

      // 🛑 THE CRITICAL FIX IS HERE 🛑
      setScanQueue(prev => {
          // Check: Is the first item still the one we just finished?
          if (prev.length > 0 && prev[0] === tabId) {
              // Yes, safely remove it
              const remaining = prev.slice(1);
              
              // Re-queue if monitoring is still ON
              const liveTab = searchTabsRef.current.find(t => t.id === tabId);
              if (liveTab && liveTab.monitoring && !cancelRequested && !remaining.includes(tabId)) {
                  return [...remaining, tabId];
              }
              return remaining;
          }
          
          // No! The user cleared the queue or changed it. Don't touch it!
          return prev;
      });

      setQueueProcessing(false);
    }
};

// --- AUTO-PROCESS QUEUE ---
useEffect(() => {
  if (scanQueue.length > 0 && !queueProcessing && !loading) {
    processQueue();
  }
}, [scanQueue, queueProcessing, loading]);

const handleViewChange = (mode: SearchTab['viewMode']) => {
  setGeneralView(null); // switching to a per-search view exits Board/History
  setSearchTabs(tabs => tabs.map(t =>
    t.id === activeTabId ? { ...t, viewMode: mode } : t
  ));
};

// --- TAB MANAGEMENT FUNCTIONS ---
const handleAddTab = () => {
  const newId = Date.now().toString();
  const newTab: SearchTab = {
    id: newId,
    name: `Search ${searchTabs.length + 1}`,
    keyword: '',
    mustInclude: '',
    minPrice: '',
    maxPrice: '',
    depth: 3,
    deepScan: true,
    searchMode: 'newest',
    items: [],
    lastScan: 0,
    monitoring: false
    ,viewMode: 'grid' , // <-- ADD THIS LINE
  };
  setSearchTabs([...searchTabs, newTab]);
  setActiveTabId(newId);
};

const handleCloseTab = (id: string) => {
  if (searchTabs.length === 1) return;
  const filtered = searchTabs.filter(t => t.id !== id);
  setSearchTabs(filtered);
  if (activeTabId === id) {
    setActiveTabId(filtered[0].id);
  }
  db.deleteSearchTab(id);
};

const handleRenameTab = (id: string, name: string) => {
  setSearchTabs(tabs => tabs.map(t => t.id === id ? {...t, name} : t));
};

// Helper to format last scan time
const formatLastScan = (timestamp: number) => {
  if (timestamp === 0) return "Never";
  const now = Date.now();
  const diff = Math.floor((now - timestamp) / 1000 / 60); // minutes ago
  if (diff < 1) return "Just now";
  if (diff < 60) return `${diff}m ago`;
  const hours = Math.floor(diff / 60);
  if (hours < 24) return `${hours}h ago`;
  return new Date(timestamp).toLocaleDateString();
};

const handleToggleMonitoring = (tabId: string) => {
  const tab = searchTabs.find(t => t.id === tabId);
  if (!tab) return;
  
  const newMonitoringState = !tab.monitoring;
  
  // 1. Update the tab's monitoring state
  setSearchTabs(tabs => tabs.map(t => 
    t.id === tabId ? {...t, monitoring: newMonitoringState} : t
  ));
  
  // 2. Manage Queue IMMEDIATELY
  if (newMonitoringState) {
    // Turning ON? Add to queue if not there
    setScanQueue(prev => prev.includes(tabId) ? prev : [...prev, tabId]);
  } else {
    // Turning OFF? Remove from queue instantly
    setScanQueue(prev => prev.filter(id => id !== tabId));
  }
};

const handleClearQueue = () => {
  // 1. Wipe the waiting line
  setScanQueue([]);
  
  // 2. Turn off "monitoring" for ALL tabs so they don't come back
  setSearchTabs(tabs => tabs.map(t => ({ ...t, monitoring: false })));
};


// --- AUTO-QUEUE MONITORED TABS (FIXED) ---
useEffect(() => {
  // Only run this ONCE when the app first loads data
  if (!isHydrated) return;

  const monitoredTabs = searchTabs.filter(t => t.monitoring);
  
  if (monitoredTabs.length === 0) return;
  
  setScanQueue(prev => {
    const newQueue = [...prev];
    monitoredTabs.forEach(tab => {
      // Only add if not already queued and not currently scanning
      if (!newQueue.includes(tab.id) && tab.id !== currentlyScanning) {
        newQueue.push(tab.id);
      }
    });
    return newQueue;
  });
  
}, [isHydrated]); // <--- This dependency change is the key fix


const handlePinSearch = (tab: SearchTab) => {
  if (pinnedSearches.length >= 3) {
    alert('Maximum 3 pinned searches allowed!');
    return;
  }
  if (pinnedSearches.find(p => p.id === tab.id)) {
    // Already pinned, unpin it
    setPinnedSearches(pinnedSearches.filter(p => p.id !== tab.id));
  } else {
    // Pin it
    setPinnedSearches([...pinnedSearches, {...tab}]);
  }
};

const handleLoadPinnedSearch = (pinned: SearchTab) => {
  // Load all settings from pinned search
  setKeyword(pinned.keyword);
  setMustInclude(pinned.mustInclude);
  setMinPrice(pinned.minPrice);
  setMaxPrice(pinned.maxPrice);
  setDepth(pinned.depth);
  setDeepScan(pinned.deepScan);
  setSearchMode(pinned.searchMode);
  
  // Update current tab
  setSearchTabs(tabs => tabs.map(t => 
    t.id === activeTabId ? {...t, ...pinned, id: t.id, items: t.items} : t
  ));
};

  // --- INITIALIZATION & PERSISTENCE (Supabase) ---

  useEffect(() => {
    const init = async () => {
      // Load all data from Supabase in parallel
      const [rawHistory, rawWatchlist, rawTabs, rawLogs, rawSettings, rawVaultItems] = await Promise.all([
        db.loadHistory(),
        db.loadWatchlist(),
        db.loadSearchTabs(),
        db.loadScanLogs(),
        db.loadUserSettings(),
        db.loadVaultItems(),
      ]);
      setVaultItems(rawVaultItems);

      // History: convert from DB shape (snake_case) to app shape (camelCase)
      const historyMap: Record<string, any> = {};
      for (const [url, h] of Object.entries(rawHistory)) {
        historyMap[url] = {
          url: h.url,
          title: h.title,
          firstPrice: h.first_price,
          lastPrice: h.last_price,
          lowestPrice: h.lowest_price,
          firstSeen: h.first_seen,
          lastSeen: h.last_seen,
          keywords: h.keywords,
          isSold: h.is_sold,
          isReserved: h.is_reserved,
          priceDrops: h.price_drops,
        };
      }
      commitHistory(historyMap);

      // Watchlist: convert from DB shape to app shape
      const watchlistItems = rawWatchlist.map(w => ({
        url: w.url,
        title: w.title,
        price: w.price,
        image: w.image,
        status: w.status as 'inbox' | 'negotiating' | 'bought',
        addedAt: w.added_at,
        note: w.note || '',
        tag: w.tag || '',
        hunterScore: w.hunter_score ?? undefined,
        sellerRating: w.seller_rating ?? undefined,
        sellerReviews: w.seller_reviews ?? undefined,
        views: w.views ?? undefined,
        likes: w.likes ?? undefined,
      }));
      setWatchlist(watchlistItems);

      // Search tabs
      if (rawTabs.length > 0) {
        const tabs = rawTabs.map(t => ({
          id: t.tab_id,
          name: t.name,
          keyword: t.keyword,
          mustInclude: t.must_include,
          minPrice: t.min_price,
          maxPrice: t.max_price,
          depth: t.depth,
          deepScan: t.deep_scan,
          searchMode: t.search_mode as 'relevance' | 'newest',
          viewMode: t.view_mode as any,
          items: t.items || [],
          lastScan: t.last_scan || 0,
          monitoring: false,  // Always start OFF
        }));
        setSearchTabs(tabs);
        if (tabs.length > 0) setActiveTabId(tabs[0].id);
      }

      // Scan logs: convert from DB shape to app shape
      setScanLogs(rawLogs.map(l => ({
        keyword: l.keyword,
        timestamp: l.timestamp,
        itemsFound: l.items_found,
        priceDrops: l.price_drops || [],
      })));

      // User settings
      if (rawSettings.scan_settings) setScanSettings(rawSettings.scan_settings as any);
      if (rawSettings.seller_blacklist) setSellerBlacklist(rawSettings.seller_blacklist);
      if (rawSettings.visited_urls) setVisitedUrls(new Set(rawSettings.visited_urls));
      if (rawSettings.weight_price !== undefined) setWeightPrice(rawSettings.weight_price);
      if (rawSettings.weight_freshness !== undefined) setWeightFreshness(rawSettings.weight_freshness);
      if (rawSettings.weight_demand !== undefined) setWeightDemand(rawSettings.weight_demand);

      // Mobile quick-search session — synced via Supabase, not device-local storage
      const mq = rawSettings.mobile_quick_search;
      if (mq) {
        if (mq.keyword) setMobileKeyword(mq.keyword);
        if (mq.deepScan !== undefined) setMobileDeepScan(mq.deepScan);
        if (mq.pages) setMobilePages(mq.pages);
        if (mq.results) setMobileResults(mq.results);
        if (mq.recentSearches) setMobileRecentSearches(mq.recentSearches);
        if (mq.minPrice) setMobileMinPrice(mq.minPrice);
        if (mq.maxPrice) setMobileMaxPrice(mq.maxPrice);
        if (mq.sortKey) setMobileSortKey(mq.sortKey);
        if (mq.reservedOnly !== undefined) setMobileReservedOnly(mq.reservedOnly);
      }

      setIsHydrated(true);
    };

    init();
    if (typeof Notification !== 'undefined' && Notification.permission !== 'granted') Notification.requestPermission();
  }, []);

  // --- SUPABASE SAVES (debounced to avoid flooding the API) ---

  // Debounce helper: only fires after changes settle for `delay` ms
  const debounceRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const pendingSaveRef = useRef<Record<string, () => void>>({});
  const debounced = useCallback((key: string, fn: () => void, delay = 1500) => {
    clearTimeout(debounceRef.current[key]);
    pendingSaveRef.current[key] = fn;
    debounceRef.current[key] = setTimeout(() => {
      delete pendingSaveRef.current[key];
      fn();
    }, delay);
  }, []);

  // A reload/tab-close within the debounce window would otherwise silently drop
  // whatever hadn't saved yet (setTimeout doesn't survive navigation) — e.g. renaming
  // a tab and reloading a second later. Flush any pending saves immediately instead.
  useEffect(() => {
    const flushPendingSaves = () => {
      Object.keys(debounceRef.current).forEach(key => {
        clearTimeout(debounceRef.current[key]);
        const fn = pendingSaveRef.current[key];
        if (fn) { delete pendingSaveRef.current[key]; fn(); }
      });
    };
    const onVisibilityChange = () => { if (document.visibilityState === 'hidden') flushPendingSaves(); };
    window.addEventListener('beforeunload', flushPendingSaves);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('beforeunload', flushPendingSaves);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  // Save search tabs
  useEffect(() => {
    if (!isHydrated) return;
    debounced('tabs', () => {
      const dbTabs = searchTabs.map((t, i) => ({
        tab_id: t.id,
        name: t.name,
        keyword: t.keyword,
        must_include: t.mustInclude,
        min_price: t.minPrice,
        max_price: t.maxPrice,
        depth: t.depth,
        deep_scan: t.deepScan,
        search_mode: t.searchMode,
        view_mode: t.viewMode || 'grid',
        items: t.items,
        last_scan: t.lastScan,
        sort_order: i,
      }));
      db.saveSearchTabs(dbTabs as any);
    }, 500);
  }, [searchTabs, isHydrated]);

  // Save user settings (blacklist, weights, scan settings)
  useEffect(() => {
    if (!isHydrated) return;
    debounced('settings', () => {
      db.saveUserSettings({
        scan_settings: scanSettings,
        seller_blacklist: sellerBlacklist,
        visited_urls: Array.from(visitedUrls),
        weight_price: weightPrice,
        weight_freshness: weightFreshness,
        weight_demand: weightDemand,
      });
    }, 2000);
  }, [scanSettings, sellerBlacklist, visitedUrls, weightPrice, weightFreshness, weightDemand, isHydrated]);

  // Save the mobile quick-search session — synced via Supabase (user_settings), not
  // device-local storage, so it follows the account across phones/browsers.
  useEffect(() => {
    if (!isHydrated) return;
    debounced('mobileSearch', () => {
      db.saveUserSettings({
        mobile_quick_search: {
          keyword: mobileKeyword,
          deepScan: mobileDeepScan,
          pages: mobilePages,
          results: mobileResults,
          recentSearches: mobileRecentSearches,
          minPrice: mobileMinPrice,
          maxPrice: mobileMaxPrice,
          sortKey: mobileSortKey,
          reservedOnly: mobileReservedOnly,
        },
      });
    }, 2000);
  }, [mobileKeyword, mobileDeepScan, mobilePages, mobileResults, mobileRecentSearches, mobileMinPrice, mobileMaxPrice, mobileSortKey, mobileReservedOnly, isHydrated]);

  // Insomnia mode: use Web Lock API to prevent sleep (no-op if unsupported)
  useEffect(() => {
    if (!insomnia) return;
    if (!('locks' in navigator)) return;
    let released = false;
    (navigator as any).locks.request('insomnia', { mode: 'exclusive' }, () =>
      new Promise<void>(resolve => { if (released) resolve(); else { const id = setInterval(() => { if (released) { clearInterval(id); resolve(); } }, 5000); } })
    );
    return () => { released = true; };
  }, [insomnia]);

  // --- TIMER LOGIC ---
  useEffect(() => {
      let interval: ReturnType<typeof setInterval>;
      if (loading && startTime) {
          interval = setInterval(() => {
              const now = Date.now();
              const diffSec = Math.floor((now - startTime) / 1000);
              const mins = Math.floor(diffSec / 60).toString().padStart(2, '0');
              const secs = (diffSec % 60).toString().padStart(2, '0');
              setElapsedTime(`${mins}:${secs}`);

              if (progressPct > 5 && progressPct < 100) {
                  const estimatedTotalSec = diffSec / (progressPct / 100);
                  const remainingSec = Math.floor(estimatedTotalSec - diffSec);
                  if (remainingSec > 0) {
                      const rMins = Math.floor(remainingSec / 60).toString().padStart(2, '0');
                      const rSecs = (remainingSec % 60).toString().padStart(2, '0');
                      setRemainingTime(`${rMins}:${rSecs}`);
                  } else {
                      setRemainingTime("Almost done...");
                  }
              }
          }, 1000);
      } else if (!loading) {
           setRemainingTime("--:--");
      }
      return () => clearInterval(interval);
  }, [loading, startTime, progressPct]);

// --- ACTIONS (UPDATED FOR FOLDERS + GHOSTS) ---
  // Converts one history record to the DB row shape (camelCase -> snake_case).
  const toHistoryDbRow = (h: HistoryItem) => ({
      url: h.url, title: h.title,
      first_price: h.firstPrice, last_price: h.lastPrice, lowest_price: h.lowestPrice,
      first_seen: h.firstSeen, last_seen: h.lastSeen,
      keywords: h.keywords, is_sold: h.isSold, is_reserved: h.isReserved, price_drops: h.priceDrops,
  });

  const updateHistory = (results: any[], currentKeyword: string) => {
      const now = Date.now();

      // 1. Update Scan Logs (local + Supabase)
      const newLog = { keyword: currentKeyword, timestamp: now, itemsFound: results.length, priceDrops: [] };
      setScanLogs(prev => [newLog, ...prev].slice(0, 50));
      db.addScanLog({ keyword: newLog.keyword, timestamp: newLog.timestamp, items_found: newLog.itemsFound, price_drops: [] } as any);

      // 2. Update History Items — computed synchronously from historyRef (see
      // commitHistory), never mutating the records React already holds.
      const next: Record<string, HistoryItem> = { ...historyRef.current };
      const touchedUrls = new Set<string>();  // already in history: update in place
      const createdUrls = new Set<string>();  // first time seen: insert only
      const foundUrls = new Set<string>();    // everything this scan returned
      const dropsThisScan: { title: string; old: number; newPrice: number }[] = [];

      results.forEach(item => {
          foundUrls.add(item.url);
          const priceVal = parseFloat((item.price || '').replace(/[^0-9,.]/g, '').replace(',', '.') || '0');
          if (!priceVal) return;

          const old = next[item.url];
          if (!old) {
              next[item.url] = {
                  url: item.url, title: item.title, firstPrice: priceVal, lastPrice: priceVal, lowestPrice: priceVal,
                  firstSeen: now, lastSeen: now, priceDrops: [], keywords: [currentKeyword], isSold: false, isReserved: false
              };
              createdUrls.add(item.url);
              return;
          }

          const record: HistoryItem = { ...old, keywords: [...(old.keywords || [])], priceDrops: [...(old.priceDrops || [])] };
          // Folder (keyword) association
          if (!record.keywords!.includes(currentKeyword)) record.keywords!.push(currentKeyword);
          // Price drop
          if (priceVal < record.lastPrice) {
              record.priceDrops.push({ date: now, old: record.lastPrice, new: priceVal });
              dropsThisScan.push({ title: item.title, old: record.lastPrice, newPrice: priceVal });
              record.lowestPrice = Math.min(record.lowestPrice, priceVal);
          }
          // Showing up in search again means it's listed: revive a "ghost"
          record.isSold = false;
          record.isReserved = false;
          record.lastPrice = priceVal;
          record.lastSeen = now;
          next[item.url] = record;
          touchedUrls.add(item.url);
      });

      // 3. GHOST CANDIDATES: items for this keyword that vanished from the fresh
      // scan. Don't guess "sold" from absence — check their real status
      // (verifyGhostItems), since Wallapop never returns reserved items in search
      // results at all, so "missing" just as often means reserved. Capped to the
      // most recently seen ones so a big history doesn't hammer Wallapop.
      const ghostCandidates = Object.values(next)
          .filter(r => r.keywords?.includes(currentKeyword) && !foundUrls.has(r.url) && !r.isSold && !r.isReserved)
          .sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0))
          .slice(0, MAX_GHOST_CHECKS_PER_SCAN)
          .map(r => r.url);

      // 4. Save only what this scan touched (it used to re-upload the entire history)
      if (touchedUrls.size > 0 || createdUrls.size > 0) {
          commitHistory(next);
          db.upsertHistoryItems([...touchedUrls].map(u => toHistoryDbRow(next[u])) as any);
          db.upsertHistoryItems([...createdUrls].map(u => toHistoryDbRow(next[u])) as any, { insertOnly: true });
      }

      if (ghostCandidates.length > 0) verifyGhostItems(ghostCandidates);

      // Log price drops to the Notification Center. Capped per scan so a keyword
      // with dozens of drops doesn't flood the inbox with one entry each.
      if (dropsThisScan.length > 0 && dropsThisScan.length <= 5) {
          dropsThisScan.forEach(d => {
              addNotification('drop', `📉 ${d.title.slice(0, 40)} dropped to ${d.newPrice}€`, `was ${d.old}€ · "${currentKeyword}"`);
          });
      } else if (dropsThisScan.length > 5) {
          addNotification('drop', `📉 ${dropsThisScan.length} price drops detected`, `"${currentKeyword}"`);
      }
  };

  // Checks each "missing from this scan" item's REAL current status directly
  // (reserved / sold / removed / still active) instead of assuming it sold.
  // Shared network call: checks each URL's real current status against Wallapop.
  // The API checks at most 200 urls per request, so longer lists go in chunks.
  const verifyItemStatuses = async (urls: string[]): Promise<{ url: string; status: string }[]> => {
      const { data: { session } } = await supabase.auth.getSession();
      const token = session?.access_token;
      if (!token) return [];

      const all: { url: string; status: string }[] = [];
      for (let i = 0; i < urls.length; i += 200) {
          const resp = await fetch(`${API_URL}/api/verify-items`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
              body: JSON.stringify({ urls: urls.slice(i, i + 200) }),
          });
          if (!resp.ok) break;
          const { results } = await resp.json();
          all.push(...(results || []));
      }
      return all;
  };

  const verifyGhostItems = async (urls: string[]) => {
      try {
          const results = await verifyItemStatuses(urls);
          // Read history AFTER the network wait, so a scan that finished meanwhile isn't lost
          const next = { ...historyRef.current };
          const changedUrls: string[] = [];
          for (const r of results) {
              const old = next[r.url];
              if (!old) continue;
              if (r.status === 'reserved' && !old.isReserved) {
                  next[r.url] = { ...old, isReserved: true };
                  changedUrls.push(r.url);
              } else if ((r.status === 'sold' || r.status === 'removed') && !old.isSold) {
                  next[r.url] = { ...old, isSold: true };
                  changedUrls.push(r.url);
              }
              // 'active' or 'unknown' -> leave alone; it's still listed, just outside this scan
          }
          if (changedUrls.length > 0) {
              commitHistory(next);
              db.upsertHistoryItems(changedUrls.map(u => toHistoryDbRow(next[u])) as any);
          }
      } catch (e) {
          console.error('verifyGhostItems failed', e);
      }
  };

  // Watchlist items only get reverified when they happen to belong to a keyword you
  // re-scan (via verifyGhostItems). A pinned item you never search again would otherwise
  // never be rechecked — so this covers the whole watchlist directly, on load and
  // periodically while the app is open.
  const verifyWatchlist = async (urls: string[]) => {
      if (urls.length === 0) return;
      try {
          const results = await verifyItemStatuses(urls);
          setWatchlistStatus(prev => {
              const next = { ...prev };
              for (const r of results) next[r.url] = r.status;
              return next;
          });
      } catch (e) {
          console.error('verifyWatchlist failed', e);
      }
  };

  useEffect(() => {
      if (watchlist.length === 0) return;
      const urls = watchlist.map(w => w.url);
      verifyWatchlist(urls);
      const interval = setInterval(() => verifyWatchlist(urls), 15 * 60 * 1000);
      return () => clearInterval(interval);
  }, [watchlist.length]);

  // --- WATCHLIST LOGIC ---
  const toggleWatchlist = (item: any) => {
      setWatchlist(prev => {
          const exists = prev.find(w => w.url === item.url);
          if (exists) {
            db.removeWatchlistItem(item.url);
            return prev.filter(w => w.url !== item.url);
          }
          const newItem = {
              url: item.url,
              title: item.title,
              price: item.price,
              image: item.image,
              status: 'inbox' as const,
              addedAt: Date.now(),
              // Snapshot Hunter's scored context now, while it's available — the
              // Board card and, later, the Vault record both read it from here.
              hunterScore: item.hunterScore,
              sellerRating: item.sellerRating,
              sellerReviews: item.sellerReviews,
              views: item.views,
              likes: item.likes,
          };
          // Payload must use ONLY real watchlist columns (snake_case) — Supabase's
          // upsert rejects the whole request if any key doesn't match a column, so
          // the old version here (which also spread the camelCase fields alongside
          // their snake_case duplicates) was silently failing every single pin.
          db.upsertWatchlistItem({
            url: newItem.url, title: newItem.title, price: newItem.price, image: newItem.image,
            status: newItem.status, added_at: newItem.addedAt,
            hunter_score: newItem.hunterScore, seller_rating: newItem.sellerRating,
            seller_reviews: newItem.sellerReviews, views: newItem.views, likes: newItem.likes,
          } as any);
          return [...prev, newItem];
      });
  };

  // Generic "N items -> CSV file" used by bulk export (History's own export keeps its own shape)
  const exportItemsToCsv = (items: any[], filename: string) => {
      const csvRows = [['Title', 'Price', 'Score', 'Views', 'Likes', 'Link']];
      items.forEach(i => {
          csvRows.push([
              `"${(i.title || '').replace(/"/g, '""')}"`,
              (i.price || '').toString(),
              (i.hunterScore ?? '').toString(),
              (i.views ?? '').toString(),
              (i.likes ?? '').toString(),
              i.url,
          ]);
      });
      const csvContent = "data:text/csv;charset=utf-8," + csvRows.map(e => e.join(",")).join("\n");
      const link = document.createElement("a");
      link.setAttribute("href", encodeURI(csvContent));
      link.setAttribute("download", filename);
      document.body.appendChild(link);
      link.click();
      link.remove();
  };

  // Bulk action primitives — shared by desktop (selectedUrls) and mobile (mobileSelectedUrls)
  const bulkPin = (items: any[]) => {
      items.forEach(item => { if (!watchlist.some(w => w.url === item.url)) toggleWatchlist(item); });
  };
  const bulkBlacklistSellers = (items: any[]) => {
      const names = Array.from(new Set(items.map(i => i.sellerName).filter(n => n && n !== 'Unknown')));
      names.forEach(n => handleBlockSeller(n));
  };

  const moveWatchlistItem = (url: string, toStatus: 'inbox' | 'negotiating' | 'bought') => {
      setWatchlist(prev => prev.map(item => {
        if (item.url !== url) return item;
        db.upsertWatchlistItem({ url: item.url, title: item.title, price: item.price, image: item.image, status: toStatus, added_at: item.addedAt } as any);
        return { ...item, status: toStatus };
      }));
  };

  // Persists a Board card's note/tag. Only touches the fields passed in — omitted
  // fields are left alone by Supabase's upsert (see moveWatchlistItem above).
  const updateWatchlistMeta = (url: string, patch: { note?: string; tag?: string }) => {
      setWatchlist(prev => prev.map(item => {
        if (item.url !== url) return item;
        const updated = { ...item, ...patch };
        db.upsertWatchlistItem({
          url: item.url, title: item.title, price: item.price, image: item.image,
          status: item.status, added_at: item.addedAt, note: updated.note, tag: updated.tag,
        } as any);
        return updated;
      }));
  };

  const exportHistory = () => {
      const csvRows = [
          ['Title', 'First Price', 'Current Price', 'Lowest Price', 'Drops Count', 'Link']
      ];
      Object.values(history).forEach(h => {
          csvRows.push([
              `"${h.title.replace(/"/g, '""')}"`,
              h.firstPrice.toString(),
              h.lastPrice.toString(),
              h.lowestPrice.toString(),
              h.priceDrops.length.toString(),
              h.url
          ]);
      });
      const csvContent = "data:text/csv;charset=utf-8," + csvRows.map(e => e.join(",")).join("\n");
      const encodedUri = encodeURI(csvContent);
      const link = document.createElement("a");
      link.setAttribute("href", encodedUri);
      link.setAttribute("download", "hunter_history.csv");
      document.body.appendChild(link);
      link.click();
  };

  // --- CLEAR RESULTS ACTION ---
  const handleClearResults = () => {
    // 1. Wipe the current view
    
    // 2. Wipe the data in memory for this tab
    setSearchTabs(tabs => tabs.map(t => 
      t.id === activeTabId ? { ...t, items: [] } : t
    ));
  };
  // --- SSE SCRAPE HELPER ---
  // Streams /api/scrape. EventSource can't send the Authorization header, so the SSE
  // stream is read from fetch() by hand. A watchdog aborts the request if the server
  // goes quiet for SCAN_STALL_MS, so a hung connection can't leave the app stuck on
  // "HUNTING..." forever. The cancel button aborts it through scanAbortRef.
  const scanAbortRef = useRef<AbortController | null>(null);
  const runSSEScrape = async (tab: typeof searchTabs[0]): Promise<any[]> => {
    const { data: { session } } = await supabase.auth.getSession();
    const token = session?.access_token;
    if (!token) throw new Error('Not authenticated');

    const params = new URLSearchParams({
      keyword: tab.keyword,
      minPrice: tab.minPrice,
      maxPrice: tab.maxPrice,
      depth: String(tab.depth),
      mustInclude: tab.mustInclude,
      deepScan: String(tab.deepScan),
      sortBy: tab.searchMode,
    });

    const controller = new AbortController();
    scanAbortRef.current = controller;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const kick = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => controller.abort('stalled'), SCAN_STALL_MS);
    };
    kick();

    try {
      const response = await fetch(`${API_URL}/api/scrape?${params}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      if (!response.ok || !response.body) throw new Error('Scrape request failed');

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        kick();
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split('\n\n');
        buffer = parts.pop() || '';
        for (const part of parts) {
          const line = part.replace(/^data: /, '').trim();
          if (!line) continue;
          let msg: any;
          try { msg = JSON.parse(line); } catch { continue; /* ignore malformed lines */ }
          if (msg.type === 'progress') {
            setProgressMsg(msg.message);
            setProgressPct(msg.percent);
          } else if (msg.type === 'results') {
            reader.cancel().catch(() => {});
            return msg.data;
          } else if (msg.type === 'error') {
            throw new Error(msg.error);
          }
        }
      }
      throw new Error('Stream ended without results');
    } catch (e: any) {
      if (controller.signal.aborted) {
        throw new Error(controller.signal.reason === 'cancelled'
          ? 'Scan cancelled'
          : `Scan stalled: no word from the server for ${SCAN_STALL_MS / 1000} seconds`);
      }
      throw e;
    } finally {
      clearTimeout(watchdog);
      if (scanAbortRef.current === controller) scanAbortRef.current = null;
    }
  };
  const isCancelError = (e: unknown) => e instanceof Error && e.message === 'Scan cancelled';

  // --- SCANNING LOGIC ---
  const runScan = async () => {
    if (scanQueue.includes(activeTabId)) {
        alert("This tab is already in the queue!");
        return;
    }
    const clearance = getRunwayClearance();
    if (!clearance.canTakeoff) {
      setScanQueue(prev => [...prev, activeTabId]);
      alert(`Runway in cooldown! Your scan has been queued. Next available in ${clearance.waitTime}s`);
      return;
    }

    setLoading(true);
    scanTimestampsRef.current.push(Date.now());
    setProgressPct(0);
    setStartTime(Date.now());
    setElapsedTime("00:00");
    setRemainingTime("--:--");

    try {
      const results = await runSSEScrape(currentSearchTab);
      updateHistory(results, currentSearchTab.keyword);

      const newSet = new Set<string>();
      results.forEach((i: any) => newSet.add(i.url));
      seenItemsRef.current = newSet;

      const existingUrls = new Set(currentSearchTab.items.map((i: any) => i.url));
      const newCount = results.filter((r: any) => !existingUrls.has(r.url)).length;

      setSearchTabs(tabs => tabs.map(t =>
        t.id === activeTabId ? {
          ...t,
          items: mergeScanResults(t.items, results),
          lastScan: Date.now()
        } : t
      ));
      setProgressMsg(`Done. Found ${results.length} items.`);
      setProgressPct(100);
      if (searchMode === 'newest') handleViewChange('fresh');

      if (newCount > 0) {
        notify(scanSettings.notifyOnNewItems, 'New items found', `${newCount} new item(s) for "${currentSearchTab.keyword}"`);
      }
      notify(scanSettings.notifyOnCompletion, 'Scan complete', `Found ${results.length} item(s) for "${currentSearchTab.keyword}"`);
    } catch (e) {
      console.error(e);
      if (isCancelError(e)) {
        setProgressMsg('Scan cancelled');
      } else {
        setProgressMsg(e instanceof Error && e.message.startsWith('Scan stalled') ? e.message : 'Error during scan.');
        notify(scanSettings.notifyOnErrors, 'Scan failed', `Error scanning "${currentSearchTab.keyword}"`);
      }
    } finally {
      setLoading(false);
      setStartTime(null);
      setLastScanTimestamp(Date.now());
    }
  };

// --- SMART VARIANT DETECTION (Intel tab) ---
// detectProductType and the trust score now live in src/lib/scoring.ts
const extractVariants = (items: any[], productType: string) => {
  const segments: Record<string, any> = {};
  
  items.forEach(item => {
    const title = item.title.toLowerCase();
    let key = 'other';
    let model = 'Unknown';
    let storage = 'Unknown';
    let condition = 'Used';
    
    if (productType === 'iphone') {
      // Extract iPhone model
      const modelMatch = title.match(/iphone\s*(\d{1,2}\s*pro\s*max|se|xr|xs\s*max|xs|x|\d{1,2}\s*pro|\d{1,2}\s*plus|\d{1,2})/i);
      model = modelMatch ? 'iPhone ' + modelMatch[1].trim().toUpperCase() : 'iPhone Unknown';
      
      // Extract storage
      const storageMatch = title.match(/(\d{2,4})\s*gb/i);
      storage = storageMatch ? storageMatch[1] + 'GB' : 'Unknown';
      
      // Extract condition
      if (title.includes('nuevo') || title.includes('precintado') || title.includes('sealed')) condition = 'New';
      else if (title.includes('como nuevo') || title.includes('like new')) condition = 'Like New';
      else if (title.includes('defectuoso') || title.includes('roto') || title.includes('broken')) condition = 'Broken';
      
      key = `${model}|${storage}|${condition}`;
      
    } else if (productType === 'macbook') {
      // Extract Macbook type
      const isAir = title.includes('air');
      const isPro = title.includes('pro');
      model = isAir ? 'MacBook Air' : isPro ? 'MacBook Pro' : 'MacBook';
      
      // Extract chip/year
      let chip = 'Intel';
      const m1Match = title.match(/m[1-3]/i);
      const yearMatch = title.match(/20\d{2}/);
      if (m1Match) chip = m1Match[0].toUpperCase();
      else if (yearMatch) chip = yearMatch[0];
      
      // Extract screen size
      const sizeMatch = title.match(/(\d{2})["\s]/);
      const size = sizeMatch ? sizeMatch[1] + '"' : '';
      
      // Extract storage (for Macbooks it's often RAM or SSD)
      const storageMatch = title.match(/(\d{2,4})\s*gb/i);
      storage = storageMatch ? storageMatch[1] + 'GB' : 'Unknown';
      
      key = `${model}|${chip}|${size}`;
      
    } else {
      // Generic: just use first 3 words as identifier
      const words = title.split(' ').slice(0, 3).join(' ');
      key = words;
      model = words;
    }
    
    if (!segments[key]) {
      segments[key] = {
        key,
        model,
        storage,
        condition: productType === 'iphone' ? condition : undefined,
        chip: productType === 'macbook' ? (key.split('|')[1] || 'Unknown') : undefined,
        size: productType === 'macbook' ? (key.split('|')[2] || '') : undefined,
        items: [],
        avgPrice: 0,
        minPrice: Infinity,
        maxPrice: 0,
        bestDeal: null
      };
    }
    
    segments[key].items.push(item);
    segments[key].minPrice = Math.min(segments[key].minPrice, item.cleanPrice || 0);
    segments[key].maxPrice = Math.max(segments[key].maxPrice, item.cleanPrice || 0);
  });
  
  // Calculate stats for each segment
  Object.values(segments).forEach((seg: any) => {
    if (seg.items.length > 0) {
      seg.avgPrice = seg.items.reduce((sum: number, i: any) => sum + (i.cleanPrice || 0), 0) / seg.items.length;
      seg.bestDeal = seg.items.reduce((best: any, item: any) => 
        (item.hunterScore || 0) > (best.hunterScore || 0) ? item : best
      );
    }
  });
  
  return Object.values(segments);
};

// Calculate market volatility (coefficient of variation)
const calculateMarketStatus = (prices: number[]) => {
  if (prices.length === 0) return { status: 'Unknown', color: '#64748b', cv: 0 };
  
  const mean = prices.reduce((a, b) => a + b, 0) / prices.length;
  const variance = prices.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / prices.length;
  const stdDev = Math.sqrt(variance);
  const cv = stdDev / mean; // Coefficient of Variation
  
  if (cv < 0.2) return { 
    status: 'Stable', 
    color: '#22c55e', 
    cv,
    description: 'Low price variance - predictable market'
  };
  if (cv < 0.4) return { 
    status: 'Moderate', 
    color: '#f59e0b', 
    cv,
    description: 'Normal price fluctuation - standard market'
  };
  return { 
    status: 'Volatile', 
    color: '#ef4444', 
    cv,
    description: 'High price variance - unpredictable, risky market'
  };
};


// --- 🧠 HUNTER SCORE ---
  // The math lives in src/lib/scoring.ts (pure and tested): price is compared with
  // the same model/storage/condition, freshness uses each listing's real age.
  const scoreWeights = useMemo(
    () => ({ price: weightPrice, freshness: weightFreshness, demand: weightDemand }),
    [weightPrice, weightFreshness, weightDemand]
  );

  // Shared score-breakdown popover — anchored under whichever bubble is clicked,
  // reused by every card type (Grid/Fresh/Table/Mobile) instead of duplicating markup.
  const renderScoreBreakdown = (item: any, pos: 'card' | 'inline' | 'mobile' = 'card') => {
    if (scoreBreakdownFor !== item.url || !item.scoreBreakdown) return null;
    const b = item.scoreBreakdown;
    const rows: [string, number, string][] = [
      ['Price', b.price, 'bg-accent-light'],
      ['Fresh', b.freshness, 'bg-green-400'],
      ['Demand', b.demand, 'bg-red-400'],
    ];
    return (
      <div
        className={`absolute z-40 w-44 bg-void border border-line2 rounded-lg p-3 shadow-2xl ${
          pos === 'card' ? 'top-11 left-3' : pos === 'mobile' ? 'top-16 left-2' : 'top-6 right-0'
        }`}
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); }}
      >
        <div className="text-[9px] font-bold text-inkfaint uppercase mb-2 tracking-wider">Why {item.hunterScore}</div>
        {rows.map(([label, val, color]) => (
          <div key={label} className="grid gap-1.5 items-center mb-1.5 last:mb-0" style={{ gridTemplateColumns: '38px 1fr 22px' }}>
            <span className="text-[9px] text-inkfaint">{label}</span>
            <div className="h-1 bg-line rounded-full overflow-hidden"><div className={`h-full ${color}`} style={{ width: `${val * 10}%` }} /></div>
            <span className="text-[9px] text-ink2 text-right">{val}</span>
          </div>
        ))}
      </div>
    );
  };

  // Per-item price sparkline — built from the same history_items record that already
  // feeds the price-drop ribbon and the per-search Intel chart, just re-sliced per URL.
  const renderSparkline = (url: string) => {
    const hist = history[url];
    if (!hist || !hist.priceDrops || hist.priceDrops.length === 0) return null;
    const points = [hist.firstPrice, ...hist.priceDrops.map(d => d.new)].filter((p, i, arr) => i === 0 || p !== arr[i - 1]);
    if (points.length < 2) return null;
    const recent = points.slice(-6);
    const max = Math.max(...recent);
    const min = Math.min(...recent);
    const range = max - min || 1;
    const pct = ((recent[recent.length - 1] - recent[0]) / recent[0]) * 100;
    return (
      <div className="flex items-center gap-1.5">
        <div className="flex items-end gap-[2px] h-4">
          {recent.map((p, i) => (
            <div
              key={i}
              className={`w-1 rounded-sm ${i === recent.length - 1 && pct < 0 ? 'bg-green-400' : 'bg-line2'}`}
              style={{ height: `${Math.max(15, ((p - min) / range) * 100)}%` }}
            />
          ))}
        </div>
        <span className={`text-[10px] font-mono ${pct < 0 ? 'text-green-400' : pct > 0 ? 'text-red-400' : 'text-inkfaint'}`}>
          {pct === 0 ? '—' : `${pct > 0 ? '+' : ''}${pct.toFixed(0)}%`}
        </span>
      </div>
    );
  };

  // Matches a search keyword against Empire's vault_items by description, so Hunter
  // can surface what you've actually made (or are still sitting on) for this kind
  // of item — real numbers Empire already had, not just live-market stats.
  const getEmpireStatsForKeyword = (kw: string) => {
    const words = (kw || '').toLowerCase().split(/\s+/).filter(w => w.length >= 3);
    if (words.length === 0 || vaultItems.length === 0) return null;
    const matches = vaultItems.filter(v => {
      const desc = (v.description || '').toLowerCase();
      return words.every(w => desc.includes(w));
    });
    if (matches.length === 0) return null;
    const sold = matches.filter(v => (v.status || '').toUpperCase() === 'SOLD');
    const unsold = matches.filter(v => (v.status || '').toUpperCase() !== 'SOLD');
    const avgProfit = sold.length > 0 ? sold.reduce((a, b) => a + (parseFloat(b.profit) || 0), 0) / sold.length : null;
    return { soldCount: sold.length, avgProfit, unsoldCount: unsold.length };
  };

  // Per-card inventory check — stricter than the keyword match above (requires
  // several matching words from the item's own title) so it doesn't fire on every
  // loosely-related result, just genuinely-the-same item you're still sitting on.
  const getUnsoldCountForTitle = (title: string) => {
    if (!title || vaultItems.length === 0) return 0;
    const words = title.toLowerCase().split(/\s+/).filter(w => w.length >= 4).slice(0, 4);
    if (words.length === 0) return 0;
    return vaultItems.filter(v => {
      if ((v.status || '').toUpperCase() === 'SOLD') return false;
      const desc = (v.description || '').toLowerCase();
      return words.every(w => desc.includes(w));
    }).length;
  };

  // Re-scores when the weights change (sliders used to do nothing until the next
  // scan) and every minute via `now`, so freshness keeps up with real time.
  const scoredItems = useMemo(
    () => computeHunterScores(currentSearchTab.items, history, scoreWeights, currentSearchTab.keyword, now),
    [currentSearchTab.items, currentSearchTab.keyword, history, scoreWeights, now]
  );

  // --- 📱 MOBILE QUICK SEARCH ---
  // A lightweight, ephemeral search separate from the tab/queue/monitoring system:
  // for checking one or a few items fast (e.g. mid-conversation), not building a watch list.
  // Native share sheet for "relay this to whoever I'm talking to" — falls back to
  // clipboard on browsers without the Web Share API (or when the user cancels the sheet).
  const shareItem = async (item: any) => {
    const shareText = `${item.title} - ${item.price}`;
    try {
      if (navigator.share) {
        await navigator.share({ title: item.title, text: shareText, url: item.url });
        return;
      }
    } catch {
      return; // user cancelled the share sheet — not an error
    }
    try {
      await navigator.clipboard?.writeText(`${shareText}\n${item.url}`);
    } catch {
      // clipboard unavailable — nothing more we can do
    }
  };

  const handleMobileQuickSearch = async (kwOverride?: string) => {
    const kw = (kwOverride ?? mobileKeyword).trim();
    if (!kw) return;
    setMobileKeyword(kw);
    setMobileSearching(true);
    setMobileError('');
    setMobileResults([]);
    setProgressMsg('Searching...');
    setProgressPct(0);
    try {
      const quickTab: SearchTab = {
        id: 'mobile-quick',
        name: 'Quick Search',
        keyword: kw,
        mustInclude: '',
        minPrice: mobileMinPrice,
        maxPrice: mobileMaxPrice,
        depth: mobilePages,
        deepScan: mobileDeepScan,
        searchMode: 'relevance',
        items: [],
        lastScan: 0,
        monitoring: false,
        viewMode: 'grid',
      };
      const raw = await runSSEScrape(quickTab);
      // Feed the same global history store desktop scans use — mobile searches now
      // count toward price-drop detection, History, and Intel too, not just a
      // disposable one-off lookup.
      updateHistory(raw, kw);
      const scored = computeHunterScores(raw, historyRef.current, scoreWeights, kw, Date.now()).sort((a, b) => (b.hunterScore || 0) - (a.hunterScore || 0));
      setMobileResults(scored);
      setMobileRecentSearches(prev => [kw, ...prev.filter(k => k !== kw)].slice(0, 6));
    } catch (e: any) {
      setMobileError(e?.message || 'Search failed');
    } finally {
      setMobileSearching(false);
    }
  };

  // Sort/filter the quick-search results client-side (no re-fetch needed)
  const mobileDisplayedResults = useMemo(() => {
    let list = mobileReservedOnly ? mobileResults.filter(i => i.is_reserved) : mobileResults;
    list = [...list];
    switch (mobileSortKey) {
      case 'price_asc': list.sort((a, b) => (a.cleanPrice || 0) - (b.cleanPrice || 0)); break;
      case 'price_desc': list.sort((a, b) => (b.cleanPrice || 0) - (a.cleanPrice || 0)); break;
      case 'newest': list.sort((a, b) => (liveAgeMinutes(a, now) ?? Infinity) - (liveAgeMinutes(b, now) ?? Infinity)); break;
      case 'views': list.sort((a, b) => (b.views || 0) - (a.views || 0)); break;
      default: list.sort((a, b) => (b.hunterScore || 0) - (a.hunterScore || 0));
    }
    return list;
  }, [mobileResults, mobileSortKey, mobileReservedOnly, now]);

  // Condensed version of the desktop "Intel" tab, scoped to the quick-search result set
  const mobileIntel = useMemo(() => {
    if (mobileResults.length === 0) return null;
    const prices = mobileResults.map(i => i.cleanPrice || 0).filter(p => p > 0);
    if (prices.length === 0) return null;
    prices.sort((a, b) => a - b);
    const mid = Math.floor(prices.length / 2);
    const median = prices.length % 2 !== 0 ? prices[mid] : (prices[mid - 1] + prices[mid]) / 2;
    const reservedItems = mobileResults.filter(i => i.is_reserved);
    const reservedAvg = reservedItems.length > 0
      ? reservedItems.reduce((a, b) => a + (b.cleanPrice || 0), 0) / reservedItems.length
      : 0;
    const marketStatus = calculateMarketStatus(prices);
    const productType = detectProductType(mobileKeyword);
    const variants = extractVariants(mobileResults, productType) as any[];
    const avgPrice = prices.reduce((a, b) => a + b, 0) / prices.length;
    const cheapCount = mobileResults.filter(i => (i.cleanPrice || 0) > 0 && (i.cleanPrice || 0) < avgPrice * 0.8).length;
    const hotCount = mobileResults.filter(i => i.is_hot).length;
    return {
      median,
      average: avgPrice,
      best: prices[0],
      reservedItems,
      reservedAvg,
      marketStatus,
      variants: variants.sort((a, b) => b.items.length - a.items.length),
      cheapCount,
      hotCount,
      empireStats: getEmpireStatsForKeyword(mobileKeyword),
    };
  }, [mobileResults, mobileKeyword, vaultItems]);

  // --- FILTERS & SORT ---
  const filteredItems = useMemo(() => {
    // ... inside filteredItems useMemo ...
  return scoredItems.filter(item => {
    // 1. Existing checks (Blacklist, Fresh limit, Text search, etc.)
    if (sellerBlacklist.includes(item.sellerName)) return false;
    if (activeTab === 'fresh' && (item.ageMinutes == null || item.ageMinutes > 720)) return false;

    if (localFilterText) {
        const search = localFilterText.toLowerCase();
        const inTitle = item.title.toLowerCase().includes(search);
        const inDesc = searchDescription && item.description ? item.description.toLowerCase().includes(search) : false;
        if (!inTitle && !inDesc) return false;
    }

    if (item.is_reserved && !showReserved) return false;
    if (item.is_hot && !item.is_reserved && !showHot) return false;

    // ➕ ADD THIS NEW CHECK:
    // If "Good Only" is ON, hide anything with a score below 7
    if (showGoodOnly && (item.hunterScore || 0) < 7) return false;

    return true;
});
// ⚠️ IMPORTANT: Add 'showGoodOnly' to the dependency array at the end!
// }, [scoredItems, activeTab, ..., showGoodOnly]); 
  }, [scoredItems, sellerBlacklist, activeTab, localFilterText, searchDescription, showHot, showReserved, showGoodOnly]);

  const sortedItems = useMemo(() => {
    const getPriceVal = (p: string) => parseFloat(p.replace(/[^0-9,.]/g, '').replace(',', '.') || '0');
    return [...filteredItems].sort((a, b) => {
        if (activeTab === 'fresh') return (a.ageMinutes ?? Infinity) - (b.ageMinutes ?? Infinity);
        let valA, valB;
        if (sortKey === 'hunter_score') { valA = a.hunterScore; valB = b.hunterScore; return sortAsc ? valA - valB : valB - valA; }
        switch (sortKey) {
            case 'price': valA = getPriceVal(a.price); valB = getPriceVal(b.price); return sortAsc ? valA - valB : valB - valA;
            case 'time': valA = a.ageMinutes ?? 999999; valB = b.ageMinutes ?? 999999; return sortAsc ? valA - valB : valB - valA; 
            case 'views': valA = a.views || 0; valB = b.views || 0; return sortAsc ? valA - valB : valB - valA;
            case 'rating': valA = a.sellerRating || 0; valB = b.sellerRating || 0; return sortAsc ? valA - valB : valB - valA;
            default: return 0;
        }
    });
  }, [filteredItems, sortKey, sortAsc, activeTab]);

  // --- STATS FOR VISUALS (CORRECTED) ---
  const marketStats = useMemo(() => {
    if (filteredItems.length === 0) return null;
    const prices = filteredItems.map(i => parseFloat(i.price.replace(/[^0-9,.]/g, '').replace(',', '.') || '0')).filter(p => p > 0);
    if (prices.length === 0) return null;
    prices.sort((a, b) => a - b);

    const mid = Math.floor(prices.length / 2);
    const median = prices.length % 2 !== 0 ? prices[mid] : (prices[mid - 1] + prices[mid]) / 2;
    const average = prices.reduce((a, b) => a + b, 0) / prices.length;
    const reservedItems = filteredItems.filter(i => i.is_reserved);
    const reservedAvg = reservedItems.length > 0 ? reservedItems.reduce((a, b) => a + parseFloat(b.price.replace(/[^0-9,.]/g, '').replace(',', '.') || '0'), 0) / reservedItems.length : 0;

    const binSize = 50; 
    const bins: any = {};
    prices.forEach(p => { const bin = Math.floor(p / binSize) * binSize; bins[bin] = (bins[bin] || 0) + 1; });
    const priceDistData = Object.keys(bins).map(k => ({ name: `${k}€`, count: bins[k] }));
    
    // 1. Stagnation Matrix
    const stagnationMatrix = filteredItems.map(i => ({ 
        x: parseFloat(((i.ageMinutes ?? 999999) / 60 / 24).toFixed(1)),
        y: parseFloat(i.price.replace(/[^0-9,.]/g, '').replace(',', '.') || '0'),
        name: i.title,
        status: (i.ageMinutes ?? 999999) < 1440 ? 'Fresh' : (i.ageMinutes ?? 999999) > 43200 ? 'Stale' : 'Normal'
    })).filter(d => d.y > 0 && d.x < 365);
    
    // 2. Alpha Graph (Demand Scatter)
    const demandScatter = filteredItems
        .filter(i => !i.isOutlier && i.cleanPrice > 0)
        .map(i => ({ 
            x: i.views || 0, 
            y: i.cleanPrice, 
            z: i.hunterScore, 
            name: i.title 
        }));

    // 3. Risk vs Reward (Trust vs Price) - ✅ ADDED BACK
    const riskRewardData = filteredItems.map(i => ({
        x: i.cleanPrice || 0,
        y: i.trustScore || 50,
        z: i.hunterScore,
        name: i.title
    })).filter(d => d.x > 0);

    // 4. Drop Zone (Time Distribution) - ✅ ADDED BACK (Fixes the crash)
    const timeBins: any = {};
    filteredItems.forEach(i => {
        const hour = Math.floor((i.ageMinutes ?? 999999) / 60);
        if (hour < 24) timeBins[hour] = (timeBins[hour] || 0) + 1;
    });
    const timeDistData = Object.keys(timeBins).map(h => ({ name: `${h}h ago`, count: timeBins[h] })).sort((a,b) => parseInt(a.name) - parseInt(b.name));

    return {
        median: median.toFixed(0),
        average: average.toFixed(0),
        reservedCount: reservedItems.length,
        reservedAvg: reservedAvg.toFixed(0), 
        reservedItems, 
        priceDistData, 
        stagnationMatrix, 
        demandScatter, 
        riskRewardData, // Now defined
        timeDistData    // Now defined
    };
  }, [filteredItems]);

  // --- MISSING HISTORY HELPERS ---
  const historyViewItems = useMemo(() => {
      const all = Object.values(history).sort((a,b) => b.lastSeen - a.lastSeen);
      if (selectedHistoryKeyword === "ALL") return all;
      return all.filter(h => h.keywords && h.keywords.includes(selectedHistoryKeyword));
  }, [history, selectedHistoryKeyword]);

  const uniqueKeywords = useMemo(() => {
      const set = new Set<string>();
      Object.values(history).forEach(h => {
          if (h.keywords) h.keywords.forEach(k => set.add(k));
      });
      return Array.from(set).sort();
  }, [history]);
  return (
    <div className="flex h-screen bg-void text-ink font-sans">

      {/* Database problems: saves used to fail silently */}
      {dbErrors.length > 0 && (
        <div role="alert" className="fixed bottom-4 right-4 z-[70] w-[min(92vw,380px)] space-y-2">
          {dbErrors.map(e => {
            const { title, why } = describeDbError(e);
            return (
              <div key={e.context} className="flex items-start gap-3 rounded-xl border border-red-700 bg-red-950/95 p-3 text-sm text-red-200 shadow-2xl">
                <div className="flex-1 min-w-0">
                  <div className="font-bold">{title}</div>
                  <div className="text-red-300 break-words">{why}</div>
                </div>
                <button
                  type="button"
                  onClick={() => setDbErrors(prev => prev.filter(x => x.context !== e.context))}
                  aria-label="Dismiss"
                  className="flex-none rounded-md p-1.5 text-red-300 hover:bg-red-900/60"
                >
                  <X size={14} />
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* 🏰 EMPIRE: full-screen overlay */}
      {activeSection === 'empire' && (
        <div className="absolute inset-0 z-50 overflow-auto">
          <Suspense fallback={<div className="h-full w-full flex items-center justify-center bg-void text-inksoft">Loading CompuSam…</div>}>
            {empireTab === 'hq' ? (
              <CompusamHQ onBack={() => setActiveSection('hunter')} onOpenVault={() => setEmpireTab('vault')} />
            ) : (
              <div className="min-h-full bg-void">
                <div className="border-b border-line bg-panel px-4 sm:px-8 py-2">
                  <button type="button" onClick={() => setEmpireTab('hq')} className="min-h-[40px] text-sm text-ink2 hover:text-ink">← CompuSam HQ</button>
                </div>
                <InvestmentTracker
                  darkMode={true}
                  onBack={() => setActiveSection('hunter')}
                  pendingItem={pendingEmpireItem}
                  onConsumePendingItem={() => setPendingEmpireItem(null)}
                  onViewHistory={viewPriceHistory}
                />
              </div>
            )}
          </Suspense>
        </div>
      )}

      {/* Mobile drawer backdrop */}
      {mobileSidebarOpen && (
        <div
          className="fixed inset-0 bg-black/60 z-30 lg:hidden"
          onClick={() => setMobileSidebarOpen(false)}
        />
      )}

      {/* --- SIDEBAR --- */}
      <div className={`fixed inset-y-0 left-0 z-40 w-80 max-w-[85vw] bg-panel flex flex-col border-r border-line shadow-xl transform transition-transform duration-200 lg:static lg:z-10 lg:translate-x-0 ${mobileSidebarOpen ? 'translate-x-0' : '-translate-x-full'}`}>

        {/* 1. HEADER TITLE */}
        <div className="p-6 pb-2 flex items-center justify-between">
            <h1 className="text-3xl font-display font-bold text-transparent bg-clip-text bg-gradient-to-r from-accent-light to-accent-dark">Hunter X</h1>
            <button
                onClick={() => setMobileSidebarOpen(false)}
                className="lg:hidden text-inksoft hover:text-white px-2"
                title="Close menu"
            >
                <X size={22} />
            </button>
        </div>

        {/* 2. MODE SWITCHER (HUNTER vs EMPIRE) */}
        <div className="px-4 py-2 space-y-2 mb-2 border-b border-line pb-6">
            <button
                onClick={() => { setActiveSection('hunter'); setMobileSidebarOpen(false); }}
                className={`w-full flex items-center gap-3 px-4 py-3 rounded-xl transition-all ${
                    activeSection === 'hunter'
                    ? 'bg-accent text-white shadow-lg shadow-accent-dark/50'
                    : 'text-inksoft hover:bg-line hover:text-white'
                }`}
            >
                <Crosshair size={20} strokeWidth={2} />
                <div className="text-left leading-tight">
                    <div className="font-bold">The Hunt</div>
                    <div className="text-[10px] opacity-70">Scrape & Analyze</div>
                </div>
            </button>

            <button
                onClick={() => { setEmpireTab('hq'); setActiveSection('empire'); setMobileSidebarOpen(false); }}
                className={`w-full flex items-center gap-3 px-4 py-3 rounded-xl transition-all ${
                    activeSection === 'empire' 
                    ? 'bg-emerald-600 text-white shadow-lg shadow-emerald-900/50' 
                    : 'text-inksoft hover:bg-line hover:text-white'
                }`}
            >
                <Crown size={20} strokeWidth={2} />
                <div className="text-left leading-tight">
                    <div className="font-bold">CompuSam</div>
                    <div className="text-[10px] opacity-70">Team, desk & Vault</div>
                </div>
            </button>
        </div>

        {/* 3. CONDITIONAL CONTENT AREA */}
        {activeSection === 'hunter' ? (
            // 🅰️ HUNTER MODE: SHOW SEARCH INPUTS
            <div className="px-6 pb-6 overflow-y-auto flex-1 scrollbar-thin scrollbar-thumb-line2">
                
                <div className="space-y-5">
                    {/* Target input */}
                    <div>
                        <label className="text-xs font-bold text-inksoft uppercase">Target</label>
                        <input 
                            className="w-full bg-line p-3 rounded-lg border border-line2 mt-1" 
                            value={currentSearchTab.keyword} 
                            onChange={(e) => {
                                const newKeyword = e.target.value;
                                setKeyword(newKeyword);
                                setSearchTabs(tabs => tabs.map(t => 
                                t.id === activeTabId ? {...t, keyword: newKeyword} : t
                                ));
                            }} 
                        />
                    </div>

                    {/* Search Mode */}
                    <div className="bg-line/50 p-1 rounded-lg flex text-xs font-bold uppercase">
                        <button 
                            onClick={() => {
                            setSearchMode('relevance');
                            setSearchTabs(tabs => tabs.map(t => 
                                t.id === activeTabId ? {...t, searchMode: 'relevance'} : t
                            ));
                            }} 
                            className={`flex-1 py-2 rounded transition ${currentSearchTab.searchMode === 'relevance' ? 'bg-line2 text-white shadow' : 'text-inksoft hover:text-white'}`}
                        >
                            Default
                        </button>
                        <button 
                            onClick={() => {
                            setSearchMode('newest');
                            setSearchTabs(tabs => tabs.map(t => 
                                t.id === activeTabId ? {...t, searchMode: 'newest'} : t
                            ));
                            }} 
                            className={`flex-1 py-2 rounded transition flex items-center justify-center gap-1.5 ${currentSearchTab.searchMode === 'newest' ? 'bg-amber-600 text-white shadow' : 'text-inksoft hover:text-white'}`}
                        >
                            <Zap size={13} /> Fresh
                        </button>
                    </div>
                
                    {/* PINNED SEARCHES */}
                    {pinnedSearches.length > 0 && (
                        <div className="bg-panel/50 p-3 rounded-lg border border-line2/50">
                            <div className="text-xs font-bold text-yellow-400 uppercase mb-2 flex items-center gap-2">
                                <Star size={12} fill="currentColor" />
                                <span>Pinned Searches</span>
                            </div>
                            <div className="space-y-2">
                            {pinnedSearches.map(pinned => (
                                <button
                                key={pinned.id}
                                onClick={() => handleLoadPinnedSearch(pinned)}
                                className="w-full text-left p-2 bg-line hover:bg-line2 rounded border border-line2 transition group"
                                >
                                <div className="text-sm font-semibold text-white truncate">
                                    {pinned.name}
                                </div>
                                <div className="text-xs text-inksoft mt-1 truncate">
                                    {pinned.keyword || 'No keyword'}
                                </div>
                                <div className="flex gap-2 mt-1 text-[10px] text-inkfaint">
                                    {pinned.minPrice && <span>Min: {pinned.minPrice}€</span>}
                                    {pinned.maxPrice && <span>Max: {pinned.maxPrice}€</span>}
                                </div>
                                </button>
                            ))}
                            </div>
                        </div>
                    )}

                    {/* Must Include */}
                    <div>
                        <label className="text-xs font-bold text-green-400 uppercase">Must Include</label>
                        <input 
                            className="w-full bg-line p-3 rounded-lg border border-line2 mt-1" 
                            value={currentSearchTab.mustInclude} 
                            onChange={(e) => {
                                const newValue = e.target.value;
                                setMustInclude(newValue);
                                setSearchTabs(tabs => tabs.map(t => 
                                t.id === activeTabId ? {...t, mustInclude: newValue} : t
                                ));
                            }} 
                        />
                    </div>

                    {/* Min/Max Price */}
                    <div className="grid grid-cols-2 gap-3">
                        <input 
                            placeholder="Min €" 
                            className="w-full bg-line p-3 rounded-lg" 
                            value={currentSearchTab.minPrice} 
                            onChange={(e) => {
                                const newValue = e.target.value;
                                setMinPrice(newValue);
                                setSearchTabs(tabs => tabs.map(t => 
                                t.id === activeTabId ? {...t, minPrice: newValue} : t
                                ));
                            }} 
                        />
                        <input 
                            placeholder="Max €" 
                            className="w-full bg-line p-3 rounded-lg" 
                            value={currentSearchTab.maxPrice} 
                            onChange={(e) => {
                                const newValue = e.target.value;
                                setMaxPrice(newValue);
                                setSearchTabs(tabs => tabs.map(t => 
                                t.id === activeTabId ? {...t, maxPrice: newValue} : t
                                ));
                            }} 
                        />
                    </div>

                    {/* Pages/Depth */}
                    <div className="pt-2">
                        <div className="flex justify-between text-xs text-inksoft mb-2">
                            <span>Pages</span>
                            <span>{currentSearchTab.depth}</span>
                        </div>
                        <input 
                            type="range" 
                            min="1" 
                            max="10" 
                            value={currentSearchTab.depth} 
                            onChange={(e) => {
                                const newValue = parseInt(e.target.value);
                                setDepth(newValue);
                                setSearchTabs(tabs => tabs.map(t => 
                                t.id === activeTabId ? {...t, depth: newValue} : t
                                ));
                            }} 
                            className="w-full h-2 bg-line2 rounded-lg appearance-none cursor-pointer accent-accent" 
                        />
                    </div>
                    
                    {/* Deep Scan */}
                    <div className="bg-line/30 p-3 rounded-lg border border-line2/50">
                        <div className="flex items-center space-x-3">
                            <input 
                                type="checkbox" 
                                checked={currentSearchTab.deepScan} 
                                onChange={(e) => {
                                    const newValue = e.target.checked;
                                    setDeepScan(newValue);
                                    setSearchTabs(tabs => tabs.map(t => 
                                    t.id === activeTabId ? {...t, deepScan: newValue} : t
                                    ));
                                }} 
                                className="w-5 h-5 accent-purple-500" 
                            />
                            <label className="text-sm font-bold text-ink">Deep Scan</label>
                        </div>
                    </div>

                    {/* Insomnia Mode */}
                    <div className={`p-3 rounded-lg border flex items-center justify-between transition ${insomnia ? 'bg-orange-900/20 border-orange-500' : 'bg-line/30 border-line2/50'}`}>
                        <div className="flex items-center gap-2">
                            <Coffee size={16} className={insomnia ? 'text-orange-400' : 'text-inksoft'} />
                            <label className={`text-sm font-bold ${insomnia ? 'text-orange-400' : 'text-inksoft'}`}>Insomnia Mode</label>
                        </div>
                        <input type="checkbox" checked={insomnia} onChange={(e) => setInsomnia(e.target.checked)} className="w-5 h-5 accent-orange-500" />
                    </div>

                </div>
                
                {/* Auto Sniper Status Block */}
                <div className={`mt-6 p-4 rounded-xl border transition-colors ${
                    searchTabs.some(t => t.monitoring) 
                        ? 'bg-green-900/20 border-green-500/50' 
                        : 'bg-line/30 border-line2'
                }`}>
                    <div className="flex justify-between items-center mb-2">
                        <span className="text-xs font-bold uppercase text-inksoft">Auto-Sniper</span>
                        {searchTabs.some(t => t.monitoring) && <span className="animate-pulse w-2 h-2 rounded-full bg-green-500"></span>}
                    </div>
                    <button 
                        onClick={() => handleToggleMonitoring(activeTabId)}
                        className={`w-full py-2 rounded font-bold text-xs transition ${
                            currentSearchTab.monitoring 
                                ? 'bg-red-500 hover:bg-red-600 text-white' 
                                : 'bg-green-600 hover:bg-green-500 text-white'
                        }`}
                    >
                        {currentSearchTab.monitoring ? "STOP MONITORING THIS TAB" : "START MONITORING THIS TAB"}
                    </button>
                    <div className="flex justify-between text-[10px] text-inkfaint mt-2 px-1">
                        <span>Active: {searchTabs.filter(t => t.monitoring).length} tabs | Queue: {scanQueue.length}</span>
                        <span>Last: {formatLastScan(currentSearchTab.lastScan)}</span>
                    </div>
                </div>
            </div>
        ) : (
            // 🅱️ EMPIRE MODE — sidebar placeholder (full screen overlay handles it)
            <div className="flex-1 flex items-center justify-center text-line2 text-sm">
              Loading Empire...
            </div>
        )}

        {/* 4. FOOTER (ONLY IN HUNTER MODE) */}
        {activeSection === 'hunter' && (
            <div className="p-6 border-t border-line bg-panel">
                <div className="flex gap-2">
                    <button 
                        onClick={runScan}
                        disabled={loading || queueProcessing}
                        className={`flex-1 font-bold p-4 rounded-lg transition shadow-lg ${
                            loading ? "bg-line2" : 
                            runwayStatus === 'cooldown' ? "bg-yellow-600 hover:bg-yellow-500 text-white" :
                            "bg-gradient-to-r from-accent to-accent-dark text-white hover:opacity-90"
                        }`}
                    >
                        {loading ? "HUNTING..." : 
                        runwayStatus === 'cooldown' ? 
                        `QUEUE FOR ${Math.floor(countdownTime / 60)}:${(countdownTime % 60).toString().padStart(2, '0')}` :
                        "SCAN NOW"}
                    </button>
                    
                    {(loading || queueProcessing) && (
                        <button 
                            onClick={async () => {
                                scanAbortRef.current?.abort('cancelled');
                                setCancelRequested(true);
                                setScanQueue([]);
                                setQueueProcessing(false);
                                setLoading(false);
                                setCurrentlyScanning(null);
                                setProgressMsg("Cancelling scan...");
                                setProgressPct(0);
                                setStartTime(null);
                                try {
                                    const { data: { session } } = await supabase.auth.getSession();
                                    await fetch(`${API_URL}/api/scan/cancel`, {
                                        method: 'POST',
                                        headers: { Authorization: `Bearer ${session?.access_token}` },
                                    });
                                    setProgressMsg("Scan cancelled");
                                } catch { setProgressMsg("Scan cancelled"); }
                                setTimeout(() => setCancelRequested(false), 1000);
                            }}
                            className="px-6 font-bold p-4 rounded-lg bg-red-600 hover:bg-red-500 text-white transition shadow-lg"
                        >
                        ✕
                        </button>
                    )}
                </div>
                
                <div className="mt-4">
                    <div className="flex justify-between text-xs text-inksoft mb-1">
                        <span>{progressMsg}</span>
                        <div className="flex space-x-2">
                            {loading && <span className="text-accent-light font-mono">{elapsedTime}</span>}
                            {loading && <span className="text-inkfaint">/</span>}
                            {loading && <span className="text-inkfaint font-mono">{remainingTime}</span>}
                            <span className="font-bold text-white ml-2">{Math.round(progressPct)}%</span>
                        </div>
                    </div>
                    <div className="w-full bg-line rounded-full h-2 overflow-hidden">
                        <div className="bg-accent h-2 transition-all duration-300 ease-out" style={{ width: `${progressPct}%` }}></div>
                    </div>
                </div>
            </div>
        )}

        {/* 5. ACCOUNT (mobile-only; desktop keeps these in the ATC tower) */}
        <div className="lg:hidden px-4 py-3 border-t border-line flex items-center justify-between">
            <button
                onClick={() => { setShowSettings(true); setMobileSidebarOpen(false); }}
                className="flex items-center gap-2 text-sm text-inksoft hover:text-white transition"
            >
                <Settings size={16} /> Settings
            </button>
            <button
                onClick={() => supabase.auth.signOut()}
                className="text-xs font-bold text-inkfaint hover:text-red-400 transition"
            >
                SIGN OUT
            </button>
        </div>
      </div>

      {/* --- MAIN CONTENT --- */}
      <div className="flex-1 flex flex-col h-screen overflow-hidden bg-void relative min-w-0">

        {/* Mobile top bar (hamburger to open the sidebar drawer) */}
        <div className="lg:hidden flex items-center gap-3 px-4 py-3 border-b border-line bg-panel">
            <button
                onClick={() => setMobileSidebarOpen(true)}
                className="text-ink2 hover:text-white p-1 -ml-1"
                title="Open menu"
            >
                <Menu size={24} />
            </button>
            <h1 className="text-lg font-display font-bold text-transparent bg-clip-text bg-gradient-to-r from-accent-light to-accent-dark flex-1">Hunter X</h1>
            <button
                onClick={() => setShowMobileActions(true)}
                className="text-ink2 hover:text-white p-1"
                title="Quick actions"
            >
                <Command size={19} />
            </button>
            <div className="relative">
                <button
                    onClick={() => setShowNotifCenter(v => { if (!v) markAllNotifsRead(); return !v; })}
                    className="text-ink2 hover:text-white p-1 relative"
                    title="Notifications"
                >
                    <Bell size={20} />
                    {unreadNotifCount > 0 && <span className="absolute top-0 right-0 w-2.5 h-2.5 rounded-full bg-red-500 border-2 border-panel" />}
                </button>
                {showNotifCenter && (
                    <>
                        <div className="fixed inset-0 z-40" onClick={() => setShowNotifCenter(false)} />
                        <div className="absolute right-0 top-full mt-2 w-72 max-h-96 overflow-y-auto bg-panel border border-line rounded-xl shadow-2xl z-50">
                            <div className="px-4 py-3 border-b border-line flex items-center justify-between sticky top-0 bg-panel">
                                <span className="text-sm font-bold text-white">Notifications</span>
                                {notifications.length > 0 && (
                                    <button onClick={() => setNotifications([])} className="text-[10px] text-inkfaint hover:text-red-400 uppercase font-bold tracking-wider">Clear all</button>
                                )}
                            </div>
                            {notifications.length === 0 ? (
                                <div className="text-center text-inkfaint text-xs py-10 px-4">No notifications yet.</div>
                            ) : (
                                notifications.map(n => (
                                    <div key={n.id} className="flex gap-3 px-4 py-3 border-b border-line last:border-b-0">
                                        <div className={`w-1.5 h-1.5 rounded-full mt-1.5 flex-shrink-0 ${
                                            n.type === 'drop' ? 'bg-green-400' : n.type === 'error' ? 'bg-red-500' : n.type === 'new' ? 'bg-accent-light' : 'bg-inkfaint'
                                        }`} />
                                        <div className="min-w-0">
                                            <div className="text-xs text-ink2 leading-snug">{n.title}</div>
                                            <div className="text-[10px] text-inkfaint mt-0.5">{n.sub} · {getRelativeTime(n.ts)}</div>
                                        </div>
                                    </div>
                                ))
                            )}
                        </div>
                    </>
                )}
            </div>
        </div>

        {isMobile ? (
          <div className="flex-1 overflow-y-auto p-4 space-y-4">

            {/* SEARCH BOX */}
            <div className="bg-panel rounded-xl border border-line p-4 space-y-3">
              <div className="flex gap-2">
                <input
                  type="text"
                  inputMode="search"
                  placeholder="Search an item..."
                  value={mobileKeyword}
                  onChange={(e) => setMobileKeyword(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') handleMobileQuickSearch(); }}
                  className="flex-1 bg-void border border-line2 rounded-lg px-4 py-3 text-base text-white placeholder-inkfaint focus:outline-none focus:border-accent"
                  autoFocus
                />
                <button
                  onClick={() => handleMobileQuickSearch()}
                  disabled={mobileSearching || !mobileKeyword.trim()}
                  className={`px-5 rounded-lg font-bold transition ${
                    mobileSearching || !mobileKeyword.trim()
                      ? 'bg-line text-inkfaint'
                      : 'bg-gradient-to-r from-accent to-accent-dark text-white'
                  }`}
                >
                  {mobileSearching ? '…' : <Search size={18} />}
                </button>
              </div>

              <div className="flex gap-2">
                <input
                  type="number"
                  inputMode="numeric"
                  placeholder="Min €"
                  value={mobileMinPrice}
                  onChange={(e) => setMobileMinPrice(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') handleMobileQuickSearch(); }}
                  className="w-1/2 bg-void border border-line2 rounded-lg px-3 py-2 text-sm text-white placeholder-inkfaint focus:outline-none focus:border-accent"
                />
                <input
                  type="number"
                  inputMode="numeric"
                  placeholder="Max €"
                  value={mobileMaxPrice}
                  onChange={(e) => setMobileMaxPrice(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') handleMobileQuickSearch(); }}
                  className="w-1/2 bg-void border border-line2 rounded-lg px-3 py-2 text-sm text-white placeholder-inkfaint focus:outline-none focus:border-accent"
                />
              </div>

              <label className="flex items-center gap-2 text-xs text-inksoft">
                <input type="checkbox" checked={mobileDeepScan} onChange={(e) => setMobileDeepScan(e.target.checked)} className="accent-accent" />
                <span>Deep scan (seller rating, views &amp; likes — a bit slower)</span>
              </label>

              <div className="flex items-center justify-between text-xs text-inksoft">
                <span>Results: ~{mobilePages * 40} items</span>
                <div className="flex items-center gap-1 bg-void border border-line2 rounded-lg">
                  <button
                    onClick={() => setMobilePages(p => Math.max(1, p - 1))}
                    disabled={mobilePages <= 1}
                    className="w-8 h-8 flex items-center justify-center text-ink2 disabled:text-line2"
                  >
                    −
                  </button>
                  <span className="w-6 text-center font-bold text-white">{mobilePages}</span>
                  <button
                    onClick={() => setMobilePages(p => Math.min(5, p + 1))}
                    disabled={mobilePages >= 5}
                    className="w-8 h-8 flex items-center justify-center text-ink2 disabled:text-line2"
                  >
                    +
                  </button>
                </div>
              </div>

              {mobileRecentSearches.length > 0 && (
                <div className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1">
                  {mobileRecentSearches.map(kw => (
                    <button
                      key={kw}
                      onClick={() => handleMobileQuickSearch(kw)}
                      className={`flex-shrink-0 whitespace-nowrap text-xs px-3 py-1.5 rounded-full border transition ${
                        kw === mobileKeyword ? 'bg-accent border-accent text-white' : 'bg-void border-line text-inksoft'
                      }`}
                    >
                      {kw}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* PROGRESS */}
            {mobileSearching && (
              <div className="bg-panel rounded-xl border border-line p-4">
                <div className="flex justify-between text-xs text-inksoft mb-2">
                  <span>{progressMsg}</span>
                  <span className="font-bold text-white">{Math.round(progressPct)}%</span>
                </div>
                <div className="w-full bg-line rounded-full h-2 overflow-hidden">
                  <div className="bg-accent h-2 transition-all duration-300 ease-out" style={{ width: `${progressPct}%` }}></div>
                </div>
              </div>
            )}

            {/* SKELETON LOADING */}
            {mobileSearching && mobileResults.length === 0 && (
              <div className="space-y-3">
                {Array.from({ length: 5 }).map((_, i) => (
                  <div key={`skeleton-mobile-${i}`} className="flex gap-3 bg-panel rounded-xl border border-line p-3">
                    <div className="w-20 h-20 bg-line/60 rounded-lg animate-pulse flex-shrink-0" />
                    <div className="flex-1 space-y-2 py-1">
                      <div className="h-3 bg-line/60 rounded animate-pulse" />
                      <div className="h-3 w-2/3 bg-line/60 rounded animate-pulse" />
                      <div className="h-5 w-1/3 bg-line/60 rounded animate-pulse mt-2" />
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* ERROR */}
            {mobileError && !mobileSearching && (
              <div className="bg-red-900/30 border border-red-800 text-red-300 text-sm rounded-xl p-4">{mobileError}</div>
            )}

            {/* EMPTY STATE */}
            {!mobileSearching && !mobileError && mobileResults.length === 0 && (
              <div className="text-center text-line2 text-sm py-16">
                Search an item to get quick intel — price, score, and market info.
              </div>
            )}

            {/* INTEL SUMMARY */}
            {!mobileSearching && mobileIntel && (
              <div className="bg-panel rounded-xl border border-line p-4 space-y-3">
                <div className="flex items-center gap-2">
                  <div className="w-2.5 h-2.5 rounded-full animate-pulse flex-shrink-0" style={{ backgroundColor: mobileIntel.marketStatus.color }}></div>
                  <span className="text-sm font-bold" style={{ color: mobileIntel.marketStatus.color }}>{mobileIntel.marketStatus.status} Market</span>
                  <span className="text-[10px] text-inkfaint ml-auto">CV {(mobileIntel.marketStatus.cv * 100).toFixed(0)}%</span>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <div className="text-[10px] text-inkfaint uppercase font-bold">Median</div>
                    <div className="text-lg font-bold text-white">{mobileIntel.median.toFixed(0)} €</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-inkfaint uppercase font-bold">Average</div>
                    <div className="text-lg font-bold text-white">{mobileIntel.average.toFixed(0)} €</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-inkfaint uppercase font-bold">Best Deal</div>
                    <div className="text-lg font-bold text-green-400">{mobileIntel.best.toFixed(0)} €</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-inkfaint uppercase font-bold">Closed Deals</div>
                    <div className="text-lg font-bold text-purple-400">{mobileIntel.reservedItems.length}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-inkfaint uppercase font-bold">Closed Avg</div>
                    <div className="text-lg font-bold text-purple-400">{mobileIntel.reservedItems.length > 0 ? `${mobileIntel.reservedAvg.toFixed(0)} €` : '—'}</div>
                  </div>
                </div>

                {mobileIntel.empireStats && (
                  <div className="flex items-start gap-2 pt-2 border-t border-line">
                    <span className="text-lg flex-shrink-0">🏛️</span>
                    <p className="text-xs text-ink2">
                      {mobileIntel.empireStats.avgProfit != null
                        ? <>Averaged <strong className="text-green-400">+{mobileIntel.empireStats.avgProfit.toFixed(0)}€</strong> on {mobileIntel.empireStats.soldCount} sold like this in Empire.</>
                        : <>{mobileIntel.empireStats.unsoldCount} unsold like this in Empire already.</>
                      }
                    </p>
                  </div>
                )}

                {(mobileIntel.cheapCount > 0 || mobileIntel.hotCount > 0) && (
                  <div className="flex flex-wrap gap-2 pt-1">
                    {mobileIntel.cheapCount > 0 && (
                      <span className="text-[11px] bg-green-900/30 border border-green-700/50 text-green-400 px-2 py-1 rounded-full">🎯 {mobileIntel.cheapCount} below-avg deals</span>
                    )}
                    {mobileIntel.hotCount > 0 && (
                      <span className="text-[11px] bg-orange-900/30 border border-orange-700/50 text-orange-400 px-2 py-1 rounded-full">🔥 {mobileIntel.hotCount} hot listings</span>
                    )}
                  </div>
                )}

                {mobileIntel.variants.length > 1 && (
                  <div className="pt-2 border-t border-line space-y-1.5">
                    <div className="text-[10px] text-inkfaint uppercase font-bold">Variants</div>
                    {mobileIntel.variants.slice(0, 4).map((v, idx) => (
                      <div key={idx} className="flex justify-between text-xs text-ink2">
                        <span className="truncate mr-2">{v.model}{v.storage && v.storage !== 'Unknown' ? ` ${v.storage}` : ''}</span>
                        <span className="text-inksoft flex-shrink-0">{v.items.length}x · avg {v.avgPrice.toFixed(0)}€</span>
                      </div>
                    ))}
                  </div>
                )}

                {mobileIntel.reservedItems.length > 0 && (
                  <div className="pt-2 border-t border-line space-y-1.5">
                    <div className="text-[10px] text-inkfaint uppercase font-bold">Recently Closed (Reserved)</div>
                    {mobileIntel.reservedItems.slice(0, 5).map((item, idx) => (
                      <a key={idx} href={item.url} target="_blank" className="flex justify-between text-xs">
                        <span className="text-ink2 truncate mr-2">{item.title}</span>
                        <span className="text-purple-400 font-bold flex-shrink-0">{item.price}</span>
                      </a>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* SORT & FILTER */}
            {!mobileSearching && mobileResults.length > 0 && (
              <div className="flex gap-2">
                <select
                  value={mobileSortKey}
                  onChange={(e) => setMobileSortKey(e.target.value as any)}
                  className="flex-1 bg-panel border border-line rounded-lg px-3 py-2 text-sm text-ink focus:outline-none"
                >
                  <option value="score">Sort: Score</option>
                  <option value="price_asc">Sort: Price ↑</option>
                  <option value="price_desc">Sort: Price ↓</option>
                  <option value="newest">Sort: Newest</option>
                  <option value="views">Sort: Views</option>
                </select>
                <label className="flex items-center gap-1.5 text-xs text-inksoft bg-panel border border-line rounded-lg px-3 whitespace-nowrap">
                  <input type="checkbox" checked={mobileReservedOnly} onChange={(e) => setMobileReservedOnly(e.target.checked)} className="accent-purple-500" />
                  Reserved only
                </label>
                <button
                  onClick={() => {
                    setMobileBulkMode(v => !v);
                    setMobileSelectedUrls(new Set());
                  }}
                  className={`px-3 rounded-lg text-xs font-bold whitespace-nowrap border ${
                    mobileBulkMode ? 'bg-accent border-accent text-white' : 'bg-panel border-line text-inksoft'
                  }`}
                >
                  {mobileBulkMode ? 'Cancel' : 'Select'}
                </button>
              </div>
            )}

            {/* BULK ACTION BAR */}
            {mobileBulkMode && mobileSelectedUrls.size > 0 && (
              <div className="flex items-center gap-2 bg-panel border border-accent rounded-xl p-3 sticky top-0 z-20">
                <span className="text-xs font-bold text-ink flex-shrink-0">{mobileSelectedUrls.size} selected</span>
                <div className="flex gap-2 ml-auto">
                  <button
                    onClick={() => setCompareItems(mobileResults.filter(i => mobileSelectedUrls.has(i.url)))}
                    disabled={mobileSelectedUrls.size < 2 || mobileSelectedUrls.size > 4}
                    className="text-xs font-bold px-2.5 py-1.5 rounded-lg bg-accent text-white disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1"
                  >
                    ⚖️ Compare
                  </button>
                  <button
                    onClick={() => {
                      const items = mobileResults.filter(i => mobileSelectedUrls.has(i.url));
                      bulkPin(items);
                      setMobileSelectedUrls(new Set());
                      setMobileBulkMode(false);
                    }}
                    className="text-xs font-bold px-2.5 py-1.5 rounded-lg bg-pink-600 text-white"
                  >
                    📌 Pin
                  </button>
                  <button
                    onClick={() => {
                      const items = mobileResults.filter(i => mobileSelectedUrls.has(i.url));
                      bulkBlacklistSellers(items);
                      setMobileSelectedUrls(new Set());
                      setMobileBulkMode(false);
                    }}
                    className="text-xs font-bold px-2.5 py-1.5 rounded-lg bg-red-600 text-white"
                  >
                    🚫 Blacklist Sellers
                  </button>
                  <button
                    onClick={() => {
                      const items = mobileResults.filter(i => mobileSelectedUrls.has(i.url));
                      exportItemsToCsv(items, `wallapop-${mobileKeyword || 'export'}.csv`);
                    }}
                    className="text-xs font-bold px-2.5 py-1.5 rounded-lg bg-line text-ink2"
                  >
                    ⬇️ CSV
                  </button>
                </div>
              </div>
            )}

            {/* RESULTS */}
            {!mobileSearching && mobileResults.length > 0 && (
              <div className="space-y-3">
                <div className="text-xs text-inkfaint uppercase font-bold tracking-wider px-1">{mobileDisplayedResults.length} results</div>
                {mobileDisplayedResults.map((item, idx) => (
                  <a
                    key={idx}
                    href={item.url}
                    target="_blank"
                    onClick={(e) => {
                      if (mobileBulkMode) {
                        e.preventDefault();
                        setMobileSelectedUrls(prev => {
                          const next = new Set(prev);
                          if (next.has(item.url)) next.delete(item.url); else next.add(item.url);
                          return next;
                        });
                        return;
                      }
                      if (e.metaKey || e.ctrlKey) { markAsVisited(item.url); return; }
                      e.preventDefault();
                      markAsVisited(item.url);
                      setQuickLookItem(item);
                    }}
                    className={`flex gap-3 bg-panel rounded-xl border p-3 relative ${
                      mobileSelectedUrls.has(item.url) ? 'border-accent ring-2 ring-accent' :
                      item.is_reserved ? 'border-purple-500' :
                      item.hasPriceDrop ? 'border-green-500' : 'border-line'
                    }`}
                  >
                    {mobileBulkMode ? (
                      <div className={`absolute top-2 left-2 w-7 h-7 rounded-full flex items-center justify-center shadow-lg z-10 border-2 ${
                        mobileSelectedUrls.has(item.url) ? 'bg-accent border-accent text-white' : 'bg-void/80 border-line2'
                      }`}>
                        {mobileSelectedUrls.has(item.url) && <span className="text-xs font-bold">✓</span>}
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={(e) => { e.preventDefault(); e.stopPropagation(); setScoreBreakdownFor(v => v === item.url ? null : item.url); }}
                        className={`absolute top-2 left-2 w-7 h-7 rounded-full flex items-center justify-center text-[11px] font-bold shadow-lg z-10 cursor-pointer ${
                        item.hunterScore >= 7.5 ? 'bg-green-500 text-black' :
                        item.hunterScore <= 3.0 ? 'bg-red-500 text-white' :
                        'bg-yellow-500 text-black'
                      }`}>
                        {item.hunterScore}
                      </button>
                    )}
                    {renderScoreBreakdown(item, 'mobile')}
                    {item.hasPriceDrop && (
                      <div className="absolute top-9 -left-1 z-10 bg-green-500 text-black text-[9px] font-bold px-2 py-0.5 rounded-r shadow-lg">
                        -{item.dropAmount}€
                      </div>
                    )}
                    <div className="w-20 h-20 bg-void rounded-lg overflow-hidden flex-shrink-0">
                      {item.image ? <img src={item.image} className="w-full h-full object-cover" /> : <div className="flex h-full items-center justify-center text-[10px] text-line2">NO IMAGE</div>}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-semibold text-ink leading-tight line-clamp-2">{item.title}</div>
                      <div className="flex items-center justify-between mt-1.5">
                        <div className="flex items-baseline gap-1.5">
                          {item.hasPriceDrop && (
                            <span className="text-[11px] text-inkfaint line-through">{(parseFloat(item.price) + item.dropAmount).toFixed(0)}€</span>
                          )}
                          <span className="text-lg font-bold text-green-400">{item.price}</span>
                        </div>
                        {item.is_reserved && <span className="text-[9px] bg-purple-600 px-1.5 py-0.5 rounded text-white font-bold">RESERVED</span>}
                      </div>
                      <div className="flex items-center gap-3 text-[11px] text-inkfaint font-mono mt-1">
                        <span>👁️ {item.views}</span>
                        <span>❤️ {item.likes}</span>
                        {mobileDeepScan && item.sellerName !== 'Unknown' && (
                          <span className="truncate">👤 {item.sellerName} ({item.sellerRating}★)</span>
                        )}
                      </div>
                      {renderSparkline(item.url)}
                      {getUnsoldCountForTitle(item.title) > 0 && (
                        <div className="mt-1.5 text-[10px] font-semibold bg-amber-900/20 border border-amber-700/40 text-amber-400 rounded px-2 py-1 inline-block">
                          📦 {getUnsoldCountForTitle(item.title)} unsold in Empire
                        </div>
                      )}
                    </div>
                    {!mobileBulkMode && (
                      <>
                        <button
                          onClick={(e) => { e.preventDefault(); e.stopPropagation(); if (item.sellerName && item.sellerName !== 'Unknown') handleBlockSeller(item.sellerName); }}
                          className="absolute top-2 right-20 w-7 h-7 rounded-full flex items-center justify-center shadow-lg bg-void/80 text-inksoft"
                          title="Block seller"
                        >
                          🚫
                        </button>
                        <button
                          onClick={(e) => { e.preventDefault(); e.stopPropagation(); shareItem(item); }}
                          className="absolute top-2 right-11 w-7 h-7 rounded-full flex items-center justify-center shadow-lg bg-void/80 text-inksoft"
                          title="Share"
                        >
                          📤
                        </button>
                        <button
                          onClick={(e) => { e.preventDefault(); e.stopPropagation(); toggleWatchlist(item); }}
                          className={`absolute top-2 right-2 w-7 h-7 rounded-full flex items-center justify-center shadow-lg transition ${watchlist.some(w => w.url === item.url) ? 'bg-pink-600 text-white' : 'bg-void/80 text-inksoft'}`}
                        >
                          📌
                        </button>
                      </>
                    )}
                  </a>
                ))}
              </div>
            )}
          </div>
        ) : (
          <>
         {/* CONTROL TOWER + TAB BAR — merged into one chrome block (no seam between them) */}
<div className="bg-void border-b border-line">
<div className={`px-4 pt-3 pb-2 transition ${
  runwayStatus === 'active'
    ? 'bg-red-950/20'
    : runwayStatus === 'cooldown'
    ? 'bg-amber-950/20'
    : ''
}`}>
  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
    {/* Left: Runway Status */}
    <div className="flex items-center gap-4">
      <div className="flex items-center gap-3">
        <div className={`w-2.5 h-2.5 rounded-full flex-shrink-0 ${
          runwayStatus === 'active' ? 'bg-red-500 animate-pulse' :
          runwayStatus === 'cooldown' ? 'bg-amber-500' : 'bg-emerald-500'
        }`} />
        <div>
          <div className={`text-sm font-bold uppercase tracking-wider ${
            runwayStatus === 'active' ? 'text-red-400' :
            runwayStatus === 'cooldown' ? 'text-amber-400' :
            'text-emerald-400'
          }`}>
            {runwayStatus === 'active' ? 'ACTIVE' : runwayStatus === 'cooldown' ? 'COOLDOWN' : 'CLEAR'}
          </div>
          <div className="text-xs text-inksoft">
            {runwayStatus === 'active' && currentlyScanning && (
              <>Currently: {searchTabs.find(t => t.id === currentlyScanning)?.name || 'Scanning...'}</>
            )}
            {runwayStatus === 'cooldown' && currentlyScanning && (
              <>Waiting: {searchTabs.find(t => t.id === currentlyScanning)?.name || 'Queue...'} (clearance required)</>
            )}
            {runwayStatus === 'cooldown' && !currentlyScanning && lastScanTimestamp > 0 && (
              <>Last: {Math.floor((Date.now() - lastScanTimestamp) / 1000)}s ago</>
            )}
            {runwayStatus === 'clear' && <>Runway Clear - Ready to Scan</>}
          </div>
        </div>
      </div>
      
      {/* Next Available Timer */}
        {runwayStatus === 'cooldown' && countdownTime > 0 && (
          <div className="ml-6 px-3 py-1 bg-amber-950/40 border border-amber-800/50 rounded">
            <div className="text-xs text-amber-400 font-mono">
              Next: {Math.floor(countdownTime / 60)}:{(countdownTime % 60).toString().padStart(2, '0')}
            </div>
          </div>
        )}
    </div>
    
    {/* Right: Queue Info */}
    <div className="flex items-center gap-3 flex-wrap">

      {/* QUEUE CHIPS */}
          {scanQueue.length > 0 && (
            <div className="flex items-center gap-2 flex-wrap">
              
              {/* Show first 3 items */}
              {scanQueue.slice(0, 3).map((id, idx) => {
                 const tab = searchTabs.find(t => t.id === id);
                 const isNext = idx === 0;
                 return (
                   <div key={id} className={`flex items-center px-2 py-0.5 rounded text-[10px] border transition ${isNext ? 'bg-accent-dark/40 border-accent/50 text-accent-light' : 'bg-panel border-line2 text-inksoft'}`}>
                      {isNext && <span className="mr-1 text-accent-light font-bold">▶</span>}
                      <span className="max-w-[80px] truncate">{tab?.name || 'Unknown'}</span>
                      <button 
                        onClick={(e) => { 
                            e.stopPropagation(); 
                            const targetId = id; // Capture ID securely

                            // 1. Remove from Queue (Visual)
                            setScanQueue(prev => prev.filter(x => x !== targetId)); 

                            // 2. Kill Monitoring Flag (Logic)
                            setSearchTabs(prev => prev.map(t => 
                                t.id === targetId ? { ...t, monitoring: false } : t
                            ));
                            
                            // 3. If this item was 'Next' (waiting on runway), we also need to cancel the active intent
                            if (currentlyScanning === targetId) {
                                setCurrentlyScanning(null);
                                setQueueProcessing(false);
                            }
                        }}
                        className="ml-1.5 hover:text-red-400 text-inkfaint font-bold cursor-pointer"
                        title="Stop Monitoring & Remove"
                      >
                        ×
                      </button>
                   </div>
                 )
              })}

          {/* Overflow indicator if more than 3 */}
          {scanQueue.length > 3 && (
             <div className="px-2 py-0.5 bg-panel rounded border border-line text-[10px] text-inksoft">
               +{scanQueue.length - 3} more
             </div>
          )}

          {/* Clear Button */}
          <button 
            onClick={handleClearQueue}
            className="ml-1 text-[10px] text-red-500 hover:text-red-400 font-bold uppercase hover:underline"
            title="Clear entire queue"
          >
            Clear
          </button>
          
          {/* Vertical Divider */}
          <div className="w-px h-4 bg-line mx-2"></div>
        </div>
      )}
      
      {/* The Tower Label */}
      <div className="text-xs text-inkfaint flex items-center gap-1.5">
        <Radar size={13} />
        <span>Control Tower</span>
      </div>

      {/* Vertical Divider */}
      <div className="h-4 w-px bg-line mx-1"></div>

      {/* GENERAL — Board & History are global (one watchlist, one history store),
          not scoped to whichever search tab happens to be active */}
      <div className="flex items-center gap-1">
        <button
          onClick={() => setGeneralView(v => v === 'board' ? null : 'board')}
          className={`flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-semibold transition ${
            generalView === 'board' ? 'bg-pink-600 text-white' : 'text-inksoft hover:text-white hover:bg-line'
          }`}
          title="Board (all searches)"
        >
          <Pin size={12} /> Board
        </button>
        <button
          onClick={() => setGeneralView(v => v === 'history' ? null : 'history')}
          className={`flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-semibold transition ${
            generalView === 'history' ? 'bg-teal-600 text-white' : 'text-inksoft hover:text-white hover:bg-line'
          }`}
          title="History (all searches)"
        >
          <History size={12} /> History
        </button>
      </div>

      {/* Vertical Divider */}
      <div className="h-4 w-px bg-line mx-1"></div>

      {/* COMMAND PALETTE TRIGGER */}
      <button
        onClick={() => { setPaletteQuery(''); setPaletteIndex(0); setShowCommandPalette(true); }}
        className="hidden sm:flex items-center gap-1.5 px-2 py-1 text-inkfaint hover:text-white hover:bg-line rounded transition text-[10px] font-mono border border-line2"
        title="Command palette"
      >
        <Command size={11} /> K
      </button>

      {/* NOTIFICATION CENTER */}
      <div className="relative">
        <button
          onClick={() => {
            setShowNotifCenter(v => {
              if (!v) markAllNotifsRead();
              return !v;
            });
          }}
          className="p-1.5 text-inksoft hover:text-white hover:bg-line rounded transition relative"
          title="Notifications"
        >
          <Bell size={16} />
          {unreadNotifCount > 0 && (
            <span className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-red-500 border-2 border-void" />
          )}
        </button>
        {showNotifCenter && (
          <>
            <div className="fixed inset-0 z-40" onClick={() => setShowNotifCenter(false)} />
            <div className="absolute right-0 top-full mt-2 w-80 max-h-96 overflow-y-auto bg-panel border border-line rounded-xl shadow-2xl z-50">
              <div className="px-4 py-3 border-b border-line flex items-center justify-between sticky top-0 bg-panel">
                <span className="text-sm font-bold text-white">Notifications</span>
                {notifications.length > 0 && (
                  <button onClick={() => setNotifications([])} className="text-[10px] text-inkfaint hover:text-red-400 uppercase font-bold tracking-wider">Clear all</button>
                )}
              </div>
              {notifications.length === 0 ? (
                <div className="text-center text-inkfaint text-xs py-10 px-4">No notifications yet. Scans, price drops, and errors will show up here.</div>
              ) : (
                notifications.map(n => (
                  <div key={n.id} className="flex gap-3 px-4 py-3 border-b border-line last:border-b-0 hover:bg-line/30">
                    <div className={`w-1.5 h-1.5 rounded-full mt-1.5 flex-shrink-0 ${
                      n.type === 'drop' ? 'bg-green-400' : n.type === 'error' ? 'bg-red-500' : n.type === 'new' ? 'bg-accent-light' : 'bg-inkfaint'
                    }`} />
                    <div className="min-w-0">
                      <div className="text-xs text-ink2 leading-snug">{n.title}</div>
                      <div className="text-[10px] text-inkfaint mt-0.5">{n.sub} · {getRelativeTime(n.ts)}</div>
                    </div>
                  </div>
                ))
              )}
            </div>
          </>
        )}
      </div>

      {/* SETTINGS */}
      <button
        onClick={() => setShowSettings(true)}
        className="p-1.5 text-inksoft hover:text-white hover:bg-line rounded transition"
        title="Open Global Settings"
      >
        <Settings size={16} />
      </button>

      {/* Sign out */}
      <button
        onClick={() => supabase.auth.signOut()}
        className="p-1.5 text-inkfaint hover:text-red-400 hover:bg-line rounded transition"
        title="Sign out"
      >
        <LogOut size={15} />
      </button>

    </div>
  </div>
</div>                

        {/* TAB BAR */}
<div className="flex items-center gap-2 bg-void px-4 pb-2 overflow-x-auto">
  {searchTabs.map((tab, index) => (
  <div 
    key={tab.id}
    draggable // ✅ Draggable is active
    onDragStart={(e) => {
        dragItem.current = index;
        e.dataTransfer.effectAllowed = "move";
        e.currentTarget.style.opacity = "0.5"; 
    }}
    onDragEnter={() => {
        dragOverItem.current = index;
    }}
    onDragEnd={(e) => {
        e.currentTarget.style.opacity = "1"; 
        handleSort(); // ✅ Trigger sort
    }}
    onDragOver={(e) => e.preventDefault()}
    
    // ✅ Styles are properly inside the tag now
    className={`relative flex items-center gap-2 px-4 py-2 rounded-lg cursor-pointer transition whitespace-nowrap select-none ${
      activeTabId === tab.id
        ? 'bg-accent text-white shadow-lg' 
        : 'bg-panel text-ink2 hover:bg-line'
    }`}
    onClick={() => {
      setActiveTabId(tab.id);
      setSearchTabs(prev => prev.map(t => t.id === tab.id ? { ...t, unread: false } : t));
    }}
  >
      {/* 1. EDIT MODE */}
      {renamingTabId === tab.id ? (
        <input
          type="text"
          value={renameValue}
          onChange={(e) => setRenameValue(e.target.value)}
          onBlur={() => {
            if (renameValue.trim()) handleRenameTab(tab.id, renameValue.trim());
            setRenamingTabId(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              if (renameValue.trim()) handleRenameTab(tab.id, renameValue.trim());
              setRenamingTabId(null);
            }
            if (e.key === 'Escape') setRenamingTabId(null);
          }}
          onClick={(e) => e.stopPropagation()}
          autoFocus
          className="bg-line px-2 py-1 rounded text-sm w-32 outline-none border border-accent-light"
        />
      ) : (
        /* 2. NORMAL MODE */
        <>
          <span 
            className="font-medium"
            onDoubleClick={(e) => {
              e.stopPropagation();
              setRenamingTabId(tab.id);
              setRenameValue(tab.name);
            }}
            title="Double-click to rename"
          >
            {tab.name}
          </span>

          {/* Unread Dot */}
          {tab.unread && (
            <span className="absolute -top-1 -right-1 flex h-3 w-3">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-accent-light opacity-75"></span>
              <span className="relative inline-flex rounded-full h-3 w-3 bg-accent"></span>
            </span>
          )}
          
          {/* Last Scan Time */}
          {tab.lastScan > 0 && (
            <span className="text-[9px] text-inkfaint ml-2">
              {formatLastScan(tab.lastScan)}
            </span>
          )}
        </>
      )}
      
      {/* 3. STATUS ICONS */}
      {currentlyScanning === tab.id ? (
        <Loader2 size={14} className="animate-spin ml-2" />
      ) : scanQueue.includes(tab.id) ? (
        <Pause size={14} className="opacity-50 ml-2" />
      ) : tab.monitoring ? (
        <Eye size={14} className="ml-2" />
      ) : null}

      {/* Item Count */}
      {tab.items.length > 0 && (
        <span className="text-xs bg-void/50 px-2 py-0.5 rounded ml-1">
          {tab.items.length}
        </span>
      )}

      {/* 4. ACTION BUTTONS */}
      <button
        onClick={(e) => {
            e.stopPropagation();
            handleToggleMonitoring(tab.id);
        }}
        className={`ml-2 transition text-sm ${
            tab.monitoring ? 'text-green-400' : 'text-inkfaint hover:text-green-400'
        }`}
        title={tab.monitoring ? 'Stop monitoring' : 'Start monitoring'}
      >
        {tab.monitoring ? <Eye size={13} /> : <EyeOff size={13} />}
      </button>

      <button
        onClick={(e) => {
            e.stopPropagation();
            handlePinSearch(tab);
        }}
        className={`ml-2 transition ${
            pinnedSearches.find(p => p.id === tab.id) ? 'text-yellow-400' : 'text-inkfaint hover:text-yellow-400'
        }`}
        title={pinnedSearches.find(p => p.id === tab.id) ? 'Unpin' : 'Pin search'}
      >
        <Star size={13} fill={pinnedSearches.find(p => p.id === tab.id) ? 'currentColor' : 'none'} />
      </button>

      {/* Close Button */}
      {searchTabs.length > 1 && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            handleCloseTab(tab.id);
          }}
          className="ml-1 hover:text-red-400 transition"
        >
          <X size={13} />
        </button>
      )}
  </div>
))}

  <button
    onClick={handleAddTab}
    className="px-4 py-2 bg-line hover:bg-line2 rounded-lg text-ink2 transition flex items-center gap-2 whitespace-nowrap"
  >
    <Plus size={16} />
    <span>New Search</span>
  </button>
</div>
</div>

        {/* RESULTS HEADER + COMMAND BAR — merged into one chrome block. Hidden while
            viewing a General (Board/History) section, since those have their own headers. */}
        {!generalView && (
        <div className="bg-panel border-b border-line shadow-md z-10">
        <div className="p-4 sm:px-6 sm:pt-4 sm:pb-3 flex flex-col gap-3 sm:flex-row sm:justify-between sm:items-center">
          <div className="flex items-center gap-4">
            <div className="flex items-center gap-4">
            <h2 className="text-xl font-display font-bold text-white tracking-tight">Results</h2>
            
            {/* The Items Counter Badge */}
            <div className="flex items-center justify-center bg-line px-3 py-1 rounded-full border border-line2">
                <span className="text-ink font-mono text-xs font-bold">{filteredItems.length}</span>
                <span className="text-inksoft font-mono text-[10px] ml-1 uppercase">Items</span>
            </div>

            {/* 🔥 PASTE THE NEW CLEAR BUTTON HERE 🔥 */}
            {filteredItems.length > 0 && (
              <button
                onClick={handleClearResults}
                className="ml-2 text-[10px] bg-panel hover:bg-red-900/30 text-inkfaint hover:text-red-400 px-3 py-1.5 rounded border border-line hover:border-red-800 transition uppercase font-bold tracking-wider flex items-center gap-1"
                title="Wipe screen blank"
              >
                <Trash2 size={11} /> Clear
              </button>
            )}
            {filteredItems.length > 0 && (activeTab === 'grid' || activeTab === 'table' || activeTab === 'fresh') && (
              <button
                onClick={() => {
                  setBulkSelectMode(v => !v);
                  setSelectedUrls(new Set());
                }}
                className={`ml-1 text-[10px] px-3 py-1.5 rounded border transition uppercase font-bold tracking-wider ${
                  bulkSelectMode ? 'bg-accent border-accent text-white' : 'bg-panel hover:bg-line text-inkfaint hover:text-white border-line'
                }`}
              >
                {bulkSelectMode ? 'Cancel' : 'Select'}
              </button>
            )}
          </div>
          </div>
          <div className="flex bg-void p-1 rounded-lg border border-line overflow-x-auto max-w-full">
            <button onClick={() => handleViewChange('grid')} className={`flex-shrink-0 whitespace-nowrap px-4 py-2 rounded-md text-sm font-semibold transition ${activeTab === 'grid' ? 'bg-line text-white' : 'text-inksoft hover:text-white'}`}>Grid</button>
            <button onClick={() => handleViewChange('table')} className={`flex-shrink-0 whitespace-nowrap px-4 py-2 rounded-md text-sm font-semibold transition ${activeTab === 'table' ? 'bg-line text-white' : 'text-inksoft hover:text-white'}`}>Table</button>
            <button onClick={() => handleViewChange('fresh')} className={`flex-shrink-0 whitespace-nowrap px-4 py-2 rounded-md text-sm font-semibold transition flex items-center gap-1.5 ${activeTab === 'fresh' ? 'bg-amber-600 text-white' : 'text-amber-500 hover:text-white'}`}><Zap size={14} /> Fresh</button>
            <button onClick={() => handleViewChange('intel')} className={`flex-shrink-0 whitespace-nowrap px-4 py-2 rounded-md text-sm font-semibold transition ${activeTab === 'intel' ? 'bg-purple-600 text-white' : 'text-inksoft hover:text-white'}`}>Intel</button>
            <button onClick={() => handleViewChange('visuals')} className={`flex-shrink-0 whitespace-nowrap px-4 py-2 rounded-md text-sm font-semibold transition ${activeTab === 'visuals' ? 'bg-accent text-white' : 'text-inksoft hover:text-white'}`}>Visuals</button>
          </div>
        </div>

        {/* --- COMMAND BAR --- */}
        {(activeTab === 'grid' || activeTab === 'table' || activeTab === 'fresh') && (
            <div className="bg-panel/95 backdrop-blur-md px-4 sm:px-6 pb-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sticky top-0 z-20">

                <div className="flex items-center space-x-3 bg-void/50 p-1 rounded-lg border border-line/50 w-full sm:w-auto">
                    <div className="flex items-center px-3 flex-1 sm:flex-initial">
                        <Search size={14} className="text-inkfaint mr-2 flex-shrink-0" />
                        <input
                            placeholder="Filter results..."
                            className="bg-transparent border-none text-sm text-white w-full sm:w-48 focus:outline-none placeholder-inkfaint"
                            value={localFilterText}
                            onChange={(e) => setLocalFilterText(e.target.value)}
                        />
                    </div>
                    <div className="h-6 w-px bg-line"></div>
                    <label className="flex items-center space-x-2 text-xs text-inksoft cursor-pointer px-3 hover:text-white transition">
                        <input type="checkbox" checked={searchDescription} onChange={(e) => setSearchDescription(e.target.checked)} className="accent-accent" />
                        <span>Description</span>
                    </label>
                </div>

                {activeTab !== 'fresh' && (
                    <div className="flex items-center space-x-2">
                        <div className="text-xs font-bold text-inkfaint uppercase tracking-wider">Sort By</div>
                        <div className="flex items-center bg-void border border-line2 rounded-lg overflow-hidden transition hover:border-inkfaint">
                            <span className="pl-3 text-inkfaint">
                                {sortKey === 'hunter_score' ? <Target size={14} /> :
                                 sortKey === 'price' ? <Euro size={14} /> :
                                 sortKey === 'time' ? <Clock size={14} /> :
                                 sortKey === 'views' ? <Eye size={14} /> : <Star size={14} />}
                            </span>
                            <select
                                value={sortKey} 
                                onChange={(e) => { setSortKey(e.target.value); setSortAsc(false); }} 
                                className="bg-void text-ink text-sm px-3 py-1.5 outline-none appearance-none cursor-pointer font-medium"
                            >
                                <option value="hunter_score">Hunter Score</option>
                                <option value="price">Price</option>
                                <option value="time">Listed Time</option>
                                <option value="views">Views</option>
                                <option value="rating">Seller Rating</option>
                            </select>
                            <button
                                onClick={() => setSortAsc(!sortAsc)}
                                className="px-3 py-1.5 hover:bg-line text-ink2 border-l border-line transition"
                            >
                                {sortAsc ? <ArrowUp size={14} /> : <ArrowDown size={14} />}
                            </button>
                        </div>
                    </div>
                )}
                {activeTab === 'fresh' && (
                     <div className="flex items-center gap-1.5 px-4 py-1 bg-amber-900/20 border border-amber-900/50 rounded text-amber-500 text-xs font-bold uppercase">
                        <Zap size={12} /> Live Feed Mode
                     </div>
                )}

                <div className="flex items-center space-x-4">
                    {/* ➕ NEW "GOOD SCORE" CHECKBOX */}
                  <label className="group flex items-center space-x-2 text-sm cursor-pointer select-none">
                      <div className={`w-4 h-4 rounded border flex items-center justify-center transition ${showGoodOnly ? 'bg-green-500 border-green-500' : 'border-inkfaint'}`}>
                          {showGoodOnly && <span className="text-black text-[10px] font-bold">✓</span>}
                      </div>
                      <input 
                          type="checkbox" 
                          checked={showGoodOnly} 
                          onChange={(e) => setShowGoodOnly(e.target.checked)} 
                          className="hidden" 
                      />
                      <span className={`transition ${showGoodOnly ? 'text-green-400 font-bold' : 'text-ink2 group-hover:text-white'}`}>
                          Good Scores (&gt;7)
                      </span>
                  </label>
                    <label className="group flex items-center space-x-2 text-sm cursor-pointer">
                        <div className={`w-4 h-4 rounded border flex items-center justify-center transition ${showReserved ? 'bg-purple-600 border-purple-600' : 'border-inkfaint'}`}>
                            {showReserved && <span className="text-white text-[10px]">✓</span>}
                        </div>
                        <input type="checkbox" checked={showReserved} onChange={(e) => setShowReserved(e.target.checked)} className="hidden" />
                        <span className="text-ink2 group-hover:text-white">Reserved</span>
                    </label>
                    <label className="group flex items-center space-x-2 text-sm cursor-pointer">
                         <div className={`w-4 h-4 rounded border flex items-center justify-center transition ${showHot ? 'bg-red-500 border-red-500' : 'border-inkfaint'}`}>
                            {showHot && <span className="text-white text-[10px]">✓</span>}
                        </div>
                        <input type="checkbox" checked={showHot} onChange={(e) => setShowHot(e.target.checked)} className="hidden" />
                        <span className="text-ink2 group-hover:text-white">Hot</span>
                    </label>
                </div>
            </div>
        )}

        {/* BULK ACTION BAR */}
        {bulkSelectMode && selectedUrls.size > 0 && (
          <div className="bg-void/80 border-t border-accent px-4 sm:px-6 py-2.5 flex items-center gap-3 sticky top-0 z-20">
            <span className="text-xs font-bold text-ink">{selectedUrls.size} selected</span>
            <div className="flex items-center gap-2 ml-auto">
              <button
                onClick={() => setCompareItems(sortedItems.filter(i => selectedUrls.has(i.url)))}
                disabled={selectedUrls.size < 2 || selectedUrls.size > 4}
                title={selectedUrls.size < 2 ? 'Select at least 2 items' : selectedUrls.size > 4 ? 'Compare works best with up to 4 items' : ''}
                className="text-xs font-bold px-3 py-1.5 rounded-lg bg-accent text-white hover:opacity-90 transition disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1.5"
              >
                <Scale size={12} /> Compare
              </button>
              <button
                onClick={() => {
                  const items = sortedItems.filter(i => selectedUrls.has(i.url));
                  bulkPin(items);
                  setSelectedUrls(new Set());
                  setBulkSelectMode(false);
                }}
                className="text-xs font-bold px-3 py-1.5 rounded-lg bg-pink-600 text-white hover:opacity-90 transition"
              >
                📌 Pin All
              </button>
              <button
                onClick={() => {
                  const items = sortedItems.filter(i => selectedUrls.has(i.url));
                  bulkBlacklistSellers(items);
                  setSelectedUrls(new Set());
                  setBulkSelectMode(false);
                }}
                className="text-xs font-bold px-3 py-1.5 rounded-lg bg-red-600 text-white hover:opacity-90 transition"
              >
                🚫 Blacklist Sellers
              </button>
              <button
                onClick={() => {
                  const items = sortedItems.filter(i => selectedUrls.has(i.url));
                  exportItemsToCsv(items, `wallapop-${currentSearchTab?.keyword || 'export'}.csv`);
                }}
                className="text-xs font-bold px-3 py-1.5 rounded-lg bg-line text-ink2 hover:bg-line2 transition"
              >
                ⬇️ Export CSV
              </button>
              <button
                onClick={() => setSelectedUrls(new Set())}
                className="text-xs font-bold px-3 py-1.5 rounded-lg text-inkfaint hover:text-white transition"
              >
                Clear
              </button>
            </div>
          </div>
        )}
        </div>
        )}

        <div className="flex-1 overflow-y-auto p-4 sm:p-6 scrollbar-thin scrollbar-thumb-line scrollbar-track-transparent">
          
          {/* === BOARD (GENERAL) === */}
          {generalView === 'board' && (
              <div className="grid grid-cols-3 gap-6 h-full">
                  {['inbox', 'negotiating', 'bought'].map(status => (
                      <div key={status} className="bg-panel rounded-xl border border-line flex flex-col h-full overflow-hidden">
                          <div className={`p-4 border-b border-line font-bold uppercase text-sm ${status === 'inbox' ? 'text-accent-light' : status === 'negotiating' ? 'text-amber-400' : 'text-green-400'}`}>
                              {status === 'inbox' ? '📥 Inbox' : status === 'negotiating' ? '💬 Negotiating' : '✅ Bought'}
                          </div>
                          <div className="flex-1 overflow-y-auto p-4 space-y-3 bg-void/50">
                              {watchlist.filter(w => w.status === status).map((w, idx) => (
                                  <div key={idx} className={`bg-panel p-3 rounded-lg border shadow-sm group hover:border-inkfaint transition ${
                                      watchlistStatus[w.url] === 'reserved' ? 'border-purple-600' :
                                      (watchlistStatus[w.url] === 'sold' || watchlistStatus[w.url] === 'removed') ? 'border-red-800 opacity-70' :
                                      'border-line'
                                  }`}>
                                      <div className="flex gap-3">
                                          <div className="w-16 h-16 bg-black rounded overflow-hidden flex-shrink-0">
                                              <img src={w.image} className="w-full h-full object-cover"/>
                                          </div>
                                          <div className="flex-1 min-w-0">
                                              <div className="flex items-start justify-between gap-2">
                                                  <div className="text-xs font-semibold text-ink truncate">{w.title}</div>
                                                  {w.tag && (
                                                      <span
                                                          className="text-[9px] font-bold px-1.5 py-0.5 rounded-full flex-shrink-0"
                                                          style={{ background: `hsla(${tagHue(w.tag)}, 65%, 45%, .18)`, color: `hsl(${tagHue(w.tag)}, 65%, 65%)` }}
                                                      >
                                                          {w.tag}
                                                      </span>
                                                  )}
                                              </div>
                                              <div className="flex items-center gap-2 mt-1">
                                                  <div className="text-green-400 font-bold text-sm">{w.price}</div>
                                                  {watchlistStatus[w.url] === 'reserved' && (
                                                      <span className="text-[9px] bg-purple-900/50 text-purple-300 px-1.5 py-0.5 rounded border border-purple-700 font-bold">🔒 RESERVED</span>
                                                  )}
                                                  {(watchlistStatus[w.url] === 'sold' || watchlistStatus[w.url] === 'removed') && (
                                                      <span className="text-[9px] bg-red-900/50 text-red-300 px-1.5 py-0.5 rounded border border-red-700 font-bold">👻 GONE</span>
                                                  )}
                                              </div>
                                              <div className="flex gap-2 mt-2">
                                                  <a href={w.url} target="_blank" className="text-[10px] bg-line hover:bg-line2 px-2 py-1 rounded">Open</a>
                                                  {status !== 'inbox' && <button onClick={()=>moveWatchlistItem(w.url, 'inbox')} className="text-[10px] bg-line hover:bg-line2 px-2 py-1 rounded">⬅</button>}
                                                  {status !== 'bought' && <button onClick={()=>moveWatchlistItem(w.url, status === 'inbox' ? 'negotiating' : 'bought')} className="text-[10px] bg-accent hover:bg-accent px-2 py-1 rounded text-white">➡</button>}
                                                  {status === 'bought' && <button onClick={()=>handleMoveToStock(w)} className="text-[10px] bg-emerald-600 hover:bg-emerald-500 px-2 py-1 rounded text-white">→ Vault</button>}
                                                  <button onClick={()=>{ db.removeWatchlistItem(w.url); setWatchlist(l => l.filter(x => x.url !== w.url)); }} className="text-[10px] text-red-500 hover:text-red-400 px-2">✕</button>
                                              </div>
                                          </div>
                                      </div>
                                      <div className="flex items-center gap-2 mt-2 pt-2 border-t border-line">
                                          <input
                                              defaultValue={w.tag || ''}
                                              placeholder="+ tag"
                                              maxLength={16}
                                              onBlur={(e) => { if (e.target.value !== (w.tag || '')) updateWatchlistMeta(w.url, { tag: e.target.value.trim() }); }}
                                              className="w-16 flex-shrink-0 bg-transparent border border-dashed border-line2 rounded px-1.5 py-1 text-[10px] text-ink2 placeholder-inkfaint focus:outline-none focus:border-accent"
                                          />
                                          <input
                                              defaultValue={w.note || ''}
                                              placeholder="Add a note…"
                                              maxLength={140}
                                              onBlur={(e) => { if (e.target.value !== (w.note || '')) updateWatchlistMeta(w.url, { note: e.target.value }); }}
                                              className="flex-1 min-w-0 bg-transparent border border-dashed border-line2 rounded px-2 py-1 text-[10px] italic text-inksoft placeholder-inkfaint focus:outline-none focus:border-accent focus:not-italic"
                                          />
                                      </div>
                                  </div>
                              ))}
                              {watchlist.filter(w => w.status === status).length === 0 && <div className="text-center text-line2 text-xs py-10">Empty</div>}
                          </div>
                      </div>
                  ))}
              </div>
          )}

  {/* === HISTORY (GENERAL, FOLDERS + GHOSTS) === */}
          {generalView === 'history' && (
              <div className="flex h-full gap-6">
                  {/* LEFT: FOLDER SIDEBAR */}
                  <div className="w-64 bg-panel rounded-xl border border-line flex flex-col overflow-hidden">
                      <div className="p-4 bg-void/50 border-b border-line font-bold text-sm uppercase text-inksoft">📁 Search Folders</div>
                      <div className="flex-1 overflow-y-auto">
                          <button 
                             onClick={() => setSelectedHistoryKeyword("ALL")}
                             className={`w-full text-left px-4 py-3 text-sm font-medium border-l-4 transition hover:bg-line/50 ${selectedHistoryKeyword === "ALL" ? "border-accent bg-line text-white" : "border-transparent text-inksoft"}`}
                          >
                             🌍 All Items
                          </button>
                          {uniqueKeywords.map(kw => (
                              <button 
                                 key={kw} 
                                 onClick={() => setSelectedHistoryKeyword(kw)}
                                 className={`w-full text-left px-4 py-3 text-sm font-medium border-l-4 transition hover:bg-line/50 ${selectedHistoryKeyword === kw ? "border-accent bg-line text-white" : "border-transparent text-inksoft"}`}
                              >
                                 📂 {kw}
                              </button>
                          ))}
                      </div>
                      <div className="p-3 border-t border-line bg-void/30">
                          <button onClick={exportHistory} className="w-full bg-line hover:bg-line2 text-white py-2 rounded text-xs font-bold transition">⬇ Export CSV</button>
                      </div>
                  </div>

                  {/* RIGHT: CONTENT */}
                  <div className="flex-1 flex flex-col space-y-4">
                      {/* STATS HEADER */}
                      <div className="flex justify-between items-center bg-panel p-4 rounded-xl border border-line">
                          <div>
                              <h3 className="text-lg font-bold text-ink">
                                  {selectedHistoryKeyword === "ALL" ? "Global Database" : `Folder: ${selectedHistoryKeyword}`}
                              </h3>
                              <div className="text-inksoft text-xs mt-1">
                                  Found <strong>{historyViewItems.length}</strong> items.
                                  Sold: <strong className="text-red-400">{historyViewItems.filter(h => h.isSold).length}</strong>.
                                  Reserved: <strong className="text-purple-400">{historyViewItems.filter(h => h.isReserved).length}</strong>
                              </div>
                          </div>
                          {selectedHistoryKeyword !== "ALL" && (
                              <div className="text-right text-xs text-inkfaint">
                                  Last Scan: {new Date(scanLogs.find(l => l.keyword === selectedHistoryKeyword)?.timestamp || 0).toLocaleString()}
                              </div>
                          )}
                      </div>
                      {/* PRICE EVOLUTION GRAPH */}
                      {selectedHistoryKeyword !== "ALL" && scanLogs.filter(l => l.keyword === selectedHistoryKeyword).length > 1 && (
                          <div className="bg-panel p-5 rounded-xl border border-line">
                              <h3 className="text-sm font-bold text-ink2 mb-4">📈 Price Evolution: {selectedHistoryKeyword}</h3>
                              <div className="h-64">
                                  <Suspense fallback={<div className="h-full flex items-center justify-center text-line2 text-xs">Loading chart…</div>}>
                                      <HistoryPriceChart scanLogs={scanLogs} selectedHistoryKeyword={selectedHistoryKeyword} history={history} />
                                  </Suspense>
                              </div>

                              {/* Trend indicator */}
                              {(() => {
                                  const logs = scanLogs
                                      .filter(l => l.keyword === selectedHistoryKeyword)
                                      .sort((a, b) => a.timestamp - b.timestamp);
                                  
                                  if (logs.length < 2) return null;
                                  
                                  const first = logs[0];
                                  const last = logs[logs.length - 1];
                                  
                                  const firstItems = Object.values(history).filter(h => 
                                      h.keywords && h.keywords.includes(selectedHistoryKeyword) &&
                                      h.firstSeen && h.firstSeen <= first.timestamp
                                  );
                                  const lastItems = Object.values(history).filter(h => 
                                      h.keywords && h.keywords.includes(selectedHistoryKeyword) &&
                                      h.firstSeen && h.firstSeen <= last.timestamp
                                  );
                                  
                                  const firstAvg = firstItems.length > 0 
                                      ? firstItems.reduce((sum, h) => sum + h.lastPrice, 0) / firstItems.length 
                                      : 0;
                                  const lastAvg = lastItems.length > 0 
                                      ? lastItems.reduce((sum, h) => sum + h.lastPrice, 0) / lastItems.length 
                                      : 0;
                                  
                                  const change = ((lastAvg - firstAvg) / firstAvg) * 100;
                                  const isGood = change < 0; // Price going down = good
                                  
                                  return (
                                      <div className={`mt-3 p-3 rounded-lg border ${isGood ? 'bg-green-900/20 border-green-700/50' : 'bg-red-900/20 border-red-700/50'}`}>
                                          <div className="flex items-center justify-between">
                                              <span className="text-sm text-ink2">
                                                  <strong>Trend Analysis:</strong>
                                              </span>
                                              <div className={`flex items-center gap-2 ${isGood ? 'text-green-400' : 'text-red-400'}`}>
                                                  <span className="text-xl">{isGood ? '📉' : '📈'}</span>
                                                  <span className="font-bold text-lg">
                                                      {change > 0 ? '+' : ''}{change.toFixed(1)}%
                                                  </span>
                                              </div>
                                          </div>
                                          <p className="text-xs text-inksoft mt-1">
                                              {isGood 
                                                  ? `Prices are dropping! Market average decreased from ${firstAvg.toFixed(0)}€ to ${lastAvg.toFixed(0)}€`
                                                  : `Prices are rising. Market average increased from ${firstAvg.toFixed(0)}€ to ${lastAvg.toFixed(0)}€`
                                              }
                                          </p>
                                      </div>
                                  );
                              })()}
                          </div>
                      )}
                      {/* TABLE */}
                      <div className="flex-1 bg-panel rounded-xl border border-line overflow-hidden relative">
                        <div className="absolute inset-0 overflow-y-auto scrollbar-thin scrollbar-thumb-line2">
                            <table className="w-full text-left">
                                <thead className="bg-void/80 text-inksoft text-xs uppercase border-b border-line sticky top-0 z-10">
                                    <tr>
                                        <th className="p-4">Status</th>
                                        <th className="p-4">Item</th>
                                        <th className="p-4">Current</th>
                                        <th className="p-4">Trend</th>
                                        <th className="p-4">Last Seen</th>
                                        <th className="p-4">Action</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-line text-sm">
                                    {historyViewItems.map((h, idx) => {
                                        const drop = h.firstPrice - h.lastPrice;
                                        return (
                                            <tr
                                                key={idx}
                                                id={`history-row-${encodeURIComponent(h.url)}`}
                                                className={`hover:bg-line/30 transition ${
                                                    historyFocusUrl === h.url ? 'bg-accent/15 ring-1 ring-inset ring-accent' :
                                                    h.isSold ? 'opacity-60 bg-red-900/10' : h.isReserved ? 'bg-purple-900/10' : ''
                                                }`}
                                            >
                                                <td className="p-4">
                                                    {h.isSold ? (
                                                        <span className="bg-red-900/50 text-red-300 px-2 py-1 rounded text-[10px] font-bold border border-red-700">👻 SOLD/GONE</span>
                                                    ) : h.isReserved ? (
                                                        <span className="bg-purple-900/50 text-purple-300 px-2 py-1 rounded text-[10px] font-bold border border-purple-700">🔒 RESERVED</span>
                                                    ) : (
                                                        <span className="bg-green-900/30 text-green-400 px-2 py-1 rounded text-[10px] font-bold border border-green-700/50">ACTIVE</span>
                                                    )}
                                                </td>
                                                <td className="p-4 font-medium text-ink max-w-xs truncate" title={h.title}>{h.title}</td>
                                                <td className="p-4 font-bold text-white">{h.lastPrice}€</td>
                                                <td className="p-4">
                                                    {drop > 0 ? (
                                                        <span className="text-green-400 font-bold bg-green-900/30 px-2 py-1 rounded text-xs">📉 -{drop}€</span>
                                                    ) : (
                                                        <span className="text-inkfaint">-</span>
                                                    )}
                                                </td>
                                                <td className="p-4 text-inkfaint text-xs">{new Date(h.lastSeen).toLocaleDateString()}</td>
                                                <td className="p-4"><a href={h.url} target="_blank" className="text-accent-light hover:underline">View</a></td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                      </div>
                  </div>
              </div>
          )}

          {/* === SMART INTEL TAB === */}
        {!generalView && activeTab === 'intel' && marketStats && (
  <div className="space-y-6">
    
    {/* MARKET STATUS HEADER */}
    {(() => {
      const prices = filteredItems.map(i => i.cleanPrice || 0).filter(p => p > 0);
      const marketStatus = calculateMarketStatus(prices);
      const productType = detectProductType(keyword);
      const variants = extractVariants(filteredItems, productType);
      
      return (
        <>
          {/* Top Stats Cards */}
          <div className="grid grid-cols-4 gap-4">
            <div className="bg-panel p-5 rounded-xl border border-line shadow-lg">
              <div className="text-inksoft text-xs uppercase font-bold mb-1">Market Status</div>
              <div className="flex items-center gap-3">
                <div 
                  className="w-3 h-3 rounded-full animate-pulse" 
                  style={{ backgroundColor: marketStatus.color }}
                ></div>
                <div className="text-2xl font-bold" style={{ color: marketStatus.color }}>
                  {marketStatus.status}
                </div>
              </div>
              <div className="text-xs text-inkfaint mt-2">{marketStatus.description}</div>
              <div className="text-xs text-inksoft mt-1">CV: {(marketStatus.cv * 100).toFixed(1)}%</div>
            </div>
            
            <div className="bg-panel p-5 rounded-xl border border-line shadow-lg">
              <div className="text-inksoft text-xs uppercase font-bold mb-1">Market Price</div>
              <div className="text-3xl font-bold text-white">{marketStats.median} €</div>
              <div className="text-xs text-inkfaint mt-2">Median &middot; Avg {marketStats.average} €</div>
            </div>
            
            <div className="bg-panel p-5 rounded-xl border border-line shadow-lg">
              <div className="text-inksoft text-xs uppercase font-bold mb-1">Variants Found</div>
              <div className="text-3xl font-bold text-purple-400">{variants.length}</div>
              <div className="text-xs text-inkfaint mt-2">Different configurations</div>
            </div>
            
            <div className="bg-panel p-5 rounded-xl border border-line shadow-lg">
              <div className="text-inksoft text-xs uppercase font-bold mb-1">Best Deal</div>
              <div className="text-3xl font-bold text-green-400">
                {Math.min(...filteredItems.map(i => i.cleanPrice || Infinity)).toFixed(0)} €
              </div>
              <div className="text-xs text-inkfaint mt-2">Lowest price found</div>
            </div>
          </div>

          {/* EMPIRE PROFIT LOOP-BACK */}
          {(() => {
            const es = getEmpireStatsForKeyword(keyword);
            if (!es) return null;
            return (
              <div className="bg-gradient-to-br from-accent/10 to-panel p-4 rounded-xl border border-accent/30 flex items-center gap-4">
                <span className="text-2xl">🏛️</span>
                <div className="flex-1">
                  <h4 className="font-bold text-accent-light text-sm">Your Empire history for this search</h4>
                  <p className="text-sm text-ink2 mt-0.5">
                    {es.avgProfit != null
                      ? <>You've averaged <strong className="text-green-400">+{es.avgProfit.toFixed(0)}€</strong> profit on {es.soldCount} sold item{es.soldCount === 1 ? '' : 's'} like this.</>
                      : <>You have {es.unsoldCount} unsold item{es.unsoldCount === 1 ? '' : 's'} like this in Empire — none sold yet.</>
                    }
                    {es.avgProfit != null && es.unsoldCount > 0 && <> {es.unsoldCount} still unsold.</>}
                  </p>
                </div>
              </div>
            );
          })()}

          {/* Smart Alerts */}
          {(() => {
            const avgPrice = prices.reduce((a, b) => a + b, 0) / prices.length;
            const cheapItems = filteredItems.filter(i => (i.cleanPrice || 0) < avgPrice * 0.8);
            const hotItems = filteredItems.filter(i => i.is_hot);
            
            return (
              <div className="grid grid-cols-3 gap-4">
                {cheapItems.length > 0 && (
                  <div className="bg-gradient-to-br from-green-900/20 to-panel p-4 rounded-xl border border-green-700/50">
                    <div className="flex items-center gap-3 mb-2">
                      <span className="text-2xl">🎯</span>
                      <div>
                        <h4 className="font-bold text-green-400 text-sm">Opportunity</h4>
                      </div>
                    </div>
                    <p className="text-sm text-ink2">
                      <strong>{cheapItems.length} items</strong> priced 20%+ below average
                    </p>
                    <p className="text-xs text-inksoft mt-1">These won't last long - act fast!</p>
                  </div>
                )}
                
                {hotItems.length > 0 && (
                  <div className="bg-gradient-to-br from-orange-900/20 to-panel p-4 rounded-xl border border-orange-700/50">
                    <div className="flex items-center gap-3 mb-2">
                      <span className="text-2xl">🔥</span>
                      <div>
                        <h4 className="font-bold text-orange-400 text-sm">Hot Items</h4>
                      </div>
                    </div>
                    <p className="text-sm text-ink2">
                      <strong>{hotItems.length} fresh listings</strong> with high engagement
                    </p>
                    <p className="text-xs text-inksoft mt-1">Recently posted, getting attention</p>
                  </div>
                )}
                
                {marketStatus.status === 'Volatile' && (
                  <div className="bg-gradient-to-br from-red-900/20 to-panel p-4 rounded-xl border border-red-700/50">
                    <div className="flex items-center gap-3 mb-2">
                      <span className="text-2xl">⚠️</span>
                      <div>
                        <h4 className="font-bold text-red-400 text-sm">Warning</h4>
                      </div>
                    </div>
                    <p className="text-sm text-ink2">
                      Market is <strong>volatile</strong> ({(marketStatus.cv * 100).toFixed(0)}% variance)
                    </p>
                    <p className="text-xs text-inksoft mt-1">Prices unpredictable - research carefully</p>
                  </div>
                )}
                
                {marketStatus.status === 'Stable' && (
                  <div className="bg-gradient-to-br from-accent-dark/20 to-panel p-4 rounded-xl border border-accent-dark/50">
                    <div className="flex items-center gap-3 mb-2">
                      <span className="text-2xl">📊</span>
                      <div>
                        <h4 className="font-bold text-accent-light text-sm">Trend</h4>
                      </div>
                    </div>
                    <p className="text-sm text-ink2">
                      Market is <strong>stable</strong> - predictable pricing
                    </p>
                    <p className="text-xs text-inksoft mt-1">Good time to buy with confidence</p>
                  </div>
                )}
              </div>
            );
          })()}

          {/* Variant Comparison Table (if multiple variants detected) */}
          {variants.length > 1 && (
            <div className="bg-panel rounded-xl border border-line overflow-hidden">
              <div className="p-4 bg-void/50 border-b border-line">
                <h3 className="font-bold text-ink text-lg">
                  {productType === 'iphone' ? '📱 iPhone Variants' : 
                   productType === 'macbook' ? '💻 MacBook Variants' : 
                   '📦 Product Variants'}
                </h3>
                <p className="text-xs text-inksoft mt-1">
                  Found {variants.length} different configurations • Click to view best deal
                </p>
              </div>
              
              <div className="overflow-x-auto">
                <table className="w-full">
                  <thead className="bg-void/80 text-inksoft text-xs uppercase border-b border-line">
                    <tr>
                      <th className="p-3 text-left">Model</th>
                      {productType === 'iphone' && <th className="p-3">Storage</th>}
                      {productType === 'iphone' && <th className="p-3">Condition</th>}
                      {productType === 'macbook' && <th className="p-3">Chip</th>}
                      {productType === 'macbook' && <th className="p-3">Size</th>}
                      <th className="p-3">Count</th>
                      <th className="p-3">Avg Price</th>
                      <th className="p-3">Best Price</th>
                      <th className="p-3">Top Score</th>
                      <th className="p-3">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line text-sm">
                    {variants
                      .sort((a: any, b: any) => b.items.length - a.items.length)
                      .map((variant: any, idx: number) => (
                        <tr key={idx} className="hover:bg-line/30 transition">
                          <td className="p-3 font-semibold text-ink">{variant.model}</td>
                          {productType === 'iphone' && (
                            <td className="p-3 text-center text-ink2">{variant.storage}</td>
                          )}
                          {productType === 'iphone' && (
                            <td className="p-3 text-center">
                              <span className={`px-2 py-1 rounded text-xs font-medium ${
                                variant.condition === 'New' ? 'bg-green-900/30 text-green-400 border border-green-700/50' :
                                variant.condition === 'Broken' ? 'bg-red-900/30 text-red-400 border border-red-700/50' :
                                variant.condition === 'Like New' ? 'bg-accent-dark/30 text-accent-light border border-accent-dark/50' :
                                'bg-line text-ink2'
                              }`}>
                                {variant.condition}
                              </span>
                            </td>
                          )}
                          {productType === 'macbook' && (
                            <td className="p-3 text-center">
                              <span className={`px-2 py-1 rounded text-xs font-medium ${
                                variant.chip?.startsWith('M') ? 'bg-purple-900/30 text-purple-400 border border-purple-700/50' :
                                'bg-line text-ink2'
                              }`}>
                                {variant.chip}
                              </span>
                            </td>
                          )}
                          {productType === 'macbook' && (
                            <td className="p-3 text-center text-ink2">{variant.size || '-'}</td>
                          )}
                          <td className="p-3 text-center">
                            <span className="bg-line px-2 py-1 rounded text-xs font-mono">
                              {variant.items.length}
                            </span>
                          </td>
                          <td className="p-3 text-center font-mono text-white">
                            {variant.avgPrice.toFixed(0)}€
                          </td>
                          <td className="p-3 text-center">
                            <div className="font-bold text-green-400 font-mono">
                              {variant.minPrice.toFixed(0)}€
                            </div>
                            <div className="text-xs text-inkfaint">
                              {(((variant.avgPrice - variant.minPrice) / variant.avgPrice) * 100).toFixed(0)}% off
                            </div>
                          </td>
                          <td className="p-3 text-center">
                            <span className={`px-2 py-1 rounded text-xs font-bold ${
                              (variant.bestDeal?.hunterScore || 0) >= 7.5 ? 'bg-green-500 text-black' :
                              (variant.bestDeal?.hunterScore || 0) <= 3 ? 'bg-red-500 text-white' :
                              'bg-yellow-500 text-black'
                            }`}>
                              {variant.bestDeal?.hunterScore?.toFixed(1) || '0'}
                            </span>
                          </td>
                          <td className="p-3 text-center">
                            
                              <a href={variant.bestDeal?.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-block bg-accent hover:bg-accent px-3 py-1 rounded text-xs text-white font-semibold transition"
                            >
                              View →
                            </a>
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Best Overall Recommendations */}
          {variants.length > 1 && (
            <div className="grid grid-cols-2 gap-4">
              {(() => {
                const bestOverall = variants.reduce((best: any, v: any) => 
                  (v.bestDeal?.hunterScore || 0) > (best.bestDeal?.hunterScore || 0) ? v : best
                );
                const mostPopular = variants.reduce((pop: any, v: any) => 
                  v.items.length > pop.items.length ? v : pop
                );
                
                return (
                  <>
                    <div className="bg-gradient-to-br from-green-900/20 to-panel p-6 rounded-xl border border-green-700/50">
                      <div className="flex items-center gap-3 mb-4">
                        <span className="text-4xl">🏆</span>
                        <div>
                          <h4 className="font-bold text-green-400 text-lg">Best Overall Deal</h4>
                          <p className="text-xs text-inksoft">Highest hunter score across all variants</p>
                        </div>
                      </div>
                      <div className="text-xl font-bold text-white mb-2">
                        {bestOverall.model} {bestOverall.storage || bestOverall.chip || ''}
                      </div>
                      <div className="text-3xl font-bold text-green-400 mb-4">
                        {bestOverall.minPrice.toFixed(0)}€
                      </div>
                      <div className="flex justify-between items-center">
                        <div className="text-sm text-ink2">
                          Score: <span className="font-bold text-green-400">{bestOverall.bestDeal?.hunterScore?.toFixed(1)}</span>
                        </div>
                        
                          <a href={bestOverall.bestDeal?.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="bg-green-600 hover:bg-green-500 px-4 py-2 rounded text-white font-semibold transition"
                        >
                          Open Deal →
                        </a>
                      </div>
                    </div>
                    
                    <div className="bg-gradient-to-br from-accent-dark/20 to-panel p-6 rounded-xl border border-accent-dark/50">
                      <div className="flex items-center gap-3 mb-4">
                        <span className="text-4xl">🔥</span>
                        <div>
                          <h4 className="font-bold text-accent-light text-lg">Most Popular Variant</h4>
                          <p className="text-xs text-inksoft">Highest supply = competitive pricing</p>
                        </div>
                      </div>
                      <div className="text-xl font-bold text-white mb-2">
                        {mostPopular.model} {mostPopular.storage || mostPopular.chip || ''}
                      </div>
                      <div className="text-2xl text-ink2 mb-4">
                        {mostPopular.items.length} listings
                      </div>
                      <div className="text-sm text-inksoft">
                        Avg: <span className="font-mono font-bold text-white">{mostPopular.avgPrice.toFixed(0)}€</span>
                        {' • '}
                        Best: <span className="font-mono font-bold text-green-400">{mostPopular.minPrice.toFixed(0)}€</span>
                      </div>
                    </div>
                  </>
                );
              })()}
            </div>
          )}

          {/* Reserved Items Section (kept from original) */}
          <div>
            <h3 className="text-xl font-bold text-ink mb-4">Confirmed Deals (Reserved Items)</h3>
            <div className="bg-panel rounded-xl border border-line overflow-hidden">
              <table className="w-full text-left">
                <thead className="bg-void/50 text-inksoft text-xs uppercase">
                  <tr>
                    <th className="p-4">Item</th>
                    <th className="p-4">Final Price</th>
                    <th className="p-4">Stats</th>
                    <th className="p-4">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {marketStats.reservedItems.map((item: any, idx: number) => (
                    <tr key={idx} className="hover:bg-line/30">
                      <td className="p-3 font-medium text-ink">{item.title}</td>
                      <td className="p-3 font-bold text-green-400">{item.price}</td>
                      <td className="p-3 text-xs font-mono text-inksoft">👁️ {item.views} ❤️ {item.likes}</td>
                      <td className="p-3">
                        <a href={item.url} target="_blank" className="text-accent-light text-xs hover:underline">
                          View
                        </a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      );
    })()}
  </div>
)}

          {/* === FRESH TAB === */}
          {!generalView && activeTab === 'fresh' && (
             <div className="space-y-4">
                 {searchMode !== 'newest' && (
                     <div className="bg-amber-900/30 border border-amber-600/50 p-4 rounded-xl flex items-center justify-between">
                         <div className="text-amber-200"><strong>⚠️ Mode Mismatch:</strong> Switch to "Fresh" mode for best results.</div>
                         <button onClick={() => setSearchMode('newest')} className="bg-amber-600 hover:bg-amber-500 text-white px-4 py-2 rounded text-sm font-bold transition">Switch</button>
                     </div>
                 )}
                 <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-6">
                 {sortedItems.length === 0 && !loading ? <div className="col-span-full text-center text-inkfaint py-20">No fresh items found.</div> : (
                    sortedItems.map((item, idx) => (
                        <div
                            key={idx}
                            onContextMenu={(e) => {
                                e.preventDefault();
                                handleBlockSeller(item.sellerName);
                            }}
                            className={`block bg-panel rounded-xl overflow-hidden border group hover:-translate-y-1 hover:shadow-2xl transition relative ${
                                selectedUrls.has(item.url) ? 'border-accent shadow-accent/20 ring-2 ring-accent' :
                                item.is_reserved ? 'border-purple-500 shadow-purple-900/20' :
                                item.hasPriceDrop ? 'border-green-500 shadow-green-900/20' : 'border-amber-500 shadow-amber-900/10'
                            }`}
                        >
                           {/* Add to Watchlist Button */}
                           <button
                                onClick={(e) => { e.preventDefault(); toggleWatchlist(item); }}
                                className={`absolute top-3 right-3 z-30 w-8 h-8 rounded-full flex items-center justify-center shadow-lg transition ${watchlist.some(w=>w.url === item.url) ? 'bg-pink-600 text-white' : 'bg-void/80 text-inksoft hover:text-white'}`}
                           >
                               📌
                           </button>
                           <button
                                onClick={(e) => { e.preventDefault(); sendToEmpire(item); }}
                                className="absolute top-3 right-12 z-30 w-8 h-8 rounded-full flex items-center justify-center shadow-lg bg-void/80 text-inksoft hover:text-white transition"
                                title="Send to Empire"
                           >
                               🏛️
                           </button>

                           <a href={item.url}
                              target="_blank"
                              onClick={(e) => {
                                  if (bulkSelectMode) {
                                      e.preventDefault();
                                      setSelectedUrls(prev => {
                                          const next = new Set(prev);
                                          if (next.has(item.url)) next.delete(item.url); else next.add(item.url);
                                          return next;
                                      });
                                      return;
                                  }
                                  if (e.metaKey || e.ctrlKey) { markAsVisited(item.url); return; }
                                  e.preventDefault();
                                  markAsVisited(item.url);
                                  setQuickLookItem(item);
                              }}
                              className="block relative"
                          >
                              {/* SEEN BADGE */}
                              {visitedUrls.has(item.url) && (
                                  <div className="absolute inset-0 z-50 pointer-events-none flex items-center justify-center">
                                      <div className="bg-void/90 border border-inkfaint text-ink2 px-3 py-1 rounded-full text-xs font-bold uppercase shadow-2xl backdrop-blur-md transform -rotate-12">
                                          👁️ SEEN
                                      </div>
                                  </div>
                              )}

                              {/* Time Badge / Bulk Checkbox (Left) */}
                              {bulkSelectMode ? (
                                  <div className={`absolute top-3 left-3 w-8 h-8 rounded-full flex items-center justify-center shadow-lg z-20 border-2 ${
                                      selectedUrls.has(item.url) ? 'bg-accent border-accent text-white' : 'bg-void/80 border-line2'
                                  }`}>
                                      {selectedUrls.has(item.url) && <span className="text-sm font-bold">✓</span>}
                                  </div>
                              ) : (
                                  <div className="absolute top-3 left-3 bg-amber-500 text-black text-xs font-bold px-2 py-1 rounded shadow-lg z-20">
                                      {getDynamicTimeAgo(item)}
                                  </div>
                              )}

                              {/* PRICE-DROP RIBBON */}
                              {item.hasPriceDrop && (
                                  <div className="absolute top-11 -left-1 z-20 bg-green-500 text-black text-[9px] font-bold px-2.5 py-0.5 rounded-r shadow-lg">
                                      -{item.dropAmount}€
                                  </div>
                              )}

                              {/* RESERVED Badge (Center) - Kept Same */}
                              {item.is_reserved && (
                                  <div className="absolute top-1/2 left-1/2 transform -translate-x-1/2 -translate-y-1/2 bg-purple-600/90 text-white px-4 py-2 rounded-lg font-bold shadow-xl border border-white/20 z-20 backdrop-blur-sm">
                                      RESERVED
                                  </div>
                              )}

                               <div className="h-48 overflow-hidden bg-void relative">
                                   {item.image ? <img src={item.image} className={`w-full h-full object-cover transition ${item.is_reserved ? 'opacity-50 grayscale' : 'opacity-90 group-hover:opacity-100'}`}/> : <div className="flex h-full items-center justify-center text-xs text-line2">NO IMAGE</div>}
                               </div>
                               <div className="p-4">
                                   <h3 className="font-semibold text-sm h-10 overflow-hidden text-ink leading-tight mb-3" title={item.title}>{item.title}</h3>
                                   <div className="flex justify-between items-center mb-2">
                                        <div className="flex items-baseline gap-1.5">
                                            {item.hasPriceDrop && (
                                                <span className="text-xs text-inkfaint line-through">{(parseFloat(item.price) + item.dropAmount).toFixed(0)}€</span>
                                            )}
                                            <span className={`text-lg font-bold ${item.is_reserved ? 'text-purple-400' : 'text-green-400'}`}>{item.price}</span>
                                        </div>
                                        <span className="relative">
                                            <button
                                                type="button"
                                                onClick={(e) => { e.preventDefault(); e.stopPropagation(); setScoreBreakdownFor(v => v === item.url ? null : item.url); }}
                                                className="text-xs text-inksoft font-mono hover:text-white transition"
                                            >
                                                Score: {item.hunterScore}
                                            </button>
                                            {renderScoreBreakdown(item, 'inline')}
                                        </span>
                                   </div>
                                   <div className="flex justify-between items-center border-t border-line pt-3 text-xs text-inkfaint font-mono">
                                        <div className="flex space-x-3">
                                            <span className="flex items-center space-x-1"><span>👁️</span><span>{item.views}</span></span>
                                            <span className="flex items-center space-x-1"><span>❤️</span><span>{item.likes}</span></span>
                                        </div>
                                   </div>
                                   {renderSparkline(item.url) && <div className="pt-2">{renderSparkline(item.url)}</div>}
                               </div>
                           </a>
                        </div>
                     ))
                 )}
                 {loading && sortedItems.length === 0 && Array.from({ length: 8 }).map((_, i) => (
                     <div key={`skeleton-fresh-${i}`} className="bg-panel rounded-xl overflow-hidden border border-line">
                         <div className="h-48 bg-line/60 animate-pulse" />
                         <div className="p-4 space-y-2">
                             <div className="h-3 bg-line/60 rounded animate-pulse" />
                             <div className="h-3 w-2/3 bg-line/60 rounded animate-pulse" />
                             <div className="h-5 w-1/3 bg-line/60 rounded animate-pulse mt-3" />
                         </div>
                     </div>
                 ))}
                 </div>
             </div>
          )}

          {/* === GRID / TABLE VIEWS === */}
          {!generalView && (activeTab === 'grid' || activeTab === 'table') && (
            <div className={activeTab === 'grid' ? "grid grid-cols-1 md:grid-cols-3 xl:grid-cols-4 gap-4 sm:gap-6" : "bg-panel rounded-xl border border-line overflow-hidden overflow-x-auto"}>
              
              {activeTab === 'table' && (
                 <table className="w-full text-left">
                    <thead className="bg-void/80 text-inksoft text-xs uppercase border-b border-line">
                        <tr>
                            {bulkSelectMode && <th className="p-4 w-8"></th>}
                            <th className="p-4">Score</th>
                            <th className="p-4">Thumb</th>
                            <th className="p-4">Details</th>
                            <th className="p-4">Demand</th>
                            <th className="p-4">Listed</th> {/* RESTORED COLUMN */}
                            <th className="p-4">Price</th>
                            <th className="p-4">Action</th>
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                        {sortedItems.map((item, idx) => (
                            <tr
                                key={idx}
                                onContextMenu={(e) => { e.preventDefault(); handleBlockSeller(item.sellerName); }}
                                onClick={() => {
                                    if (!bulkSelectMode) return;
                                    setSelectedUrls(prev => {
                                        const next = new Set(prev);
                                        if (next.has(item.url)) next.delete(item.url); else next.add(item.url);
                                        return next;
                                    });
                                }}
                                className={`hover:bg-line/30 ${bulkSelectMode ? 'cursor-pointer' : ''} ${
                                    selectedUrls.has(item.url) ? 'bg-accent/10' : item.is_reserved ? 'bg-purple-900/20' : ''
                                }`}
                            >
                                {bulkSelectMode && (
                                    <td className="p-3">
                                        <div className={`w-5 h-5 rounded flex items-center justify-center border-2 ${
                                            selectedUrls.has(item.url) ? 'bg-accent border-accent text-white' : 'border-line2'
                                        }`}>
                                            {selectedUrls.has(item.url) && <span className="text-[10px] font-bold">✓</span>}
                                        </div>
                                    </td>
                                )}
                                {/* UPDATED COLOR LOGIC FOR 0-10 SCORE */}
                                <td className="p-3">
                                    <div className="relative inline-block">
                                        <button
                                            type="button"
                                            onClick={(e) => { e.stopPropagation(); setScoreBreakdownFor(v => v === item.url ? null : item.url); }}
                                            className={`w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold cursor-pointer ${
                                            item.hunterScore >= 7.5 ? 'bg-green-500 text-black' :
                                            item.hunterScore <= 3.0 ? 'bg-red-500 text-white' :
                                            'bg-yellow-500 text-black'
                                        }`}>
                                            {item.hunterScore}
                                        </button>
                                        {renderScoreBreakdown(item, 'inline')}
                                    </div>
                                </td>
                                <td className="p-3"><div className="w-12 h-12 bg-void rounded overflow-hidden">{item.image && <img src={item.image} className="w-full h-full object-cover"/>}</div></td>
                                <td className="p-3">
                                    <div className="font-medium text-ink text-sm truncate max-w-xs" title={item.title}>{item.title}</div>
                                    <div className="flex space-x-1 mt-1">
                                        {item.isRisky && <span className="text-[9px] bg-red-600 px-1 rounded text-white font-bold">⚠️ RISKY</span>}
                                        {item.hasPriceDrop && <span className="text-[9px] bg-green-600 px-1 rounded text-white font-bold">📉 -{item.dropAmount}€</span>}
                                        {item.is_reserved && <span className="text-[9px] bg-purple-600 px-1 rounded text-white font-bold">RESERVED</span>}
                                    </div>
                                </td>
                                <td className="p-3 text-xs font-mono text-inksoft">
                                    <div>👁️ {item.views}</div>
                                    <div className="text-red-400">❤️ {item.likes}</div>
                                </td>
                                <td className="p-3 text-xs text-ink2 font-mono">
                                    {getDynamicTimeAgo(item)}
                                </td>
                                <td className="p-3 font-bold">
                                    {item.hasPriceDrop && (
                                        <span className="text-inkfaint line-through text-xs mr-1.5">{(parseFloat(item.price) + item.dropAmount).toFixed(0)}€</span>
                                    )}
                                    <span className="text-green-400">{item.price}</span>
                                </td>
                                <td className="p-3 flex gap-2" onClick={(e) => e.stopPropagation()}>
                                    <button
                                        onClick={() => { markAsVisited(item.url); setQuickLookItem(item); }}
                                        className="text-accent-light text-sm hover:underline"
                                    >
                                        Look
                                    </button>
                                    <a href={item.url} target="_blank" onClick={() => markAsVisited(item.url)} className="text-accent-light text-sm hover:underline">Open</a>
                                    <button onClick={() => toggleWatchlist(item)} className="text-pink-400 text-sm hover:text-pink-300">📌</button>
                                </td>
                            </tr>
                        ))}
                        {loading && sortedItems.length === 0 && Array.from({ length: 6 }).map((_, i) => (
                            <tr key={`skeleton-table-${i}`}>
                                <td className="p-3" colSpan={bulkSelectMode ? 7 : 6}>
                                    <div className="h-8 bg-line/60 rounded animate-pulse" />
                                </td>
                            </tr>
                        ))}
                    </tbody>
                 </table>
              )}

              {activeTab === 'grid' && sortedItems.map((item, idx) => (
                 <div
                    key={idx}
                    onContextMenu={(e) => {
                        e.preventDefault();
                        handleBlockSeller(item.sellerName);
                    }}
                 className={`block bg-panel rounded-xl overflow-hidden border group hover:-translate-y-1 hover:shadow-2xl transition relative ${
                    selectedUrls.has(item.url) ? 'border-accent shadow-accent/20 ring-2 ring-accent' :
                    item.is_reserved ? 'border-purple-500 shadow-purple-900/20' :
                    item.hasPriceDrop ? 'border-green-500 shadow-green-900/20' :
                    item.hunterScore >= 80 ? 'border-green-500 shadow-green-900/20' : 'border-line'
                 }`}>
                    {/* Watchlist Btn */}
                    <button
                        onClick={(e) => { e.preventDefault(); toggleWatchlist(item); }}
                        className={`absolute top-3 right-3 z-30 w-8 h-8 rounded-full flex items-center justify-center shadow-lg transition ${watchlist.some(w=>w.url === item.url) ? 'bg-pink-600 text-white' : 'bg-void/80 text-inksoft hover:text-white'}`}
                    >
                        📌
                    </button>
                    {/* Send to Empire */}
                    <button
                        onClick={(e) => { e.preventDefault(); sendToEmpire(item); }}
                        className="absolute top-3 right-12 z-30 w-8 h-8 rounded-full flex items-center justify-center shadow-lg bg-void/80 text-inksoft hover:text-white transition"
                        title="Send to Empire"
                    >
                        🏛️
                    </button>

                    <a href={item.url}
                       target="_blank"
                       onClick={(e) => {
                           if (bulkSelectMode) {
                               e.preventDefault();
                               setSelectedUrls(prev => {
                                   const next = new Set(prev);
                                   if (next.has(item.url)) next.delete(item.url); else next.add(item.url);
                                   return next;
                               });
                               return;
                           }
                           // Cmd/Ctrl/middle-click still opens Wallapop directly in a new tab
                           if (e.metaKey || e.ctrlKey) { markAsVisited(item.url); return; }
                           e.preventDefault();
                           markAsVisited(item.url);
                           setQuickLookItem(item);
                       }}
                       className="block relative"
                    >
                        {/* SEEN BADGE */}
                        {visitedUrls.has(item.url) && (
                            <div className="absolute inset-0 z-50 pointer-events-none flex items-center justify-center">
                                <div className="bg-void/90 border border-inkfaint text-ink2 px-3 py-1 rounded-full text-xs font-bold uppercase shadow-2xl backdrop-blur-md transform -rotate-12">
                                    👁️ SEEN
                                </div>
                            </div>
                        )}

                        {/* SCORE BUBBLE / BULK CHECKBOX */}
                        {bulkSelectMode ? (
                            <div className={`absolute top-3 left-3 w-8 h-8 rounded-full flex items-center justify-center shadow-lg z-20 border-2 ${
                                selectedUrls.has(item.url) ? 'bg-accent border-accent text-white' : 'bg-void/80 border-line2'
                            }`}>
                                {selectedUrls.has(item.url) && <span className="text-sm font-bold">✓</span>}
                            </div>
                        ) : (
                            <button
                                type="button"
                                onClick={(e) => { e.preventDefault(); e.stopPropagation(); setScoreBreakdownFor(v => v === item.url ? null : item.url); }}
                                className={`absolute top-3 left-3 w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold shadow-lg z-20 cursor-pointer ${
                                item.hunterScore >= 7.5 ? 'bg-green-500 text-black' :
                                item.hunterScore <= 3.0 ? 'bg-red-500 text-white' :
                                'bg-yellow-500 text-black'
                            }`}>
                                {item.hunterScore}
                            </button>
                        )}
                        {renderScoreBreakdown(item)}

                        {/* PRICE-DROP RIBBON */}
                        {item.hasPriceDrop && (
                            <div className="absolute top-11 -left-1 z-20 bg-green-500 text-black text-[9px] font-bold px-2.5 py-0.5 rounded-r shadow-lg">
                                -{item.dropAmount}€
                            </div>
                        )}

                        {/* IMAGE (With Fade Effect) */}
                        <div className={`h-48 overflow-hidden bg-void relative transition duration-500 ${
                            visitedUrls.has(item.url) ? 'opacity-40 grayscale' : 'opacity-90 group-hover:opacity-100'
                        }`}>
                            {item.image ? <img src={item.image} className="w-full h-full object-cover"/> : <div className="flex h-full items-center justify-center text-xs text-line2">NO IMAGE</div>}
                            {item.time_ago && <div className="absolute bottom-0 w-full bg-gradient-to-t from-black/80 to-transparent p-3 pt-8"><span className="text-xs text-white">🕒 {getDynamicTimeAgo(item)}</span></div>}
                        </div>

                        {/* CARD CONTENT */}
                        <div className="p-4">
                            <h3 className="font-semibold text-sm h-10 overflow-hidden text-ink leading-tight mb-3" title={item.title}>{item.title}</h3>
                            <div className="flex justify-between items-center mb-2">
                                <div className="flex items-baseline gap-1.5">
                                    {item.hasPriceDrop && (
                                        <span className="text-xs text-inkfaint line-through">{(parseFloat(item.price) + item.dropAmount).toFixed(0)}€</span>
                                    )}
                                    <span className="text-lg font-bold text-green-400">{item.price}</span>
                                </div>
                                <div className="text-xs text-right text-inksoft">
                                    <div className="text-ink2">{item.sellerName}</div>
                                    <div>{item.sellerRating}★ ({item.sellerReviews})</div>
                                </div>
                            </div>
                            <div className="flex justify-between items-center border-t border-line pt-3 text-xs text-inkfaint font-mono">
                                <div className="flex space-x-3">
                                    <span className="flex items-center space-x-1"><span>👁️</span><span>{item.views}</span></span>
                                    <span className="flex items-center space-x-1"><span>❤️</span><span>{item.likes}</span></span>
                                </div>
                                <span className="text-amber-500 font-bold">{item.ageMinutes != null && item.ageMinutes < 60 ? '🔥 NEW' : ''}</span>
                            </div>
                            {renderSparkline(item.url) && <div className="pt-2">{renderSparkline(item.url)}</div>}
                            {getUnsoldCountForTitle(item.title) > 0 && (
                                <div className="mt-2 text-[10px] font-semibold bg-amber-900/20 border border-amber-700/40 text-amber-400 rounded px-2 py-1">
                                    📦 {getUnsoldCountForTitle(item.title)} unsold in Empire
                                </div>
                            )}
                        </div>
                    </a>
                 </div>
              ))}
              {loading && sortedItems.length === 0 && Array.from({ length: 8 }).map((_, i) => (
                  <div key={`skeleton-${i}`} className="bg-panel rounded-xl overflow-hidden border border-line">
                      <div className="h-48 bg-line/60 animate-pulse" />
                      <div className="p-4 space-y-2">
                          <div className="h-3 bg-line/60 rounded animate-pulse" />
                          <div className="h-3 w-2/3 bg-line/60 rounded animate-pulse" />
                          <div className="h-5 w-1/3 bg-line/60 rounded animate-pulse mt-3" />
                      </div>
                  </div>
              ))}
            </div>
          )}

          {/* === NEW PRO VISUALS TAB (FIXED LAYOUT) === */}
          {!generalView && activeTab === 'visuals' && marketStats && (
             <Suspense fallback={<div className="h-full min-h-[400px] flex items-center justify-center text-line2 text-sm">Loading visuals…</div>}>
                 <VisualsPanel marketStats={marketStats} filteredItems={filteredItems} />
             </Suspense>
          )}
        </div>
          </>
        )}

          {/* Click-outside layer for the score breakdown popover (rendered inline per-card) */}
          {scoreBreakdownFor && (
            <div className="fixed inset-0 z-30" onClick={() => setScoreBreakdownFor(null)} />
          )}

          {/* === COMPARE MODE === */}
          {compareItems && compareItems.length > 0 && (() => {
            const cleanPrice = (it: any) => it.cleanPrice ?? parseFloat((it.price || '0').replace(/[^0-9,.]/g, '').replace(',', '.') || '0');
            const bestIdx = (values: number[], higherIsBetter: boolean) => {
              const valid = values.map((v, i) => [v, i] as const).filter(([v]) => !isNaN(v));
              if (valid.length === 0) return -1;
              return valid.reduce((best, cur) => (higherIsBetter ? cur[0] > best[0] : cur[0] < best[0]) ? cur : best)[1];
            };
            const prices = compareItems.map(cleanPrice);
            const scores = compareItems.map(i => i.hunterScore ?? 0);
            const views = compareItems.map(i => i.views ?? 0);
            const likes = compareItems.map(i => i.likes ?? 0);
            const ratings = compareItems.map(i => i.sellerRating ?? 0);
            const ages = compareItems.map(i => liveAgeMinutes(i, now) ?? Infinity);
            const winners = {
              price: bestIdx(prices, false),
              score: bestIdx(scores, true),
              views: bestIdx(views, true),
              likes: bestIdx(likes, true),
              rating: bestIdx(ratings, true),
              age: bestIdx(ages, false),
            };
            const cell = (idx: number, winnerIdx: number, content: any) => (
              <td className={`p-3 text-center ${idx === winnerIdx ? 'text-green-400 font-bold' : 'text-ink2'}`}>{content}</td>
            );
            return (
              <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4 sm:p-10 animate-fade-in" onClick={() => setCompareItems(null)}>
                <div className="bg-void w-full max-w-3xl rounded-2xl border border-line shadow-2xl overflow-hidden animate-pop-in max-h-[90vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
                  <div className="bg-panel p-5 border-b border-line flex justify-between items-center flex-shrink-0">
                    <h3 className="text-lg font-bold text-white flex items-center gap-2"><Scale size={18} /> Compare {compareItems.length} items</h3>
                    <button onClick={() => setCompareItems(null)} className="bg-line hover:bg-line2 text-white px-3 py-1.5 rounded-lg text-sm font-bold transition">Close ✕</button>
                  </div>
                  <div className="overflow-auto p-5">
                    <table className="w-full text-sm border-collapse min-w-[480px]">
                      <thead>
                        <tr>
                          <td className="p-3"></td>
                          {compareItems.map((it, idx) => (
                            <td key={idx} className="p-3 text-center">
                              <div className="w-16 h-16 mx-auto bg-panel rounded-lg overflow-hidden mb-2">
                                {it.image ? <img src={it.image} className="w-full h-full object-cover" /> : null}
                              </div>
                              <div className="text-[11px] text-ink2 line-clamp-2 leading-tight" title={it.title}>{it.title}</div>
                            </td>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-line">
                        <tr><td className="p-3 text-xs font-bold text-inkfaint uppercase">Price</td>{compareItems.map((it, idx) => cell(idx, winners.price, it.price))}</tr>
                        <tr><td className="p-3 text-xs font-bold text-inkfaint uppercase">Score</td>{compareItems.map((it, idx) => cell(idx, winners.score, it.hunterScore))}</tr>
                        <tr><td className="p-3 text-xs font-bold text-inkfaint uppercase">Views</td>{compareItems.map((it, idx) => cell(idx, winners.views, it.views ?? 0))}</tr>
                        <tr><td className="p-3 text-xs font-bold text-inkfaint uppercase">Likes</td>{compareItems.map((it, idx) => cell(idx, winners.likes, it.likes ?? 0))}</tr>
                        <tr><td className="p-3 text-xs font-bold text-inkfaint uppercase">Seller</td>{compareItems.map((it, idx) => cell(idx, winners.rating, `${it.sellerRating ?? 0}★ (${it.sellerReviews ?? 0})`))}</tr>
                        <tr><td className="p-3 text-xs font-bold text-inkfaint uppercase">Listed</td>{compareItems.map((it, idx) => cell(idx, winners.age, getDynamicTimeAgo(it)))}</tr>
                        <tr>
                          <td className="p-3"></td>
                          {compareItems.map((it, idx) => (
                            <td key={idx} className="p-3 text-center">
                              <a href={it.url} target="_blank" onClick={() => markAsVisited(it.url)} className="text-xs font-bold text-accent-light hover:underline">Open →</a>
                            </td>
                          ))}
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            );
          })()}

          {/* === COMMAND PALETTE (desktop ⌘K) === */}
          {showCommandPalette && (() => {
            const actions = [
              ...searchTabs.map(t => ({ id: `tab-${t.id}`, icon: '🔎', label: `Go to "${t.keyword || t.name}"`, run: () => { setActiveTabId(t.id); setGeneralView(null); } })),
              { id: 'new-search', icon: '➕', label: 'New Search', run: () => handleAddTab() },
              { id: 'scan-now', icon: '⚡', label: 'Scan current tab now', run: () => runScan() },
              { id: 'scan-all', icon: '⚡', label: 'Scan all tabs now', run: () => searchTabs.forEach(t => setScanQueue(prev => prev.includes(t.id) ? prev : [...prev, t.id])) },
              { id: 'board', icon: '📌', label: 'Open Board', run: () => setGeneralView('board') },
              { id: 'history', icon: '🕘', label: 'Open History', run: () => setGeneralView('history') },
              { id: 'settings', icon: '⚙️', label: 'Open Settings', run: () => setShowSettings(true) },
              { id: 'toggle-reserved', icon: '🔒', label: `${showReserved ? 'Hide' : 'Show'} Reserved filter`, run: () => setShowReserved((v: boolean) => !v) },
              { id: 'toggle-good', icon: '🎯', label: `${showGoodOnly ? 'Hide' : 'Show'} Good Scores only`, run: () => setShowGoodOnly((v: boolean) => !v) },
              { id: 'clear-results', icon: '🗑️', label: 'Clear current results', run: () => handleClearResults() },
            ];
            const filtered = paletteQuery.trim()
              ? actions.filter(a => a.label.toLowerCase().includes(paletteQuery.trim().toLowerCase()))
              : actions;
            const runAt = (i: number) => { const a = filtered[i]; if (!a) return; a.run(); setShowCommandPalette(false); };
            return (
              <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/70 backdrop-blur-sm pt-24 px-4 animate-fade-in" onClick={() => setShowCommandPalette(false)}>
                <div className="bg-void w-full max-w-lg rounded-xl border border-accent shadow-2xl overflow-hidden" onClick={(e) => e.stopPropagation()}>
                  <div className="flex items-center gap-3 px-4 py-3 border-b border-line">
                    <Search size={16} className="text-inkfaint flex-shrink-0" />
                    <input
                      autoFocus
                      value={paletteQuery}
                      onChange={(e) => { setPaletteQuery(e.target.value); setPaletteIndex(0); }}
                      onKeyDown={(e) => {
                        if (e.key === 'ArrowDown') { e.preventDefault(); setPaletteIndex(i => Math.min(i + 1, filtered.length - 1)); }
                        else if (e.key === 'ArrowUp') { e.preventDefault(); setPaletteIndex(i => Math.max(i - 1, 0)); }
                        else if (e.key === 'Enter') { e.preventDefault(); runAt(paletteIndex); }
                      }}
                      placeholder="Type a command…"
                      className="flex-1 bg-transparent text-sm text-white placeholder-inkfaint focus:outline-none"
                    />
                    <span className="text-[10px] text-inkfaint border border-line2 rounded px-1.5 py-0.5 flex-shrink-0">ESC</span>
                  </div>
                  <div className="max-h-80 overflow-y-auto py-1">
                    {filtered.length === 0 ? (
                      <div className="text-center text-inkfaint text-xs py-8">No matching commands.</div>
                    ) : filtered.map((a, i) => (
                      <button
                        key={a.id}
                        onMouseEnter={() => setPaletteIndex(i)}
                        onClick={() => runAt(i)}
                        className={`w-full flex items-center justify-between gap-3 px-4 py-2.5 text-left text-sm transition ${
                          i === paletteIndex ? 'bg-accent/15 text-white' : 'text-inksoft hover:bg-line/40'
                        }`}
                      >
                        <span className="flex items-center gap-2.5"><span>{a.icon}</span>{a.label}</span>
                        {i === paletteIndex && <span className="text-[10px] text-inkfaint border border-line2 rounded px-1.5 py-0.5">↵</span>}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            );
          })()}

          {/* === MOBILE ACTION SHEET (⌘K equivalent for touch) === */}
          {showMobileActions && (() => {
            const actions = [
              { id: 'new-search', icon: '➕', label: 'Clear & start new search', run: () => { setMobileKeyword(''); setMobileResults([]); } },
              { id: 'settings', icon: '⚙️', label: 'Open Settings', run: () => setShowSettings(true) },
              { id: 'reserved-only', icon: '🔒', label: `${mobileReservedOnly ? 'Hide' : 'Show'} Reserved only`, run: () => setMobileReservedOnly((v: boolean) => !v) },
              { id: 'select', icon: '☑️', label: mobileBulkMode ? 'Exit select mode' : 'Select items', run: () => { setMobileBulkMode(v => !v); setMobileSelectedUrls(new Set()); } },
            ];
            return (
              <div className="fixed inset-0 z-50 flex items-end bg-black/70 backdrop-blur-sm animate-fade-in" onClick={() => setShowMobileActions(false)}>
                <div className="bg-void w-full rounded-t-2xl border-t border-line shadow-2xl pb-6 animate-pop-in" onClick={(e) => e.stopPropagation()}>
                  <div className="w-10 h-1 bg-line2 rounded-full mx-auto my-3" />
                  {actions.map(a => (
                    <button
                      key={a.id}
                      onClick={() => { a.run(); setShowMobileActions(false); }}
                      className="w-full flex items-center gap-3 px-5 py-3.5 text-left text-sm text-ink2 active:bg-line/40"
                    >
                      <span className="text-lg">{a.icon}</span>{a.label}
                    </button>
                  ))}
                </div>
              </div>
            );
          })()}

          {/* === QUICK-LOOK MODAL === */}
          {/* Shared by desktop and mobile — clicking a card opens this instead of
              leaving straight to Wallapop; "Open on Wallapop" here is the real exit. */}
          {quickLookItem && (
            <div
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4 sm:p-10 animate-fade-in"
              onClick={() => setQuickLookItem(null)}
            >
              <div
                className="bg-panel w-full max-w-2xl rounded-2xl border border-line shadow-2xl overflow-hidden flex flex-col sm:flex-row animate-pop-in max-h-[90vh]"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="sm:w-2/5 flex-shrink-0 bg-void h-48 sm:h-auto relative">
                  {quickLookItem.image ? (
                    <img src={quickLookItem.image} className="w-full h-full object-cover" />
                  ) : (
                    <div className="flex h-full items-center justify-center text-xs text-line2">NO IMAGE</div>
                  )}
                  <button
                    onClick={() => setQuickLookItem(null)}
                    className="absolute top-3 right-3 w-8 h-8 rounded-full bg-void/80 text-inksoft hover:text-white flex items-center justify-center sm:hidden"
                  >
                    <X size={16} />
                  </button>
                </div>
                <div className="flex-1 p-5 flex flex-col gap-3 overflow-y-auto min-w-0">
                  <div className="flex items-start justify-between gap-3">
                    <h3 className="text-base font-semibold text-ink leading-snug">{quickLookItem.title}</h3>
                    <button
                      onClick={() => setQuickLookItem(null)}
                      className="hidden sm:flex text-inkfaint hover:text-white flex-shrink-0"
                    >
                      <X size={18} />
                    </button>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="text-2xl font-bold text-ink">{quickLookItem.price}</span>
                    {quickLookItem.hunterScore !== undefined && (
                      <span className={`text-xs font-bold px-2 py-0.5 rounded-full ${
                        quickLookItem.hunterScore >= 7.5 ? 'bg-green-500 text-black' :
                        quickLookItem.hunterScore <= 3.0 ? 'bg-red-500 text-white' : 'bg-yellow-500 text-black'
                      }`}>
                        {quickLookItem.hunterScore}
                      </span>
                    )}
                    {quickLookItem.is_reserved && (
                      <span className="text-[10px] bg-purple-600 px-2 py-0.5 rounded-full text-white font-bold">RESERVED</span>
                    )}
                  </div>
                  {quickLookItem.description && (
                    <p className="text-xs text-inksoft leading-relaxed line-clamp-6">{quickLookItem.description}</p>
                  )}
                  <div className="flex items-center gap-3 text-xs text-inkfaint font-mono">
                    <span>👁️ {quickLookItem.views ?? 0}</span>
                    <span>❤️ {quickLookItem.likes ?? 0}</span>
                  </div>
                  {quickLookItem.sellerName && quickLookItem.sellerName !== 'Unknown' && (
                    <div className="flex items-center gap-2 text-xs text-inksoft pt-3 border-t border-line mt-auto">
                      <div className="w-6 h-6 rounded-full bg-line2 flex-shrink-0" />
                      <span className="text-ink2">{quickLookItem.sellerName}</span>
                      <span>· {quickLookItem.sellerRating ?? 0}★ ({quickLookItem.sellerReviews ?? 0})</span>
                    </div>
                  )}
                  <div className="flex gap-2 pt-1">
                    <button
                      onClick={() => toggleWatchlist(quickLookItem)}
                      className={`flex-1 text-center text-xs font-bold py-2.5 rounded-lg transition ${
                        watchlist.some(w => w.url === quickLookItem.url) ? 'bg-pink-600 text-white' : 'bg-line text-ink2 hover:bg-line2'
                      }`}
                    >
                      📌 {watchlist.some(w => w.url === quickLookItem.url) ? 'Pinned' : 'Pin'}
                    </button>
                    <button
                      onClick={() => { sendToEmpire(quickLookItem); setQuickLookItem(null); }}
                      className="flex-1 text-center text-xs font-bold py-2.5 rounded-lg bg-line text-ink2 hover:bg-line2 transition"
                    >
                      🏛️ Empire
                    </button>
                    <a
                      href={quickLookItem.url}
                      target="_blank"
                      onClick={() => markAsVisited(quickLookItem.url)}
                      className="flex-1 text-center text-xs font-bold py-2.5 rounded-lg bg-gradient-to-r from-accent to-accent-dark text-white hover:opacity-90 transition"
                    >
                      Open on Wallapop →
                    </a>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* === ⚙️ GLOBAL SETTINGS MODAL (FULL VERSION) === */}
          {/* Rendered outside the mobile/desktop branch so it's reachable from both */}
      {showSettings && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-10 animate-fade-in">
          <div className="bg-void w-full max-w-5xl h-full max-h-[90vh] rounded-2xl border border-line shadow-2xl overflow-hidden flex flex-col animate-pop-in">
            
            {/* --- MODAL HEADER --- */}
            <div className="bg-panel p-6 border-b border-line flex justify-between items-center">
              <div>
                <h2 className="text-2xl font-bold text-white flex items-center gap-3">
                  <span className="text-3xl">⚙️</span> Engine Configuration
                </h2>
                <p className="text-inksoft text-sm mt-1">Global rules for <strong>ALL</strong> active searches.</p>
              </div>
              <button 
                onClick={() => setShowSettings(false)}
                className="bg-line hover:bg-line2 text-white px-4 py-2 rounded-lg font-bold transition"
              >
                Close ✕
              </button>
            </div>

            {/* --- SCROLLABLE CONTENT AREA --- */}
            <div className="flex-1 overflow-y-auto p-8 space-y-8 scrollbar-thin scrollbar-thumb-line">
                
                {/* 1. BRAIN SCAN - MASTER CONTROL */}
                <div className="bg-panel p-8 rounded-xl border border-line">
                  <h3 className="text-2xl font-bold mb-6 flex items-center gap-3 text-white">
                    <span>🧠</span>
                    <span>Brain Scan - Master Control</span>
                  </h3>
                  
                  <div className="space-y-6">
                    {/* Queue Behavior */}
                    <div>
                      <h4 className="text-sm font-bold text-inksoft uppercase mb-4">⏱️ Queue Behavior</h4>
                      <div className="space-y-4">
                        <div>
                          <div className="flex justify-between text-sm mb-2 text-ink2">
                            <span>Wait Between Scans</span>
                            <span className="font-mono text-accent-light">{Math.floor(scanSettings.waitBetweenScans / 60)}m {scanSettings.waitBetweenScans % 60}s</span>
                          </div>
                          <input
                            type="range" min="30" max="600" step="30"
                            value={scanSettings.waitBetweenScans}
                            onChange={(e) => setScanSettings({...scanSettings, waitBetweenScans: parseInt(e.target.value)})}
                            className="w-full h-2 bg-line rounded-lg accent-accent"
                          />
                          <div className="text-xs text-inkfaint mt-1">Minimum time between any two scans (prevents blocking)</div>
                        </div>

                        <div>
                          <div className="flex justify-between text-sm mb-2 text-ink2">
                            <span>Max Scans Per Hour</span>
                            <span className="font-mono text-accent-light">{scanSettings.maxScansPerHour}</span>
                          </div>
                          <input
                            type="range" min="5" max="300" step="5"
                            value={scanSettings.maxScansPerHour}
                            onChange={(e) => setScanSettings({...scanSettings, maxScansPerHour: parseInt(e.target.value)})}
                            className="w-full h-2 bg-line rounded-lg accent-accent"
                          />
                          <div className="text-xs text-inkfaint mt-1">Hard cap on scans in any rolling hour, regardless of pacing above</div>
                        </div>

                        <div>
                          <div className="flex justify-between text-sm mb-2 text-ink2">
                            <span>Re-Queue Interval (Auto-Monitor)</span>
                            <span className="font-mono text-green-400">{Math.floor(scanSettings.reQueueInterval / 60)}m</span>
                          </div>
                          <input 
                            type="range" min="120" max="1800" step="60"
                            value={scanSettings.reQueueInterval} 
                            onChange={(e) => setScanSettings({...scanSettings, reQueueInterval: parseInt(e.target.value)})}
                            className="w-full h-2 bg-line rounded-lg accent-green-500" 
                          />
                          <div className="text-xs text-inkfaint mt-1">How often monitored tabs re-scan automatically</div>
                        </div>
                        
                        <div>
                          <div className="flex justify-between text-sm mb-2 text-ink2">
                            <span>Max Queue Size</span>
                            <span className="font-mono text-purple-400">{scanSettings.maxQueueSize} tabs</span>
                          </div>
                          <input 
                            type="range" min="5" max="50" step="5"
                            value={scanSettings.maxQueueSize} 
                            onChange={(e) => setScanSettings({...scanSettings, maxQueueSize: parseInt(e.target.value)})}
                            className="w-full h-2 bg-line rounded-lg accent-purple-500" 
                          />
                        </div>
                      </div>
                    </div>

                    {/* Deep Scan Settings */}
                    <div className="pt-6 border-t border-line">
                      <h4 className="text-sm font-bold text-inksoft uppercase mb-4">📦 Deep Scan Settings</h4>
                      <div className="grid grid-cols-2 gap-4">
                        <div>
                          <label className="text-sm mb-2 block text-ink2">Batch Size</label>
                          <input 
                            type="number" min="5" max="30"
                            value={scanSettings.batchSize}
                            onChange={(e) => setScanSettings({...scanSettings, batchSize: parseInt(e.target.value)})}
                            className="w-full bg-line p-2 rounded border border-line2 text-sm text-white"
                          />
                          <div className="text-xs text-inkfaint mt-1">Items per batch</div>
                        </div>
                        
                        <div>
                          <label className="text-sm mb-2 block text-ink2">Batch Delay (seconds)</label>
                          <input 
                            type="number" min="1" max="10"
                            value={scanSettings.batchDelay}
                            onChange={(e) => setScanSettings({...scanSettings, batchDelay: parseInt(e.target.value)})}
                            className="w-full bg-line p-2 rounded border border-line2 text-sm text-white"
                          />
                        </div>
                      </div>
                    </div>

                    {/* Safety Toggles */}
                    <div className="pt-6 border-t border-line">
                      <h4 className="text-sm font-bold text-inksoft uppercase mb-4">🛡️ Safety & Notifications</h4>
                      <div className="grid grid-cols-2 gap-4">
                        <label className="flex items-center space-x-3 p-3 bg-line/30 rounded cursor-pointer hover:bg-line/50 transition">
                          <input 
                            type="checkbox" checked={scanSettings.antiBanMode}
                            onChange={(e) => setScanSettings({...scanSettings, antiBanMode: e.target.checked})}
                            className="w-5 h-5 accent-accent"
                          />
                          <span className="text-sm text-ink">Anti-Ban Mode</span>
                        </label>
                        
                        <label className="flex items-center space-x-3 p-3 bg-line/30 rounded cursor-pointer hover:bg-line/50 transition">
                          <input 
                            type="checkbox" checked={scanSettings.notifyOnCompletion}
                            onChange={(e) => setScanSettings({...scanSettings, notifyOnCompletion: e.target.checked})}
                            className="w-5 h-5 accent-green-500"
                          />
                          <span className="text-sm text-ink">Notify on Completion</span>
                        </label>
                        
                        <label className="flex items-center space-x-3 p-3 bg-line/30 rounded cursor-pointer hover:bg-line/50 transition">
                          <input 
                            type="checkbox" checked={scanSettings.notifyOnErrors}
                            onChange={(e) => setScanSettings({...scanSettings, notifyOnErrors: e.target.checked})}
                            className="w-5 h-5 accent-red-500"
                          />
                          <span className="text-sm text-ink">Notify on Errors</span>
                        </label>
                        
                        <label className="flex items-center space-x-3 p-3 bg-line/30 rounded cursor-pointer hover:bg-line/50 transition">
                          <input 
                            type="checkbox" checked={scanSettings.notifyOnNewItems}
                            onChange={(e) => setScanSettings({...scanSettings, notifyOnNewItems: e.target.checked})}
                            className="w-5 h-5 accent-yellow-500"
                          />
                          <span className="text-sm text-ink">Notify on New Items</span>
                        </label>
                      </div>
                    </div>

                    {/* Reset Button */}
                    <div className="pt-6 border-t border-line flex justify-end">
                      <button 
                        onClick={() => setScanSettings({
                          waitBetweenScans: 30, reQueueInterval: 300, maxQueueSize: 10, batchSize: 15,
                          batchDelay: 2, itemTimeout: 30, antiBanMode: true, notifyOnCompletion: true,
                          notifyOnErrors: true, notifyOnNewItems: true, maxScansPerHour: 300
                        })}
                        className="bg-line hover:bg-line2 text-white px-6 py-2 rounded-lg font-bold transition text-sm"
                      >
                        🔄 Reset to Defaults
                      </button>
                    </div>
                  </div>
                </div>

                {/* 2. GENERAL CONFIGURATION (Weights & Badges) */}
                <div className="bg-panel p-8 rounded-xl border border-line">
                    <h3 className="text-xl font-bold mb-6 flex items-center text-white">⚙️ General Configuration</h3>
                    
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
                        {/* Left Column: Weights */}
                        <div>
                            <h4 className="text-sm font-bold text-inksoft uppercase mb-4">Algorithm Weights</h4>
                            <div className="space-y-4">
                                <div>
                                    <div className="flex justify-between text-sm mb-1 text-ink2"><span>Price Importance</span><span className="font-mono text-accent-light">{weightPrice}%</span></div>
                                    <input type="range" className="w-full h-2 bg-line rounded-lg accent-accent" value={weightPrice} onChange={(e) => setWeightPrice(parseInt(e.target.value))} />
                                </div>
                                <div>
                                    <div className="flex justify-between text-sm mb-1 text-ink2"><span>Freshness Importance</span><span className="font-mono text-green-400">{weightFreshness}%</span></div>
                                    <input type="range" className="w-full h-2 bg-line rounded-lg accent-green-500" value={weightFreshness} onChange={(e) => setWeightFreshness(parseInt(e.target.value))} />
                                </div>
                                <div>
                                    <div className="flex justify-between text-sm mb-1 text-ink2"><span>Demand Importance</span><span className="font-mono text-red-400">{weightDemand}%</span></div>
                                    <input type="range" className="w-full h-2 bg-line rounded-lg accent-red-500" value={weightDemand} onChange={(e) => setWeightDemand(parseInt(e.target.value))} />
                                </div>
                            </div>
                        </div>
                        
                        {/* Right Column: Badges */}
                        <div>
                            <h4 className="text-sm font-bold text-inksoft uppercase mb-4">Badges & Safety</h4>
                            <div className="space-y-4">
                                <div className="flex items-start space-x-3 p-3 bg-red-900/20 rounded-lg border border-red-900/50">
                                    <div className="text-2xl">⚠️</div>
                                    <div>
                                        <div className="font-bold text-red-400 text-sm">Risky Badge</div>
                                        <div className="text-xs text-inksoft mt-1">Applied when Seller Trust Score is &lt; 40. Algorithm penalizes score by 50%.</div>
                                    </div>
                                </div>
                                <div className="flex items-start space-x-3 p-3 bg-accent-dark/20 rounded-lg border border-accent-dark/50">
                                    <div className="text-2xl">💎</div>
                                    <div>
                                        <div className="font-bold text-accent-light text-sm">PRO Badge</div>
                                        <div className="text-xs text-inksoft mt-1">Applied when Rating &gt; 4.5 and Reviews &gt; 10. Indicates a highly reliable veteran seller.</div>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>

                {/* 2b. SELLER BLACKLIST MANAGER */}
                <div className="bg-panel p-8 rounded-xl border border-line">
                  <h3 className="text-2xl font-bold mb-2 flex items-center gap-3 text-white">
                    <span>🚫</span>
                    <span>Seller Blacklist</span>
                  </h3>
                  <p className="text-inksoft text-sm mb-6">Blocked sellers are filtered out of every search, everywhere. Right-click (desktop) or the 🚫 button (mobile) on any listing to block its seller.</p>
                  {sellerBlacklist.length === 0 ? (
                    <div className="text-inkfaint text-sm py-6 text-center border border-dashed border-line rounded-lg">No sellers blocked yet.</div>
                  ) : (
                    <div className="flex flex-wrap gap-2">
                      {sellerBlacklist.map((name) => (
                        <div key={name} className="flex items-center gap-2 bg-void border border-line rounded-full pl-3 pr-1 py-1">
                          <span className="text-sm text-ink2">{name}</span>
                          <button
                            onClick={() => setSellerBlacklist(prev => prev.filter(n => n !== name))}
                            className="w-6 h-6 rounded-full flex items-center justify-center text-inkfaint hover:text-red-400 hover:bg-red-900/30 transition"
                            title={`Unblock ${name}`}
                          >
                            <X size={12} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* 3. SYSTEM ACTIONS FOOTER */}
                <div className="pt-6 border-t border-line flex justify-between items-center">
                   <div>
                       <h4 className="text-sm font-bold text-inksoft uppercase mb-2">System Actions</h4>
                       <div className="flex gap-4">
                           <button onClick={() => typeof Notification !== 'undefined' && new Notification("Test", {body: "Notifications are working!"})} className="bg-line hover:bg-line2 text-white px-4 py-2 rounded-lg text-sm font-bold transition">🔔 Test Notification</button>
                           <button onClick={() => { localStorage.clear(); window.location.reload(); }} className="bg-red-900/30 hover:bg-red-900/50 text-red-400 border border-red-900/50 px-4 py-2 rounded-lg text-sm font-bold transition">⚠ Factory Reset</button>
                       </div>
                   </div>
                   
                   <button 
                     onClick={() => setShowSettings(false)}
                     className="px-8 py-3 rounded-lg bg-accent hover:bg-accent text-white shadow-lg font-bold text-sm transition"
                   >
                     Save & Close
                   </button>
                </div>

            </div>
          </div>
        </div>
      )}

      {/* ✅ FANCY ANIMATIONS (INJECTED HERE) */}
      <style>{`
        @keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
        @keyframes popIn { from { opacity: 0; transform: scale(0.96) translateY(10px); } to { opacity: 1; transform: scale(1) translateY(0); } }
        .animate-fade-in { animation: fadeIn 0.2s ease-out forwards; }
        .animate-pop-in { animation: popIn 0.3s cubic-bezier(0.16, 1, 0.3, 1) forwards; }
      `}</style>

  </div>
</div>
  )
}

export default App