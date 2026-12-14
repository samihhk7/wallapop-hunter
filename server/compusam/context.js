// What every agent gets: the database (service role — so EVERY query below filters
// by owner_id itself), the event log, heartbeats, decisions, and Telegram.

export function must({ data, error }, what) {
  if (error) throw new Error(`${what}: ${error.message}`);
  return data;
}

// Money the team has actually committed: deals a seller agreed to that aren't
// sold yet. Offers merely sent don't count — most sellers never say yes.
export const AGREED_DEALS = ['accepted', 'ready', 'repairing', 'listed'];
export async function agreedSpend(ctx, ownerId) {
  const rows = must(await ctx.db.from('compusam_deals').select('agreed_price, offer_price')
    .eq('owner_id', ownerId).in('status', AGREED_DEALS), 'load agreed deals') || [];
  return rows.reduce((a, d) => a + (Number(d.agreed_price ?? d.offer_price) || 0), 0);
}

export function makeContext(db, { telegram = null, appUrl = '' } = {}) {
  const ctx = {
    db,
    telegram,           // set later by index.js when a bot token exists
    appUrl,

    async companies() {
      return must(await db.from('compusam_company').select('*'), 'load companies') || [];
    },

    async company(ownerId) {
      return must(await db.from('compusam_company').select('*').eq('owner_id', ownerId).maybeSingle(), 'load company');
    },

    // The night-shift log
    async log(ownerId, agent, message, data = null) {
      const { error } = await db.from('compusam_events').insert({ owner_id: ownerId, agent, message, data });
      if (error) console.error('[compusam] log failed:', error.message);
    },

    async status(ownerId, agent, patch) {
      const { error } = await db.from('compusam_agent_status')
        .upsert({ owner_id: ownerId, agent, ...patch }, { onConflict: 'owner_id,agent' });
      if (error) console.error('[compusam] status failed:', error.message);
    },

    // Put something on your desk
    async decide(ownerId, d) {
      const row = must(await db.from('compusam_decisions').insert({
        owner_id: ownerId,
        kind: d.kind,
        agent: d.agent,
        deal_id: d.dealId ?? null,
        title: d.title,
        summary: d.summary ?? null,
        payload: d.payload ?? {},
        expected_net: d.expectedNet ?? null,
        expires_at: d.expiresAt ?? null,
      }).select().single(), 'create decision');
      return row;
    },

    async listing(ownerId, id) {
      return must(await db.from('compusam_listings').select('*').eq('owner_id', ownerId).eq('id', id).maybeSingle(), 'load listing');
    },

    async deal(ownerId, id) {
      return must(await db.from('compusam_deals').select('*').eq('owner_id', ownerId).eq('id', id).maybeSingle(), 'load deal');
    },

    async updateDeal(ownerId, id, patch) {
      must(await db.from('compusam_deals').update({ ...patch, updated_at: new Date().toISOString() })
        .eq('owner_id', ownerId).eq('id', id), 'update deal');
    },

    async rejectListing(ownerId, id, reason) {
      must(await db.from('compusam_listings').update({ status: 'rejected', reject_reason: reason })
        .eq('owner_id', ownerId).eq('id', id), 'reject listing');
    },

    // Start of "today" in Madrid, as an ISO string (for created_at >= today queries)
    todayStartIso(now = new Date()) {
      const madrid = new Date(now.toLocaleString('en-US', { timeZone: 'Europe/Madrid' }));
      const offset = madrid.getTime() - now.getTime();
      madrid.setHours(0, 0, 0, 0);
      return new Date(madrid.getTime() - offset).toISOString();
    },

    madridHour(now = new Date()) {
      return Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', hour: '2-digit', hour12: false }).format(now)) % 24;
    },

    async count(table, build) {
      const q = build(db.from(table).select('*', { count: 'exact', head: true }));
      const { count, error } = await q;
      if (error) throw new Error(`count ${table}: ${error.message}`);
      return count || 0;
    },
  };
  return ctx;
}
