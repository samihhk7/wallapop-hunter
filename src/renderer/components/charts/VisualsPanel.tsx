import {
  AreaChart, Area, XAxis, YAxis, Tooltip, ResponsiveContainer,
  ScatterChart, Scatter, CartesianGrid, Cell,
} from 'recharts';

// Split into its own lazy-loaded chunk — recharts is heavy and the Visuals tab
// is one of the least-visited views (Grid/Table/Fresh are the everyday ones).
export default function VisualsPanel({ marketStats, filteredItems }: any) {
  return (
    <div className="grid grid-cols-2 grid-rows-2 gap-6 pb-10 h-full min-h-[800px]">

        {/* 1. TOP ROW (SPAN 2): THE ALPHA GRAPH */}
        <div className="bg-slate-800 p-5 rounded-xl border border-slate-700 flex flex-col col-span-2">
           <h3 className="text-sm font-bold text-slate-300 mb-2">🔥 The Alpha Graph (Views vs Price)</h3>
           <div className="flex-1 min-h-0">
               <ResponsiveContainer width="100%" height="100%">
                   <ScatterChart>
                       <CartesianGrid strokeDasharray="3 3" stroke="#334155" />
                       <XAxis type="number" dataKey="x" name="Views" stroke="#64748b" label={{ value: 'Views (Popularity)', position: 'insideBottom', offset: -5, fill: '#64748b', fontSize: 10 }} style={{fontSize: 10}} />
                       <YAxis type="number" dataKey="y" name="Price" unit="€" stroke="#64748b" label={{ value: 'Price (€)', angle: -90, position: 'insideLeft', fill: '#64748b', fontSize: 10 }} style={{fontSize: 10}} />
                       <Tooltip cursor={{ strokeDasharray: '3 3' }} content={({ active, payload }) => {
                           if (active && payload && payload.length) {
                             const d = payload[0].payload;
                             return (
                               <div className="bg-slate-900 border border-slate-700 p-3 rounded shadow-xl z-50">
                                 <p className="font-bold text-white text-xs mb-1">{d.name}</p>
                                 <div className="flex justify-between gap-4 text-xs"><span className="text-green-400 font-mono">{d.y} €</span><span className="text-blue-400 font-mono">{d.x} Views</span></div>
                                 <div className="mt-1 pt-1 border-t border-slate-700 text-[10px] text-slate-400">Score: <span className="text-white font-bold">{d.z}</span></div>
                               </div>
                             );
                           }
                           return null;
                       }} />
                       <Scatter name="Items" data={marketStats.demandScatter}>
                           {marketStats.demandScatter.map((entry: any, index: number) => (
                               <Cell key={`cell-${index}`} fill={entry.z >= 7.5 ? '#4ade80' : entry.z <= 3 ? '#ef4444' : '#f59e0b'} />
                           ))}
                       </Scatter>
                   </ScatterChart>
               </ResponsiveContainer>
           </div>
        </div>

        {/* 2. BOTTOM LEFT: PRICE BOX PLOT */}
       <div className="bg-slate-800 p-5 rounded-xl border border-slate-700 flex flex-col">
           <h3 className="text-sm font-bold text-slate-300 mb-2">📦 Price Distribution (Box Plot)</h3>
           <div className="flex-1 min-h-0 flex flex-col items-center justify-center p-4">
               {(() => {
                   if (!marketStats || filteredItems.length === 0) {
                       return <div className="text-slate-500 text-sm">No data</div>;
                   }

                   // Calculate box plot statistics
                   const prices = filteredItems
                       .map((i: any) => parseFloat(i.price.replace(/[^0-9,.]/g, '').replace(',', '.') || '0'))
                       .filter((p: number) => p > 0)
                       .sort((a: number, b: number) => a - b);

                   if (prices.length === 0) return <div className="text-slate-500 text-sm">No valid prices</div>;

                   const min = prices[0];
                   const max = prices[prices.length - 1];
                   const q1 = prices[Math.floor(prices.length * 0.25)];
                   const median = prices[Math.floor(prices.length * 0.5)];
                   const q3 = prices[Math.floor(prices.length * 0.75)];
                   const iqr = q3 - q1;

                   // Outlier detection
                   const lowerFence = q1 - 1.5 * iqr;
                   const upperFence = q3 + 1.5 * iqr;
                   const outliers = prices.filter((p: number) => p < lowerFence || p > upperFence);

                   // For visual scaling (wider visualization area)
                   const range = max - min || 1;
                   const leftMargin = 60;
                   const plotWidth = 450;
                   const scale = plotWidth / range;

                   const toX = (price: number) => ((price - min) * scale) + leftMargin;

                   return (
                       <div className="w-full">
                           <svg width="100%" height="220" viewBox="0 0 600 220" className="overflow-visible">
                               {/* Min/Max labels at top */}
                               <text x={toX(min)} y="15" fill="#94a3b8" fontSize="11" textAnchor="middle" fontWeight="500">
                                   Min: {min.toFixed(0)}€
                               </text>
                               <text x={toX(max)} y="15" fill="#94a3b8" fontSize="11" textAnchor="middle" fontWeight="500">
                                   Max: {max.toFixed(0)}€
                               </text>

                               {/* Left whisker */}
                               <line
                                   x1={toX(Math.max(min, lowerFence))} y1="100"
                                   x2={toX(q1)} y2="100"
                                   stroke="#475569" strokeWidth="2" strokeDasharray="4,4"
                               />
                               <line
                                   x1={toX(Math.max(min, lowerFence))} y1="85"
                                   x2={toX(Math.max(min, lowerFence))} y2="115"
                                   stroke="#475569" strokeWidth="2"
                               />

                               {/* Right whisker */}
                               <line
                                   x1={toX(q3)} y1="100"
                                   x2={toX(Math.min(max, upperFence))} y2="100"
                                   stroke="#475569" strokeWidth="2" strokeDasharray="4,4"
                               />
                               <line
                                   x1={toX(Math.min(max, upperFence))} y1="85"
                                   x2={toX(Math.min(max, upperFence))} y2="115"
                                   stroke="#475569" strokeWidth="2"
                               />

                               {/* Box (Q1 to Q3) - Gradient fill */}
                               <defs>
                                   <linearGradient id="boxGradient" x1="0%" y1="0%" x2="100%" y2="0%">
                                       <stop offset="0%" stopColor="#3b82f6" stopOpacity="0.4"/>
                                       <stop offset="100%" stopColor="#8b5cf6" stopOpacity="0.4"/>
                                   </linearGradient>
                               </defs>
                               <rect
                                   x={toX(q1)} y="60"
                                   width={toX(q3) - toX(q1)} height="80"
                                   fill="url(#boxGradient)"
                                   stroke="#3b82f6" strokeWidth="2.5"
                                   rx="4"
                               />

                               {/* Median line - thicker and more prominent */}
                               <line
                                   x1={toX(median)} y1="60"
                                   x2={toX(median)} y2="140"
                                   stroke="#22c55e" strokeWidth="4"
                               />

                               {/* Outliers - with glow effect */}
                               {outliers.slice(0, 15).map((price: number, i: number) => {
                                   const yPos = 100 + (Math.sin(i * 2.3) * 25); // Spread vertically
                                   return (
                                       <g key={i}>
                                           <circle
                                               cx={toX(price)} cy={yPos}
                                               r="5"
                                               fill="#ef4444"
                                               opacity="0.3"
                                           />
                                           <circle
                                               cx={toX(price)} cy={yPos}
                                               r="3"
                                               fill="#ef4444"
                                           />
                                       </g>
                                   );
                               })}

                               {/* Bottom labels - better spacing */}
                               <text x={toX(q1)} y="165" fill="#64748b" fontSize="10" textAnchor="middle">Q1</text>
                               <text x={toX(q1)} y="178" fill="#94a3b8" fontSize="12" fontWeight="600" textAnchor="middle">{q1.toFixed(0)}€</text>

                               <text x={toX(median)} y="165" fill="#22c55e" fontSize="10" textAnchor="middle">MEDIAN</text>
                               <text x={toX(median)} y="178" fill="#22c55e" fontSize="13" fontWeight="bold" textAnchor="middle">{median.toFixed(0)}€</text>

                               <text x={toX(q3)} y="165" fill="#64748b" fontSize="10" textAnchor="middle">Q3</text>
                               <text x={toX(q3)} y="178" fill="#94a3b8" fontSize="12" fontWeight="600" textAnchor="middle">{q3.toFixed(0)}€</text>

                               {/* Outlier warning */}
                               {outliers.length > 0 && (
                                   <g>
                                       <rect x="200" y="195" width="200" height="20" fill="#7f1d1d" fillOpacity="0.3" rx="10"/>
                                       <text x="300" y="209" fill="#fca5a5" fontSize="11" fontWeight="600" textAnchor="middle">
                                           ⚠️ {outliers.length} outlier{outliers.length > 1 ? 's' : ''} (likely scams/errors)
                                       </text>
                                   </g>
                               )}
                           </svg>

                           {/* Legend below */}
                           <div className="flex justify-center gap-6 mt-2 text-xs">
                               <div className="flex items-center gap-2">
                                   <div className="w-4 h-4 bg-blue-500/40 border-2 border-blue-500 rounded"></div>
                                   <span className="text-slate-400">IQR (50% of items)</span>
                               </div>
                               <div className="flex items-center gap-2">
                                   <div className="w-1 h-4 bg-green-500"></div>
                                   <span className="text-slate-400">Median Price</span>
                               </div>
                               <div className="flex items-center gap-2">
                                   <div className="w-3 h-3 bg-red-500 rounded-full"></div>
                                   <span className="text-slate-400">Outliers</span>
                               </div>
                           </div>
                       </div>
                   );
               })()}
           </div>
       </div>

        {/* 3. BOTTOM RIGHT: DROP ZONE */}
        <div className="bg-slate-800 p-5 rounded-xl border border-slate-700 flex flex-col">
           <h3 className="text-sm font-bold text-slate-300 mb-2">⏰ Drop Zone (Hourly Heatmap)</h3>
           <div className="flex-1 min-h-0">
               <ResponsiveContainer width="100%" height="100%">
                   <AreaChart data={marketStats.timeDistData}>
                       <defs><linearGradient id="colorCount" x1="0" y1="0" x2="0" y2="1"><stop offset="5%" stopColor="#f59e0b" stopOpacity={0.8}/><stop offset="95%" stopColor="#f59e0b" stopOpacity={0}/></linearGradient></defs>
                       <XAxis dataKey="name" stroke="#64748b" style={{fontSize:10}} />
                       <YAxis stroke="#64748b" style={{fontSize:10}} />
                       <Tooltip contentStyle={{backgroundColor: '#1e293b', border: 'none'}} />
                       <Area type="monotone" dataKey="count" stroke="#f59e0b" fillOpacity={1} fill="url(#colorCount)" />
                   </AreaChart>
               </ResponsiveContainer>
           </div>
        </div>
    </div>
  );
}
