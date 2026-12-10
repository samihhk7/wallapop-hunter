// LISTER — when you've bought something, files it in the Empire Vault, writes the
// resale listing, and later suggests a price drop if it sits unsold too long.
import { randomUUID } from 'node:crypto';
import { listingDraft, shortName } from '../negotiation.js';
import { round5 } from '../valuation.js';
import { vaultDate, quarterOf } from '../money.js';
import { must } from '../context.js';

const STALE_DAYS = 9;          // listed this long without selling → suggest a drop
const REPRICE_EVERY_DAYS = 5;  // at most one drop suggestion per item this often
const DROP = 0.05;

// Creates the Vault record for a bought deal (once). Returns the vault item id.
export async function createVaultItemForDeal(ctx, company, deal) {
  if (deal.vault_item_id) return deal.vault_item_id;
  const owner = company.owner_id;
  const l = await ctx.listing(owner, deal.listing_id);
  const appraisal = must(await ctx.db.from('compusam_appraisals').select('*').eq('listing_id', deal.listing_id).maybeSingle(), 'load appraisal');
  const purchase = Number(deal.agreed_price ?? deal.offer_price) || 0;
  const parts = Number(appraisal?.repair?.part_cost) || 0;
  const resale = Number(deal.resale_price) || 0;
  const id = randomUUID();
  must(await ctx.db.from('vault_items').insert({
    id, user_id: owner,
    description: l?.title || 'CompuSam deal',
    date: vaultDate(), quarter: quarterOf(), units: 1,
    purchase_price: purchase, parts, resell_price: resale, profit: Math.round(resale - purchase - parts),
    status: 'Pending',
    wallapop_url: l?.url || null, image: l?.image || null,
    notes: `CompuSam ${deal.kind === 'repair' ? 'repair' : 'flip'} · expected +€${Math.round(Number(deal.expected_net) || 0)} net`,
  }), 'create vault item');
  await ctx.updateDeal(owner, deal.id, { vault_item_id: id });
  await ctx.log(owner, 'lister', `Filed “${shortName(l?.title)}” in the Vault: bought for €${purchase}${parts ? ` + €${parts} parts` : ''}.`);
  return id;
}

// Puts the resale listing on your desk (once per deal).
export async function proposeListing(ctx, company, deal) {
  const owner = company.owner_id;
  const exists = await ctx.count('compusam_decisions', q => q.eq('owner_id', owner).eq('deal_id', deal.id).eq('kind', 'list').in('status', ['pending', 'approved', 'done']));
  if (exists) return;
  const l = await ctx.listing(owner, deal.listing_id);
  const appraisal = must(await ctx.db.from('compusam_appraisals').select('repair').eq('listing_id', deal.listing_id).maybeSingle(), 'load appraisal');
  const resale = Number(deal.resale_price) || 0;
  // List a bit above the target so there's room to accept an offer
  const price = round5(resale * 1.05);
  const purchase = Number(deal.agreed_price ?? deal.offer_price) || 0;
  const parts = Number(appraisal?.repair?.part_cost) || 0;
  const draft = listingDraft({ title: l?.title, description: l?.description, model: l?.variant || l?.model, kind: deal.kind, repair: appraisal?.repair });
  await ctx.decide(owner, {
    kind: 'list', agent: 'lister', dealId: deal.id,
    title: `List for sale: ${draft.title}`,
    summary: `Paid €${purchase}${parts ? ` + €${parts} parts` : ''}. List at €${price}, accept down to €${resale}.`,
    expectedNet: Math.round(resale - purchase - parts - company.sell_costs),
    payload: {
      price, floor_price: resale, title: draft.title, description: draft.description,
      photos: ['Front, screen on', 'Back', 'Sides and corners', 'Settings › About (model, storage, battery)', 'Box and accessories if any'],
      listing: { url: l?.url, title: l?.title, image: l?.image },
    },
  });
}

export const lister = {
  name: 'lister',
  every: 120_000,
  startDelay: 55_000,
  async run(ctx, company) {
    const owner = company.owner_id;

    // Bought but not filed / not listed yet
    const ready = must(await ctx.db.from('compusam_deals').select('*')
      .eq('owner_id', owner).in('status', ['ready', 'repairing']), 'load bought deals') || [];
    for (const deal of ready) {
      if (!deal.vault_item_id) await createVaultItemForDeal(ctx, company, deal);
      if (deal.status === 'ready') await proposeListing(ctx, company, deal);
    }

    // Stale listings → price drop, once a morning
    let drops = 0;
    if (ctx.madridHour() >= 6) {
      const listed = must(await ctx.db.from('compusam_deals').select('*, listing:compusam_listings(title)')
        .eq('owner_id', owner).eq('status', 'listed')
        .lt('listed_at', new Date(Date.now() - STALE_DAYS * 86400000).toISOString()), 'load listed') || [];
      for (const deal of listed) {
        const recent = await ctx.count('compusam_decisions', q => q.eq('owner_id', owner).eq('deal_id', deal.id).eq('kind', 'reprice')
          .gte('created_at', new Date(Date.now() - REPRICE_EVERY_DAYS * 86400000).toISOString()));
        if (recent) continue;
        const current = Number(deal.listed_price) || 0;
        const next = round5(current * (1 - DROP));
        const purchase = Number(deal.agreed_price ?? deal.offer_price) || 0;
        const days = Math.round((Date.now() - new Date(deal.listed_at).getTime()) / 86400000);
        await ctx.decide(owner, {
          kind: 'reprice', agent: 'lister', dealId: deal.id,
          title: `Drop the price: ${shortName(deal.listing?.title)}`,
          summary: `${days} days unsold at €${current}. Suggest €${next} (paid €${purchase}).`,
          expectedNet: Math.round(next - purchase - company.sell_costs),
          payload: { from: current, to: next, days },
        });
        drops++;
      }
    }

    const listedNow = await ctx.count('compusam_deals', q => q.eq('owner_id', owner).eq('status', 'listed'));
    return {
      line: drops ? `Suggested ${drops} price drop${drops > 1 ? 's' : ''}` : ready.length ? `Preparing ${ready.length} item${ready.length > 1 ? 's' : ''} for sale` : listedNow ? `${listedNow} listed, watching for stale ones` : 'Nothing to list yet',
      stats: { listed: listedNow, preparing: ready.length, drops_suggested: drops },
    };
  },
};
