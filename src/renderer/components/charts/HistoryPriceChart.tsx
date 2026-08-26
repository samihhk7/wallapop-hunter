import {
  AreaChart, Area, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid,
} from 'recharts';

// Split into its own lazy-loaded chunk — recharts is heavy and this chart only
// renders when a keyword folder with more than one scan log is selected.
export default function HistoryPriceChart({ scanLogs, selectedHistoryKeyword, history }: any) {
  const data = (() => {
    // Get scan logs for this keyword, sorted by time
    const logs = scanLogs
      .filter((l: any) => l.keyword === selectedHistoryKeyword)
      .sort((a: any, b: any) => a.timestamp - b.timestamp);

    // Calculate average price from history for each scan
    return logs.map((log: any) => {
      const itemsAtTime = Object.values(history).filter((h: any) =>
        h.keywords && h.keywords.includes(selectedHistoryKeyword) &&
        h.firstSeen && h.firstSeen <= log.timestamp
      );

      const avgPrice = itemsAtTime.length > 0
        ? itemsAtTime.reduce((sum: number, h: any) => sum + h.lastPrice, 0) / itemsAtTime.length
        : 0;

      return {
        date: new Date(log.timestamp).toLocaleDateString('en-GB', {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit'
        }),
        timestamp: log.timestamp,
        avgPrice: Math.round(avgPrice),
        itemCount: log.itemsFound,
        tooltip: new Date(log.timestamp).toLocaleString()
      };
    });
  })();

  return (
    <ResponsiveContainer width="100%" height="100%">
      <AreaChart data={data}>
        <defs>
          <linearGradient id="colorPrice" x1="0" y1="0" x2="0" y2="1">
            <stop offset="5%" stopColor="#3b82f6" stopOpacity={0.8}/>
            <stop offset="95%" stopColor="#3b82f6" stopOpacity={0.1}/>
          </linearGradient>
          <linearGradient id="colorCount" x1="0" y1="0" x2="0" y2="1">
            <stop offset="5%" stopColor="#22c55e" stopOpacity={0.6}/>
            <stop offset="95%" stopColor="#22c55e" stopOpacity={0.05}/>
          </linearGradient>
        </defs>
        <CartesianGrid strokeDasharray="3 3" stroke="#334155" />
        <XAxis
          dataKey="date"
          stroke="#64748b"
          style={{ fontSize: 10 }}
          angle={-45}
          textAnchor="end"
          height={80}
        />
        <YAxis
          yAxisId="left"
          stroke="#3b82f6"
          style={{ fontSize: 10 }}
          label={{ value: 'Avg Price (€)', angle: -90, position: 'insideLeft', fill: '#3b82f6', fontSize: 11 }}
        />
        <YAxis
          yAxisId="right"
          orientation="right"
          stroke="#22c55e"
          style={{ fontSize: 10 }}
          label={{ value: 'Items Found', angle: 90, position: 'insideRight', fill: '#22c55e', fontSize: 11 }}
        />
        <Tooltip
          contentStyle={{
            backgroundColor: '#1e293b',
            border: '1px solid #475569',
            borderRadius: '8px',
            fontSize: '12px'
          }}
          labelStyle={{ color: '#94a3b8', fontWeight: 'bold' }}
          formatter={(value, name) => {
            if (name === 'avgPrice') return [`${value}€`, 'Avg Price'];
            if (name === 'itemCount') return [value, 'Items'];
            return [value, name];
          }}
          labelFormatter={(label, payload) => {
            if (payload && payload[0]) {
              return (payload[0].payload as any).tooltip;
            }
            return label;
          }}
        />
        <Area
          yAxisId="left"
          type="monotone"
          dataKey="avgPrice"
          stroke="#3b82f6"
          strokeWidth={3}
          fill="url(#colorPrice)"
          name="avgPrice"
        />
        <Area
          yAxisId="right"
          type="monotone"
          dataKey="itemCount"
          stroke="#22c55e"
          strokeWidth={2}
          strokeDasharray="5 5"
          fill="url(#colorCount)"
          name="itemCount"
        />
      </AreaChart>
    </ResponsiveContainer>
  );
}
