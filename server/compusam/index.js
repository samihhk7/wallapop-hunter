// CompuSam — the company. Runs each employee on its own timer, for every company
// row (one per owner), and records a heartbeat per employee for the HQ desk.
//
// Turned on with COMPUSAM_ENABLED=true on the server. TELEGRAM_BOT_TOKEN adds the bot.
import { makeContext } from './context.js';
import { reclassifyAll } from './listings.js';
import { createTelegram } from './telegram.js';
import { scout } from './agents/scout.js';
import { appraiser } from './agents/appraiser.js';
import { fixer } from './agents/fixer.js';
import { closer } from './agents/closer.js';
import { dispatch } from './agents/dispatch.js';
import { lister } from './agents/lister.js';
import { ledger } from './agents/ledger.js';
import { inbox } from './inbox.js';

export const AGENTS = [scout, appraiser, fixer, closer, inbox, dispatch, lister, ledger];

// The context is created even when the agents are off, so the HQ desk's buttons
// (approve, "seller said yes", …) still work through the API.
export function createCompusam(db, { telegramToken = process.env.TELEGRAM_BOT_TOKEN, appUrl = process.env.FRONTEND_URL || '' } = {}) {
  const ctx = makeContext(db, { appUrl });
  ctx.telegram = createTelegram(telegramToken, { appUrl });
  return ctx;
}

// At startup: re-read every stored listing (candidates and price comparables)
// with the current rules, so a rule change also cleans the price data.
async function tidyListings(ctx) {
  for (const company of await ctx.companies()) {
    const changed = await reclassifyAll(ctx, company.owner_id);
    if (changed) await ctx.log(company.owner_id, 'appraiser', `Re-read stored listings with the latest rules: ${changed} reclassified (product or condition).`);
    console.log(`[compusam] reclassified ${changed} listings for ${company.owner_id}`);
  }
}

export function startCompusam(ctx) {
  tidyListings(ctx).catch(e => console.error('[compusam] tidy failed:', e.message));
  const running = new Set();
  for (const agent of AGENTS) {
    const tick = async () => {
      if (running.has(agent.name)) return; // previous run still going
      running.add(agent.name);
      try {
        for (const company of await ctx.companies()) {
          const owner = company.owner_id;
          const started = new Date().toISOString();
          if ((company.paused_agents || []).includes(agent.name)) {
            await ctx.status(owner, agent.name, { status_line: 'Paused by you', last_run_at: started });
            continue;
          }
          try {
            const result = await agent.run(ctx, company);
            await ctx.status(owner, agent.name, {
              ...(result?.line ? { status_line: result.line } : {}),
              ...(result?.stats ? { stats: result.stats } : {}),
              last_run_at: started, last_ok_at: new Date().toISOString(), last_error: null,
            });
          } catch (e) {
            console.error(`[compusam] ${agent.name} failed:`, e.message);
            await ctx.status(owner, agent.name, { last_run_at: started, last_error: String(e.message).slice(0, 500) });
          }
        }
      } catch (e) {
        console.error(`[compusam] ${agent.name} could not load companies:`, e.message);
      } finally {
        running.delete(agent.name);
      }
    };
    setTimeout(() => { tick(); setInterval(tick, agent.every); }, agent.startDelay ?? 5000);
  }
  ctx.telegram?.start(ctx);
  console.log(`[compusam] ${AGENTS.length} employees on shift${ctx.telegram ? ' + Telegram bot' : ' (no Telegram token)'}`);
}
