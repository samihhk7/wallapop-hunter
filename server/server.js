import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import pLimit from 'p-limit';
import { createClient } from '@supabase/supabase-js';
import { scrapeWallapop, fetchWallapopItemPage, isWallapopItemUrl } from './wallapop.js';
import { createCompusam, startCompusam } from './compusam/index.js';
import { answerDecision, dealAction, changeOffer, companyBySendKey, sendQueue, reportSend, unqueueDecision } from './compusam/actions.js';
import { ingestInbox, takeOverChat, setOwnReply, extensionHello } from './compusam/inbox.js';
import { teamChat, undoOrder, chatOffer } from './compusam/chat.js';

const app = express();
const PORT = process.env.PORT || 3001;

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

// The scan currently running for each user, so /api/scan/cancel can stop it
const activeScans = new Map();

app.use(cors({
  origin: process.env.FRONTEND_URL || 'http://localhost:5173',
  credentials: true,
}));
app.use(express.json({ limit: '100kb' }));

// Verify Supabase JWT and attach user to request
const auth = async (req, res, next) => {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) return res.status(401).json({ error: 'Invalid token' });
    req.userId = user.id;
    next();
  } catch (e) {
    // Supabase unreachable (e.g. the project is paused). Without this the request
    // used to hang forever: Express 4 doesn't catch rejected async middleware.
    console.error('Auth check failed:', e.message);
    res.status(503).json({ error: 'Login service unavailable' });
  }
};

