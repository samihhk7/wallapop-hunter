import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import puppeteer from 'puppeteer';
import pLimit from 'p-limit';
import { createClient } from '@supabase/supabase-js';

const app = express();
const PORT = process.env.PORT || 3001;

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

// Per-user active browsers for cancellation
const activeBrowsers = new Map();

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
  const scrolls = parseInt(depth) || 3;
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
    const b = activeBrowsers.get(userId);
    if (b) { b.close().catch(() => {}); activeBrowsers.delete(userId); }
  });

  progress('Searching API...', 10);

  let browser;
  try {
    const rawResults = [];
    for (let page = 0; page < maxPages; page++) {
      const params = new URLSearchParams({
        keywords: keyword,
        page: page.toString(),
        page_size: pageSize,
      });
      if (minPrice) params.append('min_sale_price', minPrice);
      if (maxPrice) params.append('max_sale_price', maxPrice);
      if (sortBy === 'newest') params.append('order_by', 'newest');

      const apiUrl = `https://es.wallapop.com/api/v3/search?${params}`;
      try {
        const apiResp = await fetch(apiUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1',
          },
        });
        if (!apiResp.ok) break;
        const data = await apiResp.json();
        const items = (data.search_objects || []).map(obj => {
          let priceVal = obj.price || obj.sales_price || obj.sale_price || 0;
          if (typeof priceVal === 'number' && priceVal > 100) priceVal = Math.round(priceVal / 100);
          return {
            title: obj.title || 'No Title',
            price: priceVal ? `${priceVal} €` : 'No price',
            image: obj.image?.original_url || obj.image?.resized_urls?.url_500 || '',
            url: `https://es.wallapop.com/item/${obj.id}`,
            views: obj.stats?.views || 0,
            likes: obj.stats?.favorites || 0,
            is_hot: false,
            is_reserved: obj.flags?.is_reserved || false,
            time_ago: obj.published_date || '',
            minutes_ago: 999999,
            description: obj.description || '',
            sellerName: obj.user?.name || 'Unknown',
            sellerRating: obj.user?.stats?.avg_rating || 0,
            sellerReviews: obj.user?.stats?.reviews || 0,
          };
        });
        rawResults.push(...items);
        progress(`Fetched page ${page + 1}/${maxPages}...`, 10 + (page / maxPages) * 20);
        if (items.length < pageSize) break;
      } catch (e) {
        console.error(`API page ${page} failed:`, e.message);
        break;
      }
    }

    let finalResults = rawResults;
    if (mustInclude && mustInclude.trim()) {
      finalResults = rawResults.filter(i => i.title.toLowerCase().includes(mustInclude.toLowerCase()));
    }

    progress(`Found ${finalResults.length} items. Deep scanning...`, 35);

    if (deepScan === 'true' && finalResults.length > 0) {
      browser = await puppeteer.launch({
        headless: 'new',
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
      });
      activeBrowsers.set(userId, browser);

      const limit = pLimit(4);
      let completed = 0;

      await Promise.all(finalResults.map(item => limit(async () => {
        let tab;
        try {
          tab = await browser.newPage();
          await tab.setRequestInterception(true);
          tab.on('request', (r) => {
            if (['image', 'font', 'stylesheet', 'media'].includes(r.resourceType())) r.abort();
            else r.continue();
          });
          await tab.goto(item.url, { waitUntil: 'domcontentloaded', timeout: 20000 });
          await sleep(300, 600);

          const stats = await tab.evaluate(() => {
            let views = 0;
            const vEl = document.querySelector('span[aria-label="Views"], span[aria-label="Vistas"]');
            if (vEl?.textContent) views = parseInt(vEl.textContent.replace(/\D/g, '')) || 0;

            let likes = 0;
            const favBtn = document.querySelector('button[class*="FavoriteCounterButton"], button[aria-label*="Favorit"], button[aria-label*="favorit"]');
            if (favBtn) { const txt = favBtn.innerText.trim(); if (/^\d+$/.test(txt)) likes = parseInt(txt); }

            let timeText = '';
            const timeEl = document.querySelector('span[class*="ItemDetailStats__description"]');
            if (timeEl) timeText = timeEl.textContent?.trim() || '';

            let desc = '';
            const descEl = document.querySelector('[class*="ItemDetailTwoColumns__description"], .js__description');
            if (descEl) desc = descEl.textContent?.trim() || '';

            let sellerName = 'Unknown', sellerRating = 0, sellerReviews = 0;
            const nameEl = document.querySelector('h2, [class*="ItemDetailSellerProfile__name"]');
            if (nameEl) sellerName = nameEl.textContent?.trim() || 'Unknown';
            const rateEl = document.querySelector('[class*="ItemDetailSellerProfile__rating__score"]');
            if (rateEl) sellerRating = parseFloat(rateEl.textContent?.trim() || '0');
            const revEl = document.querySelector('[class*="ItemDetailSellerProfile__rating__reviews"]');
            if (revEl) { const m = (revEl.textContent || '').match(/(\d+)/); if (m) sellerReviews = parseInt(m[1]); }

            return { views, likes, timeText, desc, sellerName, sellerRating, sellerReviews };
          });

          item.views = stats.views;
          item.likes = stats.likes;
          item.time_ago = stats.timeText;
          item.description = stats.desc;
          item.sellerName = stats.sellerName;
          item.sellerRating = stats.sellerRating;
          item.sellerReviews = stats.sellerReviews;
          item.minutes_ago = parseTime(stats.timeText);
          if (item.views > 50 || item.likes > 3 || item.is_reserved) item.is_hot = true;

          await tab.close();
        } catch {
          try { if (tab) await tab.close(); } catch { /* ignore */ }
        }

        completed++;
        progress(`Deep scanning... ${completed}/${finalResults.length}`, 35 + (completed / finalResults.length) * 60);
      })));

      activeBrowsers.delete(userId);
      setTimeout(() => browser.close().catch(() => {}), 1000);
    }

    progress('Done.', 100);
    done(finalResults);

  } catch (error) {
    console.error('Fatal scrape error:', error);
    activeBrowsers.delete(userId);
    try { if (browser) await browser.close(); } catch { /* ignore */ }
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
    const results = [];
    for (let page = 0; page < maxPages; page++) {
      const params = new URLSearchParams({
        keywords: keyword,
        page: page.toString(),
        page_size: 30,
      });
      if (minPrice) params.append('min_sale_price', minPrice);
      if (maxPrice) params.append('max_sale_price', maxPrice);
      params.append('order_by', 'newest');

      const apiUrl = `https://es.wallapop.com/api/v3/search?${params}`;
      const apiResp = await fetch(apiUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1',
        },
      });
      if (!apiResp.ok) break;
      const data = await apiResp.json();
      const items = (data.search_objects || []).map(obj => {
        let priceVal = obj.price || obj.sales_price || obj.sale_price || 0;
        if (typeof priceVal === 'number' && priceVal > 100) priceVal = Math.round(priceVal / 100);
        return {
          title: obj.title || 'No Title',
          price: priceVal ? `${priceVal} €` : 'No price',
          image: obj.image?.original_url || obj.image?.resized_urls?.url_500 || '',
          url: `https://es.wallapop.com/item/${obj.id}`,
          marketplace: 'wallapop',
        };
      });
      results.push(...items);
      if (items.length < 30) break;
    }
    res.json({ count: results.length, results });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// -------------------------------------------------------
// CANCEL SCAN
// -------------------------------------------------------
app.post('/api/scan/cancel', auth, async (req, res) => {
  const browser = activeBrowsers.get(req.userId);
  if (browser) {
    try { await browser.close(); } catch { /* ignore */ }
    activeBrowsers.delete(req.userId);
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
// HELPERS
// -------------------------------------------------------
function sleep(min, max) {
  const ms = Math.floor(Math.random() * (max - min + 1) + min);
  return new Promise(r => setTimeout(r, ms));
}

function parseTime(str) {
  if (!str) return 999999;
  str = str.toLowerCase();
  const num = parseInt(str.match(/(\d+)/)?.[1] || '0');
  if (str.includes('segundo')) return 1;
  if (str.includes('minut')) return num;
  if (str.includes('hora')) return num * 60;
  if (str.includes('día') || str.includes('dia')) return num * 60 * 24;
  return 999999;
}
