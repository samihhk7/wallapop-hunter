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
          const detail = await fetchWallapopItemDetail(item.id);
          if (detail) {
            item.views = detail.counters?.views || 0;
            item.likes = detail.counters?.favorites || 0;
            if (detail.description?.original) item.description = detail.description.original;
            if (detail.user?.id) {
              const seller = await fetchWallapopSeller(detail.user.id);
              if (seller) {
                item.sellerName = seller.name || 'Unknown';
                item.sellerRating = seller.rating || 0;
                item.sellerReviews = seller.reviews || 0;
              }
            }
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

// Item detail carries live view/favorite counters that the search results don't.
async function fetchWallapopItemDetail(itemId) {
  const resp = await fetch(`https://api.wallapop.com/api/v3/items/${itemId}`, { headers: WALLAPOP_HEADERS });
  if (!resp.ok) return null;
  return resp.json();
}

// Seller name/rating live on two separate endpoints keyed by the seller's user id.
async function fetchWallapopSeller(userId) {
  const [profileResp, statsResp] = await Promise.all([
    fetch(`https://api.wallapop.com/api/v3/users/${userId}`, { headers: WALLAPOP_HEADERS }),
    fetch(`https://api.wallapop.com/api/v3/users/${userId}/stats`, { headers: WALLAPOP_HEADERS }),
  ]);

  const profile = profileResp.ok ? await profileResp.json() : null;
  const stats = statsResp.ok ? await statsResp.json() : null;
  const reviews = stats?.counters?.find(c => c.type === 'reviews')?.value || 0;

  return {
    name: profile?.micro_name || 'Unknown',
    rating: stats?.rating_average || 0,
    reviews,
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

  return rawResults;
}
