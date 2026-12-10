// Hunter Score — the Appraiser's brain. Pure functions (no React, no Supabase) so
// they can be tested on their own: see tests/scoring.test.ts.
//
// Two things changed from the original in App.tsx:
//  1. PRICE is judged against comparable listings — same model and storage, same
//     condition — instead of against the average of the whole search. Before, a
//     search like "iphone" rated old/small/broken phones as the best deals simply
//     because they were the cheapest things in the list.
//  2. FRESHNESS uses the listing's real age now. minutes_ago is frozen at scan time,
//     and old results stay in a tab forever, so a listing scraped when it was 10
//     minutes old kept scoring "brand new" days later.

export interface ScoreWeights { price: number; freshness: number; demand: number }

export type ProductType = 'iphone' | 'macbook' | 'generic';

// The fields scoring reads. Listings carry many more (image, url, seller…), which
// are passed through untouched.
export interface Listing {
  title: string;
  price: unknown;
  url?: string;
  created_at?: number | null;
  minutes_ago?: number;
  fetchedAt?: number;
  views?: number;
  likes?: number;
  sellerRating?: number;
  sellerReviews?: number;
}

export interface PriceHistory { firstPrice: number; lastPrice: number }

export interface ScoredFields {
  hunterScore: number;
  scoreBreakdown: { price: number; freshness: number; demand: number };
  comparedTo: { label: string; count: number; median: number };
  ageMinutes: number | null;
  trustScore: number;
  isRisky: boolean;
  isOutlier: boolean;
  hasPriceDrop: boolean;
  dropAmount: number;
  cleanPrice: number;
}

// A group needs at least this many priced listings before its prices are trusted
// as "the market" for an item; otherwise the next, broader group is used.
export const MIN_COMPARABLES = 5;

export function parsePrice(price: unknown): number {
  if (typeof price === 'number') return price;
  if (typeof price !== 'string') return 0;
  return parseFloat(price.replace(/[^0-9,.]/g, '').replace(',', '.') || '0') || 0;
}

// Real age in minutes at `now`, or null when unknown.
export function liveAgeMinutes(item: Partial<Listing> | null | undefined, now: number): number | null {
  if (typeof item?.created_at === 'number' && item.created_at > 0) {
    return Math.max(0, (now - item.created_at) / 60000);
  }
  if (item?.minutes_ago == null || item.minutes_ago === 999999) return null;
  const sinceFetch = item.fetchedAt ? Math.max(0, (now - item.fetchedAt) / 60000) : 0;
  return item.minutes_ago + sinceFetch;
}

export function detectProductType(keyword: string): ProductType {
  const kw = (keyword || '').toLowerCase();
  if (kw.includes('iphone')) return 'iphone';
  if (kw.includes('macbook') || kw.includes('mac')) return 'macbook';
  return 'generic';
}

export function calculateTrustScore(rating: number, reviews: number): number {
  if (!reviews) return 30; // No history = low trust
  const baseScore = ((rating || 0) / 5) * 70; // 0-70 from rating
  const reviewBonus = Math.min(Math.log10(reviews + 1) * 20, 30); // Up to +30 from reviews
  return Math.min(Math.round(baseScore + reviewBonus), 100);
}

// Sold as broken / for parts / locked. Judged from the title only: descriptions
// often say things like "nada roto", which would give false positives.
const BROKEN_RE = /(?:^|[^a-záéíóúüñ])(para piezas|de piezas|despiece|no enciende|no funciona|no carga|averiad[oa]s?|rot[oa]s?|defectuos[oa]s?|bloquead[oa]s?|icloud|broken|for parts|faulty)(?=$|[^a-záéíóúüñ])/i;
export function isBrokenListing(title: string): boolean {
  return BROKEN_RE.test(title || '');
}

function storageOf(t: string): string | null {
  const tb = t.match(/(?:^|\D)([12])\s*tb(?![a-z])/i);
  if (tb) return `${tb[1]}TB`;
  const gb = t.match(/(?:^|\D)(16|32|64|128|256|512)\s*gb(?![a-z])/i);
  return gb ? `${gb[1]}GB` : null;
}

