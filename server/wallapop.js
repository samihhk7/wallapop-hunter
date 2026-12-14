// Everything that talks to Wallapop: search, item pages, the accessory filter, and
// the guard rails that let it run all day (timeouts, retries, a global request cap).
// Kept separate from server.js so it can be tested without starting the API.
import pLimit from 'p-limit';

// Tunables, exported so tests can shrink the waits.
export const config = {
  timeoutMs: 15_000,        // one Wallapop request may take at most this long
  retries: 2,               // extra attempts after a timeout, network error, 429 or 5xx
  backoffMs: 800,           // first retry waits ~this, then doubles (plus jitter)
  maxConcurrent: 6,         // Wallapop requests in flight at once, across ALL users and scans
  rateLimitPauseMs: 30_000, // after a 429, every request waits this long before going out
};

const WALLAPOP_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1';
const WALLAPOP_HEADERS = { 'User-Agent': WALLAPOP_UA, 'X-DeviceOS': '0' };

// ─── POLITE FETCH ──────────────────────────────────────────
// One shared limiter for every request to Wallapop: a deep scan of 200 items, a
// watchlist re-check and another user's search all queue behind the same cap, so the
// server never fires dozens of requests at once from Railway's IP.
let limiter = pLimit(config.maxConcurrent);
let pausedUntil = 0;

