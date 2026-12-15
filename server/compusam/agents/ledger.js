// LEDGER — keeps the books: profit this month against the goal, pace, money tied
// up in stock, what the pipeline is worth, and which products really make money.
// Sends the morning summary at 07:30, the team-chat wrap-up at 21:00, and tidies
// old data once a day.
import { monthSummary, averageNet, bestProducts } from '../money.js';
import { must } from '../context.js';
import { dailyWrapUp } from '../chat.js';

const PIPELINE = ['offered', 'negotiating', 'accepted', 'ready', 'repairing', 'listed'];

export async function ledgerSnapshot(ctx, company) {
  const owner = company.owner_id;
  const vault = must(await ctx.db.from('vault_items')
    .select('id, description, date, status, profit, purchase_price, parts').eq('user_id', owner), 'load vault') || [];
  const sold = must(await ctx.db.from('compusam_deals').select('vault_item_id, sold_at')
    .eq('owner_id', owner).eq('status', 'sold').not('vault_item_id', 'is', null), 'load sold deals') || [];
  const soldDates = Object.fromEntries(sold.map(d => [d.vault_item_id, d.sold_at]));
  const summary = monthSummary(vault, { goal: Number(company.monthly_goal), soldDates });
  const pipeline = must(await ctx.db.from('compusam_deals').select('expected_net')
    .eq('owner_id', owner).in('status', PIPELINE), 'load pipeline') || [];
  const avgNet = averageNet(vault);
  return {
    ...summary,
    pipeline: Math.round(pipeline.reduce((a, d) => a + (Number(d.expected_net) || 0), 0)),
    pipelineDeals: pipeline.length,
    avgNet,
    flipsNeeded: Math.ceil(summary.remaining / avgNet),
    daysLeft: summary.daysInMonth - summary.day,
    best: bestProducts(vault),
  };
}

export function summaryText(s) {
  const lines = [
    `📊 ${s.day}/${s.daysInMonth}: €${s.profit} of €${s.goal} (${s.sales} sale${s.sales === 1 ? '' : 's'}).`,
    s.onTrack ? `On pace for €${s.pace} ✅` : `On pace for €${s.pace} — need ${s.flipsNeeded} more flip${s.flipsNeeded === 1 ? '' : 's'} at ~€${s.avgNet} in ${s.daysLeft} days.`,
    `Stock: €${s.stockValue} in ${s.stockCount} item${s.stockCount === 1 ? '' : 's'} · pipeline +€${s.pipeline} in ${s.pipelineDeals} deal${s.pipelineDeals === 1 ? '' : 's'}.`,
  ];
  if (s.best?.length) lines.push(`Best earners: ${s.best.slice(0, 3).map(b => `${b.model} (€${b.avgProfit} avg)`).join(', ')}.`);
  return lines.join('\n');
}

export const ledger = {
  name: 'ledger',
  every: 300_000,
  startDelay: 10_000,
  async run(ctx, company) {
    const owner = company.owner_id;
    const s = await ledgerSnapshot(ctx, company);

    // Morning close, once a day from 07:30 Madrid
    const now = new Date();
    const hm = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
    if (hm >= '07:30') {
      const done = await ctx.count('compusam_events', q => q.eq('owner_id', owner).eq('agent', 'ledger')
        .contains('data', { kind: 'daily_close' }).gte('created_at', ctx.todayStartIso(now)));
      if (!done) {
        const text = summaryText(s);
        await ctx.log(owner, 'ledger', text.replace(/^📊 /, 'Daily close: '), { kind: 'daily_close', ...s });
        await ctx.telegram?.send(company, text);
        // Housekeeping: old rejects and comparables, old log lines (free-tier database)
        const monthAgo = new Date(now - 30 * 86400000).toISOString();
        await ctx.db.from('compusam_listings').delete().eq('owner_id', owner).in('status', ['rejected', 'comp']).lt('last_seen_at', monthAgo);
        await ctx.db.from('compusam_events').delete().eq('owner_id', owner).lt('created_at', new Date(now - 60 * 86400000).toISOString());
      }
    }

    await dailyWrapUp(ctx, company, now).catch(e => console.error('[compusam] wrap-up failed:', e.message));

    return {
      line: `€${s.profit} of €${s.goal} · pace €${s.pace}`,
      stats: {
        profit: s.profit, goal: s.goal, pace: s.pace, remaining: s.remaining, sales: s.sales,
        stock_value: s.stockValue, stock_count: s.stockCount, pipeline: s.pipeline, pipeline_deals: s.pipelineDeals,
        avg_net: s.avgNet, flips_needed: s.flipsNeeded, days_left: s.daysLeft, day: s.day, days_in_month: s.daysInMonth,
        best: s.best,
      },
    };
  },
};
