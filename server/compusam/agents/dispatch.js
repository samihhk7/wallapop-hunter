// DISPATCH — once sellers say yes, decides for each deal: pick it up or buy it with
// Wallapop shipping. Pickups close to each other become one run, in order, with a
// message per seller proposing a time.
import { logisticsFor, planRun, nextPickupSlot, formatSlot } from '../routing.js';
import { pickupMessage } from '../negotiation.js';
import { must } from '../context.js';

const BATCH_WAIT_HOURS = 6;     // wait this long for more pickups to group with
const LONE_PICKUP_SHIP_KM = 15; // a lone pickup further than this ships instead, if it can

export const dispatch = {
  name: 'dispatch',
  every: 120_000,
  startDelay: 45_000,
  async run(ctx, company) {
    const owner = company.owner_id;
    const waiting = must(await ctx.db.from('compusam_deals')
      .select('*, listing:compusam_listings!inner(*)')
      .eq('owner_id', owner).eq('status', 'accepted').is('logistics', null), 'load accepted deals') || [];
    if (waiting.length === 0) {
      const upcoming = must(await ctx.db.from('compusam_deals').select('id').eq('owner_id', owner).eq('logistics', 'pickup').eq('status', 'accepted'), 'load runs') || [];
      return { line: upcoming.length ? `${upcoming.length} pickup${upcoming.length > 1 ? 's' : ''} planned` : 'No pickups to plan', stats: { pickups_planned: upcoming.length } };
    }

    const pickups = [];
    let shipped = 0;
    for (const deal of waiting) {
      const l = deal.listing;
      const lg = logisticsFor(l, company);
      if (lg.mode === 'pickup') { pickups.push({ deal, l, km: lg.km }); continue; }
      if (lg.mode === 'ship') { await proposeShipping(ctx, owner, deal, l, lg.km, company); shipped++; continue; }
      await ctx.updateDeal(owner, deal.id, { logistics: 'manual' });
      await ctx.log(owner, 'dispatch', `“${l.title}” is ${lg.km ?? '?'} km away and the seller doesn't ship — arrange it yourself or let it go.`);
    }

    let planned = 0;
    if (pickups.length) {
      const oldestHours = Math.max(...pickups.map(p => (Date.now() - new Date(p.deal.updated_at).getTime()) / 3600000));
      const slot = nextPickupSlot();
      const slotSoon = slot.getTime() - Date.now() < 24 * 3600000;
      const lone = pickups.length === 1 ? pickups[0] : null;

      if (lone && lone.km > LONE_PICKUP_SHIP_KM && lone.l.allows_shipping) {
        await proposeShipping(ctx, owner, lone.deal, lone.l, lone.km, company, 'a lone trip that far costs more than shipping');
        shipped++;
      } else if (pickups.length >= 2 || oldestHours >= BATCH_WAIT_HOURS || slotSoon) {
        const home = { lat: company.home_lat, lng: company.home_lng };
        const plan = planRun(home, pickups.map(p => ({ id: p.deal.id, lat: p.l.lat, lng: p.l.lng, label: p.l.city || '', title: p.l.title, url: p.l.url })), slot);
        const shippingInstead = pickups.length * company.ship_buy_cost;
        const driveCost = pickups.length * company.pickup_cost;
        const stops = plan.order.map(s => ({
          deal_id: s.id, title: s.title, city: s.label, km: s.km, url: s.url,
          eta: s.eta.toISOString(), eta_label: formatSlot(s.eta),
          message: pickupMessage({ id: s.id, time: formatSlot(s.eta), meetingPoint: s.label }),
        }));
        const decision = await ctx.decide(owner, {
          kind: 'pickup_run', agent: 'dispatch',
          title: `Pickup run · ${stops.length} stop${stops.length > 1 ? 's' : ''} · ${formatSlot(plan.start)}`,
          summary: `${stops.map(s => s.city || '?').join(' → ')} · ${plan.totalKm} km · about ${Math.round(plan.minutes / 60 * 10) / 10} h. Shipping all of them instead: ~€${shippingInstead}.`,
          expectedNet: Math.max(0, shippingInstead - driveCost),
          payload: { start: plan.start.toISOString(), total_km: plan.totalKm, minutes: plan.minutes, stops, shipping_instead: shippingInstead },
        });
        for (const p of pickups) await ctx.updateDeal(owner, p.deal.id, { logistics: 'run_proposed', pickup_run_id: decision.id });
        await ctx.log(owner, 'dispatch', `Grouped ${stops.length} pickup${stops.length > 1 ? 's' : ''} into one run on ${formatSlot(plan.start)} (${plan.totalKm} km).`);
        planned = stops.length;
      }
    }

    return {
      line: planned ? `Planned a run with ${planned} stop${planned > 1 ? 's' : ''}` : shipped ? `${shipped} to buy with shipping` : `Holding ${pickups.length} pickup${pickups.length > 1 ? 's' : ''} to group`,
      stats: { waiting: pickups.length - planned, to_ship: shipped },
    };
  },
};

async function proposeShipping(ctx, owner, deal, l, km, company, why = null) {
  await ctx.decide(owner, {
    kind: 'ship', agent: 'dispatch', dealId: deal.id,
    title: `Buy with shipping: ${l.title}`,
    summary: `${l.city || 'Seller'}${km != null ? `, ${km} km away` : ''}. ${why ? why[0].toUpperCase() + why.slice(1) + '. ' : ''}Shipping + buyer protection ≈ €${company.ship_buy_cost}.`,
    payload: {
      listing: { url: l.url, title: l.title, city: l.city },
      message: '¡Genial! Te lo compro con envío por Wallapop ahora mismo, ¿vale?',
    },
  });
  await ctx.updateDeal(owner, deal.id, { logistics: 'ship_proposed' });
}