export function _resetForTests() {
  limiter = pLimit(config.maxConcurrent);
  pausedUntil = 0;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isRetryableStatus = (s) => s === 429 || s >= 500;

function retryDelay(attempt, resp) {
  const retryAfter = Number(resp?.headers?.get?.('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(retryAfter * 1000, 60_000);
  return config.backoffMs * 2 ** attempt + Math.random() * config.backoffMs;
}

// fetch() with a timeout, retries with back-off on timeouts / network errors / 429 /
// 5xx, and a global pause after Wallapop says "too many requests". Resolves with the
// last Response (which may be a 4xx — the caller decides what that means), or throws
// if every attempt failed at the network level.
export function wallapopFetch(url, init = {}) {
  return limiter(async () => {
    let lastError;
    for (let attempt = 0; attempt <= config.retries; attempt++) {
      const wait = pausedUntil - Date.now();
      if (wait > 0) await sleep(wait);
      try {
        const resp = await fetch(url, {
          ...init,
          headers: { ...WALLAPOP_HEADERS, ...(init.headers || {}) },
          signal: AbortSignal.timeout(config.timeoutMs),
        });
        if (resp.status === 429) pausedUntil = Date.now() + config.rateLimitPauseMs;
        if (!isRetryableStatus(resp.status) || attempt === config.retries) return resp;
        await resp.body?.cancel().catch(() => {}); // free the connection before retrying
        await sleep(retryDelay(attempt, resp));
      } catch (e) {
        lastError = e;
        if (attempt === config.retries) break;
        await sleep(retryDelay(attempt));
      }
    }
    throw lastError || new Error(`Wallapop request failed: ${url}`);
  });
}

// ─── URL GUARD ─────────────────────────────────────────────
// /api/verify-items takes urls from the client. Without this check the server would
// fetch ANY url it was handed (internal addresses included) — only real Wallapop
// item pages are allowed through.
export function isWallapopItemUrl(value) {
  if (typeof value !== 'string' || value.length > 500) return false;
  let u;
  try { u = new URL(value); } catch { return false; }
  return u.protocol === 'https:'
    && (u.hostname === 'es.wallapop.com' || u.hostname === 'wallapop.com' || u.hostname === 'www.wallapop.com')
    && u.port === ''
    && u.username === '' && u.password === ''
    && /^\/item\/[A-Za-z0-9-]+\/?$/.test(u.pathname);
}

// ─── ITEMS ─────────────────────────────────────────────────
export function mapWallapopItem(obj) {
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
    // When the listing went up (ms). Lets the app compute a listing's real age at any
    // moment instead of trusting minutes_ago, which is frozen at scan time.
    created_at: obj.created_at || null,
    // Where it is and whether it can be shipped — Dispatch plans pickups from this
    location: obj.location ? {
      lat: obj.location.latitude ?? null,
      lng: obj.location.longitude ?? null,
      city: obj.location.city || '',
      postalCode: obj.location.postal_code || '',
      region: obj.location.region || '',
      countryCode: obj.location.country_code || '',
    } : null,
    shippable: obj.shipping ? !!obj.shipping.item_is_shippable : null,
    allowsShipping: obj.shipping ? !!obj.shipping.user_allows_shipping : null,
    sellerId: obj.user_id || null,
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

export async function fetchWallapopItemPage(url) {
  const resp = await wallapopFetch(url);
  // Deleted or sold-and-removed listings answer 404 (sometimes 410)
  if (resp.status === 404 || resp.status === 410) return { notFound: true };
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

  const characteristics = typeof item.characteristics === 'string' ? item.characteristics : '';
  const storage = characteristics.match(/(\d{2,4})\s*GB|([12])\s*TB/i);
  return {
    views: item.views || 0,
    likes: item.favorites || 0,
    isReserved: !!item.flags?.reserved,
    isSold: !!item.flags?.sold,
    isExpired: !!item.flags?.expired,
    sellerName: seller?.microName || 'Unknown',
    sellerRating: seller?.stats?.ratingAverage || 0,
    sellerReviews: seller?.stats?.counters?.reviews || 0,
    // Wallapop's own condition rating: new | as_good_as_new | good | fair | has_given_it_all
    condition: item.condition?.value || null,
    conditionText: item.condition?.text || null,
    // e.g. "En condiciones aceptables · Apple · iPhone 15 Pro · 256 GB · Blanco"
    characteristics,
    storage: storage ? (storage[1] ? `${storage[1]}GB` : `${storage[2]}TB`) : null,
    description: typeof item.description === 'object' ? (item.description?.original || '') : (item.description || ''),
  };
}

// Wallapop's search API is cursor-paginated: the first request needs the
// search params, every following page just replays the signed `next_page`
// token from the previous response's `meta.next_page`.
export async function fetchWallapopPage({ keyword, minPrice, maxPrice, sortBy, nextPageToken }) {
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

  const resp = await wallapopFetch(`https://api.wallapop.com/api/v3/search?${params}`);
  if (!resp.ok) return null;
  const json = await resp.json();
  return {
    items: json?.data?.section?.payload?.items || [],
    nextPage: json?.meta?.next_page || null,
  };
}

// shouldStop: checked before every page, so a cancelled or abandoned scan stops
// asking Wallapop for more pages.
export async function scrapeWallapop({ keyword, minPrice, maxPrice, sortBy, maxPages, onProgress, shouldStop }) {
  const rawResults = [];
  let nextPageToken = null;

  for (let page = 0; page < maxPages; page++) {
    if (shouldStop?.()) break;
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

// ─── ACCESSORY / SPARE-PART FILTER ─────────────────────────
// Spanish (and a few English) marketplace terms that reliably mean "this listing is an
// accessory or spare part", not the device itself. Kept to unambiguous terms — things
// like a bare "pantalla" (screen) are deliberately excluded since a phone listed with a
// cracked screen legitimately has that word in its title too.
//
// Split in two tiers:
//  - ANYWHERE: phrases that only ever describe an accessory/part, safe to match anywhere
//    in the title (e.g. "tarjeta sim", "compatible con").
//  - LEADING: generic nouns (funda, cargador, cable...) that genuine device listings also
//    use in passing ("...incluye cargador original"). Only counted as an accessory signal
//    when they appear near the START of the title, since accessory listings are titled
//    "Cargador MacBook Pro..." while devices lead with the device name.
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
  'compatible ps5', 'compatible ps4', 'compatible playstation', 'compatible switch', 'compatible nintendo',
  'para ps5', 'para ps4', 'para playstation', 'para switch', 'para nintendo', 'para steam deck',
  // AirPods parts sold separately
  'auricular derecho', 'auricular izquierdo', 'auricular suelto', 'solo estuche', 'estuche de carga', 'caja de carga',
  'solo el estuche', 'solo la caja', 'solo un auricular', 'un solo auricular',
];
// Console/gaming add-ons. Only counted when the title STARTS with them ("Mando PS5"),
// because console listings mention them in passing ("PS5 con 2 mandos y juegos").
const ACCESSORY_KEYWORDS_START = [
  'mando', 'mandos', 'volante', 'juego', 'juegos', 'tarjeta', 'ssd', 'disco', 'memoria',
  'camara', 'cámara', 'dock', 'base', 'estuche', 'cartucho', 'cartuchos', 'amiibo',
  'skin', 'vinilo', 'pegatina', 'pegatinas', 'raton', 'ratón', 'teclado', 'joycon', 'joy-con', 'gafas',
  'auricular', 'estuche', 'caja',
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
const START_PATTERNS = ACCESSORY_KEYWORDS_START.map(kw => new RegExp(`^(?:[^${WORD_CHARS}]*)${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^${WORD_CHARS}])`, 'i'));

export function isAccessoryListing(title) {
  const t = (title || '').toLowerCase();
  if (ANYWHERE_PATTERNS.some(re => re.test(t))) return true;
  if (START_PATTERNS.some(re => re.test(t))) return true;
  return LEADING_PATTERNS.some(re => {
    const m = re.exec(t);
    return m && m.index < LEADING_WINDOW;
  });
}

export function isAccessorySearch(keyword) {
  const kw = (keyword || '').toLowerCase();
  return ANYWHERE_PATTERNS.some(re => re.test(kw)) || LEADING_PATTERNS.some(re => re.test(kw));
}
