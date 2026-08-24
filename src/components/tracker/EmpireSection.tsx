import { useState, useEffect, useMemo } from 'react';
import * as db from '../../lib/db';
import Dashboard from './Dashboard';
import {
  PlusCircle, Trash2, Check, X, TrendingUp, DollarSign,
  Package, BarChart2, Search, Upload
} from 'lucide-react';

// ── helpers ────────────────────────────────────────────────────────────

function getQuarter(dateStr: string) {
  if (!dateStr) return null;
  const m = dateStr.match(/(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})/);
  if (!m) { const d = new Date(dateStr); if (isNaN(d.getTime())) return null; const mo = d.getMonth(); return `${d.getFullYear()}-Q${Math.ceil((mo + 1) / 3)}`; }
  const mo = parseInt(m[2]) - 1;
  return `${m[3]}-Q${Math.ceil((mo + 1) / 3)}`;
}

function parsePrice(v: any) { return parseFloat(String(v).replace(',', '.')) || 0; }
function calcProfit(item: any) { return parsePrice(item.resellPrice || item.resell_price) - parsePrice(item.purchasePrice || item.purchase_price) - parsePrice(item.parts || 0); }

const STATUS_COLORS: Record<string, string> = {
  SOLD: 'bg-emerald-900/40 text-emerald-400 border border-emerald-700/50',
  PENDING: 'bg-slate-700 text-slate-300',
  MISSING: 'bg-red-900/40 text-red-400 border border-red-700/50',
};

// ── CSV parser ──────────────────────────────────────────────────────────

