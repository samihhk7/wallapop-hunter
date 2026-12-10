// Ledger's sums over the Empire Vault (vault_items). Pure functions.
// Vault dates are text ("01/04/2025" or "01-04-2025"); sold items have status SOLD.
import { productTypeOf, modelAndVariant } from './valuation.js';

export function parseVaultDate(s) {
  const m = String(s || '').match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (!m) return null;
  const d = new Date(Date.UTC(+m[3], +m[2] - 1, +m[1]));
  return Number.isNaN(d.getTime()) ? null : d;
}

export const vaultDate = (d = new Date()) =>
  new Intl.DateTimeFormat('es-ES', { timeZone: 'Europe/Madrid', day: '2-digit', month: '2-digit', year: 'numeric' }).format(d);

export const quarterOf = (d = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: 'numeric' }).formatToParts(d);
  const y = parts.find(p => p.type === 'year').value, m = +parts.find(p => p.type === 'month').value;
  return `${y}-Q${Math.ceil(m / 3)}`;
};

// Madrid calendar facts for "now"
export function monthInfo(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(now);
  const year = +parts.find(p => p.type === 'year').value;
  const month = +parts.find(p => p.type === 'month').value;
  const day = +parts.find(p => p.type === 'day').value;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { year, month, day, daysInMonth };
}

const isSold = (v) => String(v.status || '').toUpperCase() === 'SOLD';

// Profit for the current month. A sold item counts in the month of its sale when
// CompuSam recorded one (sold_at on the deal), otherwise in the month of its Vault date.
export function monthSummary(vaultItems, { goal, now = new Date(), soldDates = {} }) {
  const { year, month, day, daysInMonth } = monthInfo(now);
  let profit = 0, sales = 0, stockValue = 0, stockCount = 0;
  for (const v of vaultItems) {
    if (isSold(v)) {
      const d = soldDates[v.id] ? new Date(soldDates[v.id]) : parseVaultDate(v.date);
      if (d && d.getUTCFullYear() === year && d.getUTCMonth() + 1 === month) {
        profit += Number(v.profit) || 0;
        sales += 1;
      }
    } else {
      stockValue += (Number(v.purchase_price) || 0) + (Number(v.parts) || 0);
      stockCount += 1;
    }
  }
  const pace = day > 0 ? (profit / day) * daysInMonth : 0;
  const remaining = Math.max(0, goal - profit);
  return {
    goal, profit: Math.round(profit), sales, stockValue: Math.round(stockValue), stockCount,
    day, daysInMonth, pace: Math.round(pace), remaining: Math.round(remaining),
    onTrack: pace >= goal,
  };
}

// Average net per sold flip over all sold items with a profit, as a planning number
export function averageNet(vaultItems, fallback = 62) {
  const nets = vaultItems.filter(isSold).map(v => Number(v.profit)).filter(n => Number.isFinite(n) && n > 0);
  if (nets.length < 5) return fallback;
  return Math.round(nets.reduce((a, b) => a + b, 0) / nets.length);
}

// Which products actually make money: average profit and count per model, best first.
export function bestProducts(vaultItems, limit = 5) {
  const groups = new Map();
  for (const v of vaultItems.filter(isSold)) {
    const type = productTypeOf(v.description);
    const { model } = modelAndVariant(v.description, type);
    const key = model || (type !== 'generic' ? type : null);
    if (!key) continue;
    const g = groups.get(key) || { model: key, sold: 0, profit: 0 };
    g.sold += 1;
    g.profit += Number(v.profit) || 0;
    groups.set(key, g);
  }
  return [...groups.values()]
    .filter(g => g.sold >= 2)
    .map(g => ({ ...g, avgProfit: Math.round(g.profit / g.sold), profit: Math.round(g.profit) }))
    .sort((a, b) => b.profit - a.profit)
    .slice(0, limit);
}