// -------------------------------------------------------
// SCRAPE (SSE endpoint)
// -------------------------------------------------------
app.get('/api/scrape', auth, async (req, res) => {
  const { keyword, minPrice, maxPrice, depth, mustInclude, deepScan, sortBy } = req.query;
  const maxPages = Math.min(parseInt(depth) || 3, 5);
  const userId = req.userId;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  // One state object per scan. A newer scan from the same user replaces it in
  // activeScans, but this scan keeps its own flag.
  const scan = { cancelled: false };
  activeScans.set(userId, scan);
  const finish = () => { if (activeScans.get(userId) === scan) activeScans.delete(userId); };

  // Client went away (tab closed, cancel, network drop): stop working for nobody.
  // Listen on the RESPONSE: on current Node, req 'close' fires as soon as the
  // request has been read, not when the client disconnects.
  res.on('close', () => {
    if (!res.writableEnded) scan.cancelled = true;
    finish();
  });

  const send = (payload) => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };
  const progress = (message, percent) => send({ type: 'progress', message, percent });
  const done = (results) => { send({ type: 'results', data: results }); res.end(); };
  const fail = (error) => { send({ type: 'error', error }); res.end(); };

  progress('Searching API...', 10);

  try {
    const rawResults = await scrapeWallapop({
      keyword, minPrice, maxPrice, sortBy, maxPages,
      shouldStop: () => scan.cancelled,
      onProgress: (page) => progress(`Fetched page ${page + 1}/${maxPages}...`, 10 + (page / maxPages) * 20),
    });

    let finalResults = rawResults;
    if (mustInclude && mustInclude.trim()) {
      finalResults = rawResults.filter(i => i.title.toLowerCase().includes(mustInclude.toLowerCase()));
    }

    progress(`Found ${finalResults.length} items. Deep scanning...`, 35);

    if (deepScan === 'true' && finalResults.length > 0 && !scan.cancelled) {
      const limit = pLimit(8);
      let completed = 0;

      await Promise.all(finalResults.map(item => limit(async () => {
        if (scan.cancelled) return;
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
    }

    finish();
    if (scan.cancelled) {
      fail('Scan cancelled');
      return;
    }
    progress('Done.', 100);
    done(finalResults);

  } catch (error) {
    console.error('Fatal scrape error:', error);
    finish();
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
// VERIFY ITEMS (real status check for items missing from a fresh scan)
// -------------------------------------------------------
// A keyword search never returns reserved items (Wallapop excludes them from search
// results entirely), so an item that "disappeared" from a re-scan could be reserved,
// sold, deleted, or just outside this scan's page range — not necessarily gone. This
// checks each item's real current status directly instead of guessing from absence.
// Only Wallapop item links are fetched; anything else comes back as 'invalid'.
app.post('/api/verify-items', auth, async (req, res) => {
  const { urls } = req.body || {};
  if (!Array.isArray(urls) || urls.length === 0) return res.json({ results: [] });

  const limit = pLimit(8);
  const results = await Promise.all(urls.slice(0, 200).map(url => limit(async () => {
    if (!isWallapopItemUrl(url)) return { url, status: 'invalid' };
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
  const scan = activeScans.get(req.userId);
  if (scan) {
    scan.cancelled = true;
    activeScans.delete(req.userId);
    return res.json({ success: true });
  }
  res.json({ success: false, message: 'No active scan' });
});

// -------------------------------------------------------
// COMPUSAM — the HQ desk's buttons
// -------------------------------------------------------
// The desk reads its tables straight from Supabase (row-level security), but
// anything that sets the team in motion goes through here, so the same code
// runs whether you tap in the app or in Telegram.
const compusam = createCompusam(supabase);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

app.post('/api/compusam/decisions/:id', auth, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ ok: false, error: 'bad id' });
  try {
    const r = await answerDecision(compusam, req.userId, req.params.id, req.body?.answer);
    res.status(r.ok ? 200 : 400).json(r);
  } catch (e) {
    console.error('decision failed:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Auto-send: the CompuSam Chrome extension (authenticates with the send key) ──
const extAuth = async (req, res, next) => {
  try {
    const company = await companyBySendKey(compusam, req.get('X-CompuSam-Key'));
    if (!company) return res.status(401).json({ ok: false, error: 'unknown key — copy it again from HQ › Settings' });
    req.company = company;
    next();
  } catch (e) {
    res.status(503).json({ ok: false, error: e.message });
  }
};

app.get('/api/compusam/ext/queue', extAuth, async (req, res) => {
  try { res.json({ ok: true, ...(await sendQueue(compusam, req.company, req.get('X-CompuSam-Mode'))) }); }
  catch (e) { console.error('send queue failed:', e.message); res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/api/compusam/ext/result/:id', extAuth, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ ok: false, error: 'bad id' });
  try { res.json(await reportSend(compusam, req.company, req.params.id, req.body || {})); }
  catch (e) { console.error('send report failed:', e.message); res.status(500).json({ ok: false, error: e.message }); }
});

// The extension checks in every minute (and says if it can't read your inbox)
app.post('/api/compusam/ext/hello', extAuth, async (req, res) => {
  try { res.json(await extensionHello(compusam, req.company, req.body || {})); }
  catch (e) { console.error('extension hello failed:', e.message); res.status(500).json({ ok: false, error: e.message }); }
});

// The extension hands over new messages from your Wallapop inbox
app.post('/api/compusam/ext/inbox', extAuth, async (req, res) => {
  try { res.json(await ingestInbox(compusam, req.company, req.body || {})); }
  catch (e) { console.error('inbox sync failed:', e.message); res.status(500).json({ ok: false, error: e.message }); }
});

// "Back to desk": take a queued message out of the send queue
app.post('/api/compusam/decisions/:id/unqueue', auth, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ ok: false, error: 'bad id' });
  try { const r = await unqueueDecision(compusam, req.userId, req.params.id); res.status(r.ok ? 200 : 400).json(r); }
  catch (e) { console.error('unqueue failed:', e.message); res.status(500).json({ ok: false, error: e.message }); }
});

// "I'll handle this chat myself": the team stops answering it
app.post('/api/compusam/decisions/:id/takeover', auth, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ ok: false, error: 'bad id' });
  try { const r = await takeOverChat(compusam, req.userId, req.params.id); res.status(r.ok ? 200 : 400).json(r); }
  catch (e) { console.error('take over failed:', e.message); res.status(500).json({ ok: false, error: e.message }); }
});

// Your own words on a chat card: replace the draft and send it via the extension
app.post('/api/compusam/decisions/:id/reply', auth, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ ok: false, error: 'bad id' });
  try {
    const r = await setOwnReply(compusam, req.userId, req.params.id, req.body?.text);
    if (!r.ok) return res.status(400).json(r);
    const s = await answerDecision(compusam, req.userId, req.params.id, 'autosend');
    res.status(s.ok ? 200 : 400).json(s);
  } catch (e) { console.error('own reply failed:', e.message); res.status(500).json({ ok: false, error: e.message }); }
});

// Your own offer on a card (any amount)
app.post('/api/compusam/decisions/:id/offer', auth, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ ok: false, error: 'bad id' });
  try {
    const r = await changeOffer(compusam, req.userId, req.params.id, req.body?.price);
    res.status(r.ok ? 200 : 400).json(r);
  } catch (e) {
    console.error('change offer failed:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Team chat: you write, the right employee answers (Claude, same monthly AI budget
// as the inbox) and carries out orders; "Undo" reverses one
app.post('/api/compusam/chat', auth, async (req, res) => {
  try {
    const r = await teamChat(compusam, req.userId, req.body?.text);
    res.status(r.ok ? 200 : 400).json(r);
  } catch (e) {
    console.error('team chat failed:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// The Offer buttons on listing cards in the team chat (no AI)
app.post('/api/compusam/chat/offer', auth, async (req, res) => {
  const b = req.body || {};
  if ((b.listing_id && !UUID_RE.test(b.listing_id)) || (b.decision_id && !UUID_RE.test(b.decision_id))) return res.status(400).json({ ok: false, error: 'bad id' });
  try {
    const r = await chatOffer(compusam, req.userId, { listingId: b.listing_id || null, decisionId: b.decision_id || null, price: b.price ?? null, send: b.send !== false, title: b.title });
    res.status(r.ok ? 200 : 400).json(r);
  } catch (e) {
    console.error('chat offer failed:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/compusam/chat/undo', auth, async (req, res) => {
  const id = Number(req.body?.id), index = Number(req.body?.index);
  if (!Number.isInteger(id) || !Number.isInteger(index) || index < 0) return res.status(400).json({ ok: false, error: 'bad id' });
  try {
    const r = await undoOrder(compusam, req.userId, id, index);
    res.status(r.ok ? 200 : 400).json(r);
  } catch (e) {
    console.error('chat undo failed:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/compusam/deals/:id', auth, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ ok: false, error: 'bad id' });
  try {
    const r = await dealAction(compusam, req.userId, req.params.id, req.body?.action, req.body?.price);
    res.status(r.ok ? 200 : 400).json(r);
  } catch (e) {
    console.error('deal action failed:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// -------------------------------------------------------
// HEALTH CHECK
// -------------------------------------------------------
app.get('/health', (_, res) => res.json({ ok: true, compusam: process.env.COMPUSAM_ENABLED === 'true', telegram: !!compusam.telegram }));

app.listen(PORT, () => {
  console.log(`Wallapop Hunter API running on port ${PORT}`);
  if (process.env.COMPUSAM_ENABLED === 'true') startCompusam(compusam);
  else console.log('[compusam] off (set COMPUSAM_ENABLED=true to start the team)');
});