// Fine group (model + storage / chip + size) and coarse group (model / model + chip).
// null when the title doesn't say enough.
export function variantKeys(title: string, productType: ProductType): { fine: string | null; coarse: string | null } {
  const t = (title || '').toLowerCase();

  if (productType === 'iphone') {
    const m = t.match(/iphone\s*(\d{1,2}\s*pro\s*max|\d{1,2}\s*pro|\d{1,2}\s*plus|\d{1,2}\s*mini|\d{1,2}e?|se|xs\s*max|xs|xr|x)(?![a-z0-9])/i);
    if (!m) return { fine: null, coarse: null };
    const model = 'iphone ' + m[1].replace(/\s+/g, ' ').trim();
    const storage = storageOf(t);
    return { fine: storage ? `${model} ${storage}` : null, coarse: model };
  }

  if (productType === 'macbook') {
    const kind = /\bair\b/.test(t) ? 'macbook air' : /\bpro\b/.test(t) ? 'macbook pro' : 'macbook';
    const chipMatch = t.match(/\bm([1-4])(\s*(pro|max))?\b/);
    const yearMatch = t.match(/\b(20[0-2]\d)\b/);
    const chip = chipMatch ? `m${chipMatch[1]}${chipMatch[3] ? ' ' + chipMatch[3] : ''}` : yearMatch ? yearMatch[1] : null;
    const sizeMatch = t.match(/\b(1[1-7])(?:[.,]\d)?\s*(?:"|''|”|pulgadas|pulg|inch|in\b)/);
    const size = sizeMatch ? `${sizeMatch[1]}in` : null;
    const coarse = chip ? `${kind} ${chip}` : kind;
    return { fine: chip && size ? `${coarse} ${size}` : null, coarse };
  }

  return { fine: null, coarse: null };
}

interface GroupStats { label: string; count: number; median: number; mean: number; std: number; lower: number; upper: number }

function statsFor(label: string, prices: number[]): GroupStats {
  const sorted = [...prices].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length === 0 ? 0 : sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  let lower = 0, upper = Infinity;
  if (sorted.length > 4) {
    // Fences for scam-cheap and fantasy-expensive listings. A listing is only
    // "suspicious" when it is outside the interquartile fence AND far from the
    // typical price (under half / over 1.8× the median). With tight comparables
    // (same model and storage) the IQR fence alone flagged genuine 20%-off deals —
    // the very listings we're hunting — as scams.
    const q1 = sorted[Math.floor(sorted.length / 4)];
    const q3 = sorted[Math.floor(sorted.length * 3 / 4)];
    const iqr = q3 - q1;
    lower = Math.min(q1 - 1.5 * iqr, median * 0.5);
    upper = Math.max(q3 + 1.5 * iqr, median * 1.8);
  }
  const real = sorted.filter(p => p >= lower && p <= upper);
  const n = real.length || 1;
  const mean = real.reduce((a, b) => a + b, 0) / n;
  const variance = real.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
  // Floor the spread: when every comparable has the same price, a €5 difference
  // shouldn't swing the score from 0 to 10.
  const std = Math.max(Math.sqrt(variance), mean * 0.05, 1);
  return { label, count: sorted.length, median, mean, std, lower, upper };
}

export function computeHunterScores<T extends Listing>(
  items: T[],
  historyMap: Record<string, PriceHistory | undefined>,
  weights: ScoreWeights,
  keyword: string,
  now: number,
): (T & ScoredFields)[] {
  if (!items || items.length === 0) return [];
  const productType = detectProductType(keyword);

  // 1. Describe every item and collect prices per comparison group
  const described = items.map(item => {
    const price = parsePrice(item.price);
    const broken = isBrokenListing(item.title);
    const { fine, coarse } = variantKeys(item.title, productType);
    const cond = broken ? 'broken' : 'working';
    const keys = [
      fine ? { key: `${cond}|${fine}`, label: `${fine}${broken ? ', broken' : ''}` } : null,
      coarse ? { key: `${cond}|${coarse}`, label: `${coarse}${broken ? ', broken' : ''}` } : null,
      { key: `${cond}|*`, label: broken ? 'broken listings in this search' : 'working listings in this search' },
      { key: '*', label: 'this whole search' },
    ].filter(Boolean) as { key: string; label: string }[];
    return { item, price, keys };
  });

  const pricesByGroup = new Map<string, number[]>();
  for (const d of described) {
    if (d.price <= 0) continue;
    for (const { key } of d.keys) {
      if (!pricesByGroup.has(key)) pricesByGroup.set(key, []);
      pricesByGroup.get(key)!.push(d.price);
    }
  }
  const statsCache = new Map<string, GroupStats>();
  const groupStats = (key: string, label: string) => {
    if (!statsCache.has(key)) statsCache.set(key, statsFor(label, pricesByGroup.get(key) || []));
    return statsCache.get(key)!;
  };

  const totalWeight = (weights.price + weights.freshness + weights.demand) || 1;

  // 2. Score each item against the most specific group with enough comparables
  return described.map(({ item, price, keys }) => {
    const chosen = keys.find(k => (pricesByGroup.get(k.key)?.length || 0) >= MIN_COMPARABLES) || keys[keys.length - 1];
    const g = groupStats(chosen.key, chosen.label);

    const isOutlier = price > 0 && (price < g.lower || price > g.upper);

    // PRICE: z-score vs comparables (cheaper = higher)
    const zScore = (price - g.mean) / g.std;
    const priceSub = price > 0 ? Math.max(0, Math.min(10, 5 - zScore * 2.5)) : 0;

    // FRESHNESS: real age now
    const age = liveAgeMinutes(item, now);
    const freshnessSub = age == null ? 5 :
      age < 60 ? 10 :
      age < 360 ? 8 :
      age < 1440 ? 6 :
      age < 4320 ? 4 :
      age < 10080 ? 2 : 1;

    // DEMAND: views + likes, capped at 10
    const demandSub = Math.max(0, Math.min(10, (item.views || 0) / 40 + (item.likes || 0) / 2));

    const blended = (priceSub * weights.price + freshnessSub * weights.freshness + demandSub * weights.demand) / totalWeight;
    const score = Math.max(0, Math.min(10, Math.round(blended * 10) / 10));

    const hist = item.url ? historyMap?.[item.url] : undefined;
    const hasPriceDrop = !!hist && hist.lastPrice < hist.firstPrice;
    const dropAmount = hasPriceDrop ? hist.firstPrice - hist.lastPrice : 0;
    const trustScore = calculateTrustScore(item.sellerRating || 0, item.sellerReviews || 0);

    return {
      ...item,
      hunterScore: isOutlier ? 0 : score,
      scoreBreakdown: { price: Math.round(priceSub * 10) / 10, freshness: freshnessSub, demand: Math.round(demandSub * 10) / 10 },
      // What the price was compared against — the Appraiser's "market"
      comparedTo: { label: g.label, count: g.count, median: Math.round(g.median) },
      ageMinutes: age,
      trustScore,
      isRisky: trustScore < 40,
      isOutlier,
      hasPriceDrop,
      dropAmount,
      cleanPrice: price, // numeric price for graphs
    };
  });
}
