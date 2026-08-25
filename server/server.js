import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import pLimit from 'p-limit';
import { createClient } from '@supabase/supabase-js';

const app = express();
const PORT = process.env.PORT || 3001;

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

// Per-user cancellation flags for in-progress deep scans
const activeScans = new Map();

app.use(cors({
  origin: process.env.FRONTEND_URL || 'http://localhost:5173',
  credentials: true,
}));
app.use(express.json());

// Verify Supabase JWT and attach user to request
const auth = async (req, res, next) => {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Unauthorized' });

  const { data: { user }, error } = await supabase.auth.getUser(token);
  if (error || !user) return res.status(401).json({ error: 'Invalid token' });

  req.userId = user.id;
  next();
};

// -------------------------------------------------------
// SCRAPE  (SSE endpoint)
// -------------------------------------------------------
app.get('/api/scrape', auth, async (req, res) => {
  const { keyword, minPrice, maxPrice, depth, mustInclude, deepScan, sortBy } = req.query;
  const maxPages = Math.min(parseInt(depth) || 3, 5);
  const userId = req.userId;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const send = (payload) => {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  const progress = (message, percent) => send({ type: 'progress', message, percent });
  const done = (results) => { send({ type: 'results', data: results }); res.end(); };
  const fail = (error) => { send({ type: 'error', error }); res.end(); };

  // Clean up if client disconnects early
  req.on('close', () => {
    activeScans.delete(userId);
  });

  progress('Searching API...', 10);

  try {
    const rawResults = await scrapeWallapop({
      keyword, minPrice, maxPrice, sortBy, maxPages,
      onProgress: (page) => progress(`Fetched page ${page + 1}/${maxPages}...`, 10 + (page / maxPages) * 20),
    });

    let finalResults = rawResults;
    if (mustInclude && mustInclude.trim()) {
      finalResults = rawResults.filter(i => i.title.toLowerCase().includes(mustInclude.toLowerCase()));
    }

    progress(`Found ${finalResults.length} items. Deep scanning...`, 35);

    if (deepScan === 'true' && finalResults.length > 0) {
      const scanState = { cancelled: false };
      activeScans.set(userId, scanState);

      const limit = pLimit(8);
      let completed = 0;

      await Promise.all(finalResults.map(item => limit(async () => {
        if (scanState.cancelled) return;
        try {
          const detail = await fetchWallapopItemPage(item.url);
          if (detail && !detail.notFound) {
            item.views = detail.views;
            item.likes = detail.likes;
            item.is_reserved = detail.isReserved;
            item.sellerName = detail.sellerName;
            item.sellerRating = detail.sellerRating;
            item.sellerReviews = detail.sellerReviews;
            if (item.views > 50 || item.likes > 3 || item.is_reserved) item.is_hot = true;
          }
        } catch (e) {
          console.error(`Deep scan failed for ${item.url}:`, e.message);
        }

        completed++;
        progress(`Deep scanning... ${completed}/${finalResults.length}`, 35 + (completed / finalResults.length) * 60);
      })));

      activeScans.delete(userId);
    }

    progress('Done.', 100);
    done(finalResults);

  } catch (error) {
    console.error('Fatal scrape error:', error);
    activeScans.delete(userId);
    fail(error.message || 'Scrape failed');
  }
});

// -------------------------------------------------------
// SCRAPE SIMPLE (JSON response for Investment Tracker)
// -------------------------------------------------------
app.get('/api/scrape-simple', auth, async (req, res) => {
  const { keyword, minPrice, maxPrice, depth } = req.query;
  const maxPages = Math.min(parseInt(depth) || 2, 3);

  try {
    const rawResults = await scrapeWallapop({ keyword, minPrice, maxPrice, sortBy: 'newest', maxPages });
    const results = rawResults.map(item => ({
      title: item.title,
      price: item.price,
      image: item.image,
      url: item.url,
      marketplace: 'wallapop',
    }));
    res.json({ count: results.length, results });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// -------------------------------------------------------
// VERIFY ITEMS  (real status check for items missing from a fresh scan)
// -------------------------------------------------------
// A keyword search never returns reserved items (Wallapop excludes them from search
// results entirely), so an item that "disappeared" from a re-scan could be reserved,
// sold, deleted, or just outside this scan's page range — not necessarily gone. This
// checks each item's real current status directly instead of guessing from absence.
app.post('/api/verify-items', auth, async (req, res) => {
  const { urls } = req.body;
  if (!Array.isArray(urls) || urls.length === 0) return res.json({ results: [] });

  const limit = pLimit(8);
  const results = await Promise.all(urls.slice(0, 200).map(url => limit(async () => {
    try {
      const detail = await fetchWallapopItemPage(url);
      if (!detail) return { url, status: 'unknown' };
      if (detail.notFound) return { url, status: 'removed' };
      if (detail.isReserved) return { url, status: 'reserved' };
      if (detail.isSold) return { url, status: 'sold' };
      return { url, status: 'active' };
    } catch {
      return { url, status: 'unknown' };
    }
  })));

  res.json({ results });
});

// -------------------------------------------------------
// CANCEL SCAN
// -------------------------------------------------------
app.post('/api/scan/cancel', auth, async (req, res) => {
  const scanState = activeScans.get(req.userId);
  if (scanState) {
    scanState.cancelled = true;
    activeScans.delete(req.userId);
    return res.json({ success: true });
  }
  res.json({ success: false, message: 'No active scan' });
});

// -------------------------------------------------------
// HEALTH CHECK
// -------------------------------------------------------
app.get('/health', (_, res) => res.json({ ok: true }));

app.listen(PORT, () => console.log(`Wallapop Hunter API running on port ${PORT}`));

// -------------------------------------------------------
// WALLAPOP SEARCH API
// -------------------------------------------------------
const WALLAPOP_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1';
const WALLAPOP_HEADERS = { 'User-Agent': WALLAPOP_UA, 'X-DeviceOS': '0' };

function mapWallapopItem(obj) {
  const priceVal = obj.price?.amount || 0;
  const image = obj.images?.[0]?.urls?.big || obj.images?.[0]?.urls?.medium || obj.images?.[0]?.urls?.small || '';
  const minutesAgo = obj.created_at ? Math.max(0, Math.round((Date.now() - obj.created_at) / 60000)) : 999999;
  return {
    id: obj.id,
    title: obj.title || 'No Title',
    price: priceVal ? `${priceVal} €` : 'No price',
    image,
    url: `https://es.wallapop.com/item/${obj.web_slug || obj.id}`,
    views: 0,
    likes: 0,
    is_hot: false,
    is_reserved: obj.reserved?.flag || false,
    time_ago: '',
    minutes_ago: minutesAgo,
    description: obj.description || '',
    sellerName: 'Unknown',
    sellerRating: 0,
    sellerReviews: 0,
  };
}

// The JSON REST API (api.wallapop.com/api/v3/items/{id}) doesn't expose reservation
// status at all. The actual item page does, embedded in its Next.js __NEXT_DATA__ blob —
// and unlike Puppeteer navigation, a plain HTML GET here isn't CDN-blocked. This one
// fetch replaces what used to be three separate REST calls (item + seller + seller stats).
const NEXT_DATA_RE = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/;

async function fetchWallapopItemPage(url) {
  const resp = await fetch(url, { headers: WALLAPOP_HEADERS });
  if (resp.status === 404) return { notFound: true };
  if (!resp.ok) return null;
  const html = await resp.text();
  const match = html.match(NEXT_DATA_RE);
  if (!match) return null;

  let data;
  try {
    data = JSON.parse(match[1]);
  } catch {
    return null;
  }

  const item = data?.props?.pageProps?.item;
  const seller = data?.props?.pageProps?.itemSeller;
  if (!item) return null;

  return {
    views: item.views || 0,
    likes: item.favorites || 0,
    isReserved: !!item.flags?.reserved,
    isSold: !!item.flags?.sold,
    sellerName: seller?.microName || 'Unknown',
    sellerRating: seller?.stats?.ratingAverage || 0,
    sellerReviews: seller?.stats?.counters?.reviews || 0,
  };
}

// Wallapop's search API is cursor-paginated: the first request needs the
// search params, every following page just replays the signed `next_page`
// token from the previous response's `meta.next_page`.
async function fetchWallapopPage({ keyword, minPrice, maxPrice, sortBy, nextPageToken }) {
  const params = new URLSearchParams({
    source: 'side_bar_filters',
    latitude: '40.4168',
    longitude: '-3.7038',
  });
  if (nextPageToken) {
    params.set('next_page', nextPageToken);
  } else {
    params.set('keywords', keyword);
    if (sortBy === 'newest') params.set('order_by', 'newest');
    if (minPrice) params.set('min_sale_price', minPrice);
    if (maxPrice) params.set('max_sale_price', maxPrice);
  }

  const resp = await fetch(`https://api.wallapop.com/api/v3/search?${params}`, {
    headers: WALLAPOP_HEADERS,
  });
  if (!resp.ok) return null;
  const json = await resp.json();
  return {
    items: json?.data?.section?.payload?.items || [],
    nextPage: json?.meta?.next_page || null,
  };
}

async function scrapeWallapop({ keyword, minPrice, maxPrice, sortBy, maxPages, onProgress }) {
  const rawResults = [];
  let nextPageToken = null;

  for (let page = 0; page < maxPages; page++) {
    let result;
    try {
      result = await fetchWallapopPage({ keyword, minPrice, maxPrice, sortBy, nextPageToken });
    } catch (e) {
      console.error(`Wallapop API page ${page} failed:`, e.message);
      break;
    }
    if (!result) break;

    const items = result.items.map(mapWallapopItem);
    rawResults.push(...items);
    onProgress?.(page, items.length);

    if (!result.nextPage || items.length === 0) break;
    nextPageToken = result.nextPage;
  }

  // Accessories/parts (cases, chargers, screen protectors, spare parts...) skew price
  // stats badly when someone's searching for the device itself. Skip the filter if the
  // search is clearly FOR an accessory in the first place (e.g. "funda iphone 13").
  if (!isAccessorySearch(keyword)) {
    return rawResults.filter(item => !isAccessoryListing(item.title));
  }
  return rawResults;
}

// -------------------------------------------------------
// ACCESSORY / SPARE-PART FILTER
// -------------------------------------------------------
// Spanish (and a few English) marketplace terms that reliably mean "this listing is an
// accessory or spare part", not the device itself. Kept to unambiguous terms — things
// like a bare "pantalla" (screen) are deliberately excluded since a phone listed with a
// cracked screen legitimately has that word in its title too.
//
// Split in two tiers:
// - ANYWHERE: phrases that only ever describe an accessory/part, safe to match anywhere
//   in the title (e.g. "tarjeta sim", "compatible con").
// - LEADING: generic nouns (funda, cargador, cable...) that genuine device listings also
//   use in passing ("...incluye cargador original"). Only counted as an accessory signal
//   when they appear near the START of the title, since accessory listings are titled
//   "Cargador MacBook Pro..." while devices lead with the device name.
//
// Deliberately NOT excluded: "para piezas" / "de piezas" / bare "repuesto" — these mean
// the DEVICE ITSELF is being sold broken, for parts/repair, which is still the device
// (and something people specifically shop for), not an accessory. Only compound phrases
// naming a specific replacement component ("pantalla de repuesto", "pieza de repuesto")
// are treated as accessories.
const ACCESSORY_KEYWORDS_ANYWHERE = [
  'cristal templado', 'vidrio templado', 'mica',
  'bateria externa', 'batería externa', 'power bank', 'powerbank',
  'funda de transporte', 'raton inalambrico', 'ratón inalámbrico',
  'teclado inalambrico', 'teclado inalámbrico', 'teclado bluetooth', 'funda teclado',
  'alfombrilla', 'mousepad',
  'tarjeta sim', 'tarjeta micro sd', 'microsd', 'memoria sd', 'lector de tarjetas',
  'pieza de repuesto', 'piezas de repuesto',
  'flex de carga', 'conector de carga', 'trackpad de repuesto', 'bisagra', 'bisagras',
  'pantalla de repuesto', 'pantalla para', 'display para', 'bateria para', 'batería para',
  'para iphone', 'para macbook', 'para móvil', 'para movil', 'para telefono', 'para teléfono',
  'para portatil', 'para portátil', 'para ipad', 'para samsung', 'para tablet',
  'compatible con', 'compatible iphone', 'compatible macbook',
];
const ACCESSORY_KEYWORDS_LEADING = [
  'funda', 'fundas', 'carcasa', 'carcasas', 'protector', 'protectores', 'templado',
  'cargador', 'cargadores', 'cable', 'cables', 'adaptador', 'adaptadores',
  'auriculares', 'audifonos', 'audífonos', 'cascos',
  'soporte', 'soportes', 'correa', 'correas', 'mochila', 'maletin', 'maletín',
];
// How far into the title a "leading" keyword may start and still count.
const LEADING_WINDOW = 20;

const WORD_CHARS = 'a-z0-9áéíóúüñ';
function buildPattern(kw) {
  const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
  return new RegExp(`(?:^|[^${WORD_CHARS}])(${escaped})(?:$|[^${WORD_CHARS}])`, 'i');
}
// Word-boundary matchers, not plain .includes() — a naive substring check flags
// "impeCABLE" as containing "cable". Treats letters/digits/Spanish accents as word chars.
const ANYWHERE_PATTERNS = ACCESSORY_KEYWORDS_ANYWHERE.map(buildPattern);
const LEADING_PATTERNS = ACCESSORY_KEYWORDS_LEADING.map(buildPattern);

function isAccessoryListing(title) {
  const t = (title || '').toLowerCase();
  if (ANYWHERE_PATTERNS.some(re => re.test(t))) return true;
  return LEADING_PATTERNS.some(re => {
    const m = re.exec(t);
    return m && m.index < LEADING_WINDOW;
  });
}

function isAccessorySearch(keyword) {
  const kw = (keyword || '').toLowerCase();
  return ANYWHERE_PATTERNS.some(re => re.test(kw)) || LEADING_PATTERNS.some(re => re.test(kw));
}
