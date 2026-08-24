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

  progress('Initializing Ghost Browser...', 5);

  let browser;
  try {
    browser = await puppeteer.launch({
      headless: 'new',
      defaultViewport: null,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });
    activeBrowsers.set(userId, browser);

    const page = await browser.newPage();
    await page.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    );

    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (['font', 'image', 'media', 'stylesheet'].includes(req.resourceType())) req.abort();
      else req.continue();
    });

    let searchUrl = `https://es.wallapop.com/app/search?keywords=${encodeURIComponent(keyword)}&filters_source=search_box`;
    if (minPrice) searchUrl += `&min_sale_price=${minPrice}`;
    if (maxPrice) searchUrl += `&max_sale_price=${maxPrice}`;
    if (sortBy === 'newest') searchUrl += `&order_by=newest`;

    progress('Navigating...', 10);
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });

    try {
      const cookieBtn = await page.waitForSelector('#onetrust-accept-btn-handler', { timeout: 2000 });
      if (cookieBtn) { await cookieBtn.click(); await sleep(500, 800); }
    } catch (_) {}

    for (let i = 0; i < scrolls; i++) {
      const pct = 10 + (i / scrolls) * 20;
      progress(`Scrolling page ${i + 1}/${scrolls}...`, pct);
      await page.evaluate(() => window.scrollBy(0, document.body.scrollHeight));
      await sleep(600, 1000);
      const clicked = await page.evaluate(() => {
        const hosts = Array.from(document.querySelectorAll('walla-button'));
        const host = hosts.find(h => h.getAttribute('text')?.includes('Cargar más'));
        if (host?.shadowRoot) { const btn = host.shadowRoot.querySelector('button'); if (btn) { btn.click(); return true; } }
        return false;
      });
      if (clicked) await sleep(1000, 1500);
    }

    progress('Extracting items...', 35);
    try { await page.waitForSelector('a[href*="/item/"]', { timeout: 3000 }); } catch (_) {}

    const rawResults = await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('a[href*="/item/"]'));
      return cards.map(card => {
        const imgEl = card.querySelector('img');
        let title = 'No Title';
        const titleEl = card.querySelector('h3') || card.querySelector('[class*="ItemCard__title"]');
        if (titleEl) { title = titleEl.innerText.trim(); }
        else {
          const lines = card.innerText.split('\n').filter(t => t.trim());
          title = lines.find(t => !t.includes('€') && t.length > 3 && !/^\d+\/\d+$/.test(t)) || 'No Title';
        }
        let price = '0 €';
        const priceEl = card.querySelector('[class*="ItemCard__price"]');
        if (priceEl) price = priceEl.innerText.trim();
        else { const lines = card.innerText.split('\n'); price = lines.find(t => t.includes('€')) || '0 €'; }
        const isReserved = !!card.querySelector('wallapop-badge[badge-type="reserved"]');
        return {
          title, price,
          image: imgEl?.getAttribute('src') || '',
          url: card.href,
          views: 0, likes: 0, is_hot: false, is_reserved: isReserved,
          time_ago: '', minutes_ago: 999999, description: '',
          sellerName: 'Unknown', sellerRating: 0, sellerReviews: 0,
        };
      });
    });

    let finalResults = rawResults;
    if (mustInclude && mustInclude.trim()) {
      finalResults = rawResults.filter(i => i.title.toLowerCase().includes(mustInclude.toLowerCase()));
    }

    progress(`Found ${finalResults.length} items. Deep scanning...`, 40);

    if (deepScan === 'true' && finalResults.length > 0) {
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
        progress(`Deep scanning... ${completed}/${finalResults.length}`, 40 + (completed / finalResults.length) * 55);
      })));
    }

    progress('Done.', 100);
    activeBrowsers.delete(userId);
    setTimeout(() => browser.close().catch(() => {}), 1000);
    done(finalResults);

  } catch (error) {
    console.error('Fatal scrape error:', error);
    activeBrowsers.delete(userId);
    try { await browser?.close(); } catch { /* ignore */ }
    fail(error.message || 'Scrape failed');
  }
});

// -------------------------------------------------------
// SCRAPE SIMPLE (JSON response for Investment Tracker)
// -------------------------------------------------------
app.get('/api/scrape-simple', auth, async (req, res) => {
  const { keyword, minPrice, maxPrice, depth } = req.query;
  const scrolls = parseInt(depth) || 2;
  const userId = req.userId;

  let browser;
  try {
    browser = await puppeteer.launch({
      headless: 'new',
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });
    activeBrowsers.set(userId, browser);

    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36');
    await page.setRequestInterception(true);
    page.on('request', (r) => {
      if (['font', 'image', 'media', 'stylesheet'].includes(r.resourceType())) r.abort();
      else r.continue();
    });

    let url = `https://es.wallapop.com/app/search?keywords=${encodeURIComponent(keyword)}&filters_source=search_box&order_by=newest`;
    if (minPrice) url += `&min_sale_price=${minPrice}`;
    if (maxPrice) url += `&max_sale_price=${maxPrice}`;

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    try { const btn = await page.waitForSelector('#onetrust-accept-btn-handler', { timeout: 2000 }); if (btn) await btn.click(); } catch (_) {}

    for (let i = 0; i < scrolls; i++) {
      await page.evaluate(() => window.scrollBy(0, document.body.scrollHeight));
      await sleep(700, 1100);
    }

    try { await page.waitForSelector('a[href*="/item/"]', { timeout: 3000 }); } catch (_) {}

    const results = await page.evaluate(() => {
      return Array.from(document.querySelectorAll('a[href*="/item/"]')).map(card => {
        const titleEl = card.querySelector('h3') || card.querySelector('[class*="ItemCard__title"]');
        const priceEl = card.querySelector('[class*="ItemCard__price"]');
        const imgEl = card.querySelector('img');
        const lines = card.innerText?.split('\n').filter(t => t.trim()) || [];
        return {
          title: titleEl?.innerText?.trim() || lines.find(t => !t.includes('€') && t.length > 3) || 'No Title',
          price: priceEl?.innerText?.trim() || lines.find(t => t.includes('€')) || '0 €',
          image: imgEl?.getAttribute('src') || '',
          url: card.href,
          marketplace: 'wallapop',
        };
      });
    });

    activeBrowsers.delete(userId);
    setTimeout(() => browser.close().catch(() => {}), 500);
    res.json({ count: results.length, results });
  } catch (error) {
    activeBrowsers.delete(userId);
    try { await browser?.close(); } catch { /* ignore */ }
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
