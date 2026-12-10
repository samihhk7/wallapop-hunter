// Turning Wallapop results into rows, and finding comparable listings to price
// against. Shared by Scout, Appraiser and Fixer.
import { scrapeWallapop } from '../wallapop.js';
import { productTypeOf, modelAndVariant, isBroken, marketValue, damageIn } from './valuation.js';
import { must } from './context.js';

const parsePrice = (p) => typeof p === 'number' ? p : parseFloat(String(p || '').replace(/[^0-9,.]/g, '').replace(',', '.')) || 0;

// Wallapop search also returns Italian and Portuguese listings, and the Canary
// Islands, Ceuta and Melilla can't realistically be picked up or shipped to the
// mainland. Only these count — as candidates and as price comparables.
const OFF_MAINLAND = /canarias|ceuta|melilla/i;
export function isServiceable(item) {
  const loc = item.location;
  if (!loc) return true;
  if (loc.countryCode && loc.countryCode !== 'ES') return false;
  return !OFF_MAINLAND.test(loc.region || '');
}

// What the listing is comes from its TITLE (never the search that found it); its
// condition from the title AND the description ("pantalla rota" is often only in
// the description).
export function classify(title, description = '') {
  const type = productTypeOf(title);
  const { model, variant } = modelAndVariant(title, type);
  const broken = isBroken(title) || damageIn(description).broken;
  return { product_type: type, model, variant, condition: broken ? 'broken' : 'working' };
}

const sameClass = (c, l) => c.product_type === l.product_type && c.model === l.model && c.variant === l.variant && c.condition === l.condition;

// Re-reads a stored listing with the current rules and fixes the row if it was
// filed under the wrong product or condition. Returns the corrected listing.
export async function reclassify(ctx, listing) {
  const c = classify(listing.title, listing.description);
  if (sameClass(c, listing)) return listing;
  must(await ctx.db.from('compusam_listings').update(c).eq('id', listing.id), 'reclassify listing');
  return { ...listing, ...c };
}

// One pass over every stored listing (candidates and comparables) with the
// current rules — run at startup, so rule changes also clean the price data.
export async function reclassifyAll(ctx, ownerId) {
  let from = 0, changed = 0;
  for (;;) {
    const rows = must(await ctx.db.from('compusam_listings')
      .select('id, title, description, product_type, model, variant, condition')
      .eq('owner_id', ownerId).order('id').range(from, from + 499), 'load listings to reclassify') || [];
    if (rows.length === 0) break;
    for (const l of rows) {
      const c = classify(l.title, l.description);
      if (sameClass(c, l)) continue;
      must(await ctx.db.from('compusam_listings').update(c).eq('id', l.id), 'reclassify listing');
      changed++;
    }
    from += rows.length;
  }
  return changed;
}

export function listingRow(item, ownerId, { searchId = null, kind = 'flip' } = {}) {
  const { product_type: type, model, variant, condition } = classify(item.title, item.description);
  return {
    owner_id: ownerId,
    wallapop_id: String(item.id),
    url: item.url,
    title: item.title,
    description: (item.description || '').slice(0, 2000),
    price: parsePrice(item.price),
    image: item.image || null,
    seller_id: item.sellerId || null,
    city: item.location?.city || null,
    postal_code: item.location?.postalCode || null,
    lat: item.location?.lat ?? null,
    lng: item.location?.lng ?? null,
    shippable: item.shippable ?? null,
    allows_shipping: item.allowsShipping ?? null,
    is_reserved: !!item.is_reserved,
    listed_at: item.created_at ? new Date(item.created_at).toISOString() : null,
    search_id: searchId,
    kind,
    product_type: type,
    model,
    variant,
    condition,
    status: kind === 'comp' ? 'comp' : 'new',
  };
}

