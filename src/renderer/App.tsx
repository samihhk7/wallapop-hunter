import { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import {
  AreaChart, Area, XAxis, YAxis, Tooltip, ResponsiveContainer,
  ScatterChart, Scatter, CartesianGrid, Cell
} from 'recharts';
import { supabase } from '../lib/supabase';
import * as db from '../lib/db';
// @ts-ignore
import InvestmentTracker from '../components/tracker/InvestmentTracker';

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:3001';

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
    // 1. If we don't know when we fetched it, fall back to static text
    if (!item.fetchedAt || !item.minutes_ago) return item.time_ago || "Just now";

    // 2. Calculate elapsed minutes since the scan
    const minutesSinceScan = Math.floor((now - item.fetchedAt) / 60000);
    
    // 3. Add to the original age
    const totalMinutes = (item.minutes_ago === 999999 ? 0 : item.minutes_ago) + minutesSinceScan;

    // 4. Format nicely
    if (totalMinutes < 1) return "Just now";
    if (totalMinutes < 60) return `${totalMinutes}m ago`;
    const hours = Math.floor(totalMinutes / 60);
    const mins = totalMinutes % 60;
    if (hours < 24) return `${hours}h ${mins}m ago`;
    return `${Math.floor(hours / 24)}d ago`;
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

  // PERSISTENT STATE (History & Watchlist)
  const [history, setHistory] = useState<Record<string, HistoryItem>>({});
  const [watchlist, setWatchlist] = useState<WatchlistItem[]>([]);
  // Live reserved/sold status for watchlist items, refreshed periodically. Not persisted
  // to Supabase — it's a "current state" check, cheap to redo, not worth another migration.
  const [watchlistStatus, setWatchlistStatus] = useState<Record<string, string>>({});

  const [cancelRequested, setCancelRequested] = useState(false);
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
    maxScansPerHour: 20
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
    while (!clearance.canTakeoff && !cancelRequested) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      clearance = getRunwayClearance();
    }

    if (cancelRequested) {
       setQueueProcessing(false);
       setCurrentlyScanning(null);
       return;
    }

    try {
      setLoading(true);
      setProgressPct(0);
      setStartTime(Date.now());
      
      const results = await runSSEScrape(tabToScan);
      
      updateHistory(results, tabToScan.keyword);
      
      setSearchTabs(tabs => tabs.map(t => 
        t.id === tabId ? {
            ...t, 
            items: mergeScanResults(t.items, results),
            lastScan: Date.now(),
            // ✨ HIGHLIGHT LOGIC: Mark unread if I'm NOT looking at it right now
            unread: t.id !== activeTabIdRef.current
        } : t
      ));

    } catch (e) {
      console.error(e);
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
      const [rawHistory, rawWatchlist, rawTabs, rawLogs, rawSettings] = await Promise.all([
        db.loadHistory(),
        db.loadWatchlist(),
        db.loadSearchTabs(),
        db.loadScanLogs(),
        db.loadUserSettings(),
      ]);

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
      setHistory(historyMap);

      // Watchlist: convert from DB shape to app shape
      const watchlistItems = rawWatchlist.map(w => ({
        url: w.url,
        title: w.title,
        price: w.price,
        image: w.image,
        status: w.status as 'inbox' | 'negotiating' | 'bought',
        addedAt: w.added_at,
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
  const debounced = useCallback((key: string, fn: () => void, delay = 1500) => {
    clearTimeout(debounceRef.current[key]);
    debounceRef.current[key] = setTimeout(fn, delay);
  }, []);

  // Save history after scans (heavy, batch upsert)
  const saveHistoryRef = useRef(history);
  useEffect(() => { saveHistoryRef.current = history; }, [history]);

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
    });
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

      // 2. Update History Items
      let ghostCandidates: string[] = [];
      setHistory(prev => {
          const next = { ...prev };
          let changed = false;
          const foundUrls = new Set<string>(); // Track what we found THIS scan

          results.forEach(item => {
              foundUrls.add(item.url);
              const priceVal = parseFloat(item.price.replace(/[^0-9,.]/g, '').replace(',', '.') || '0');
              if (priceVal === 0) return;

              if (next[item.url]) {
                  const record = next[item.url];

                  // Update Folder (Keyword) association
                  if (!record.keywords) record.keywords = [];
                  if (!record.keywords.includes(currentKeyword)) {
                      record.keywords.push(currentKeyword);
                      changed = true;
                  }

                  // Price Drop Check
                  if (priceVal < record.lastPrice) {
                      record.priceDrops.push({ date: now, old: record.lastPrice, new: priceVal });
                      record.lowestPrice = Math.min(record.lowestPrice, priceVal);
                      changed = true;
                  }

                  // Revive Ghost if found again
                  if (record.isSold || record.isReserved) { record.isSold = false; record.isReserved = false; changed = true; }

                  record.lastPrice = priceVal;
                  record.lastSeen = now;
              } else {
                  // New Item
                  next[item.url] = {
                      url: item.url, title: item.title, firstPrice: priceVal, lastPrice: priceVal, lowestPrice: priceVal,
                      firstSeen: now, lastSeen: now, priceDrops: [], keywords: [currentKeyword], isSold: false, isReserved: false
                  };
                  changed = true;
              }
          });

          // 3. GHOST CANDIDATES: items for this keyword that vanished from the fresh
          // scan. Don't guess "sold" from absence — collect them for a real status
          // check (verifyGhostItems), since Wallapop never returns reserved items in
          // search results at all, so "missing" just as often means reserved.
          Object.keys(next).forEach(url => {
              const record = next[url];
              if (record.keywords && record.keywords.includes(currentKeyword)) {
                  if (!foundUrls.has(url) && !record.isSold && !record.isReserved) {
                      ghostCandidates.push(url);
                  }
              }
          });

          if (changed) {
            // Flush changed history to Supabase
            const dbItems: Record<string, any> = {};
            for (const h of Object.values(next)) dbItems[h.url] = toHistoryDbRow(h);
            db.batchUpsertHistory(dbItems as any);
          }
          return changed ? next : prev;
      });

      if (ghostCandidates.length > 0) verifyGhostItems(ghostCandidates);
  };

  // Checks each "missing from this scan" item's REAL current status directly
  // (reserved / sold / removed / still active) instead of assuming it sold.
  // Shared network call: checks each URL's real current status against Wallapop.
  const verifyItemStatuses = async (urls: string[]): Promise<{ url: string; status: string }[]> => {
      const { data: { session } } = await supabase.auth.getSession();
      const token = session?.access_token;
      if (!token) return [];

      const resp = await fetch(`${API_URL}/api/verify-items`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ urls }),
      });
      if (!resp.ok) return [];
      const { results } = await resp.json();
      return results || [];
  };

  const verifyGhostItems = async (urls: string[]) => {
      try {
          const results = await verifyItemStatuses(urls);
          setHistory(prev => {
              const next = { ...prev };
              let changed = false;
              for (const r of results) {
                  const record = next[r.url];
                  if (!record) continue;
                  if (r.status === 'reserved' && !record.isReserved) {
                      record.isReserved = true;
                      changed = true;
                  } else if ((r.status === 'sold' || r.status === 'removed') && !record.isSold) {
                      record.isSold = true;
                      changed = true;
                  }
                  // 'active' or 'unknown' -> leave alone; it's still listed, just outside this scan
              }
              if (changed) {
                  const dbItems: Record<string, any> = {};
                  for (const h of Object.values(next)) dbItems[h.url] = toHistoryDbRow(h);
                  db.batchUpsertHistory(dbItems as any);
              }
              return changed ? next : prev;
          });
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
              addedAt: Date.now()
          };
          db.upsertWatchlistItem({ ...newItem, added_at: newItem.addedAt } as any);
          return [...prev, newItem];
      });
  };

  const moveWatchlistItem = (url: string, toStatus: 'inbox' | 'negotiating' | 'bought') => {
      setWatchlist(prev => prev.map(item => {
        if (item.url !== url) return item;
        db.upsertWatchlistItem({ url: item.url, title: item.title, price: item.price, image: item.image, status: toStatus, added_at: item.addedAt } as any);
        return { ...item, status: toStatus };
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
  const runSSEScrape = (tab: typeof searchTabs[0]): Promise<any[]> => {
    return new Promise(async (resolve, reject) => {
      const { data: { session } } = await supabase.auth.getSession();
      const token = session?.access_token;
      if (!token) return reject(new Error('Not authenticated'));

      const params = new URLSearchParams({
        keyword: tab.keyword,
        minPrice: tab.minPrice,
        maxPrice: tab.maxPrice,
        depth: String(tab.depth),
        mustInclude: tab.mustInclude,
        deepScan: String(tab.deepScan),
        sortBy: tab.searchMode,
      });

      const es = new EventSource(`${API_URL}/api/scrape?${params}`, {});

      // EventSource doesn't support custom headers natively.
      // We use a regular fetch with a custom header instead.
      es.close();

      const response = await fetch(`${API_URL}/api/scrape?${params}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok || !response.body) return reject(new Error('Scrape request failed'));

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      const pump = async () => {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const parts = buffer.split('\n\n');
          buffer = parts.pop() || '';
          for (const part of parts) {
            const line = part.replace(/^data: /, '').trim();
            if (!line) continue;
            try {
              const msg = JSON.parse(line);
              if (msg.type === 'progress') {
                setProgressMsg(msg.message);
                setProgressPct(msg.percent);
              } else if (msg.type === 'results') {
                resolve(msg.data);
                return;
              } else if (msg.type === 'error') {
                reject(new Error(msg.error));
                return;
              }
            } catch { /* ignore malformed lines */ }
          }
        }
        reject(new Error('Stream ended without results'));
      };

      pump().catch(reject);
    });
  };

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
    } catch (e) {
      console.error(e);
      setProgressMsg("Error during scan.");
    } finally {
      setLoading(false);
      setStartTime(null);
      setLastScanTimestamp(Date.now());
    }
  };

  // --- TRUST SCORE CALCULATION ---
const calculateTrustScore = (rating: number, reviews: number): number => {
  if (reviews === 0) return 30; // No history = low trust
  const baseScore = (rating / 5) * 70; // 0-70 from rating
  const reviewBonus = Math.min(Math.log10(reviews + 1) * 20, 30); // Up to +30 from reviews
  return Math.min(Math.round(baseScore + reviewBonus), 100);
};

// --- SMART VARIANT DETECTION ---
const detectProductType = (keyword: string): 'iphone' | 'macbook' | 'generic' => {
  const kw = keyword.toLowerCase();
  if (kw.includes('iphone')) return 'iphone';
  if (kw.includes('macbook') || kw.includes('mac')) return 'macbook';
  return 'generic';
};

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


// --- 🧠 ADVANCED MATH: IQR & Z-SCORE (PYTHON PORT) ---
  // Standalone so the mobile quick-search view can score its own ad-hoc result set too.
  const computeHunterScores = (items: any[], historyMap: Record<string, any>) => {
      if (items.length === 0) return [];

      // 1. FILTERING: Interquartile Range (IQR) to remove Scams/Outliers
      // We first sort all valid prices
      const validPrices = items
        .map(i => parseFloat(i.price.replace(/[^0-9,.]/g, '').replace(',', '.') || '0'))
        .filter(p => p > 0)
        .sort((a,b) => a - b);

      let lowerBound = 0, upperBound = Infinity;

      if (validPrices.length > 4) {
          const q1 = validPrices[Math.floor((validPrices.length / 4))];
          const q3 = validPrices[Math.floor((validPrices.length * (3 / 4)))];
          const iqr = q3 - q1;
          // Math: Remove prices that are unnaturally low (scams) or high (scalpers)
          lowerBound = q1 - (1.5 * iqr);
          upperBound = q3 + (1.5 * iqr);
      }

      // 2. STATISTICS: Calculate Mean & Standard Deviation of "Real" items
      const realItems = validPrices.filter(p => p >= lowerBound && p <= upperBound);
      const mean = realItems.reduce((a,b) => a+b, 0) / (realItems.length || 1);
      const variance = realItems.reduce((a,b) => a + Math.pow(b - mean, 2), 0) / (realItems.length || 1);
      const stdDev = Math.sqrt(variance) || 1;

      return items.map(item => {
          const price = parseFloat(item.price.replace(/[^0-9,.]/g, '').replace(',', '.') || '0');

          // Flag if it was removed by IQR
          const isOutlier = price < lowerBound || price > upperBound;

          // 3. SCORING: Z-Score (How good is this price compared to the curve?)
          // Lower price = Lower Z-Score = Higher Hunter Score
          const zScore = (price - mean) / stdDev;
          let score = 5 - (zScore * 2.5); // Baseline is 5, drops add points

          // Bonus Points (Views/Likes) - Ported from Python
          if (item.views > 200) score += 1.5;
          if (item.likes > 10) score += 1.5;
          if (item.minutes_ago < 60) score += 1.0;

          // Normalize Score (0 to 10)
          score = Math.max(0, Math.min(10, Math.round(score * 10) / 10));

          // History check
          const hist = historyMap[item.url];
          const hasPriceDrop = hist && hist.lastPrice < hist.firstPrice;
          const dropAmount = hasPriceDrop ? hist.firstPrice - hist.lastPrice : 0;

          return {
              ...item,
              hunterScore: isOutlier ? 0 : score,
              trustScore: calculateTrustScore(item.sellerRating, item.sellerReviews), // ✅ NOW CALCULATED
              isRisky: calculateTrustScore(item.sellerRating, item.sellerReviews) < 40, // ✅ NOW ACCURATE
              isOutlier,
              hasPriceDrop,
              dropAmount,
              cleanPrice: price // Store numeric price for graphs
          };
      });
  };

  const scoredItems = useMemo(
    () => computeHunterScores(currentSearchTab.items, history),
    [currentSearchTab.items, history]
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
      const scored = computeHunterScores(raw, {}).sort((a, b) => (b.hunterScore || 0) - (a.hunterScore || 0));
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
      case 'newest': list.sort((a, b) => (a.minutes_ago ?? 999999) - (b.minutes_ago ?? 999999)); break;
      case 'views': list.sort((a, b) => (b.views || 0) - (a.views || 0)); break;
      default: list.sort((a, b) => (b.hunterScore || 0) - (a.hunterScore || 0));
    }
    return list;
  }, [mobileResults, mobileSortKey, mobileReservedOnly]);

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
    };
  }, [mobileResults, mobileKeyword]);

  // --- FILTERS & SORT ---
  const filteredItems = useMemo(() => {
    // ... inside filteredItems useMemo ...
  return scoredItems.filter(item => {
    // 1. Existing checks (Blacklist, Fresh limit, Text search, etc.)
    if (sellerBlacklist.includes(item.sellerName)) return false;
    if (activeTab === 'fresh' && item.minutes_ago > 720) return false;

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
  }, [scoredItems, activeTab, localFilterText, searchDescription, showHot, showReserved,showGoodOnly]);

  const sortedItems = useMemo(() => {
    const getPriceVal = (p: string) => parseFloat(p.replace(/[^0-9,.]/g, '').replace(',', '.') || '0');
    return [...filteredItems].sort((a, b) => {
        if (activeTab === 'fresh') return (a.minutes_ago || 0) - (b.minutes_ago || 0);
        let valA, valB;
        if (sortKey === 'hunter_score') { valA = a.hunterScore; valB = b.hunterScore; return sortAsc ? valA - valB : valB - valA; }
        switch (sortKey) {
            case 'price': valA = getPriceVal(a.price); valB = getPriceVal(b.price); return sortAsc ? valA - valB : valB - valA;
            case 'time': valA = a.minutes_ago || 999999; valB = b.minutes_ago || 999999; return sortAsc ? valA - valB : valB - valA; 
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
        x: parseFloat((i.minutes_ago / 60 / 24).toFixed(1)),
        y: parseFloat(i.price.replace(/[^0-9,.]/g, '').replace(',', '.') || '0'),
        name: i.title,
        status: i.minutes_ago < 1440 ? 'Fresh' : i.minutes_ago > 43200 ? 'Stale' : 'Normal'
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
        const hour = Math.floor((i.minutes_ago || 0) / 60);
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
    <div className="flex h-screen bg-slate-900 text-slate-100 font-sans">

      {/* 🏰 EMPIRE: full-screen overlay */}
      {activeSection === 'empire' && (
        <div className="absolute inset-0 z-50 overflow-auto">
          <InvestmentTracker darkMode={true} onBack={() => setActiveSection('hunter')} />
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
      <div className={`fixed inset-y-0 left-0 z-40 w-80 max-w-[85vw] bg-slate-800 flex flex-col border-r border-slate-700 shadow-xl transform transition-transform duration-200 lg:static lg:z-10 lg:translate-x-0 ${mobileSidebarOpen ? 'translate-x-0' : '-translate-x-full'}`}>

        {/* 1. HEADER TITLE */}
        <div className="p-6 pb-2 flex items-center justify-between">
            <h1 className="text-3xl font-bold text-transparent bg-clip-text bg-gradient-to-r from-blue-400 to-purple-500">Hunter X</h1>
            <button
                onClick={() => setMobileSidebarOpen(false)}
                className="lg:hidden text-slate-400 hover:text-white text-2xl leading-none px-2"
                title="Close menu"
            >
                ✕
            </button>
        </div>

        {/* 2. MODE SWITCHER (HUNTER vs EMPIRE) */}
        <div className="px-4 py-2 space-y-2 mb-2 border-b border-slate-700 pb-6">
            <button
                onClick={() => { setActiveSection('hunter'); setMobileSidebarOpen(false); }}
                className={`w-full flex items-center gap-3 px-4 py-3 rounded-xl transition-all ${
                    activeSection === 'hunter'
                    ? 'bg-blue-600 text-white shadow-lg shadow-blue-900/50'
                    : 'text-slate-400 hover:bg-slate-700 hover:text-white'
                }`}
            >
                <span className="text-xl">🕵️</span>
                <div className="text-left leading-tight">
                    <div className="font-bold">The Hunt</div>
                    <div className="text-[10px] opacity-70">Scrape & Analyze</div>
                </div>
            </button>

            <button
                onClick={() => { setActiveSection('empire'); setMobileSidebarOpen(false); }}
                className={`w-full flex items-center gap-3 px-4 py-3 rounded-xl transition-all ${
                    activeSection === 'empire' 
                    ? 'bg-emerald-600 text-white shadow-lg shadow-emerald-900/50' 
                    : 'text-slate-400 hover:bg-slate-700 hover:text-white'
                }`}
            >
                <span className="text-xl">🏰</span>
                <div className="text-left leading-tight">
                    <div className="font-bold">The Empire</div>
                    <div className="text-[10px] opacity-70">Pipeline & Vault</div>
                </div>
            </button>
        </div>

        {/* 3. CONDITIONAL CONTENT AREA */}
        {activeSection === 'hunter' ? (
            // 🅰️ HUNTER MODE: SHOW SEARCH INPUTS
            <div className="px-6 pb-6 overflow-y-auto flex-1 scrollbar-thin scrollbar-thumb-slate-600">
                
                <div className="space-y-5">
                    {/* Target input */}
                    <div>
                        <label className="text-xs font-bold text-slate-400 uppercase">Target</label>
                        <input 
                            className="w-full bg-slate-700 p-3 rounded-lg border border-slate-600 mt-1" 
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
                    <div className="bg-slate-700/50 p-1 rounded-lg flex text-xs font-bold uppercase">
                        <button 
                            onClick={() => {
                            setSearchMode('relevance');
                            setSearchTabs(tabs => tabs.map(t => 
                                t.id === activeTabId ? {...t, searchMode: 'relevance'} : t
                            ));
                            }} 
                            className={`flex-1 py-2 rounded transition ${currentSearchTab.searchMode === 'relevance' ? 'bg-slate-600 text-white shadow' : 'text-slate-400 hover:text-white'}`}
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
                            className={`flex-1 py-2 rounded transition ${currentSearchTab.searchMode === 'newest' ? 'bg-amber-600 text-white shadow' : 'text-slate-400 hover:text-white'}`}
                        >
                            ⚡ Fresh
                        </button>
                    </div>
                
                    {/* PINNED SEARCHES */}
                    {pinnedSearches.length > 0 && (
                        <div className="bg-slate-800/50 p-3 rounded-lg border border-slate-600/50">
                            <div className="text-xs font-bold text-yellow-400 uppercase mb-2 flex items-center gap-2">
                                <span>⭐</span>
                                <span>Pinned Searches</span>
                            </div>
                            <div className="space-y-2">
                            {pinnedSearches.map(pinned => (
                                <button
                                key={pinned.id}
                                onClick={() => handleLoadPinnedSearch(pinned)}
                                className="w-full text-left p-2 bg-slate-700 hover:bg-slate-600 rounded border border-slate-600 transition group"
                                >
                                <div className="text-sm font-semibold text-white truncate">
                                    {pinned.name}
                                </div>
                                <div className="text-xs text-slate-400 mt-1 truncate">
                                    {pinned.keyword || 'No keyword'}
                                </div>
                                <div className="flex gap-2 mt-1 text-[10px] text-slate-500">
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
                            className="w-full bg-slate-700 p-3 rounded-lg border border-slate-600 mt-1" 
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
                            className="w-full bg-slate-700 p-3 rounded-lg" 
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
                            className="w-full bg-slate-700 p-3 rounded-lg" 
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
                        <div className="flex justify-between text-xs text-slate-400 mb-2">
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
                            className="w-full h-2 bg-slate-600 rounded-lg appearance-none cursor-pointer accent-blue-500" 
                        />
                    </div>
                    
                    {/* Deep Scan */}
                    <div className="bg-slate-700/30 p-3 rounded-lg border border-slate-600/50">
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
                            <label className="text-sm font-bold text-slate-200">Deep Scan</label>
                        </div>
                    </div>

                    {/* Insomnia Mode */}
                    <div className={`p-3 rounded-lg border flex items-center justify-between transition ${insomnia ? 'bg-orange-900/20 border-orange-500' : 'bg-slate-700/30 border-slate-600/50'}`}>
                        <div className="flex items-center gap-2">
                            <span className="text-lg">☕</span>
                            <label className={`text-sm font-bold ${insomnia ? 'text-orange-400' : 'text-slate-400'}`}>Insomnia Mode</label>
                        </div>
                        <input type="checkbox" checked={insomnia} onChange={(e) => setInsomnia(e.target.checked)} className="w-5 h-5 accent-orange-500" />
                    </div>

                </div>
                
                {/* Auto Sniper Status Block */}
                <div className={`mt-6 p-4 rounded-xl border transition-colors ${
                    searchTabs.some(t => t.monitoring) 
                        ? 'bg-green-900/20 border-green-500/50' 
                        : 'bg-slate-700/30 border-slate-600'
                }`}>
                    <div className="flex justify-between items-center mb-2">
                        <span className="text-xs font-bold uppercase text-slate-400">Auto-Sniper</span>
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
                    <div className="flex justify-between text-[10px] text-slate-500 mt-2 px-1">
                        <span>Active: {searchTabs.filter(t => t.monitoring).length} tabs | Queue: {scanQueue.length}</span>
                        <span>Last: {formatLastScan(currentSearchTab.lastScan)}</span>
                    </div>
                </div>
            </div>
        ) : (
            // 🅱️ EMPIRE MODE — sidebar placeholder (full screen overlay handles it)
            <div className="flex-1 flex items-center justify-center text-slate-600 text-sm">
              Loading Empire...
            </div>
        )}

        {/* 4. FOOTER (ONLY IN HUNTER MODE) */}
        {activeSection === 'hunter' && (
            <div className="p-6 border-t border-slate-700 bg-slate-800">
                <div className="flex gap-2">
                    <button 
                        onClick={runScan}
                        disabled={loading || queueProcessing}
                        className={`flex-1 font-bold p-4 rounded-lg transition shadow-lg ${
                            loading ? "bg-slate-600" : 
                            runwayStatus === 'cooldown' ? "bg-yellow-600 hover:bg-yellow-500 text-white" :
                            "bg-gradient-to-r from-blue-600 to-purple-600 text-white hover:opacity-90"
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
                    <div className="flex justify-between text-xs text-slate-400 mb-1">
                        <span>{progressMsg}</span>
                        <div className="flex space-x-2">
                            {loading && <span className="text-blue-400 font-mono">{elapsedTime}</span>}
                            {loading && <span className="text-slate-500">/</span>}
                            {loading && <span className="text-slate-500 font-mono">{remainingTime}</span>}
                            <span className="font-bold text-white ml-2">{Math.round(progressPct)}%</span>
                        </div>
                    </div>
                    <div className="w-full bg-slate-700 rounded-full h-2 overflow-hidden">
                        <div className="bg-blue-500 h-2 transition-all duration-300 ease-out" style={{ width: `${progressPct}%` }}></div>
                    </div>
                </div>
            </div>
        )}

        {/* 5. ACCOUNT (mobile-only; desktop keeps these in the ATC tower) */}
        <div className="lg:hidden px-4 py-3 border-t border-slate-700 flex items-center justify-between">
            <button
                onClick={() => { setShowSettings(true); setMobileSidebarOpen(false); }}
                className="flex items-center gap-2 text-sm text-slate-400 hover:text-white transition"
            >
                <span className="text-lg">⚙️</span> Settings
            </button>
            <button
                onClick={() => supabase.auth.signOut()}
                className="text-xs font-bold text-slate-500 hover:text-red-400 transition"
            >
                SIGN OUT
            </button>
        </div>
      </div>

      {/* --- MAIN CONTENT --- */}
      <div className="flex-1 flex flex-col h-screen overflow-hidden bg-slate-900 relative min-w-0">

        {/* Mobile top bar (hamburger to open the sidebar drawer) */}
        <div className="lg:hidden flex items-center gap-3 px-4 py-3 border-b border-slate-700 bg-slate-800">
            <button
                onClick={() => setMobileSidebarOpen(true)}
                className="text-slate-300 hover:text-white p-1 -ml-1"
                title="Open menu"
            >
                <span className="text-2xl leading-none">☰</span>
            </button>
            <h1 className="text-lg font-bold text-transparent bg-clip-text bg-gradient-to-r from-blue-400 to-purple-500">Hunter X</h1>
        </div>

        {isMobile ? (
          <div className="flex-1 overflow-y-auto p-4 space-y-4">

            {/* SEARCH BOX */}
            <div className="bg-slate-800 rounded-xl border border-slate-700 p-4 space-y-3">
              <div className="flex gap-2">
                <input
                  type="text"
                  inputMode="search"
                  placeholder="Search an item..."
                  value={mobileKeyword}
                  onChange={(e) => setMobileKeyword(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') handleMobileQuickSearch(); }}
                  className="flex-1 bg-slate-900 border border-slate-600 rounded-lg px-4 py-3 text-base text-white placeholder-slate-500 focus:outline-none focus:border-blue-500"
                  autoFocus
                />
                <button
                  onClick={() => handleMobileQuickSearch()}
                  disabled={mobileSearching || !mobileKeyword.trim()}
                  className={`px-5 rounded-lg font-bold transition ${
                    mobileSearching || !mobileKeyword.trim()
                      ? 'bg-slate-700 text-slate-500'
                      : 'bg-gradient-to-r from-blue-600 to-purple-600 text-white'
                  }`}
                >
                  {mobileSearching ? '…' : '🔍'}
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
                  className="w-1/2 bg-slate-900 border border-slate-600 rounded-lg px-3 py-2 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-blue-500"
                />
                <input
                  type="number"
                  inputMode="numeric"
                  placeholder="Max €"
                  value={mobileMaxPrice}
                  onChange={(e) => setMobileMaxPrice(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') handleMobileQuickSearch(); }}
                  className="w-1/2 bg-slate-900 border border-slate-600 rounded-lg px-3 py-2 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-blue-500"
                />
              </div>

              <label className="flex items-center gap-2 text-xs text-slate-400">
                <input type="checkbox" checked={mobileDeepScan} onChange={(e) => setMobileDeepScan(e.target.checked)} className="accent-blue-500" />
                <span>Deep scan (seller rating, views &amp; likes — a bit slower)</span>
              </label>

              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>Results: ~{mobilePages * 40} items</span>
                <div className="flex items-center gap-1 bg-slate-900 border border-slate-600 rounded-lg">
                  <button
                    onClick={() => setMobilePages(p => Math.max(1, p - 1))}
                    disabled={mobilePages <= 1}
                    className="w-8 h-8 flex items-center justify-center text-slate-300 disabled:text-slate-600"
                  >
                    −
                  </button>
                  <span className="w-6 text-center font-bold text-white">{mobilePages}</span>
                  <button
                    onClick={() => setMobilePages(p => Math.min(5, p + 1))}
                    disabled={mobilePages >= 5}
                    className="w-8 h-8 flex items-center justify-center text-slate-300 disabled:text-slate-600"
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
                        kw === mobileKeyword ? 'bg-blue-600 border-blue-500 text-white' : 'bg-slate-900 border-slate-700 text-slate-400'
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
              <div className="bg-slate-800 rounded-xl border border-slate-700 p-4">
                <div className="flex justify-between text-xs text-slate-400 mb-2">
                  <span>{progressMsg}</span>
                  <span className="font-bold text-white">{Math.round(progressPct)}%</span>
                </div>
                <div className="w-full bg-slate-700 rounded-full h-2 overflow-hidden">
                  <div className="bg-blue-500 h-2 transition-all duration-300 ease-out" style={{ width: `${progressPct}%` }}></div>
                </div>
              </div>
            )}

            {/* ERROR */}
            {mobileError && !mobileSearching && (
              <div className="bg-red-900/30 border border-red-800 text-red-300 text-sm rounded-xl p-4">{mobileError}</div>
            )}

            {/* EMPTY STATE */}
            {!mobileSearching && !mobileError && mobileResults.length === 0 && (
              <div className="text-center text-slate-600 text-sm py-16">
                Search an item to get quick intel — price, score, and market info.
              </div>
            )}

            {/* INTEL SUMMARY */}
            {!mobileSearching && mobileIntel && (
              <div className="bg-slate-800 rounded-xl border border-slate-700 p-4 space-y-3">
                <div className="flex items-center gap-2">
                  <div className="w-2.5 h-2.5 rounded-full animate-pulse flex-shrink-0" style={{ backgroundColor: mobileIntel.marketStatus.color }}></div>
                  <span className="text-sm font-bold" style={{ color: mobileIntel.marketStatus.color }}>{mobileIntel.marketStatus.status} Market</span>
                  <span className="text-[10px] text-slate-500 ml-auto">CV {(mobileIntel.marketStatus.cv * 100).toFixed(0)}%</span>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <div className="text-[10px] text-slate-500 uppercase font-bold">Median</div>
                    <div className="text-lg font-bold text-white">{mobileIntel.median.toFixed(0)} €</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-500 uppercase font-bold">Average</div>
                    <div className="text-lg font-bold text-white">{mobileIntel.average.toFixed(0)} €</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-500 uppercase font-bold">Best Deal</div>
                    <div className="text-lg font-bold text-green-400">{mobileIntel.best.toFixed(0)} €</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-500 uppercase font-bold">Closed Deals</div>
                    <div className="text-lg font-bold text-purple-400">{mobileIntel.reservedItems.length}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-500 uppercase font-bold">Closed Avg</div>
                    <div className="text-lg font-bold text-purple-400">{mobileIntel.reservedItems.length > 0 ? `${mobileIntel.reservedAvg.toFixed(0)} €` : '—'}</div>
                  </div>
                </div>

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
                  <div className="pt-2 border-t border-slate-700 space-y-1.5">
                    <div className="text-[10px] text-slate-500 uppercase font-bold">Variants</div>
                    {mobileIntel.variants.slice(0, 4).map((v, idx) => (
                      <div key={idx} className="flex justify-between text-xs text-slate-300">
                        <span className="truncate mr-2">{v.model}{v.storage && v.storage !== 'Unknown' ? ` ${v.storage}` : ''}</span>
                        <span className="text-slate-400 flex-shrink-0">{v.items.length}x · avg {v.avgPrice.toFixed(0)}€</span>
                      </div>
                    ))}
                  </div>
                )}

                {mobileIntel.reservedItems.length > 0 && (
                  <div className="pt-2 border-t border-slate-700 space-y-1.5">
                    <div className="text-[10px] text-slate-500 uppercase font-bold">Recently Closed (Reserved)</div>
                    {mobileIntel.reservedItems.slice(0, 5).map((item, idx) => (
                      <a key={idx} href={item.url} target="_blank" className="flex justify-between text-xs">
                        <span className="text-slate-300 truncate mr-2">{item.title}</span>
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
                  className="flex-1 bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-sm text-slate-200 focus:outline-none"
                >
                  <option value="score">Sort: Score</option>
                  <option value="price_asc">Sort: Price ↑</option>
                  <option value="price_desc">Sort: Price ↓</option>
                  <option value="newest">Sort: Newest</option>
                  <option value="views">Sort: Views</option>
                </select>
                <label className="flex items-center gap-1.5 text-xs text-slate-400 bg-slate-800 border border-slate-700 rounded-lg px-3 whitespace-nowrap">
                  <input type="checkbox" checked={mobileReservedOnly} onChange={(e) => setMobileReservedOnly(e.target.checked)} className="accent-purple-500" />
                  Reserved only
                </label>
              </div>
            )}

            {/* RESULTS */}
            {!mobileSearching && mobileResults.length > 0 && (
              <div className="space-y-3">
                <div className="text-xs text-slate-500 uppercase font-bold tracking-wider px-1">{mobileDisplayedResults.length} results</div>
                {mobileDisplayedResults.map((item, idx) => (
                  <a
                    key={idx}
                    href={item.url}
                    target="_blank"
                    onClick={() => markAsVisited(item.url)}
                    className={`flex gap-3 bg-slate-800 rounded-xl border p-3 relative ${item.is_reserved ? 'border-purple-500' : 'border-slate-700'}`}
                  >
                    <div className={`absolute top-2 left-2 w-7 h-7 rounded-full flex items-center justify-center text-[11px] font-bold shadow-lg z-10 ${
                      item.hunterScore >= 7.5 ? 'bg-green-500 text-black' :
                      item.hunterScore <= 3.0 ? 'bg-red-500 text-white' :
                      'bg-yellow-500 text-black'
                    }`}>
                      {item.hunterScore}
                    </div>
                    <div className="w-20 h-20 bg-slate-900 rounded-lg overflow-hidden flex-shrink-0">
                      {item.image ? <img src={item.image} className="w-full h-full object-cover" /> : <div className="flex h-full items-center justify-center text-[10px] text-slate-600">NO IMAGE</div>}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-semibold text-slate-200 leading-tight line-clamp-2">{item.title}</div>
                      <div className="flex items-center justify-between mt-1.5">
                        <span className="text-lg font-bold text-green-400">{item.price}</span>
                        {item.is_reserved && <span className="text-[9px] bg-purple-600 px-1.5 py-0.5 rounded text-white font-bold">RESERVED</span>}
                      </div>
                      <div className="flex items-center gap-3 text-[11px] text-slate-500 font-mono mt-1">
                        <span>👁️ {item.views}</span>
                        <span>❤️ {item.likes}</span>
                        {mobileDeepScan && item.sellerName !== 'Unknown' && (
                          <span className="truncate">👤 {item.sellerName} ({item.sellerRating}★)</span>
                        )}
                      </div>
                    </div>
                    <button
                      onClick={(e) => { e.preventDefault(); e.stopPropagation(); shareItem(item); }}
                      className="absolute top-2 right-11 w-7 h-7 rounded-full flex items-center justify-center shadow-lg bg-slate-900/80 text-slate-400"
                      title="Share"
                    >
                      📤
                    </button>
                    <button
                      onClick={(e) => { e.preventDefault(); e.stopPropagation(); toggleWatchlist(item); }}
                      className={`absolute top-2 right-2 w-7 h-7 rounded-full flex items-center justify-center shadow-lg transition ${watchlist.some(w => w.url === item.url) ? 'bg-pink-600 text-white' : 'bg-slate-900/80 text-slate-400'}`}
                    >
                      📌
                    </button>
                  </a>
                ))}
              </div>
            )}
          </div>
        ) : (
          <>
         {/* 🛫 ATC CONTROL TOWER */}
<div className={`px-4 py-3 border-b border-slate-700 transition ${
  runwayStatus === 'active' 
    ? 'bg-gradient-to-r from-red-900/30 to-orange-900/30' 
    : runwayStatus === 'cooldown'
    ? 'bg-gradient-to-r from-yellow-900/30 to-amber-900/30'
    : 'bg-gradient-to-r from-green-900/30 to-emerald-900/30'
}`}>
  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
    {/* Left: Runway Status */}
    <div className="flex items-center gap-4">
      <div className="flex items-center gap-2">
        <div className={`text-3xl ${runwayStatus === 'active' ? 'animate-pulse' : ''}`}>
          {runwayStatus === 'active' ? '🔴' : runwayStatus === 'cooldown' ? '🟡' : '🟢'}
        </div>
        <div>
          <div className={`text-sm font-bold uppercase tracking-wider ${
            runwayStatus === 'active' ? 'text-red-400' : 
            runwayStatus === 'cooldown' ? 'text-yellow-400' : 
            'text-green-400'
          }`}>
            {runwayStatus === 'active' ? 'ACTIVE' : runwayStatus === 'cooldown' ? 'COOLDOWN' : 'CLEAR'}
          </div>
          <div className="text-xs text-slate-400">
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
          <div className="ml-6 px-3 py-1 bg-yellow-900/30 border border-yellow-600/50 rounded">
            <div className="text-xs text-yellow-400 font-mono">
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
                   <div key={id} className={`flex items-center px-2 py-0.5 rounded text-[10px] border transition ${isNext ? 'bg-blue-900/40 border-blue-500/50 text-blue-200' : 'bg-slate-800 border-slate-600 text-slate-400'}`}>
                      {isNext && <span className="mr-1 text-blue-400 font-bold">▶</span>}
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
                        className="ml-1.5 hover:text-red-400 text-slate-500 font-bold cursor-pointer"
                        title="Stop Monitoring & Remove"
                      >
                        ×
                      </button>
                   </div>
                 )
              })}

          {/* Overflow indicator if more than 3 */}
          {scanQueue.length > 3 && (
             <div className="px-2 py-0.5 bg-slate-800 rounded border border-slate-700 text-[10px] text-slate-400">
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
          <div className="w-px h-4 bg-slate-700 mx-2"></div>
        </div>
      )}
      
      {/* The Tower Label */}
      <div className="text-xs text-slate-500 flex items-center gap-2">
        <span>🛫 ATC Control Tower</span>
      </div>
      
      {/* Vertical Divider */}
      <div className="h-4 w-px bg-slate-700 mx-1"></div>

      {/* ⚙️ SETTINGS */}
      <button
        onClick={() => setShowSettings(true)}
        className="p-1.5 text-slate-400 hover:text-white hover:bg-slate-700 rounded transition"
        title="Open Global Settings"
      >
        <span className="text-lg">⚙️</span>
      </button>

      {/* Sign out */}
      <button
        onClick={() => supabase.auth.signOut()}
        className="p-1.5 text-slate-500 hover:text-red-400 hover:bg-slate-700 rounded transition text-xs font-bold"
        title="Sign out"
      >
        OUT
      </button>

    </div>
  </div>
</div>                

        {/* TAB BAR */}
<div className="flex items-center gap-2 bg-slate-900 border-b border-slate-700 px-4 py-2 overflow-x-auto">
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
        ? 'bg-blue-600 text-white shadow-lg' 
        : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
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
          className="bg-slate-700 px-2 py-1 rounded text-sm w-32 outline-none border border-blue-400"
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
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-blue-400 opacity-75"></span>
              <span className="relative inline-flex rounded-full h-3 w-3 bg-blue-500"></span>
            </span>
          )}
          
          {/* Last Scan Time */}
          {tab.lastScan > 0 && (
            <span className="text-[9px] text-slate-500 ml-2">
              {formatLastScan(tab.lastScan)}
            </span>
          )}
        </>
      )}
      
      {/* 3. STATUS ICONS */}
      {currentlyScanning === tab.id ? (
        <span className="text-lg animate-spin ml-2">↻</span>
      ) : scanQueue.includes(tab.id) ? (
        <span className="text-lg opacity-50 ml-2">⏸️</span>
      ) : tab.monitoring ? (
        <span className="text-lg ml-2">👁️</span>
      ) : null}

      {/* Item Count */}
      {tab.items.length > 0 && (
        <span className="text-xs bg-slate-900/50 px-2 py-0.5 rounded ml-1">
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
            tab.monitoring ? 'text-green-400' : 'text-slate-500 hover:text-green-400'
        }`}
        title={tab.monitoring ? 'Stop monitoring' : 'Start monitoring'}
      >
        {tab.monitoring ? '👁️' : '○'}
      </button>

      <button
        onClick={(e) => {
            e.stopPropagation();
            handlePinSearch(tab);
        }}
        className={`ml-2 transition ${
            pinnedSearches.find(p => p.id === tab.id) ? 'text-yellow-400' : 'text-slate-500 hover:text-yellow-400'
        }`}
        title={pinnedSearches.find(p => p.id === tab.id) ? 'Unpin' : 'Pin search'}
      >
        {pinnedSearches.find(p => p.id === tab.id) ? '⭐' : '☆'}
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
          ✕
        </button>
      )}
  </div>
))}
  
  <button 
    onClick={handleAddTab}
    className="px-4 py-2 bg-slate-700 hover:bg-slate-600 rounded-lg text-slate-300 transition flex items-center gap-2 whitespace-nowrap"
  >
    <span className="text-lg">+</span>
    <span>New Search</span>
  </button>
</div>

        {/* Header */}
        <div className="bg-slate-800 border-b border-slate-700 p-4 sm:p-6 flex flex-col gap-3 sm:flex-row sm:justify-between sm:items-center shadow-md z-10">
          <div className="flex items-center gap-4">
            <div className="flex items-center gap-4">
            <h2 className="text-2xl font-bold text-white tracking-tight">Results</h2>
            
            {/* The Items Counter Badge */}
            <div className="flex items-center justify-center bg-slate-700 px-3 py-1 rounded-full border border-slate-600">
                <span className="text-slate-200 font-mono text-xs font-bold">{filteredItems.length}</span>
                <span className="text-slate-400 font-mono text-[10px] ml-1 uppercase">Items</span>
            </div>

            {/* 🔥 PASTE THE NEW CLEAR BUTTON HERE 🔥 */}
            {filteredItems.length > 0 && (
              <button 
                onClick={handleClearResults}
                className="ml-2 text-[10px] bg-slate-800 hover:bg-red-900/30 text-slate-500 hover:text-red-400 px-3 py-1.5 rounded border border-slate-700 hover:border-red-800 transition uppercase font-bold tracking-wider"
                title="Wipe screen blank"
              >
                🗑️ Clear
              </button>
            )}
          </div>
          </div>
          <div className="flex bg-slate-900 p-1 rounded-lg border border-slate-700 overflow-x-auto max-w-full">
            <button onClick={() => handleViewChange('grid')} className={`flex-shrink-0 whitespace-nowrap px-4 py-2 rounded-md text-sm font-semibold transition ${activeTab === 'grid' ? 'bg-slate-700 text-white' : 'text-slate-400 hover:text-white'}`}>Grid</button>
            <button onClick={() => handleViewChange('table')} className={`flex-shrink-0 whitespace-nowrap px-4 py-2 rounded-md text-sm font-semibold transition ${activeTab === 'table' ? 'bg-slate-700 text-white' : 'text-slate-400 hover:text-white'}`}>Table</button>
            <button onClick={() => handleViewChange('fresh')} className={`flex-shrink-0 whitespace-nowrap px-4 py-2 rounded-md text-sm font-semibold transition flex items-center gap-1 ${activeTab === 'fresh' ? 'bg-amber-600 text-white' : 'text-amber-500 hover:text-white'}`}>Fresh ⚡</button>
            <button onClick={() => handleViewChange('kanban')} className={`flex-shrink-0 whitespace-nowrap px-4 py-2 rounded-md text-sm font-semibold transition ${activeTab === 'kanban' ? 'bg-pink-600 text-white' : 'text-slate-400 hover:text-white'}`}>📌 Board</button>
            <button onClick={() => handleViewChange('history')} className={`flex-shrink-0 whitespace-nowrap px-4 py-2 rounded-md text-sm font-semibold transition ${activeTab === 'history' ? 'bg-teal-600 text-white' : 'text-slate-400 hover:text-white'}`}>📜 History</button>
            <button onClick={() => handleViewChange('intel')} className={`flex-shrink-0 whitespace-nowrap px-4 py-2 rounded-md text-sm font-semibold transition ${activeTab === 'intel' ? 'bg-purple-600 text-white' : 'text-slate-400 hover:text-white'}`}>Intel</button>
            <button onClick={() => handleViewChange('visuals')} className={`flex-shrink-0 whitespace-nowrap px-4 py-2 rounded-md text-sm font-semibold transition ${activeTab === 'visuals' ? 'bg-blue-600 text-white' : 'text-slate-400 hover:text-white'}`}>Visuals</button>
          </div>
        </div>

        {/* --- COMMAND BAR --- */}
        {(activeTab === 'grid' || activeTab === 'table' || activeTab === 'fresh') && (
            <div className="bg-slate-800/80 backdrop-blur-md border-b border-slate-700 px-4 sm:px-6 py-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between shadow-sm sticky top-0 z-20">

                <div className="flex items-center space-x-3 bg-slate-900/50 p-1 rounded-lg border border-slate-700/50 w-full sm:w-auto">
                    <div className="flex items-center px-3 flex-1 sm:flex-initial">
                        <span className="text-slate-500 mr-2">🔍</span>
                        <input
                            placeholder="Filter results..."
                            className="bg-transparent border-none text-sm text-white w-full sm:w-48 focus:outline-none placeholder-slate-500"
                            value={localFilterText}
                            onChange={(e) => setLocalFilterText(e.target.value)}
                        />
                    </div>
                    <div className="h-6 w-px bg-slate-700"></div>
                    <label className="flex items-center space-x-2 text-xs text-slate-400 cursor-pointer px-3 hover:text-white transition">
                        <input type="checkbox" checked={searchDescription} onChange={(e) => setSearchDescription(e.target.checked)} className="accent-blue-500" />
                        <span>Description</span>
                    </label>
                </div>

                {activeTab !== 'fresh' && (
                    <div className="flex items-center space-x-2">
                        <div className="text-xs font-bold text-slate-500 uppercase tracking-wider">Sort By</div>
                        <div className="flex items-center bg-slate-900 border border-slate-600 rounded-lg overflow-hidden transition hover:border-slate-500">
                            <select 
                                value={sortKey} 
                                onChange={(e) => { setSortKey(e.target.value); setSortAsc(false); }} 
                                className="bg-slate-900 text-slate-200 text-sm px-3 py-1.5 outline-none appearance-none cursor-pointer font-medium"
                            >
                                <option value="hunter_score">🎯 Hunter Score</option>
                                <option value="price">💰 Price</option>
                                <option value="time">⏰ Listed Time</option>
                                <option value="views">👁️ Views</option>
                                <option value="rating">⭐ Seller Rating</option>
                            </select>
                            <button 
                                onClick={() => setSortAsc(!sortAsc)}
                                className="px-3 py-1.5 hover:bg-slate-700 text-slate-300 border-l border-slate-700 transition"
                            >
                                {sortAsc ? '⬆' : '⬇'}
                            </button>
                        </div>
                    </div>
                )}
                {activeTab === 'fresh' && (
                     <div className="flex items-center space-x-2 px-4 py-1 bg-amber-900/20 border border-amber-900/50 rounded text-amber-500 text-xs font-bold uppercase">
                        <span>⚡ LIVE FEED MODE</span>
                     </div>
                )}

                <div className="flex items-center space-x-4">
                    {/* ➕ NEW "GOOD SCORE" CHECKBOX */}
                  <label className="group flex items-center space-x-2 text-sm cursor-pointer select-none">
                      <div className={`w-4 h-4 rounded border flex items-center justify-center transition ${showGoodOnly ? 'bg-green-500 border-green-500' : 'border-slate-500'}`}>
                          {showGoodOnly && <span className="text-black text-[10px] font-bold">✓</span>}
                      </div>
                      <input 
                          type="checkbox" 
                          checked={showGoodOnly} 
                          onChange={(e) => setShowGoodOnly(e.target.checked)} 
                          className="hidden" 
                      />
                      <span className={`transition ${showGoodOnly ? 'text-green-400 font-bold' : 'text-slate-300 group-hover:text-white'}`}>
                          Good Scores (&gt;7)
                      </span>
                  </label>
                    <label className="group flex items-center space-x-2 text-sm cursor-pointer">
                        <div className={`w-4 h-4 rounded border flex items-center justify-center transition ${showReserved ? 'bg-purple-600 border-purple-600' : 'border-slate-500'}`}>
                            {showReserved && <span className="text-white text-[10px]">✓</span>}
                        </div>
                        <input type="checkbox" checked={showReserved} onChange={(e) => setShowReserved(e.target.checked)} className="hidden" />
                        <span className="text-slate-300 group-hover:text-white">Reserved</span>
                    </label>
                    <label className="group flex items-center space-x-2 text-sm cursor-pointer">
                         <div className={`w-4 h-4 rounded border flex items-center justify-center transition ${showHot ? 'bg-red-500 border-red-500' : 'border-slate-500'}`}>
                            {showHot && <span className="text-white text-[10px]">✓</span>}
                        </div>
                        <input type="checkbox" checked={showHot} onChange={(e) => setShowHot(e.target.checked)} className="hidden" />
                        <span className="text-slate-300 group-hover:text-white">Hot</span>
                    </label>
                </div>
            </div>
        )}

        <div className="flex-1 overflow-y-auto p-4 sm:p-6 scrollbar-thin scrollbar-thumb-slate-700 scrollbar-track-transparent">
          
          {/* === KANBAN TAB === */}
          {activeTab === 'kanban' && (
              <div className="grid grid-cols-3 gap-6 h-full">
                  {['inbox', 'negotiating', 'bought'].map(status => (
                      <div key={status} className="bg-slate-800 rounded-xl border border-slate-700 flex flex-col h-full overflow-hidden">
                          <div className={`p-4 border-b border-slate-700 font-bold uppercase text-sm ${status === 'inbox' ? 'text-blue-400' : status === 'negotiating' ? 'text-amber-400' : 'text-green-400'}`}>
                              {status === 'inbox' ? '📥 Inbox' : status === 'negotiating' ? '💬 Negotiating' : '✅ Bought'}
                          </div>
                          <div className="flex-1 overflow-y-auto p-4 space-y-3 bg-slate-900/50">
                              {watchlist.filter(w => w.status === status).map((w, idx) => (
                                  <div key={idx} className={`bg-slate-800 p-3 rounded-lg border shadow-sm group hover:border-slate-500 transition ${
                                      watchlistStatus[w.url] === 'reserved' ? 'border-purple-600' :
                                      (watchlistStatus[w.url] === 'sold' || watchlistStatus[w.url] === 'removed') ? 'border-red-800 opacity-70' :
                                      'border-slate-700'
                                  }`}>
                                      <div className="flex gap-3">
                                          <div className="w-16 h-16 bg-black rounded overflow-hidden flex-shrink-0">
                                              <img src={w.image} className="w-full h-full object-cover"/>
                                          </div>
                                          <div className="flex-1 min-w-0">
                                              <div className="text-xs font-semibold text-slate-200 truncate">{w.title}</div>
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
                                                  <a href={w.url} target="_blank" className="text-[10px] bg-slate-700 hover:bg-slate-600 px-2 py-1 rounded">Open</a>
                                                  {status !== 'inbox' && <button onClick={()=>moveWatchlistItem(w.url, 'inbox')} className="text-[10px] bg-slate-700 hover:bg-slate-600 px-2 py-1 rounded">⬅</button>}
                                                  {status !== 'bought' && <button onClick={()=>moveWatchlistItem(w.url, status === 'inbox' ? 'negotiating' : 'bought')} className="text-[10px] bg-blue-600 hover:bg-blue-500 px-2 py-1 rounded text-white">➡</button>}
                                                  {status === 'bought' && <button onClick={()=>handleMoveToStock(w)} className="text-[10px] bg-emerald-600 hover:bg-emerald-500 px-2 py-1 rounded text-white">→ Vault</button>}
                                                  <button onClick={()=>{ db.removeWatchlistItem(w.url); setWatchlist(l => l.filter(x => x.url !== w.url)); }} className="text-[10px] text-red-500 hover:text-red-400 px-2">✕</button>
                                              </div>
                                          </div>
                                      </div>
                                  </div>
                              ))}
                              {watchlist.filter(w => w.status === status).length === 0 && <div className="text-center text-slate-600 text-xs py-10">Empty</div>}
                          </div>
                      </div>
                  ))}
              </div>
          )}

  {/* === HYBRID HISTORY TAB (FOLDERS + GHOSTS) === */}
          {activeTab === 'history' && (
              <div className="flex h-full gap-6">
                  {/* LEFT: FOLDER SIDEBAR */}
                  <div className="w-64 bg-slate-800 rounded-xl border border-slate-700 flex flex-col overflow-hidden">
                      <div className="p-4 bg-slate-900/50 border-b border-slate-700 font-bold text-sm uppercase text-slate-400">📁 Search Folders</div>
                      <div className="flex-1 overflow-y-auto">
                          <button 
                             onClick={() => setSelectedHistoryKeyword("ALL")}
                             className={`w-full text-left px-4 py-3 text-sm font-medium border-l-4 transition hover:bg-slate-700/50 ${selectedHistoryKeyword === "ALL" ? "border-blue-500 bg-slate-700 text-white" : "border-transparent text-slate-400"}`}
                          >
                             🌍 All Items
                          </button>
                          {uniqueKeywords.map(kw => (
                              <button 
                                 key={kw} 
                                 onClick={() => setSelectedHistoryKeyword(kw)}
                                 className={`w-full text-left px-4 py-3 text-sm font-medium border-l-4 transition hover:bg-slate-700/50 ${selectedHistoryKeyword === kw ? "border-blue-500 bg-slate-700 text-white" : "border-transparent text-slate-400"}`}
                              >
                                 📂 {kw}
                              </button>
                          ))}
                      </div>
                      <div className="p-3 border-t border-slate-700 bg-slate-900/30">
                          <button onClick={exportHistory} className="w-full bg-slate-700 hover:bg-slate-600 text-white py-2 rounded text-xs font-bold transition">⬇ Export CSV</button>
                      </div>
                  </div>

                  {/* RIGHT: CONTENT */}
                  <div className="flex-1 flex flex-col space-y-4">
                      {/* STATS HEADER */}
                      <div className="flex justify-between items-center bg-slate-800 p-4 rounded-xl border border-slate-700">
                          <div>
                              <h3 className="text-lg font-bold text-slate-200">
                                  {selectedHistoryKeyword === "ALL" ? "Global Database" : `Folder: ${selectedHistoryKeyword}`}
                              </h3>
                              <div className="text-slate-400 text-xs mt-1">
                                  Found <strong>{historyViewItems.length}</strong> items.
                                  Sold: <strong className="text-red-400">{historyViewItems.filter(h => h.isSold).length}</strong>.
                                  Reserved: <strong className="text-purple-400">{historyViewItems.filter(h => h.isReserved).length}</strong>
                              </div>
                          </div>
                          {selectedHistoryKeyword !== "ALL" && (
                              <div className="text-right text-xs text-slate-500">
                                  Last Scan: {new Date(scanLogs.find(l => l.keyword === selectedHistoryKeyword)?.timestamp || 0).toLocaleString()}
                              </div>
                          )}
                      </div>
                      {/* PRICE EVOLUTION GRAPH */}
                      {selectedHistoryKeyword !== "ALL" && scanLogs.filter(l => l.keyword === selectedHistoryKeyword).length > 1 && (
                          <div className="bg-slate-800 p-5 rounded-xl border border-slate-700">
                              <h3 className="text-sm font-bold text-slate-300 mb-4">📈 Price Evolution: {selectedHistoryKeyword}</h3>
                              <div className="h-64">
                                  <ResponsiveContainer width="100%" height="100%">
                                      <AreaChart 
                                          data={(() => {
                                              // Get scan logs for this keyword, sorted by time
                                              const logs = scanLogs
                                                  .filter(l => l.keyword === selectedHistoryKeyword)
                                                  .sort((a, b) => a.timestamp - b.timestamp);
                                              
                                              // Calculate average price from history for each scan
                                              return logs.map(log => {
                                                  const itemsAtTime = Object.values(history).filter(h => 
                                                      h.keywords && h.keywords.includes(selectedHistoryKeyword) &&
                                                      h.firstSeen && h.firstSeen <= log.timestamp
                                                  );
                                                  
                                                  const avgPrice = itemsAtTime.length > 0 
                                                      ? itemsAtTime.reduce((sum, h) => sum + h.lastPrice, 0) / itemsAtTime.length 
                                                      : 0;
                                                  
                                                  return {
                                                      date: new Date(log.timestamp).toLocaleDateString('en-GB', { 
                                                          month: 'short', 
                                                          day: 'numeric',
                                                          hour: '2-digit',
                                                          minute: '2-digit'
                                                      }),
                                                      timestamp: log.timestamp,
                                                      avgPrice: Math.round(avgPrice),
                                                      itemCount: log.itemsFound,
                                                      tooltip: new Date(log.timestamp).toLocaleString()
                                                  };
                                              });
                                          })()}
                                      >
                                          <defs>
                                              <linearGradient id="colorPrice" x1="0" y1="0" x2="0" y2="1">
                                                  <stop offset="5%" stopColor="#3b82f6" stopOpacity={0.8}/>
                                                  <stop offset="95%" stopColor="#3b82f6" stopOpacity={0.1}/>
                                              </linearGradient>
                                              <linearGradient id="colorCount" x1="0" y1="0" x2="0" y2="1">
                                                  <stop offset="5%" stopColor="#22c55e" stopOpacity={0.6}/>
                                                  <stop offset="95%" stopColor="#22c55e" stopOpacity={0.05}/>
                                              </linearGradient>
                                          </defs>
                                          <CartesianGrid strokeDasharray="3 3" stroke="#334155" />
                                          <XAxis 
                                              dataKey="date" 
                                              stroke="#64748b" 
                                              style={{ fontSize: 10 }}
                                              angle={-45}
                                              textAnchor="end"
                                              height={80}
                                          />
                                          <YAxis 
                                              yAxisId="left"
                                              stroke="#3b82f6" 
                                              style={{ fontSize: 10 }}
                                              label={{ value: 'Avg Price (€)', angle: -90, position: 'insideLeft', fill: '#3b82f6', fontSize: 11 }}
                                          />
                                          <YAxis 
                                              yAxisId="right"
                                              orientation="right"
                                              stroke="#22c55e" 
                                              style={{ fontSize: 10 }}
                                              label={{ value: 'Items Found', angle: 90, position: 'insideRight', fill: '#22c55e', fontSize: 11 }}
                                          />
                                          <Tooltip 
                                              contentStyle={{ 
                                                  backgroundColor: '#1e293b', 
                                                  border: '1px solid #475569', 
                                                  borderRadius: '8px',
                                                  fontSize: '12px'
                                              }}
                                              labelStyle={{ color: '#94a3b8', fontWeight: 'bold' }}
                                              formatter={(value, name) => {
                                                  if (name === 'avgPrice') return [`${value}€`, 'Avg Price'];
                                                  if (name === 'itemCount') return [value, 'Items'];
                                                  return [value, name];
                                              }}
                                              labelFormatter={(label, payload) => {
                                                  if (payload && payload[0]) {
                                                      return payload[0].payload.tooltip;
                                                  }
                                                  return label;
                                              }}
                                          />
                                          <Area 
                                              yAxisId="left"
                                              type="monotone" 
                                              dataKey="avgPrice" 
                                              stroke="#3b82f6" 
                                              strokeWidth={3}
                                              fill="url(#colorPrice)"
                                              name="avgPrice"
                                          />
                                          <Area 
                                              yAxisId="right"
                                              type="monotone" 
                                              dataKey="itemCount" 
                                              stroke="#22c55e" 
                                              strokeWidth={2}
                                              strokeDasharray="5 5"
                                              fill="url(#colorCount)"
                                              name="itemCount"
                                          />
                                      </AreaChart>
                                  </ResponsiveContainer>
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
                                              <span className="text-sm text-slate-300">
                                                  <strong>Trend Analysis:</strong>
                                              </span>
                                              <div className={`flex items-center gap-2 ${isGood ? 'text-green-400' : 'text-red-400'}`}>
                                                  <span className="text-xl">{isGood ? '📉' : '📈'}</span>
                                                  <span className="font-bold text-lg">
                                                      {change > 0 ? '+' : ''}{change.toFixed(1)}%
                                                  </span>
                                              </div>
                                          </div>
                                          <p className="text-xs text-slate-400 mt-1">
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
                      <div className="flex-1 bg-slate-800 rounded-xl border border-slate-700 overflow-hidden relative">
                        <div className="absolute inset-0 overflow-y-auto scrollbar-thin scrollbar-thumb-slate-600">
                            <table className="w-full text-left">
                                <thead className="bg-slate-900/80 text-slate-400 text-xs uppercase border-b border-slate-700 sticky top-0 z-10">
                                    <tr>
                                        <th className="p-4">Status</th>
                                        <th className="p-4">Item</th>
                                        <th className="p-4">Current</th>
                                        <th className="p-4">Trend</th>
                                        <th className="p-4">Last Seen</th>
                                        <th className="p-4">Action</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-700 text-sm">
                                    {historyViewItems.map((h, idx) => {
                                        const drop = h.firstPrice - h.lastPrice;
                                        return (
                                            <tr key={idx} className={`hover:bg-slate-700/30 ${h.isSold ? 'opacity-60 bg-red-900/10' : h.isReserved ? 'bg-purple-900/10' : ''}`}>
                                                <td className="p-4">
                                                    {h.isSold ? (
                                                        <span className="bg-red-900/50 text-red-300 px-2 py-1 rounded text-[10px] font-bold border border-red-700">👻 SOLD/GONE</span>
                                                    ) : h.isReserved ? (
                                                        <span className="bg-purple-900/50 text-purple-300 px-2 py-1 rounded text-[10px] font-bold border border-purple-700">🔒 RESERVED</span>
                                                    ) : (
                                                        <span className="bg-green-900/30 text-green-400 px-2 py-1 rounded text-[10px] font-bold border border-green-700/50">ACTIVE</span>
                                                    )}
                                                </td>
                                                <td className="p-4 font-medium text-slate-200 max-w-xs truncate" title={h.title}>{h.title}</td>
                                                <td className="p-4 font-bold text-white">{h.lastPrice}€</td>
                                                <td className="p-4">
                                                    {drop > 0 ? (
                                                        <span className="text-green-400 font-bold bg-green-900/30 px-2 py-1 rounded text-xs">📉 -{drop}€</span>
                                                    ) : (
                                                        <span className="text-slate-500">-</span>
                                                    )}
                                                </td>
                                                <td className="p-4 text-slate-500 text-xs">{new Date(h.lastSeen).toLocaleDateString()}</td>
                                                <td className="p-4"><a href={h.url} target="_blank" className="text-blue-400 hover:underline">View</a></td>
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
        {activeTab === 'intel' && marketStats && (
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
            <div className="bg-slate-800 p-5 rounded-xl border border-slate-700 shadow-lg">
              <div className="text-slate-400 text-xs uppercase font-bold mb-1">Market Status</div>
              <div className="flex items-center gap-3">
                <div 
                  className="w-3 h-3 rounded-full animate-pulse" 
                  style={{ backgroundColor: marketStatus.color }}
                ></div>
                <div className="text-2xl font-bold" style={{ color: marketStatus.color }}>
                  {marketStatus.status}
                </div>
              </div>
              <div className="text-xs text-slate-500 mt-2">{marketStatus.description}</div>
              <div className="text-xs text-slate-400 mt-1">CV: {(marketStatus.cv * 100).toFixed(1)}%</div>
            </div>
            
            <div className="bg-slate-800 p-5 rounded-xl border border-slate-700 shadow-lg">
              <div className="text-slate-400 text-xs uppercase font-bold mb-1">Market Price</div>
              <div className="text-3xl font-bold text-white">{marketStats.median} €</div>
              <div className="text-xs text-slate-500 mt-2">Median &middot; Avg {marketStats.average} €</div>
            </div>
            
            <div className="bg-slate-800 p-5 rounded-xl border border-slate-700 shadow-lg">
              <div className="text-slate-400 text-xs uppercase font-bold mb-1">Variants Found</div>
              <div className="text-3xl font-bold text-purple-400">{variants.length}</div>
              <div className="text-xs text-slate-500 mt-2">Different configurations</div>
            </div>
            
            <div className="bg-slate-800 p-5 rounded-xl border border-slate-700 shadow-lg">
              <div className="text-slate-400 text-xs uppercase font-bold mb-1">Best Deal</div>
              <div className="text-3xl font-bold text-green-400">
                {Math.min(...filteredItems.map(i => i.cleanPrice || Infinity)).toFixed(0)} €
              </div>
              <div className="text-xs text-slate-500 mt-2">Lowest price found</div>
            </div>
          </div>

          {/* Smart Alerts */}
          {(() => {
            const avgPrice = prices.reduce((a, b) => a + b, 0) / prices.length;
            const cheapItems = filteredItems.filter(i => (i.cleanPrice || 0) < avgPrice * 0.8);
            const hotItems = filteredItems.filter(i => i.is_hot);
            
            return (
              <div className="grid grid-cols-3 gap-4">
                {cheapItems.length > 0 && (
                  <div className="bg-gradient-to-br from-green-900/20 to-slate-800 p-4 rounded-xl border border-green-700/50">
                    <div className="flex items-center gap-3 mb-2">
                      <span className="text-2xl">🎯</span>
                      <div>
                        <h4 className="font-bold text-green-400 text-sm">Opportunity</h4>
                      </div>
                    </div>
                    <p className="text-sm text-slate-300">
                      <strong>{cheapItems.length} items</strong> priced 20%+ below average
                    </p>
                    <p className="text-xs text-slate-400 mt-1">These won't last long - act fast!</p>
                  </div>
                )}
                
                {hotItems.length > 0 && (
                  <div className="bg-gradient-to-br from-orange-900/20 to-slate-800 p-4 rounded-xl border border-orange-700/50">
                    <div className="flex items-center gap-3 mb-2">
                      <span className="text-2xl">🔥</span>
                      <div>
                        <h4 className="font-bold text-orange-400 text-sm">Hot Items</h4>
                      </div>
                    </div>
                    <p className="text-sm text-slate-300">
                      <strong>{hotItems.length} fresh listings</strong> with high engagement
                    </p>
                    <p className="text-xs text-slate-400 mt-1">Recently posted, getting attention</p>
                  </div>
                )}
                
                {marketStatus.status === 'Volatile' && (
                  <div className="bg-gradient-to-br from-red-900/20 to-slate-800 p-4 rounded-xl border border-red-700/50">
                    <div className="flex items-center gap-3 mb-2">
                      <span className="text-2xl">⚠️</span>
                      <div>
                        <h4 className="font-bold text-red-400 text-sm">Warning</h4>
                      </div>
                    </div>
                    <p className="text-sm text-slate-300">
                      Market is <strong>volatile</strong> ({(marketStatus.cv * 100).toFixed(0)}% variance)
                    </p>
                    <p className="text-xs text-slate-400 mt-1">Prices unpredictable - research carefully</p>
                  </div>
                )}
                
                {marketStatus.status === 'Stable' && (
                  <div className="bg-gradient-to-br from-blue-900/20 to-slate-800 p-4 rounded-xl border border-blue-700/50">
                    <div className="flex items-center gap-3 mb-2">
                      <span className="text-2xl">📊</span>
                      <div>
                        <h4 className="font-bold text-blue-400 text-sm">Trend</h4>
                      </div>
                    </div>
                    <p className="text-sm text-slate-300">
                      Market is <strong>stable</strong> - predictable pricing
                    </p>
                    <p className="text-xs text-slate-400 mt-1">Good time to buy with confidence</p>
                  </div>
                )}
              </div>
            );
          })()}

          {/* Variant Comparison Table (if multiple variants detected) */}
          {variants.length > 1 && (
            <div className="bg-slate-800 rounded-xl border border-slate-700 overflow-hidden">
              <div className="p-4 bg-slate-900/50 border-b border-slate-700">
                <h3 className="font-bold text-slate-200 text-lg">
                  {productType === 'iphone' ? '📱 iPhone Variants' : 
                   productType === 'macbook' ? '💻 MacBook Variants' : 
                   '📦 Product Variants'}
                </h3>
                <p className="text-xs text-slate-400 mt-1">
                  Found {variants.length} different configurations • Click to view best deal
                </p>
              </div>
              
              <div className="overflow-x-auto">
                <table className="w-full">
                  <thead className="bg-slate-900/80 text-slate-400 text-xs uppercase border-b border-slate-700">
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
                  <tbody className="divide-y divide-slate-700 text-sm">
                    {variants
                      .sort((a: any, b: any) => b.items.length - a.items.length)
                      .map((variant: any, idx: number) => (
                        <tr key={idx} className="hover:bg-slate-700/30 transition">
                          <td className="p-3 font-semibold text-slate-200">{variant.model}</td>
                          {productType === 'iphone' && (
                            <td className="p-3 text-center text-slate-300">{variant.storage}</td>
                          )}
                          {productType === 'iphone' && (
                            <td className="p-3 text-center">
                              <span className={`px-2 py-1 rounded text-xs font-medium ${
                                variant.condition === 'New' ? 'bg-green-900/30 text-green-400 border border-green-700/50' :
                                variant.condition === 'Broken' ? 'bg-red-900/30 text-red-400 border border-red-700/50' :
                                variant.condition === 'Like New' ? 'bg-blue-900/30 text-blue-400 border border-blue-700/50' :
                                'bg-slate-700 text-slate-300'
                              }`}>
                                {variant.condition}
                              </span>
                            </td>
                          )}
                          {productType === 'macbook' && (
                            <td className="p-3 text-center">
                              <span className={`px-2 py-1 rounded text-xs font-medium ${
                                variant.chip?.startsWith('M') ? 'bg-purple-900/30 text-purple-400 border border-purple-700/50' :
                                'bg-slate-700 text-slate-300'
                              }`}>
                                {variant.chip}
                              </span>
                            </td>
                          )}
                          {productType === 'macbook' && (
                            <td className="p-3 text-center text-slate-300">{variant.size || '-'}</td>
                          )}
                          <td className="p-3 text-center">
                            <span className="bg-slate-700 px-2 py-1 rounded text-xs font-mono">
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
                            <div className="text-xs text-slate-500">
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
                              className="inline-block bg-blue-600 hover:bg-blue-500 px-3 py-1 rounded text-xs text-white font-semibold transition"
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
                    <div className="bg-gradient-to-br from-green-900/20 to-slate-800 p-6 rounded-xl border border-green-700/50">
                      <div className="flex items-center gap-3 mb-4">
                        <span className="text-4xl">🏆</span>
                        <div>
                          <h4 className="font-bold text-green-400 text-lg">Best Overall Deal</h4>
                          <p className="text-xs text-slate-400">Highest hunter score across all variants</p>
                        </div>
                      </div>
                      <div className="text-xl font-bold text-white mb-2">
                        {bestOverall.model} {bestOverall.storage || bestOverall.chip || ''}
                      </div>
                      <div className="text-3xl font-bold text-green-400 mb-4">
                        {bestOverall.minPrice.toFixed(0)}€
                      </div>
                      <div className="flex justify-between items-center">
                        <div className="text-sm text-slate-300">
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
                    
                    <div className="bg-gradient-to-br from-blue-900/20 to-slate-800 p-6 rounded-xl border border-blue-700/50">
                      <div className="flex items-center gap-3 mb-4">
                        <span className="text-4xl">🔥</span>
                        <div>
                          <h4 className="font-bold text-blue-400 text-lg">Most Popular Variant</h4>
                          <p className="text-xs text-slate-400">Highest supply = competitive pricing</p>
                        </div>
                      </div>
                      <div className="text-xl font-bold text-white mb-2">
                        {mostPopular.model} {mostPopular.storage || mostPopular.chip || ''}
                      </div>
                      <div className="text-2xl text-slate-300 mb-4">
                        {mostPopular.items.length} listings
                      </div>
                      <div className="text-sm text-slate-400">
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
            <h3 className="text-xl font-bold text-slate-200 mb-4">Confirmed Deals (Reserved Items)</h3>
            <div className="bg-slate-800 rounded-xl border border-slate-700 overflow-hidden">
              <table className="w-full text-left">
                <thead className="bg-slate-900/50 text-slate-400 text-xs uppercase">
                  <tr>
                    <th className="p-4">Item</th>
                    <th className="p-4">Final Price</th>
                    <th className="p-4">Stats</th>
                    <th className="p-4">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-700">
                  {marketStats.reservedItems.map((item: any, idx: number) => (
                    <tr key={idx} className="hover:bg-slate-700/30">
                      <td className="p-3 font-medium text-slate-200">{item.title}</td>
                      <td className="p-3 font-bold text-green-400">{item.price}</td>
                      <td className="p-3 text-xs font-mono text-slate-400">👁️ {item.views} ❤️ {item.likes}</td>
                      <td className="p-3">
                        <a href={item.url} target="_blank" className="text-blue-400 text-xs hover:underline">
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
          {activeTab === 'fresh' && (
             <div className="space-y-4">
                 {searchMode !== 'newest' && (
                     <div className="bg-amber-900/30 border border-amber-600/50 p-4 rounded-xl flex items-center justify-between">
                         <div className="text-amber-200"><strong>⚠️ Mode Mismatch:</strong> Switch to "Fresh" mode for best results.</div>
                         <button onClick={() => setSearchMode('newest')} className="bg-amber-600 hover:bg-amber-500 text-white px-4 py-2 rounded text-sm font-bold transition">Switch</button>
                     </div>
                 )}
                 <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-6">
                 {sortedItems.length === 0 ? <div className="col-span-full text-center text-slate-500 py-20">No fresh items found.</div> : (
                    sortedItems.map((item, idx) => (
                        <div 
                            key={idx} 
                            // UPDATED: Dynamic Border Color (Purple if Reserved, otherwise Amber)
                            className={`block bg-slate-800 rounded-xl overflow-hidden border group hover:-translate-y-1 hover:shadow-2xl transition relative ${item.is_reserved ? 'border-purple-500 shadow-purple-900/20' : 'border-amber-500 shadow-amber-900/10'}`}
                        >
                           {/* Add to Watchlist Button */}
                           <button 
                                onClick={(e) => { e.preventDefault(); toggleWatchlist(item); }}
                                className={`absolute top-3 right-3 z-30 w-8 h-8 rounded-full flex items-center justify-center shadow-lg transition ${watchlist.some(w=>w.url === item.url) ? 'bg-pink-600 text-white' : 'bg-slate-900/80 text-slate-400 hover:text-white'}`}
                           >
                               📌
                           </button>

                           <a href={item.url} 
                              target="_blank" 
                              // 👇 1. SAFE CLICK HANDLER (Prevents Crash)
                              onClick={() => markAsVisited(item.url)} 
                              // 👇 2. RELATIVE POSITIONING (For the Badge)
                              className="block relative"
                          >
                              {/* 👇 3. NEW "SEEN" BADGE */}
                              {visitedUrls.has(item.url) && (
                                  <div className="absolute inset-0 z-50 pointer-events-none flex items-center justify-center">
                                      <div className="bg-slate-900/90 border border-slate-500 text-slate-300 px-3 py-1 rounded-full text-xs font-bold uppercase shadow-2xl backdrop-blur-md transform -rotate-12">
                                          👁️ SEEN
                                      </div>
                                  </div>
                              )}

                              {/* Time Badge (Left) - Kept Same */}
                              <div className="absolute top-3 left-3 bg-amber-500 text-black text-xs font-bold px-2 py-1 rounded shadow-lg z-20">
                                  {getDynamicTimeAgo(item)}
                              </div>

                              {/* RESERVED Badge (Center) - Kept Same */}
                              {item.is_reserved && (
                                  <div className="absolute top-1/2 left-1/2 transform -translate-x-1/2 -translate-y-1/2 bg-purple-600/90 text-white px-4 py-2 rounded-lg font-bold shadow-xl border border-white/20 z-20 backdrop-blur-sm">
                                      RESERVED
                                  </div>
                              )}

                               <div className="h-48 overflow-hidden bg-slate-900 relative">
                                   {item.image ? <img src={item.image} className={`w-full h-full object-cover transition ${item.is_reserved ? 'opacity-50 grayscale' : 'opacity-90 group-hover:opacity-100'}`}/> : <div className="flex h-full items-center justify-center text-xs text-slate-600">NO IMAGE</div>}
                               </div>
                               <div className="p-4">
                                   <h3 className="font-semibold text-sm h-10 overflow-hidden text-slate-200 leading-tight mb-3" title={item.title}>{item.title}</h3>
                                   <div className="flex justify-between items-center mb-2">
                                        <span className={`text-lg font-bold ${item.is_reserved ? 'text-purple-400' : 'text-green-400'}`}>{item.price}</span>
                                        <span className="text-xs text-slate-400 font-mono">Score: {item.hunterScore}</span>
                                   </div>
                                   <div className="flex justify-between items-center border-t border-slate-700 pt-3 text-xs text-slate-500 font-mono">
                                        <div className="flex space-x-3">
                                            <span className="flex items-center space-x-1"><span>👁️</span><span>{item.views}</span></span>
                                            <span className="flex items-center space-x-1"><span>❤️</span><span>{item.likes}</span></span>
                                        </div>
                                   </div>
                               </div>
                           </a>
                        </div>
                     ))
                 )}
                 </div>
             </div>
          )}

          {/* === GRID / TABLE VIEWS === */}
          {(activeTab === 'grid' || activeTab === 'table') && (
            <div className={activeTab === 'grid' ? "grid grid-cols-1 md:grid-cols-3 xl:grid-cols-4 gap-4 sm:gap-6" : "bg-slate-800 rounded-xl border border-slate-700 overflow-hidden overflow-x-auto"}>
              
              {activeTab === 'table' && (
                 <table className="w-full text-left">
                    <thead className="bg-slate-900/80 text-slate-400 text-xs uppercase border-b border-slate-700">
                        <tr>
                            <th className="p-4">Score</th>
                            <th className="p-4">Thumb</th>
                            <th className="p-4">Details</th>
                            <th className="p-4">Demand</th>
                            <th className="p-4">Listed</th> {/* RESTORED COLUMN */}
                            <th className="p-4">Price</th>
                            <th className="p-4">Action</th>
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-700">
                        {sortedItems.map((item, idx) => (
                            <tr key={idx} className={`hover:bg-slate-700/30 ${item.is_reserved ? 'bg-purple-900/20' : ''}`}>
                                {/* UPDATED COLOR LOGIC FOR 0-10 SCORE */}
                                <td className="p-3">
                                    <div className={`w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold ${
                                        item.hunterScore >= 7.5 ? 'bg-green-500 text-black' : 
                                        item.hunterScore <= 3.0 ? 'bg-red-500 text-white' : 
                                        'bg-yellow-500 text-black'
                                    }`}>
                                        {item.hunterScore}
                                    </div>
                                </td>
                                <td className="p-3"><div className="w-12 h-12 bg-slate-900 rounded overflow-hidden">{item.image && <img src={item.image} className="w-full h-full object-cover"/>}</div></td>
                                <td className="p-3">
                                    <div className="font-medium text-slate-200 text-sm truncate max-w-xs" title={item.title}>{item.title}</div>
                                    <div className="flex space-x-1 mt-1">
                                        {item.isRisky && <span className="text-[9px] bg-red-600 px-1 rounded text-white font-bold">⚠️ RISKY</span>}
                                        {item.hasPriceDrop && <span className="text-[9px] bg-green-600 px-1 rounded text-white font-bold">📉 DROP</span>}
                                        {item.is_reserved && <span className="text-[9px] bg-purple-600 px-1 rounded text-white font-bold">RESERVED</span>}
                                    </div>
                                </td>
                                <td className="p-3 text-xs font-mono text-slate-400">
                                    <div>👁️ {item.views}</div>
                                    <div className="text-red-400">❤️ {item.likes}</div>
                                </td>
                                <td className="p-3 text-xs text-slate-300 font-mono">
                                    {getDynamicTimeAgo(item)}
                                </td>
                                <td className="p-3 font-bold text-green-400">{item.price}</td>
                                <td className="p-3 flex gap-2">
                                    <a href={item.url} target="_blank" className="text-blue-400 text-sm hover:underline">Open</a>
                                    <button onClick={() => toggleWatchlist(item)} className="text-pink-400 text-sm hover:text-pink-300">📌</button>
                                </td>
                            </tr>
                        ))}
                    </tbody>
                 </table>
              )}

              {activeTab === 'grid' && sortedItems.map((item, idx) => (
                 <div 
                    key={idx} 
                    // 👇 1. ADD THIS RIGHT-CLICK EVENT
                    onContextMenu={(e) => {
                        e.preventDefault(); 
                        handleBlockSeller(item.sellerName);
                    }}
                 className={`block bg-slate-800 rounded-xl overflow-hidden border group hover:-translate-y-1 hover:shadow-2xl transition relative ${item.is_reserved ? 'border-purple-500 shadow-purple-900/20' : item.hunterScore >= 80 ? 'border-green-500 shadow-green-900/20' : 'border-slate-700'}`}>
                    {/* Watchlist Btn */}
                    <button 
                        onClick={(e) => { e.preventDefault(); toggleWatchlist(item); }}
                        className={`absolute top-3 right-3 z-30 w-8 h-8 rounded-full flex items-center justify-center shadow-lg transition ${watchlist.some(w=>w.url === item.url) ? 'bg-pink-600 text-white' : 'bg-slate-900/80 text-slate-400 hover:text-white'}`}
                    >
                        📌
                    </button>

                    <a href={item.url} 
                       target="_blank" 
                       // 👇 1. TRIGGER THE MEMORY (Safe version)
                       onClick={() => markAsVisited(item.url)}
                       // 👇 2. MAKE RELATIVE so the badge sits inside
                       className="block relative"
                    >
                        {/* 👇 3. THE "SEEN" BADGE */}
                        {visitedUrls.has(item.url) && (
                            <div className="absolute inset-0 z-50 pointer-events-none flex items-center justify-center">
                                <div className="bg-slate-900/90 border border-slate-500 text-slate-300 px-3 py-1 rounded-full text-xs font-bold uppercase shadow-2xl backdrop-blur-md transform -rotate-12">
                                    👁️ SEEN
                                </div>
                            </div>
                        )}

                        {/* SCORE BUBBLE */}
                        <div className={`absolute top-3 left-3 w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold shadow-lg z-20 ${
                            item.hunterScore >= 7.5 ? 'bg-green-500 text-black' : 
                            item.hunterScore <= 3.0 ? 'bg-red-500 text-white' : 
                            'bg-yellow-500 text-black'
                        }`}>
                            {item.hunterScore}
                        </div>
                        
                        {/* IMAGE (With Fade Effect) */}
                        <div className={`h-48 overflow-hidden bg-slate-900 relative transition duration-500 ${
                            visitedUrls.has(item.url) ? 'opacity-40 grayscale' : 'opacity-90 group-hover:opacity-100'
                        }`}>
                            {item.image ? <img src={item.image} className="w-full h-full object-cover"/> : <div className="flex h-full items-center justify-center text-xs text-slate-600">NO IMAGE</div>}
                            {item.time_ago && <div className="absolute bottom-0 w-full bg-gradient-to-t from-black/80 to-transparent p-3 pt-8"><span className="text-xs text-white">🕒 {getDynamicTimeAgo(item)}</span></div>}
                        </div>
                        
                        {/* CARD CONTENT */}
                        <div className="p-4">
                            <h3 className="font-semibold text-sm h-10 overflow-hidden text-slate-200 leading-tight mb-3" title={item.title}>{item.title}</h3>
                            <div className="flex justify-between items-center mb-2">
                                <div className="flex flex-col">
                                    <span className="text-lg font-bold text-green-400">{item.price}</span>
                                    {item.hasPriceDrop && <span className="text-[10px] text-green-400 font-bold">📉 Dropped {item.dropAmount}€</span>}
                                </div>
                                <div className="text-xs text-right text-slate-400">
                                    <div className="text-slate-300">{item.sellerName}</div>
                                    <div>{item.sellerRating}★ ({item.sellerReviews})</div>
                                </div>
                            </div>
                            <div className="flex justify-between items-center border-t border-slate-700 pt-3 text-xs text-slate-500 font-mono">
                                <div className="flex space-x-3">
                                    <span className="flex items-center space-x-1"><span>👁️</span><span>{item.views}</span></span>
                                    <span className="flex items-center space-x-1"><span>❤️</span><span>{item.likes}</span></span>
                                </div>
                                <span className="text-amber-500 font-bold">{item.minutes_ago < 60 ? '🔥 NEW' : ''}</span>
                            </div>
                        </div>
                    </a>
                 </div>
              ))}
            </div>
          )}

          {/* === NEW PRO VISUALS TAB (FIXED LAYOUT) === */}
          {activeTab === 'visuals' && marketStats && (
             <div className="grid grid-cols-2 grid-rows-2 gap-6 pb-10 h-full min-h-[800px]">
                 
                 {/* 1. TOP ROW (SPAN 2): THE ALPHA GRAPH */}
                 <div className="bg-slate-800 p-5 rounded-xl border border-slate-700 flex flex-col col-span-2">
                    <h3 className="text-sm font-bold text-slate-300 mb-2">🔥 The Alpha Graph (Views vs Price)</h3>
                    <div className="flex-1 min-h-0">
                        <ResponsiveContainer width="100%" height="100%">
                            <ScatterChart>
                                <CartesianGrid strokeDasharray="3 3" stroke="#334155" />
                                <XAxis type="number" dataKey="x" name="Views" stroke="#64748b" label={{ value: 'Views (Popularity)', position: 'insideBottom', offset: -5, fill: '#64748b', fontSize: 10 }} style={{fontSize: 10}} />
                                <YAxis type="number" dataKey="y" name="Price" unit="€" stroke="#64748b" label={{ value: 'Price (€)', angle: -90, position: 'insideLeft', fill: '#64748b', fontSize: 10 }} style={{fontSize: 10}} />
                                <Tooltip cursor={{ strokeDasharray: '3 3' }} content={({ active, payload }) => {
                                    if (active && payload && payload.length) {
                                      const d = payload[0].payload;
                                      return (
                                        <div className="bg-slate-900 border border-slate-700 p-3 rounded shadow-xl z-50">
                                          <p className="font-bold text-white text-xs mb-1">{d.name}</p>
                                          <div className="flex justify-between gap-4 text-xs"><span className="text-green-400 font-mono">{d.y} €</span><span className="text-blue-400 font-mono">{d.x} Views</span></div>
                                          <div className="mt-1 pt-1 border-t border-slate-700 text-[10px] text-slate-400">Score: <span className="text-white font-bold">{d.z}</span></div>
                                        </div>
                                      );
                                    }
                                    return null;
                                }} />
                                <Scatter name="Items" data={marketStats.demandScatter}>
                                    {marketStats.demandScatter.map((entry: any, index: number) => (
                                        <Cell key={`cell-${index}`} fill={entry.z >= 7.5 ? '#4ade80' : entry.z <= 3 ? '#ef4444' : '#f59e0b'} />
                                    ))}
                                </Scatter>
                            </ScatterChart>
                        </ResponsiveContainer>
                    </div>
                 </div>

                 {/* 2. BOTTOM LEFT: PRICE BOX PLOT */}
                <div className="bg-slate-800 p-5 rounded-xl border border-slate-700 flex flex-col">
                    <h3 className="text-sm font-bold text-slate-300 mb-2">📦 Price Distribution (Box Plot)</h3>
                    <div className="flex-1 min-h-0 flex flex-col items-center justify-center p-4">
                        {(() => {
                            if (!marketStats || filteredItems.length === 0) {
                                return <div className="text-slate-500 text-sm">No data</div>;
                            }
                            
                            // Calculate box plot statistics
                            const prices = filteredItems
                                .map(i => parseFloat(i.price.replace(/[^0-9,.]/g, '').replace(',', '.') || '0'))
                                .filter(p => p > 0)
                                .sort((a, b) => a - b);
                            
                            if (prices.length === 0) return <div className="text-slate-500 text-sm">No valid prices</div>;
                            
                            const min = prices[0];
                            const max = prices[prices.length - 1];
                            const q1 = prices[Math.floor(prices.length * 0.25)];
                            const median = prices[Math.floor(prices.length * 0.5)];
                            const q3 = prices[Math.floor(prices.length * 0.75)];
                            const iqr = q3 - q1;
                            
                            // Outlier detection
                            const lowerFence = q1 - 1.5 * iqr;
                            const upperFence = q3 + 1.5 * iqr;
                            const outliers = prices.filter(p => p < lowerFence || p > upperFence);
                            
                            // For visual scaling (wider visualization area)
                            const range = max - min || 1;
                            const leftMargin = 60;
                            const plotWidth = 450;
                            const scale = plotWidth / range;
                            
                            const toX = (price: number) => ((price - min) * scale) + leftMargin;
                            
                            return (
                                <div className="w-full">
                                    <svg width="100%" height="220" viewBox="0 0 600 220" className="overflow-visible">
                                        {/* Min/Max labels at top */}
                                        <text x={toX(min)} y="15" fill="#94a3b8" fontSize="11" textAnchor="middle" fontWeight="500">
                                            Min: {min.toFixed(0)}€
                                        </text>
                                        <text x={toX(max)} y="15" fill="#94a3b8" fontSize="11" textAnchor="middle" fontWeight="500">
                                            Max: {max.toFixed(0)}€
                                        </text>
                                        
                                        {/* Left whisker */}
                                        <line 
                                            x1={toX(Math.max(min, lowerFence))} y1="100" 
                                            x2={toX(q1)} y2="100" 
                                            stroke="#475569" strokeWidth="2" strokeDasharray="4,4"
                                        />
                                        <line 
                                            x1={toX(Math.max(min, lowerFence))} y1="85" 
                                            x2={toX(Math.max(min, lowerFence))} y2="115" 
                                            stroke="#475569" strokeWidth="2"
                                        />
                                        
                                        {/* Right whisker */}
                                        <line 
                                            x1={toX(q3)} y1="100" 
                                            x2={toX(Math.min(max, upperFence))} y2="100" 
                                            stroke="#475569" strokeWidth="2" strokeDasharray="4,4"
                                        />
                                        <line 
                                            x1={toX(Math.min(max, upperFence))} y1="85" 
                                            x2={toX(Math.min(max, upperFence))} y2="115" 
                                            stroke="#475569" strokeWidth="2"
                                        />
                                        
                                        {/* Box (Q1 to Q3) - Gradient fill */}
                                        <defs>
                                            <linearGradient id="boxGradient" x1="0%" y1="0%" x2="100%" y2="0%">
                                                <stop offset="0%" stopColor="#3b82f6" stopOpacity="0.4"/>
                                                <stop offset="100%" stopColor="#8b5cf6" stopOpacity="0.4"/>
                                            </linearGradient>
                                        </defs>
                                        <rect 
                                            x={toX(q1)} y="60" 
                                            width={toX(q3) - toX(q1)} height="80"
                                            fill="url(#boxGradient)"
                                            stroke="#3b82f6" strokeWidth="2.5"
                                            rx="4"
                                        />
                                        
                                        {/* Median line - thicker and more prominent */}
                                        <line 
                                            x1={toX(median)} y1="60" 
                                            x2={toX(median)} y2="140" 
                                            stroke="#22c55e" strokeWidth="4" 
                                        />
                                        
                                        {/* Outliers - with glow effect */}
                                        {outliers.slice(0, 15).map((price, i) => {
                                            const yPos = 100 + (Math.sin(i * 2.3) * 25); // Spread vertically
                                            return (
                                                <g key={i}>
                                                    <circle 
                                                        cx={toX(price)} cy={yPos} 
                                                        r="5" 
                                                        fill="#ef4444" 
                                                        opacity="0.3"
                                                    />
                                                    <circle 
                                                        cx={toX(price)} cy={yPos} 
                                                        r="3" 
                                                        fill="#ef4444" 
                                                    />
                                                </g>
                                            );
                                        })}
                                        
                                        {/* Bottom labels - better spacing */}
                                        <text x={toX(q1)} y="165" fill="#64748b" fontSize="10" textAnchor="middle">Q1</text>
                                        <text x={toX(q1)} y="178" fill="#94a3b8" fontSize="12" fontWeight="600" textAnchor="middle">{q1.toFixed(0)}€</text>
                                        
                                        <text x={toX(median)} y="165" fill="#22c55e" fontSize="10" textAnchor="middle">MEDIAN</text>
                                        <text x={toX(median)} y="178" fill="#22c55e" fontSize="13" fontWeight="bold" textAnchor="middle">{median.toFixed(0)}€</text>
                                        
                                        <text x={toX(q3)} y="165" fill="#64748b" fontSize="10" textAnchor="middle">Q3</text>
                                        <text x={toX(q3)} y="178" fill="#94a3b8" fontSize="12" fontWeight="600" textAnchor="middle">{q3.toFixed(0)}€</text>
                                        
                                        {/* Outlier warning */}
                                        {outliers.length > 0 && (
                                            <g>
                                                <rect x="200" y="195" width="200" height="20" fill="#7f1d1d" fillOpacity="0.3" rx="10"/>
                                                <text x="300" y="209" fill="#fca5a5" fontSize="11" fontWeight="600" textAnchor="middle">
                                                    ⚠️ {outliers.length} outlier{outliers.length > 1 ? 's' : ''} (likely scams/errors)
                                                </text>
                                            </g>
                                        )}
                                    </svg>
                                    
                                    {/* Legend below */}
                                    <div className="flex justify-center gap-6 mt-2 text-xs">
                                        <div className="flex items-center gap-2">
                                            <div className="w-4 h-4 bg-blue-500/40 border-2 border-blue-500 rounded"></div>
                                            <span className="text-slate-400">IQR (50% of items)</span>
                                        </div>
                                        <div className="flex items-center gap-2">
                                            <div className="w-1 h-4 bg-green-500"></div>
                                            <span className="text-slate-400">Median Price</span>
                                        </div>
                                        <div className="flex items-center gap-2">
                                            <div className="w-3 h-3 bg-red-500 rounded-full"></div>
                                            <span className="text-slate-400">Outliers</span>
                                        </div>
                                    </div>
                                </div>
                            );
                        })()}
                    </div>
                </div>
                 
                 {/* 3. BOTTOM RIGHT: DROP ZONE */}
                 <div className="bg-slate-800 p-5 rounded-xl border border-slate-700 flex flex-col">
                    <h3 className="text-sm font-bold text-slate-300 mb-2">⏰ Drop Zone (Hourly Heatmap)</h3>
                    <div className="flex-1 min-h-0">
                        <ResponsiveContainer width="100%" height="100%">
                            <AreaChart data={marketStats.timeDistData}>
                                <defs><linearGradient id="colorCount" x1="0" y1="0" x2="0" y2="1"><stop offset="5%" stopColor="#f59e0b" stopOpacity={0.8}/><stop offset="95%" stopColor="#f59e0b" stopOpacity={0}/></linearGradient></defs>
                                <XAxis dataKey="name" stroke="#64748b" style={{fontSize:10}} />
                                <YAxis stroke="#64748b" style={{fontSize:10}} />
                                <Tooltip contentStyle={{backgroundColor: '#1e293b', border: 'none'}} />
                                <Area type="monotone" dataKey="count" stroke="#f59e0b" fillOpacity={1} fill="url(#colorCount)" />
                            </AreaChart>
                        </ResponsiveContainer>
                    </div>
                 </div>
             </div>
          )}
        </div>
          </>
        )}

          {/* === ⚙️ GLOBAL SETTINGS MODAL (FULL VERSION) === */}
          {/* Rendered outside the mobile/desktop branch so it's reachable from both */}
      {showSettings && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-10 animate-fade-in">
          <div className="bg-slate-900 w-full max-w-5xl h-full max-h-[90vh] rounded-2xl border border-slate-700 shadow-2xl overflow-hidden flex flex-col animate-pop-in">
            
            {/* --- MODAL HEADER --- */}
            <div className="bg-slate-800 p-6 border-b border-slate-700 flex justify-between items-center">
              <div>
                <h2 className="text-2xl font-bold text-white flex items-center gap-3">
                  <span className="text-3xl">⚙️</span> Engine Configuration
                </h2>
                <p className="text-slate-400 text-sm mt-1">Global rules for <strong>ALL</strong> active searches.</p>
              </div>
              <button 
                onClick={() => setShowSettings(false)}
                className="bg-slate-700 hover:bg-slate-600 text-white px-4 py-2 rounded-lg font-bold transition"
              >
                Close ✕
              </button>
            </div>

            {/* --- SCROLLABLE CONTENT AREA --- */}
            <div className="flex-1 overflow-y-auto p-8 space-y-8 scrollbar-thin scrollbar-thumb-slate-700">
                
                {/* 1. BRAIN SCAN - MASTER CONTROL */}
                <div className="bg-slate-800 p-8 rounded-xl border border-slate-700">
                  <h3 className="text-2xl font-bold mb-6 flex items-center gap-3 text-white">
                    <span>🧠</span>
                    <span>Brain Scan - Master Control</span>
                  </h3>
                  
                  <div className="space-y-6">
                    {/* Queue Behavior */}
                    <div>
                      <h4 className="text-sm font-bold text-slate-400 uppercase mb-4">⏱️ Queue Behavior</h4>
                      <div className="space-y-4">
                        <div>
                          <div className="flex justify-between text-sm mb-2 text-slate-300">
                            <span>Wait Between Scans</span>
                            <span className="font-mono text-blue-400">{Math.floor(scanSettings.waitBetweenScans / 60)}m {scanSettings.waitBetweenScans % 60}s</span>
                          </div>
                          <input
                            type="range" min="30" max="600" step="30"
                            value={scanSettings.waitBetweenScans}
                            onChange={(e) => setScanSettings({...scanSettings, waitBetweenScans: parseInt(e.target.value)})}
                            className="w-full h-2 bg-slate-700 rounded-lg accent-blue-500"
                          />
                          <div className="text-xs text-slate-500 mt-1">Minimum time between any two scans (prevents blocking)</div>
                        </div>
                        
                        <div>
                          <div className="flex justify-between text-sm mb-2 text-slate-300">
                            <span>Re-Queue Interval (Auto-Monitor)</span>
                            <span className="font-mono text-green-400">{Math.floor(scanSettings.reQueueInterval / 60)}m</span>
                          </div>
                          <input 
                            type="range" min="120" max="1800" step="60"
                            value={scanSettings.reQueueInterval} 
                            onChange={(e) => setScanSettings({...scanSettings, reQueueInterval: parseInt(e.target.value)})}
                            className="w-full h-2 bg-slate-700 rounded-lg accent-green-500" 
                          />
                          <div className="text-xs text-slate-500 mt-1">How often monitored tabs re-scan automatically</div>
                        </div>
                        
                        <div>
                          <div className="flex justify-between text-sm mb-2 text-slate-300">
                            <span>Max Queue Size</span>
                            <span className="font-mono text-purple-400">{scanSettings.maxQueueSize} tabs</span>
                          </div>
                          <input 
                            type="range" min="5" max="50" step="5"
                            value={scanSettings.maxQueueSize} 
                            onChange={(e) => setScanSettings({...scanSettings, maxQueueSize: parseInt(e.target.value)})}
                            className="w-full h-2 bg-slate-700 rounded-lg accent-purple-500" 
                          />
                        </div>
                      </div>
                    </div>

                    {/* Deep Scan Settings */}
                    <div className="pt-6 border-t border-slate-700">
                      <h4 className="text-sm font-bold text-slate-400 uppercase mb-4">📦 Deep Scan Settings</h4>
                      <div className="grid grid-cols-2 gap-4">
                        <div>
                          <label className="text-sm mb-2 block text-slate-300">Batch Size</label>
                          <input 
                            type="number" min="5" max="30"
                            value={scanSettings.batchSize}
                            onChange={(e) => setScanSettings({...scanSettings, batchSize: parseInt(e.target.value)})}
                            className="w-full bg-slate-700 p-2 rounded border border-slate-600 text-sm text-white"
                          />
                          <div className="text-xs text-slate-500 mt-1">Items per batch</div>
                        </div>
                        
                        <div>
                          <label className="text-sm mb-2 block text-slate-300">Batch Delay (seconds)</label>
                          <input 
                            type="number" min="1" max="10"
                            value={scanSettings.batchDelay}
                            onChange={(e) => setScanSettings({...scanSettings, batchDelay: parseInt(e.target.value)})}
                            className="w-full bg-slate-700 p-2 rounded border border-slate-600 text-sm text-white"
                          />
                        </div>
                      </div>
                    </div>

                    {/* Safety Toggles */}
                    <div className="pt-6 border-t border-slate-700">
                      <h4 className="text-sm font-bold text-slate-400 uppercase mb-4">🛡️ Safety & Notifications</h4>
                      <div className="grid grid-cols-2 gap-4">
                        <label className="flex items-center space-x-3 p-3 bg-slate-700/30 rounded cursor-pointer hover:bg-slate-700/50 transition">
                          <input 
                            type="checkbox" checked={scanSettings.antiBanMode}
                            onChange={(e) => setScanSettings({...scanSettings, antiBanMode: e.target.checked})}
                            className="w-5 h-5 accent-blue-500"
                          />
                          <span className="text-sm text-slate-200">Anti-Ban Mode</span>
                        </label>
                        
                        <label className="flex items-center space-x-3 p-3 bg-slate-700/30 rounded cursor-pointer hover:bg-slate-700/50 transition">
                          <input 
                            type="checkbox" checked={scanSettings.notifyOnCompletion}
                            onChange={(e) => setScanSettings({...scanSettings, notifyOnCompletion: e.target.checked})}
                            className="w-5 h-5 accent-green-500"
                          />
                          <span className="text-sm text-slate-200">Notify on Completion</span>
                        </label>
                        
                        <label className="flex items-center space-x-3 p-3 bg-slate-700/30 rounded cursor-pointer hover:bg-slate-700/50 transition">
                          <input 
                            type="checkbox" checked={scanSettings.notifyOnErrors}
                            onChange={(e) => setScanSettings({...scanSettings, notifyOnErrors: e.target.checked})}
                            className="w-5 h-5 accent-red-500"
                          />
                          <span className="text-sm text-slate-200">Notify on Errors</span>
                        </label>
                        
                        <label className="flex items-center space-x-3 p-3 bg-slate-700/30 rounded cursor-pointer hover:bg-slate-700/50 transition">
                          <input 
                            type="checkbox" checked={scanSettings.notifyOnNewItems}
                            onChange={(e) => setScanSettings({...scanSettings, notifyOnNewItems: e.target.checked})}
                            className="w-5 h-5 accent-yellow-500"
                          />
                          <span className="text-sm text-slate-200">Notify on New Items</span>
                        </label>
                      </div>
                    </div>

                    {/* Reset Button */}
                    <div className="pt-6 border-t border-slate-700 flex justify-end">
                      <button 
                        onClick={() => setScanSettings({
                          waitBetweenScans: 30, reQueueInterval: 300, maxQueueSize: 10, batchSize: 15,
                          batchDelay: 2, itemTimeout: 30, antiBanMode: true, notifyOnCompletion: true,
                          notifyOnErrors: true, notifyOnNewItems: true, maxScansPerHour: 20
                        })}
                        className="bg-slate-700 hover:bg-slate-600 text-white px-6 py-2 rounded-lg font-bold transition text-sm"
                      >
                        🔄 Reset to Defaults
                      </button>
                    </div>
                  </div>
                </div>

                {/* 2. GENERAL CONFIGURATION (Weights & Badges) */}
                <div className="bg-slate-800 p-8 rounded-xl border border-slate-700">
                    <h3 className="text-xl font-bold mb-6 flex items-center text-white">⚙️ General Configuration</h3>
                    
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
                        {/* Left Column: Weights */}
                        <div>
                            <h4 className="text-sm font-bold text-slate-400 uppercase mb-4">Algorithm Weights</h4>
                            <div className="space-y-4">
                                <div>
                                    <div className="flex justify-between text-sm mb-1 text-slate-300"><span>Price Importance</span><span className="font-mono text-blue-400">{weightPrice}%</span></div>
                                    <input type="range" className="w-full h-2 bg-slate-700 rounded-lg accent-blue-500" value={weightPrice} onChange={(e) => setWeightPrice(parseInt(e.target.value))} />
                                </div>
                                <div>
                                    <div className="flex justify-between text-sm mb-1 text-slate-300"><span>Freshness Importance</span><span className="font-mono text-green-400">{weightFreshness}%</span></div>
                                    <input type="range" className="w-full h-2 bg-slate-700 rounded-lg accent-green-500" value={weightFreshness} onChange={(e) => setWeightFreshness(parseInt(e.target.value))} />
                                </div>
                                <div>
                                    <div className="flex justify-between text-sm mb-1 text-slate-300"><span>Demand Importance</span><span className="font-mono text-red-400">{weightDemand}%</span></div>
                                    <input type="range" className="w-full h-2 bg-slate-700 rounded-lg accent-red-500" value={weightDemand} onChange={(e) => setWeightDemand(parseInt(e.target.value))} />
                                </div>
                            </div>
                        </div>
                        
                        {/* Right Column: Badges */}
                        <div>
                            <h4 className="text-sm font-bold text-slate-400 uppercase mb-4">Badges & Safety</h4>
                            <div className="space-y-4">
                                <div className="flex items-start space-x-3 p-3 bg-red-900/20 rounded-lg border border-red-900/50">
                                    <div className="text-2xl">⚠️</div>
                                    <div>
                                        <div className="font-bold text-red-400 text-sm">Risky Badge</div>
                                        <div className="text-xs text-slate-400 mt-1">Applied when Seller Trust Score is &lt; 40. Algorithm penalizes score by 50%.</div>
                                    </div>
                                </div>
                                <div className="flex items-start space-x-3 p-3 bg-blue-900/20 rounded-lg border border-blue-900/50">
                                    <div className="text-2xl">💎</div>
                                    <div>
                                        <div className="font-bold text-blue-400 text-sm">PRO Badge</div>
                                        <div className="text-xs text-slate-400 mt-1">Applied when Rating &gt; 4.5 and Reviews &gt; 10. Indicates a highly reliable veteran seller.</div>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>

                {/* 3. SYSTEM ACTIONS FOOTER */}
                <div className="pt-6 border-t border-slate-700 flex justify-between items-center">
                   <div>
                       <h4 className="text-sm font-bold text-slate-400 uppercase mb-2">System Actions</h4>
                       <div className="flex gap-4">
                           <button onClick={() => typeof Notification !== 'undefined' && new Notification("Test", {body: "Notifications are working!"})} className="bg-slate-700 hover:bg-slate-600 text-white px-4 py-2 rounded-lg text-sm font-bold transition">🔔 Test Notification</button>
                           <button onClick={() => { localStorage.clear(); window.location.reload(); }} className="bg-red-900/30 hover:bg-red-900/50 text-red-400 border border-red-900/50 px-4 py-2 rounded-lg text-sm font-bold transition">⚠ Factory Reset</button>
                       </div>
                   </div>
                   
                   <button 
                     onClick={() => setShowSettings(false)}
                     className="px-8 py-3 rounded-lg bg-blue-600 hover:bg-blue-500 text-white shadow-lg font-bold text-sm transition"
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