function parseCSV(csv: string): any[] {
  const lines = csv.split('\n').filter(l => l.trim());
  const headers = lines[0].split(',').map(h => h.trim().replace(/"/g, ''));
  const items: any[] = [];
  for (let i = 1; i < lines.length; i++) {
    const vals = lines[i].match(/(".*?"|[^,]+)(?=,|$)/g) || [];
    const row: any = {};
    headers.forEach((h, idx) => { row[h] = (vals[idx] || '').replace(/^"|"$/g, '').trim(); });
    if (!row.Description && !row.description) continue;
    const q = row.Quarter || row.quarter || getQuarter(row.Date || row.date) || '';
    items.push({
      description: row.Description || row.description || '',
      date: row.Date || row.date || '',
      quarter: q,
      units: parseInt(row.Units || row.units) || 1,
      purchasePrice: parsePrice(row.PurchasePrice || row.purchasePrice || row.Price || 0),
      parts: parsePrice(row.Parts || row.parts || 0),
      resellPrice: parsePrice(row.ResellPrice || row.resellPrice || row['Resell price'] || 0),
      profit: parsePrice(row.Profit || row.profit || 0),
      status: (row.Status || row.status || 'PENDING').toUpperCase(),
    });
  }
  return items;
}

// ── blank form ─────────────────────────────────────────────────────────

const blankForm = () => ({
  description: '', purchasePrice: '', parts: '', resellPrice: '',
  status: 'PENDING', date: new Date().toLocaleDateString('es-ES').replace(/\//g, '-'), units: '1',
});

// ── component ──────────────────────────────────────────────────────────

export default function EmpireSection() {
  const [investments, setInvestments] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [quarter, setQuarter] = useState('ALL');
  const [form, setForm] = useState(blankForm());
  const [showForm, setShowForm] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [importingCSV, setImportingCSV] = useState(false);

  // ── load ─────────────────────────────────────────────────────────────
  useEffect(() => {
    const load = async () => {
      setLoading(true);
      let items = await db.loadVaultItems();

      if (items.length === 0) {
        // Auto-import from bundled CSV on first launch
        try {
          setImportingCSV(true);
          const res = await fetch('/INVESTMENTSXMAIN.csv');
          if (res.ok) {
            const csv = await res.text();
            const parsed = parseCSV(csv);
            if (parsed.length > 0) {
              await db.saveVaultItems(parsed);
              items = await db.loadVaultItems();
            }
          }
        } catch (e) { console.warn('CSV import failed', e); }
        finally { setImportingCSV(false); }
      }

      setInvestments(items);
      setLoading(false);
    };
    load();
  }, []);

  // ── derived ──────────────────────────────────────────────────────────
  const quarters = useMemo(() => {
    const s = new Set(investments.map(i => i.quarter).filter(Boolean));
    return ['ALL', ...Array.from(s).sort().reverse()];
  }, [investments]);

  const visible = useMemo(() => investments.filter(i => {
    if (quarter !== 'ALL' && i.quarter !== quarter) return false;
    if (search && !i.description?.toLowerCase().includes(search.toLowerCase())) return false;
    return true;
  }), [investments, quarter, search]);

  const stats = useMemo(() => {
    const src = quarter === 'ALL' ? investments : investments.filter(i => i.quarter === quarter);
    const sold = src.filter(i => (i.status || '').toUpperCase() === 'SOLD');
    return {
      invested: src.reduce((s, i) => s + (parsePrice(i.purchasePrice) + parsePrice(i.parts)) * (parseInt(i.units) || 1), 0),
      value: src.reduce((s, i) => s + parsePrice(i.resellPrice) * (parseInt(i.units) || 1), 0),
      profit: src.reduce((s, i) => s + parsePrice(i.profit) * (parseInt(i.units) || 1), 0),
      realised: sold.reduce((s, i) => s + parsePrice(i.profit) * (parseInt(i.units) || 1), 0),
      items: src.length,
      soldItems: sold.length,
    };
  }, [investments, quarter]);

  // ── handlers ─────────────────────────────────────────────────────────
  const save = async () => {
    if (!form.description || !form.purchasePrice || !form.resellPrice) return alert('Fill in description, buy price, and resell price.');
    const q = getQuarter(form.date) || quarter;
    const profit = parsePrice(form.resellPrice) - parsePrice(form.purchasePrice) - parsePrice(form.parts);
    const item = { ...form, quarter: q, profit };

    if (editId) {
      await db.updateVaultItem(editId, item);
      setInvestments(prev => prev.map(i => i.id === editId ? { ...i, ...item } : i));
    } else {
      const created = await db.insertVaultItem(item);
      if (created) setInvestments(prev => [created, ...prev]);
    }
    setForm(blankForm()); setShowForm(false); setEditId(null);
  };

  const startEdit = (item: any) => {
    setForm({
      description: item.description || '',
      purchasePrice: String(item.purchasePrice || item.purchase_price || ''),
      parts: String(item.parts || ''),
      resellPrice: String(item.resellPrice || item.resell_price || ''),
      status: (item.status || 'PENDING').toUpperCase(),
      date: item.date || '',
      units: String(item.units || 1),
    });
    setEditId(item.id);
    setShowForm(true);
  };

  const remove = async (item: any) => {
    if (!confirm(`Delete "${item.description}"?`)) return;
    await db.deleteVaultItem(item.id);
    setInvestments(prev => prev.filter(i => i.id !== item.id));
  };

  const toggleStatus = async (item: any) => {
    const next = (item.status || '').toUpperCase() === 'SOLD' ? 'PENDING' : 'SOLD';
    await db.updateVaultItem(item.id, { status: next });
    setInvestments(prev => prev.map(i => i.id === item.id ? { ...i, status: next } : i));
  };

  const handleCSVUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]; if (!file) return;
    const reader = new FileReader();
    reader.onload = async (ev) => {
      const parsed = parseCSV(ev.target?.result as string);
      if (!parsed.length) return alert('No data found in CSV.');
      setImportingCSV(true);
      await db.saveVaultItems(parsed);
      const items = await db.loadVaultItems();
      setInvestments(items);
      setImportingCSV(false);
      alert(`Imported ${parsed.length} items.`);
    };
    reader.readAsText(file);
  };

  if (loading) return (
    <div className="flex items-center justify-center h-full bg-slate-900 text-slate-400">
      {importingCSV ? 'Importing your CSV data...' : 'Loading...'}
    </div>
  );

  return (
    <div className="flex h-full bg-slate-900 overflow-hidden">

      {/* ── LEFT PANEL: MANAGEMENT ───────────────────────────────── */}
      <div className="flex flex-col w-[62%] border-r border-slate-700 overflow-hidden">

        {/* Header */}
        <div className="px-6 py-4 bg-slate-800 border-b border-slate-700 flex items-center justify-between">
          <div>
            <h2 className="text-xl font-bold text-white">Inventory</h2>
            <p className="text-xs text-slate-400 mt-0.5">{visible.length} items · {stats.soldItems} sold</p>
          </div>
          <div className="flex items-center gap-3">
            {/* CSV upload */}
            <label className="flex items-center gap-2 px-3 py-2 bg-slate-700 hover:bg-slate-600 rounded-lg text-slate-300 text-xs font-medium cursor-pointer transition">
              <Upload className="w-3.5 h-3.5" />
              Import CSV
              <input type="file" accept=".csv" className="hidden" onChange={handleCSVUpload} />
            </label>
            <button
              onClick={() => { setShowForm(v => !v); setEditId(null); setForm(blankForm()); }}
              className="flex items-center gap-2 px-4 py-2 bg-emerald-600 hover:bg-emerald-500 rounded-lg text-white text-sm font-bold transition"
            >
              <PlusCircle className="w-4 h-4" />
              Add
            </button>
          </div>
        </div>

        {/* Add / Edit form */}
        {showForm && (
          <div className="bg-slate-800/60 border-b border-slate-700 px-6 py-4">
            <div className="grid grid-cols-2 gap-3 mb-3">
              <input className="col-span-2 bg-slate-700 rounded-lg px-3 py-2 text-sm text-white placeholder-slate-500 border border-slate-600 focus:border-emerald-500 outline-none" placeholder="Description *" value={form.description} onChange={e => setForm(f => ({...f, description: e.target.value}))} />
              <input className="bg-slate-700 rounded-lg px-3 py-2 text-sm text-white placeholder-slate-500 border border-slate-600 focus:border-emerald-500 outline-none" placeholder="Buy price € *" type="number" value={form.purchasePrice} onChange={e => setForm(f => ({...f, purchasePrice: e.target.value}))} />
              <input className="bg-slate-700 rounded-lg px-3 py-2 text-sm text-white placeholder-slate-500 border border-slate-600 focus:border-emerald-500 outline-none" placeholder="Parts/repairs €" type="number" value={form.parts} onChange={e => setForm(f => ({...f, parts: e.target.value}))} />
              <input className="bg-slate-700 rounded-lg px-3 py-2 text-sm text-white placeholder-slate-500 border border-slate-600 focus:border-emerald-500 outline-none" placeholder="Resell price € *" type="number" value={form.resellPrice} onChange={e => setForm(f => ({...f, resellPrice: e.target.value}))} />
              <input className="bg-slate-700 rounded-lg px-3 py-2 text-sm text-white placeholder-slate-500 border border-slate-600 focus:border-emerald-500 outline-none" placeholder="Date (DD-MM-YYYY)" value={form.date} onChange={e => setForm(f => ({...f, date: e.target.value}))} />
              <input className="bg-slate-700 rounded-lg px-3 py-2 text-sm text-white placeholder-slate-500 border border-slate-600 focus:border-emerald-500 outline-none" placeholder="Units" type="number" min="1" value={form.units} onChange={e => setForm(f => ({...f, units: e.target.value}))} />
              <select className="bg-slate-700 rounded-lg px-3 py-2 text-sm text-white border border-slate-600 focus:border-emerald-500 outline-none" value={form.status} onChange={e => setForm(f => ({...f, status: e.target.value}))}>
                <option>PENDING</option>
                <option>SOLD</option>
                <option>MISSING</option>
              </select>
            </div>
            {form.purchasePrice && form.resellPrice && (
              <div className={`text-xs font-semibold mb-3 ${calcProfit(form) >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                Estimated profit: €{(parsePrice(form.resellPrice) - parsePrice(form.purchasePrice) - parsePrice(form.parts)).toFixed(0)}
                &nbsp;·&nbsp;Quarter: {getQuarter(form.date) || '—'}
              </div>
            )}
            <div className="flex gap-2">
              <button onClick={save} className="flex items-center gap-2 px-4 py-2 bg-emerald-600 hover:bg-emerald-500 rounded-lg text-white text-sm font-bold transition"><Check className="w-4 h-4" />{editId ? 'Update' : 'Save'}</button>
              <button onClick={() => { setShowForm(false); setEditId(null); setForm(blankForm()); }} className="px-4 py-2 bg-slate-700 hover:bg-slate-600 rounded-lg text-slate-300 text-sm transition"><X className="w-4 h-4" /></button>
            </div>
          </div>
        )}

        {/* Filters */}
        <div className="px-6 py-3 bg-slate-900 border-b border-slate-700 flex items-center gap-3">
          <div className="relative flex-1 max-w-xs">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-500" />
            <input className="w-full bg-slate-800 rounded-lg pl-9 pr-3 py-2 text-sm text-white placeholder-slate-500 border border-slate-700 outline-none focus:border-slate-500" placeholder="Filter..." value={search} onChange={e => setSearch(e.target.value)} />
          </div>
          <div className="flex items-center gap-1.5 overflow-x-auto">
            {quarters.map(q => (
              <button key={q} onClick={() => setQuarter(q)} className={`px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition ${quarter === q ? 'bg-blue-600 text-white' : 'bg-slate-800 text-slate-400 hover:text-white hover:bg-slate-700'}`}>{q}</button>
            ))}
          </div>
        </div>

        {/* Table */}
        <div className="flex-1 overflow-y-auto">
          <table className="w-full text-left text-sm">
            <thead className="sticky top-0 bg-slate-900 z-10 text-xs text-slate-500 uppercase">
              <tr>
                <th className="px-4 py-3 font-medium">Item</th>
                <th className="px-3 py-3 font-medium text-right">Buy</th>
                <th className="px-3 py-3 font-medium text-right">Sell</th>
                <th className="px-3 py-3 font-medium text-right">Profit</th>
                <th className="px-3 py-3 font-medium">Status</th>
                <th className="px-3 py-3 font-medium">Quarter</th>
                <th className="px-3 py-3"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800">
              {visible.map((item, idx) => {
                const p = parsePrice(item.profit) * (parseInt(item.units) || 1);
                const status = (item.status || 'PENDING').toUpperCase();
                return (
                  <tr key={item.id || idx} className="hover:bg-slate-800/50 transition group">
                    <td className="px-4 py-3 text-slate-200 max-w-[260px]">
                      <div className="truncate font-medium">{item.description}</div>
                      {parseInt(item.units) > 1 && <div className="text-xs text-slate-500">×{item.units} units</div>}
                    </td>
                    <td className="px-3 py-3 text-right text-slate-400 tabular-nums">€{parsePrice(item.purchasePrice).toFixed(0)}</td>
                    <td className="px-3 py-3 text-right text-slate-300 tabular-nums">€{parsePrice(item.resellPrice).toFixed(0)}</td>
                    <td className={`px-3 py-3 text-right font-bold tabular-nums ${p >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                      {p >= 0 ? '+' : ''}€{p.toFixed(0)}
                    </td>
                    <td className="px-3 py-3">
                      <button onClick={() => toggleStatus(item)} className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase ${STATUS_COLORS[status] || STATUS_COLORS.PENDING}`}>
                        {status}
                      </button>
                    </td>
                    <td className="px-3 py-3 text-slate-500 text-xs">{item.quarter}</td>
                    <td className="px-3 py-3">
                      <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition">
                        <button onClick={() => startEdit(item)} className="p-1.5 rounded hover:bg-slate-700 text-slate-400 hover:text-white transition">✏️</button>
                        <button onClick={() => remove(item)} className="p-1.5 rounded hover:bg-red-900/40 text-slate-400 hover:text-red-400 transition"><Trash2 className="w-3.5 h-3.5" /></button>
                      </div>
                    </td>
                  </tr>
                );
              })}
              {visible.length === 0 && (
                <tr><td colSpan={7} className="text-center py-16 text-slate-600">No items found</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* ── RIGHT PANEL: ANALYTICS ───────────────────────────────── */}
      <div className="flex flex-col w-[38%] overflow-hidden bg-slate-900">

        {/* Stats cards */}
        <div className="p-4 border-b border-slate-700">
          <h2 className="text-sm font-bold text-slate-400 uppercase tracking-wider mb-3">Analytics · {quarter}</h2>
          <div className="grid grid-cols-2 gap-3">
            <StatCard icon={<DollarSign className="w-4 h-4"/>} label="Invested" value={`€${stats.invested.toFixed(0)}`} color="blue" />
            <StatCard icon={<Package className="w-4 h-4"/>} label="Portfolio value" value={`€${stats.value.toFixed(0)}`} color="purple" />
            <StatCard icon={<TrendingUp className="w-4 h-4"/>} label="Realised profit" value={`€${stats.realised.toFixed(0)}`} color="emerald" />
            <StatCard icon={<BarChart2 className="w-4 h-4"/>} label="Expected profit" value={`€${stats.profit.toFixed(0)}`} color="amber" />
          </div>
          <div className="mt-3 flex items-center gap-4 text-xs text-slate-500">
            <span>{stats.items} items total</span>
            <span>·</span>
            <span className="text-emerald-500">{stats.soldItems} sold</span>
            <span>·</span>
            <span className="text-amber-500">{stats.items - stats.soldItems} pending</span>
          </div>
        </div>

        {/* Charts */}
        <div className="flex-1 overflow-y-auto p-2 bg-white">
          <Dashboard
            investments={quarter === 'ALL' ? investments : investments.filter(i => i.quarter === quarter)}
            calculateTotalSummary={() => ({
              totalInvested: stats.invested,
              totalItems: stats.items,
              totalUnits: investments.reduce((s, i) => s + (parseInt(i.units) || 1), 0),
              totalValue: stats.value,
              actualProfit: stats.realised,
              totalProfit: stats.profit,
              soldUnits: investments.filter(i => (i.status||'').toUpperCase() === 'SOLD').reduce((s, i) => s + (parseInt(i.units) || 1), 0),
            })}
            goBack={() => {}}
          />
        </div>
      </div>
    </div>
  );
}

// ── small stat card ────────────────────────────────────────────────────

const COLOR_MAP: Record<string, string> = {
  blue: 'bg-blue-900/30 text-blue-400 border-blue-800/50',
  purple: 'bg-purple-900/30 text-purple-400 border-purple-800/50',
  emerald: 'bg-emerald-900/30 text-emerald-400 border-emerald-800/50',
  amber: 'bg-amber-900/30 text-amber-400 border-amber-800/50',
};

function StatCard({ icon, label, value, color }: { icon: React.ReactNode; label: string; value: string; color: string }) {
  return (
    <div className={`rounded-xl border p-3 ${COLOR_MAP[color]}`}>
      <div className="flex items-center gap-2 mb-1 opacity-70">{icon}<span className="text-xs font-medium uppercase tracking-wide">{label}</span></div>
      <div className="text-xl font-bold text-white">{value}</div>
    </div>
  );
}
