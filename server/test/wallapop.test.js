// Run with: npm test   (from server/)
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  config, _resetForTests, wallapopFetch, isWallapopItemUrl,
  isAccessoryListing, isAccessorySearch, scrapeWallapop,
} from '../wallapop.js';

const realFetch = globalThis.fetch;
const saved = { ...config };

beforeEach(() => {
  Object.assign(config, { timeoutMs: 200, retries: 2, backoffMs: 5, maxConcurrent: 2, rateLimitPauseMs: 50 });
  _resetForTests();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  Object.assign(config, saved);
  _resetForTests();
});

// ─── URL guard ──────────────────────────────────────────────
test('accepts real Wallapop item links', () => {
  assert.equal(isWallapopItemUrl('https://es.wallapop.com/item/iphone-13-128gb-1062345678'), true);
  assert.equal(isWallapopItemUrl('https://es.wallapop.com/item/abc123'), true);
  assert.equal(isWallapopItemUrl('https://wallapop.com/item/macbook-air-m1-99'), true);
});

test('rejects anything that is not a Wallapop item page', () => {
  for (const bad of [
    'http://es.wallapop.com/item/x',                 // not https
    'https://es.wallapop.com.evil.com/item/x',       // look-alike host
    'https://evil.com/item/x?u=es.wallapop.com',     // other host
    'https://169.254.169.254/latest/meta-data',      // cloud metadata
    'https://localhost:3001/health',                 // the server itself
    'https://es.wallapop.com:8443/item/x',           // odd port
    'https://user:pw@es.wallapop.com/item/x',        // credentials
    'https://es.wallapop.com/app/chat',              // not an item
    'https://es.wallapop.com/item/../../admin',      // path tricks
    'javascript:alert(1)', 'file:///etc/passwd', '', null, 42, {},
  ]) {
    assert.equal(isWallapopItemUrl(bad), false, `should reject ${String(bad)}`);
  }
});

// ─── Accessory filter (unchanged behaviour, now covered) ─────
test('accessory filter keeps devices and drops accessories', () => {
  assert.equal(isAccessoryListing('Funda iPhone 13 silicona'), true);
  assert.equal(isAccessoryListing('Cargador MacBook Pro 61W'), true);
  assert.equal(isAccessoryListing('Cristal templado iPhone 14'), true);
  assert.equal(isAccessoryListing('iPhone 13 128GB, incluye cargador y funda'), false);
  assert.equal(isAccessoryListing('MacBook Air M1 impecable'), false);
  assert.equal(isAccessoryListing('MacBook Pro 2017 para piezas'), false);
  assert.equal(isAccessorySearch('funda iphone 13'), true);
  assert.equal(isAccessorySearch('iphone 13'), false);
});

// ─── Polite fetch ───────────────────────────────────────────
test('retries a 503 and returns the eventual success', async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return calls < 3 ? new Response('busy', { status: 503 }) : new Response('ok', { status: 200 });
  };
  const resp = await wallapopFetch('https://api.wallapop.com/x');
  assert.equal(resp.status, 200);
  assert.equal(calls, 3);
});

test('does not retry a 404 (the item is gone, not the server)', async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('', { status: 404 }); };
  const resp = await wallapopFetch('https://es.wallapop.com/item/gone');
  assert.equal(resp.status, 404);
  assert.equal(calls, 1);
});

test('a request that never answers times out instead of hanging', async () => {
  let calls = 0;
  globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
    calls++;
    init.signal.addEventListener('abort', () => reject(init.signal.reason));
  });
  const started = Date.now();
  await assert.rejects(wallapopFetch('https://api.wallapop.com/slow'));
  assert.equal(calls, config.retries + 1);
  assert.ok(Date.now() - started < 3000, 'should give up after the retries, not hang');
});

test('never has more than maxConcurrent requests in flight', async () => {
  let inFlight = 0, peak = 0;
  globalThis.fetch = async () => {
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise(r => setTimeout(r, 20));
    inFlight--;
    return new Response('ok');
  };
  await Promise.all(Array.from({ length: 10 }, (_, i) => wallapopFetch(`https://api.wallapop.com/${i}`)));
  assert.equal(peak, config.maxConcurrent);
});

// ─── Scan cancellation ──────────────────────────────────────
test('scrapeWallapop stops asking for pages once shouldStop says so', async () => {
  let pages = 0;
  globalThis.fetch = async () => {
    pages++;
    const items = [{ id: `i${pages}`, title: `iPhone 13 n${pages}`, price: { amount: 300 }, web_slug: `iphone-${pages}`, created_at: Date.now() }];
    return Response.json({ data: { section: { payload: { items } } }, meta: { next_page: 'next' } });
  };
  let stop = false;
  const results = await scrapeWallapop({
    keyword: 'iphone 13', maxPages: 5,
    onProgress: (page) => { if (page === 1) stop = true; },
    shouldStop: () => stop,
  });
  assert.equal(pages, 2);
  assert.equal(results.length, 2);
  assert.ok(results[0].created_at, 'items carry created_at so the app can compute real age');
});
