// FIXER — looks at BROKEN listings (from repair searches, and broken ones the
// flip searches turn up). Keeps only easy fixes with a known part price, values
// the item as a WORKING unit, and shortlists it if the repaired flip clears the
// repair profit floor.
import { isAccessoryListing } from '../../wallapop.js';
import { redFlag, notTheDevice } from '../valuation.js';
import { diagnose } from '../repairs.js';
import { valueListing, reclassify } from '../listings.js';
import { shortlistIfProfitable } from './appraiser.js';
import { must } from '../context.js';
import { avoidHit, avoidReason } from '../orders.js';

const BATCH = 15;

export const fixer = {
  name: 'fixer',
  every: 45_000,
  startDelay: 25_000,
  async run(ctx, company) {
    const owner = company.owner_id;
    const batch = must(await ctx.db.from('compusam_listings')
      .select('*').eq('owner_id', owner).eq('status', 'new').eq('condition', 'broken').in('kind', ['flip', 'repair'])
      .order('listed_at', { ascending: false, nullsFirst: false }).limit(BATCH), 'load broken listings') || [];

    let shortlisted = 0, rejected = 0;
    for (const stored of batch) {
      const listing = await reclassify(ctx, stored);
      if (isAccessoryListing(listing.title)) { await ctx.rejectListing(owner, listing.id, 'an accessory or part, not the device'); rejected++; continue; }
      const avoided = avoidHit(company.orders, listing);
      if (avoided) { await ctx.rejectListing(owner, listing.id, avoidReason(avoided)); rejected++; continue; }
      if (listing.condition !== 'broken') continue; // re-read as working: the Appraiser's
      const flag = redFlag(listing.title, listing.description);
      if (flag) { await ctx.rejectListing(owner, listing.id, flag); rejected++; continue; }
      if (notTheDevice(listing.title, listing.product_type)) { await ctx.rejectListing(owner, listing.id, 'not the device itself (a part, accessory, lot or look-alike)'); rejected++; continue; }
      if (!listing.model) { await ctx.rejectListing(owner, listing.id, 'model not clear from the title'); rejected++; continue; }

      const repair = diagnose({ title: listing.title, description: listing.description, productType: listing.product_type, model: listing.model });
      if (!repair.ok) { await ctx.rejectListing(owner, listing.id, repair.reason); rejected++; continue; }

      // Worth = what a WORKING one resells for (comparables are working units)
      const value = await valueListing(ctx, owner, listing);
      if (!value || value.confidence === 'low') { await ctx.rejectListing(owner, listing.id, 'not enough working comparables to price the repaired unit'); rejected++; continue; }

      const deal = await shortlistIfProfitable(ctx, company, listing, {
        agent: 'fixer', value, extraCosts: repair.part_cost, minNet: company.min_net_repair,
        repair: { defect: repair.defect, part_cost: repair.part_cost, minutes: repair.minutes, difficulty: repair.difficulty },
      });
      if (deal) {
        shortlisted++;
        must(await ctx.db.from('compusam_listings').update({ kind: 'repair' }).eq('id', listing.id), 'mark repair');
      } else rejected++;
    }

    const today = ctx.todayStartIso();
    const brokenToday = await ctx.count('compusam_listings', q => q.eq('owner_id', owner).eq('condition', 'broken').neq('kind', 'comp').gte('first_seen_at', today));
    const easyToday = await ctx.count('compusam_appraisals', q => q.eq('owner_id', owner).eq('agent', 'fixer').gte('created_at', today));
    return {
      line: batch.length ? `Checked ${batch.length} broken listings: ${shortlisted} easy repairs` : 'Waiting for broken listings',
      stats: { broken_today: brokenToday, easy_repairs_today: easyToday },
    };
  },
};
