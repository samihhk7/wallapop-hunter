// Run with: npm test   (Node runs TypeScript directly; no build step)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeHunterScores, liveAgeMinutes, variantKeys, isBrokenListing, parsePrice,
} from '../src/lib/scoring.ts';

const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
const W = { price: 40, freshness: 30, demand: 30 };
const min = (m: number) => NOW - m * 60000;
const item = (title: string, price: number, extra: Record<string, unknown> = {}) =>
  ({ title, price: `${price} €`, url: `https://es.wallapop.com/item/${title.replace(/\W+/g, '-')}-${price}`, created_at: min(30), ...extra });

test('parsePrice handles Wallapop price strings', () => {
  assert.equal(parsePrice('290 €'), 290);
  assert.equal(parsePrice('1.299,5 €'.replace('.', '')), 1299.5);
  assert.equal(parsePrice('No price'), 0);
});

test('variantKeys reads model, storage, chip and size', () => {
  assert.deepEqual(variantKeys('iPhone 13 Pro Max 256GB azul', 'iphone'), { fine: 'iphone 13 pro max 256GB', coarse: 'iphone 13 pro max' });
  assert.deepEqual(variantKeys('iPhone 13 en buen estado', 'iphone'), { fine: null, coarse: 'iphone 13' });
  assert.deepEqual(variantKeys('MacBook Air M1 13" 8GB', 'macbook'), { fine: 'macbook air m1 13in', coarse: 'macbook air m1' });
  assert.deepEqual(variantKeys('MacBook Pro 2017 13 pulgadas', 'macbook'), { fine: 'macbook pro 2017 13in', coarse: 'macbook pro 2017' });
  assert.deepEqual(variantKeys('Nintendo Switch OLED', 'generic'), { fine: null, coarse: null });
});

test('isBrokenListing spots broken / for-parts titles only', () => {
  assert.equal(isBrokenListing('MacBook Air M1 pantalla rota'), true);
  assert.equal(isBrokenListing('iPhone 12 para piezas'), true);
  assert.equal(isBrokenListing('iPhone 11 bloqueado iCloud'), true);
  assert.equal(isBrokenListing('iPhone 13 impecable'), false);
  assert.equal(isBrokenListing('MacBook Pro protegido con funda'), false);
});

test('a cheap old iPhone is NOT the best deal in a mixed "iphone" search', () => {
  // Before: every price was compared to the whole search, so the €120 iPhone 8
  // looked like a steal next to €500 iPhone 14s.
  const items = [
    ...[480, 500, 510, 520, 530].map(p => item(`iPhone 14 128GB n${p}`, p)),
    ...[110, 115, 120, 125, 130].map(p => item(`iPhone 8 64GB n${p}`, p)),
    item('iPhone 14 128GB chollo', 400),   // genuinely cheap for its model
    item('iPhone 8 64GB normal', 120),     // normal price for its model
  ];
  const scored = computeHunterScores(items, {}, W, 'iphone', NOW);
  const deal = scored.find(s => s.title === 'iPhone 14 128GB chollo');
  const normal = scored.find(s => s.title === 'iPhone 8 64GB normal');
  assert.ok(deal.scoreBreakdown.price > normal.scoreBreakdown.price,
    `deal ${deal.scoreBreakdown.price} should beat normal ${normal.scoreBreakdown.price}`);
  assert.equal(deal.comparedTo.label, 'iphone 14 128GB');
  // and the deal itself must not be thrown out as a "scam" outlier
  assert.equal(deal.isOutlier, false);
  assert.ok(deal.hunterScore > normal.hunterScore);
});

test('a 20% discount is a deal; a 75% discount is suspicious', () => {
  const comps = [500, 510, 520, 530, 540].map(p => item(`iPhone 14 128GB c${p}`, p));
  const scored = computeHunterScores([...comps, item('iPhone 14 128GB a', 415), item('iPhone 14 128GB b', 130)], {}, W, 'iphone', NOW);
  const good = scored.find(s => s.title.endsWith(' a'));
  const scam = scored.find(s => s.title.endsWith(' b'));
  assert.equal(good.isOutlier, false);
  assert.equal(good.scoreBreakdown.price, 10);
  assert.equal(scam.isOutlier, true);
  assert.equal(scam.hunterScore, 0);
});

test('broken listings are compared with broken listings', () => {
  const items = [
    ...[500, 520, 540, 560, 580].map(p => item(`MacBook Air M1 13" ok ${p}`, p)),
    ...[200, 210, 220, 230, 240].map(p => item(`MacBook Air M1 13" pantalla rota ${p}`, p)),
  ];
  const scored = computeHunterScores(items, {}, W, 'macbook', NOW);
  const broken = scored.find(s => s.title.includes('rota 200'));
  assert.match(broken.comparedTo.label, /broken/);
  assert.equal(broken.comparedTo.median, 220);
});

test('falls back to a broader group when there are too few comparables', () => {
  const items = [
    item('iPhone 13 128GB', 300), // only one of its kind
    ...[280, 300, 320, 340, 360].map(p => item(`iPhone 13 x${p}`, p)),
  ];
  const scored = computeHunterScores(items, {}, W, 'iphone', NOW);
  assert.equal(scored[0].comparedTo.label, 'iphone 13');
});

test('freshness uses the real age, not the age at scan time', () => {
  // Scraped when 10 minutes old, two days ago — it is not fresh any more.
  const stale = { title: 'iPhone 13', price: '300 €', url: 'u1', minutes_ago: 10, fetchedAt: min(2 * 24 * 60) };
  const fresh = { title: 'iPhone 13', price: '300 €', url: 'u2', created_at: min(10) };
  assert.ok(Math.abs(liveAgeMinutes(stale, NOW)! - (10 + 2 * 24 * 60)) < 1);
  const [s, f] = computeHunterScores([stale, fresh], {}, W, 'iphone', NOW);
  assert.equal(f.scoreBreakdown.freshness, 10);
  assert.equal(s.scoreBreakdown.freshness, 4);
  assert.ok(s.ageMinutes > 2800);
});

test('weights change the score', () => {
  const items = [item('Switch OLED', 270, { views: 400, likes: 20 }), ...[250, 260, 270, 280].map(p => item(`Switch OLED ${p}`, p))];
  const priceOnly = computeHunterScores(items, {}, { price: 100, freshness: 0, demand: 0 }, 'switch', NOW)[0];
  const demandOnly = computeHunterScores(items, {}, { price: 0, freshness: 0, demand: 100 }, 'switch', NOW)[0];
  assert.notEqual(priceOnly.hunterScore, demandOnly.hunterScore);
  assert.equal(demandOnly.hunterScore, 10);
});