// Insert new listings; refresh price / reserved / last-seen on known ones.
// Returns { inserted, known, dropped } — dropped = known listings whose price fell.
export async function saveListings(ctx, ownerId, rows) {
  if (rows.length === 0) return { inserted: 0, known: 0, dropped: [] };
  const ids = rows.map(r => r.wallapop_id);
  const existing = must(await ctx.db.from('compusam_listings')
    .select('id, wallapop_id, price, status, reject_reason')
    .eq('owner_id', ownerId).in('wallapop_id', ids), 'load known listings') || [];
  const known = new Map(existing.map(e => [e.wallapop_id, e]));
  const fresh = rows.filter(r => !known.has(r.wallapop_id));
  if (fresh.length) {
    must(await ctx.db.from('compusam_listings')
      .upsert(fresh, { onConflict: 'owner_id,wallapop_id', ignoreDuplicates: true }), 'insert listings');
  }
  const now = new Date().toISOString();
  const dropped = [];
  for (const r of rows) {
    const k = known.get(r.wallapop_id);
    if (!k) continue;
    const patch = { last_seen_at: now, is_reserved: r.is_reserved };
    if (r.price > 0 && r.price !== Number(k.price)) {
      patch.price = r.price;
      // A price drop can turn a "too expensive" listing into a deal: look again
      if (r.price < Number(k.price) && k.status === 'rejected' && /asking|margin|net/.test(k.reject_reason || '')) {
        patch.status = 'new';
        patch.reject_reason = null;
        dropped.push({ ...r, oldPrice: Number(k.price) });
      }
    }
    must(await ctx.db.from('compusam_listings').update(patch).eq('id', k.id), 'refresh listing');
  }
  return { inserted: fresh.length, known: known.size, dropped };
}

// Comparable WORKING units, seen in the last 21 days: same variant if there are
// enough of them, else same model.
export async function loadComparables(ctx, ownerId, listing, minComparables = 5) {
  const since = new Date(Date.now() - 21 * 86400000).toISOString();
  const base = () => ctx.db.from('compusam_listings')
    .select('price, is_reserved')
    .eq('owner_id', ownerId).eq('condition', 'working').gt('price', 0)
    .gte('last_seen_at', since).neq('id', listing.id).limit(400);
  if (listing.variant) {
    const rows = must(await base().eq('variant', listing.variant), 'load variant comps') || [];
    if (rows.length >= minComparables) return { label: listing.variant, comps: rows.map(r => ({ price: Number(r.price), isReserved: r.is_reserved })) };
  }
  if (!listing.model) return { label: null, comps: [] };
  const rows = must(await base().eq('model', listing.model), 'load model comps') || [];
  return { label: listing.model, comps: rows.map(r => ({ price: Number(r.price), isReserved: r.is_reserved })) };
}

// Not enough comparables yet: run one search for the model and keep the results
// as comparables. At most once per model every 6 hours.
const compsFetchedAt = new Map();
export async function fetchComparables(ctx, ownerId, listing) {
  const label = listing.variant || listing.model;
  if (!label) return 0;
  const key = `${ownerId}|${label}`;
  if (Date.now() - (compsFetchedAt.get(key) || 0) < 6 * 3600000) return 0;
  compsFetchedAt.set(key, Date.now());
  const items = await scrapeWallapop({ keyword: label, maxPages: 2 });
  const rows = items.filter(isServiceable).map(it => listingRow(it, ownerId, { kind: 'comp', keyword: label }));
  const { inserted } = await saveListings(ctx, ownerId, rows);
  return inserted;
}

// Value a listing from comparables, fetching more once if needed.
export async function valueListing(ctx, ownerId, listing) {
  let { label, comps } = await loadComparables(ctx, ownerId, listing);
  let value = marketValue(comps);
  if (!value) {
    const added = await fetchComparables(ctx, ownerId, listing);
    if (added > 0) {
      ({ label, comps } = await loadComparables(ctx, ownerId, listing));
      value = marketValue(comps);
    }
  }
  return value ? { ...value, label } : null;
}
