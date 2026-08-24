import React, { useMemo } from 'react';
import {
  LineChart,
  Line,
  BarChart,
  Bar,
  PieChart,
  Pie,
  Cell,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer
} from 'recharts';
import { ArrowLeft, TrendingUp, DollarSign, ShoppingBag, CheckCircle, Layers } from 'lucide-react';

// Colors for charts
const COLORS = ['#0088FE', '#00C49F', '#FFBB28', '#FF8042', '#8884d8', '#82ca9d', '#FF6B6B', '#4ECDC4'];
const PROFIT_COLOR = '#10B981'; // Green
const INVESTMENT_COLOR = '#3B82F6'; // Blue
const RESELL_COLOR = '#8B5CF6'; // Purple
const UNITS_COLOR = '#F97316'; // Orange

// Helper function to parse European date formats (DD/MM/YYYY or DD-MM-YYYY)
const parseEuropeanDate = (dateStr) => {
  if (!dateStr) return null;

  try {
    // Handle European format (DD/MM/YYYY or DD-MM-YYYY)
    const europeanFormat = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/;
    const match = dateStr.match(europeanFormat);

    if (match) {
      const day = parseInt(match[1]);
      const month = parseInt(match[2]);
      const year = parseInt(match[3]);

      // Always assume European format (DD/MM/YYYY)
      // Validate day and month ranges
      if (day >= 1 && day <= 31 && month >= 1 && month <= 12) {
        // Create date object (month is 0-indexed in JavaScript)
        const dateObj = new Date(year, month - 1, day);

        // Verify the date is valid (handles cases like 31/02/2024)
        if (dateObj.getDate() === day && dateObj.getMonth() === (month - 1) && dateObj.getFullYear() === year) {
          return dateObj;
        }
      }
    }

    // Fallback: try to parse as-is but only if it looks like a reasonable date
    const fallbackDate = new Date(dateStr);
    if (!isNaN(fallbackDate.getTime()) && fallbackDate.getFullYear() > 1900) {
      return fallbackDate;
    }

    return null;
  } catch (err) {
    console.warn(`Failed to parse date: ${dateStr}`, err);
    return null;
  }
};

// Helper function to get quarter sort value for proper chronological ordering
const getQuarterSortValue = (quarterStr) => {
  const match = quarterStr.match(/^(\d{4})-Q([1-4])$/);
  if (match) {
    const year = parseInt(match[1]);
    const quarter = parseInt(match[2]);
    return year * 10 + quarter;
  }
  return 0;
};

const Dashboard = ({ investments, goBack, calculateTotalSummary, darkMode = false }) => {
  // Process data for monthly profit chart (all time, not just current year)
  const monthlyProfitData = useMemo(() => {
    // Map to store data by year-month
    const yearMonthData = {};

    // Aggregate data by year-month
    investments.forEach(item => {
      try {
        // Parse the date using European format
        const dateObj = parseEuropeanDate(item.date);

        // Skip if date is invalid
        if (!dateObj) {
          console.warn(`Invalid date skipped: ${item.date}`);
          return;
        }

        // Create year-month key
        const year = dateObj.getFullYear();
        const month = dateObj.getMonth();
        const yearMonthKey = `${year}-${month.toString().padStart(2, '0')}`;

        // Get display month name
        const monthName = dateObj.toLocaleDateString('en-US', { month: 'short', year: 'numeric' });

        // Initialize if needed
        if (!yearMonthData[yearMonthKey]) {
          yearMonthData[yearMonthKey] = {
            month: monthName,
            yearMonth: yearMonthKey,
            profit: 0,
            investment: 0,
            resellValue: 0,
            count: 0,
            sortValue: year * 100 + month
          };
        }

        // Parse numeric values safely
        const profit = parseFloat(item.profit) || 0;
        const purchasePrice = parseFloat(item.purchasePrice) || 0;
        const partsPrice = parseFloat(item.parts) || 0;
        const resellPrice = parseFloat(item.resellPrice) || 0;
        const units = parseInt(item.units) || 1;

        // Add to monthly data
        yearMonthData[yearMonthKey].profit += profit * units;
        yearMonthData[yearMonthKey].investment += (purchasePrice + partsPrice) * units;
        yearMonthData[yearMonthKey].resellValue += resellPrice * units;
        yearMonthData[yearMonthKey].count += 1;
      } catch (err) {
        console.error('Error processing date:', item.date, err);
      }
    });

    // Convert to array and sort by year-month
    return Object.values(yearMonthData).sort((a, b) => {
      return a.sortValue - b.sortValue;
    });
  }, [investments]);

  // Process data for quarterly chart
  const quarterlyData = useMemo(() => {
    const quarterMap = {};

    investments.forEach(item => {
      const quarter = item.quarter;
      if (!quarter) return;

      if (!quarterMap[quarter]) {
        quarterMap[quarter] = {
          quarter,
          profit: 0,
          investment: 0,
          resellValue: 0,
          count: 0,
          sold: 0,
          pending: 0,
          actualProfit: 0, // Only for sold items
          actualValue: 0   // Only for sold items
        };
      }

      // Parse numeric values safely
      const profit = parseFloat(item.profit) || 0;
      const purchasePrice = parseFloat(item.purchasePrice) || 0;
      const partsPrice = parseFloat(item.parts) || 0;
      const resellPrice = parseFloat(item.resellPrice) || 0;
      const units = parseInt(item.units) || 1;

      // Add to quarterly data (total expected values)
      quarterMap[quarter].profit += profit * units;
      quarterMap[quarter].investment += (purchasePrice + partsPrice) * units;
      quarterMap[quarter].resellValue += resellPrice * units;
      quarterMap[quarter].count += 1;

      // Count status and track actual values for sold items only
      const status = item.status || 'Pending';
      if (status.toUpperCase() === 'SOLD') {
        quarterMap[quarter].sold += 1;
        quarterMap[quarter].actualProfit += profit * units;
        quarterMap[quarter].actualValue += resellPrice * units;
      } else {
        quarterMap[quarter].pending += 1;
      }
    });

    // Convert to array and sort by quarter chronologically
    return Object.values(quarterMap).sort((a, b) => {
      return getQuarterSortValue(a.quarter) - getQuarterSortValue(b.quarter);
    });
  }, [investments]);

  // Process data for status pie chart (by units, not items)
  const statusData = useMemo(() => {
    const statuses = {};

    investments.forEach(item => {
      const status = item.status || 'Pending';
      const units = parseInt(item.units) || 1;

      if (!statuses[status]) {
        statuses[status] = {
          name: status,
          value: 0
        };
      }
      statuses[status].value += units;
    });

    // Return units-based status data, sorted by value
    return Object.values(statuses)
      .sort((a, b) => b.value - a.value);
  }, [investments]);

  // Calculate top categories/items by profit
  const topProfitItems = useMemo(() => {
    const items = [...investments]
      .map(item => ({
        ...item,
        totalProfit: (parseFloat(item.profit) || 0) * (parseInt(item.units) || 1),
        fullDescription: item.description || 'Unknown Item'
      }))
      .filter(item => item.totalProfit > 0) // Only show profitable items
      .sort((a, b) => b.totalProfit - a.totalProfit)
      .slice(0, 8) // Show top 8
      .map(item => ({
        name: item.fullDescription.length > 25
          ? item.fullDescription.substring(0, 25) + '...'
          : item.fullDescription,
        profit: item.totalProfit,
        units: parseInt(item.units) || 1,
        status: item.status || 'Pending'
      }));

    return items;
  }, [investments]);

  // Calculate profit margin by category (improved categorization)
  const profitMarginByCategory = useMemo(() => {
    const categoryMap = {};

    investments.forEach(item => {
      if (!item.description) return;

      // Improved category extraction
      let category = 'Other';
      const description = item.description.toLowerCase();

      // Define category keywords
      if (description.includes('macbook') || description.includes('mac')) {
        category = 'MacBook';
      } else if (description.includes('iphone')) {
        category = 'iPhone';
      } else if (description.includes('ipad')) {
        category = 'iPad';
      } else if (description.includes('surface')) {
        category = 'Surface';
      } else if (description.includes('dell')) {
        category = 'Dell';
      } else if (description.includes('hp')) {
        category = 'HP';
      } else if (description.includes('lenovo')) {
        category = 'Lenovo';
      } else if (description.includes('asus')) {
        category = 'ASUS';
      } else if (description.includes('rtx') || description.includes('gpu')) {
        category = 'Graphics Cards';
      } else {
        // Fallback to first word
        const firstWord = item.description.split(' ')[0];
        if (firstWord && firstWord.length > 2) {
          category = firstWord.charAt(0).toUpperCase() + firstWord.slice(1).toLowerCase();
        }
      }

      if (!categoryMap[category]) {
        categoryMap[category] = {
          category,
          investment: 0,
          profit: 0,
          units: 0,
          count: 0
        };
      }

      const units = parseInt(item.units) || 1;
      const purchasePrice = parseFloat(item.purchasePrice) || 0;
      const partsPrice = parseFloat(item.parts) || 0;

      categoryMap[category].investment += (purchasePrice + partsPrice) * units;
      categoryMap[category].profit += (parseFloat(item.profit) || 0) * units;
      categoryMap[category].units += units;
      categoryMap[category].count += 1;
    });

    // Calculate margins and convert to array
    return Object.values(categoryMap)
      .filter(cat => cat.investment > 0)
      .map(cat => ({
        ...cat,
        margin: cat.investment > 0 ? (cat.profit / cat.investment * 100).toFixed(1) : '0.0'
      }))
      .sort((a, b) => b.profit - a.profit)
      .slice(0, 8); // Show top 8 categories
  }, [investments]);

  // Custom tooltip for charts - Updated for dark mode
  const CustomTooltip = ({ active, payload, label }) => {
    if (active && payload && payload.length) {
      return (
        <div className={`p-3 border rounded shadow-md transition-colors duration-200 ${darkMode
            ? 'bg-gray-800 border-gray-600'
            : 'bg-white border-gray-200'
          }`}>
          <p className={`font-medium transition-colors duration-200 ${darkMode ? 'text-gray-200' : 'text-gray-900'
            }`}>{label}</p>
          {payload.map((entry, index) => (
            <p key={index} style={{ color: entry.color }} className="text-sm">
              {entry.name}: {typeof entry.value === 'number' ? entry.value.toFixed(2) : entry.value}
              {entry.name === 'Units' ? '' : '€'}
            </p>
          ))}
        </div>
      );
    }
    return null;
  };

  // Summary data
  const summary = calculateTotalSummary();

  return (
    <div className={`w-full max-w-7xl mx-auto p-4 space-y-6 transition-colors duration-200 ${darkMode ? 'bg-gray-900' : ''
      }`}>
      {/* Header with back button */}
      <div className="flex items-center mb-4">
        <button
          className={`inline-flex items-center mr-4 px-3 py-2 border rounded-md text-sm font-medium transition-colors duration-200 ${darkMode
              ? 'border-gray-600 text-gray-300 bg-gray-700 hover:bg-gray-600'
              : 'border-gray-300 text-gray-700 bg-white hover:bg-gray-50'
            }`}
          onClick={goBack}
        >
          <ArrowLeft className="h-4 w-4 mr-1" />
          Back to Investments
        </button>
        <h1 className={`text-2xl font-bold transition-colors duration-200 ${darkMode ? 'text-white' : 'text-gray-900'
          }`}>Investment Analytics Dashboard</h1>
      </div>

      {/* Summary cards */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <div className={`p-4 rounded-lg shadow transition-colors duration-200 ${darkMode ? 'bg-gray-800' : 'bg-white'
          }`}>
          <div className="flex items-center">
            <div className="rounded-full bg-blue-100 p-3 mr-4">
              <ShoppingBag className="h-6 w-6 text-blue-600" />
            </div>
            <div>
              <h2 className={`text-sm font-medium transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                }`}>Total Investments</h2>
              <div className={`text-2xl font-bold transition-colors duration-200 ${darkMode ? 'text-white' : 'text-gray-900'
                }`}>€{summary.totalInvested.toFixed(2)}</div>
              <p className={`text-xs transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                }`}>{summary.totalItems} items ({summary.totalUnits} units)</p>
            </div>
          </div>
        </div>

        <div className={`p-4 rounded-lg shadow transition-colors duration-200 ${darkMode ? 'bg-gray-800' : 'bg-white'
          }`}>
          <div className="flex items-center">
            <div className="rounded-full bg-purple-100 p-3 mr-4">
              <DollarSign className="h-6 w-6 text-purple-600" />
            </div>
            <div>
              <h2 className={`text-sm font-medium transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                }`}>Expected Value</h2>
              <div className={`text-2xl font-bold transition-colors duration-200 ${darkMode ? 'text-white' : 'text-gray-900'
                }`}>€{summary.totalValue.toFixed(2)}</div>
              <p className={`text-xs transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                }`}>Portfolio expected value</p>
            </div>
          </div>
        </div>

        <div className={`p-4 rounded-lg shadow transition-colors duration-200 ${darkMode ? 'bg-gray-800' : 'bg-white'
          }`}>
          <div className="flex items-center">
            <div className="rounded-full bg-green-100 p-3 mr-4">
              <TrendingUp className="h-6 w-6 text-green-600" />
            </div>
            <div>
              <h2 className={`text-sm font-medium transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                }`}>Realized Profit</h2>
              <div className={`text-2xl font-bold transition-colors duration-200 ${darkMode ? 'text-white' : 'text-gray-900'
                }`}>€{summary.actualProfit.toFixed(2)}</div>
              <p className={`text-xs transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                }`}>
                Expected: €{summary.totalProfit.toFixed(2)}
                {summary.totalInvested > 0 && ` (${(summary.totalProfit / summary.totalInvested * 100).toFixed(1)}%)`}
              </p>
            </div>
          </div>
        </div>

        <div className={`p-4 rounded-lg shadow transition-colors duration-200 ${darkMode ? 'bg-gray-800' : 'bg-white'
          }`}>
          <div className="flex items-center">
            <div className="rounded-full bg-orange-100 p-3 mr-4">
              <CheckCircle className="h-6 w-6 text-orange-600" />
            </div>
            <div>
              <h2 className={`text-sm font-medium transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                }`}>Progress</h2>
              <div className={`text-2xl font-bold transition-colors duration-200 ${darkMode ? 'text-white' : 'text-gray-900'
                }`}>{summary.soldUnits} / {summary.totalUnits}</div>
              <p className={`text-xs transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                }`}>
                {summary.totalUnits > 0
                  ? (summary.soldUnits / summary.totalUnits * 100).toFixed(1) + '% units sold'
                  : 'No units data'}
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* Main charts section */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Monthly profit chart */}
        <div className={`p-4 rounded-lg shadow transition-colors duration-200 ${darkMode ? 'bg-gray-800' : 'bg-white'
          }`}>
          <h2 className={`text-lg font-medium mb-4 transition-colors duration-200 ${darkMode ? 'text-white' : 'text-gray-900'
            }`}>Monthly Performance Timeline</h2>
          {monthlyProfitData.length > 0 ? (
            <div className="h-80">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart
                  data={monthlyProfitData}
                  margin={{ top: 5, right: 30, left: 20, bottom: 5 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke={darkMode ? '#374151' : '#e5e7eb'} />
                  <XAxis
                    dataKey="month"
                    tick={{ fontSize: 12, fill: darkMode ? '#9ca3af' : '#6b7280' }}
                    axisLine={{ stroke: darkMode ? '#4b5563' : '#d1d5db' }}
                  />
                  <YAxis
                    tick={{ fontSize: 12, fill: darkMode ? '#9ca3af' : '#6b7280' }}
                    axisLine={{ stroke: darkMode ? '#4b5563' : '#d1d5db' }}
                  />
                  <Tooltip content={<CustomTooltip />} />
                  <Legend />
                  <Line
                    type="monotone"
                    dataKey="profit"
                    name="Profit"
                    stroke={PROFIT_COLOR}
                    strokeWidth={2}
                    activeDot={{ r: 8 }}
                  />
                  <Line
                    type="monotone"
                    dataKey="investment"
                    name="Investment"
                    stroke={INVESTMENT_COLOR}
                    strokeWidth={2}
                  />
                  <Line
                    type="monotone"
                    dataKey="resellValue"
                    name="Resell Value"
                    stroke={RESELL_COLOR}
                    strokeWidth={2}
                  />
                </LineChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <div className={`h-80 flex items-center justify-center transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
              }`}>
              No monthly data available
            </div>
          )}
        </div>

        {/* Quarterly performance */}
        <div className={`p-4 rounded-lg shadow transition-colors duration-200 ${darkMode ? 'bg-gray-800' : 'bg-white'
          }`}>
          <h2 className={`text-lg font-medium mb-4 transition-colors duration-200 ${darkMode ? 'text-white' : 'text-gray-900'
            }`}>Quarterly Performance</h2>
          {quarterlyData.length > 0 ? (
            <div className="h-80">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={quarterlyData}
                  margin={{ top: 5, right: 30, left: 20, bottom: 5 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke={darkMode ? '#374151' : '#e5e7eb'} />
                  <XAxis
                    dataKey="quarter"
                    tick={{ fontSize: 12, fill: darkMode ? '#9ca3af' : '#6b7280' }}
                    axisLine={{ stroke: darkMode ? '#4b5563' : '#d1d5db' }}
                  />
                  <YAxis
                    tick={{ fontSize: 12, fill: darkMode ? '#9ca3af' : '#6b7280' }}
                    axisLine={{ stroke: darkMode ? '#4b5563' : '#d1d5db' }}
                  />
                  <Tooltip content={<CustomTooltip />} />
                  <Legend />
                  <Bar dataKey="investment" name="Investment" fill={INVESTMENT_COLOR} />
                  <Bar dataKey="profit" name="Expected Profit" fill={PROFIT_COLOR} />
                  <Bar dataKey="actualProfit" name="Realized Profit" fill="#059669" />
                </BarChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <div className={`h-80 flex items-center justify-center transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
              }`}>
              No quarterly data available
            </div>
          )}
        </div>

        {/* Item status distribution */}
        <div className={`p-4 rounded-lg shadow transition-colors duration-200 ${darkMode ? 'bg-gray-800' : 'bg-white'
          }`}>
          <h2 className={`text-lg font-medium mb-4 transition-colors duration-200 ${darkMode ? 'text-white' : 'text-gray-900'
            }`}>Unit Status Distribution</h2>
          {statusData.length > 0 ? (
            <div className="h-80">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={statusData}
                    cx="50%"
                    cy="50%"
                    labelLine={false}
                    label={({ name, percent, value }) => `${name}: ${value} (${(percent * 100).toFixed(0)}%)`}
                    outerRadius={80}
                    fill="#8884d8"
                    dataKey="value"
                  >
                    {statusData.map((entry, index) => (
                      <Cell key={`cell-${index}`} fill={COLORS[index % COLORS.length]} />
                    ))}
                  </Pie>
                  <Tooltip />
                  <Legend />
                </PieChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <div className={`h-80 flex items-center justify-center transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
              }`}>
              No status data available
            </div>
          )}
        </div>

        {/* Top profit items */}
        <div className={`p-4 rounded-lg shadow transition-colors duration-200 ${darkMode ? 'bg-gray-800' : 'bg-white'
          }`}>
          <h2 className={`text-lg font-medium mb-4 transition-colors duration-200 ${darkMode ? 'text-white' : 'text-gray-900'
            }`}>Top Profit Items</h2>
          {topProfitItems.length > 0 ? (
            <div className="h-80">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={topProfitItems}
                  layout="vertical"
                  margin={{ top: 5, right: 30, left: 100, bottom: 5 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke={darkMode ? '#374151' : '#e5e7eb'} />
                  <XAxis
                    type="number"
                    tick={{ fontSize: 12, fill: darkMode ? '#9ca3af' : '#6b7280' }}
                    axisLine={{ stroke: darkMode ? '#4b5563' : '#d1d5db' }}
                  />
                  <YAxis
                    type="category"
                    dataKey="name"
                    width={90}
                    tick={{ fontSize: 10, fill: darkMode ? '#9ca3af' : '#6b7280' }}
                    axisLine={{ stroke: darkMode ? '#4b5563' : '#d1d5db' }}
                  />
                  <Tooltip content={<CustomTooltip />} />
                  <Bar dataKey="profit" name="Total Profit" fill={PROFIT_COLOR} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <div className={`h-80 flex items-center justify-center transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
              }`}>
              No profitable items yet
            </div>
          )}
        </div>
      </div>

      {/* Additional metrics section */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Profit Margin by Category */}
        <div className={`p-4 rounded-lg shadow transition-colors duration-200 ${darkMode ? 'bg-gray-800' : 'bg-white'
          }`}>
          <h2 className={`text-lg font-medium mb-4 transition-colors duration-200 ${darkMode ? 'text-white' : 'text-gray-900'
            }`}>Profit Margin by Category</h2>
          <div className="overflow-x-auto">
            <table className={`min-w-full divide-y transition-colors duration-200 ${darkMode ? 'divide-gray-600' : 'divide-gray-200'
              }`}>
              <thead className={`transition-colors duration-200 ${darkMode ? 'bg-gray-700' : 'bg-gray-50'
                }`}>
                <tr>
                  <th className={`px-4 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-gray-300' : 'text-gray-500'
                    }`}>Category</th>
                  <th className={`px-4 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-gray-300' : 'text-gray-500'
                    }`}>Items</th>
                  <th className={`px-4 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-gray-300' : 'text-gray-500'
                    }`}>Units</th>
                  <th className={`px-4 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-gray-300' : 'text-gray-500'
                    }`}>Investment</th>
                  <th className={`px-4 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-gray-300' : 'text-gray-500'
                    }`}>Profit</th>
                  <th className={`px-4 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-gray-300' : 'text-gray-500'
                    }`}>Margin</th>
                </tr>
              </thead>
              <tbody className={`divide-y transition-colors duration-200 ${darkMode ? 'bg-gray-800 divide-gray-600' : 'bg-white divide-gray-200'
                }`}>
                {profitMarginByCategory.map((category, index) => (
                  <tr key={index}>
                    <td className={`px-4 py-4 whitespace-nowrap text-sm font-medium transition-colors duration-200 ${darkMode ? 'text-gray-200' : 'text-gray-900'
                      }`}>
                      {category.category}
                    </td>
                    <td className={`px-4 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                      }`}>
                      {category.count}
                    </td>
                    <td className={`px-4 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                      }`}>
                      {category.units}
                    </td>
                    <td className={`px-4 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                      }`}>
                      €{category.investment.toFixed(0)}
                    </td>
                    <td className={`px-4 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                      }`}>
                      €{category.profit.toFixed(0)}
                    </td>
                    <td className={`px-4 py-4 whitespace-nowrap text-sm font-medium transition-colors duration-200 ${parseFloat(category.margin) > 0
                        ? 'text-green-600'
                        : 'text-red-600'
                      }`}>
                      {category.margin}%
                    </td>
                  </tr>
                ))}

                {profitMarginByCategory.length === 0 && (
                  <tr>
                    <td colSpan={6} className={`px-4 py-4 text-center text-sm transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                      }`}>
                      No category data available
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Quarterly Status Breakdown */}
        <div className={`p-4 rounded-lg shadow transition-colors duration-200 ${darkMode ? 'bg-gray-800' : 'bg-white'
          }`}>
          <h2 className={`text-lg font-medium mb-4 transition-colors duration-200 ${darkMode ? 'text-white' : 'text-gray-900'
            }`}>Quarterly Status & Stock Value</h2>
          <div className="overflow-x-auto">
            <table className={`min-w-full divide-y transition-colors duration-200 ${darkMode ? 'divide-gray-600' : 'divide-gray-200'
              }`}>
              <thead className={`transition-colors duration-200 ${darkMode ? 'bg-gray-700' : 'bg-gray-50'
                }`}>
                <tr>
                  <th className={`px-4 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-gray-300' : 'text-gray-500'
                    }`}>Quarter</th>
                  <th className={`px-4 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-gray-300' : 'text-gray-500'
                    }`}>Items</th>
                  <th className={`px-4 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-gray-300' : 'text-gray-500'
                    }`}>Sold</th>
                  <th className={`px-4 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-gray-300' : 'text-gray-500'
                    }`}>Pending</th>
                  <th className={`px-4 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-gray-300' : 'text-gray-500'
                    }`}>Stock Value</th>
                  <th className={`px-4 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-gray-300' : 'text-gray-500'
                    }`}>Completion</th>
                </tr>
              </thead>
              <tbody className={`divide-y transition-colors duration-200 ${darkMode ? 'bg-gray-800 divide-gray-600' : 'bg-white divide-gray-200'
                }`}>
                {quarterlyData.map((quarter, index) => (
                  <tr key={index}>
                    <td className={`px-4 py-4 whitespace-nowrap text-sm font-medium transition-colors duration-200 ${darkMode ? 'text-gray-200' : 'text-gray-900'
                      }`}>
                      {quarter.quarter}
                    </td>
                    <td className={`px-4 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                      }`}>
                      {quarter.count}
                    </td>
                    <td className={`px-4 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                      }`}>
                      {quarter.sold}
                    </td>
                    <td className={`px-4 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                      }`}>
                      {quarter.pending}
                    </td>
                    <td className={`px-4 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                      }`}>
                      <div>
                        <div className="font-medium">€{(quarter.holdingValue || 0).toFixed(0)}</div>
                        <div className={`text-xs transition-colors duration-200 ${darkMode ? 'text-gray-500' : 'text-gray-400'
                          }`}>
                          Cost: €{(quarter.holdingInvestment || 0).toFixed(0)}
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-4 whitespace-nowrap text-sm">
                      <div className="flex items-center">
                        <div className={`w-full rounded-full h-2.5 min-w-[60px] transition-colors duration-200 ${darkMode ? 'bg-gray-600' : 'bg-gray-200'
                          }`}>
                          <div
                            className="bg-green-600 h-2.5 rounded-full"
                            style={{ width: `${quarter.count > 0 ? (quarter.sold / quarter.count * 100) : 0}%` }}>
                          </div>
                        </div>
                        <span className={`ml-2 text-sm transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-600'
                          }`}>
                          {quarter.count > 0 ? ((quarter.sold / quarter.count) * 100).toFixed(0) : 0}%
                        </span>
                      </div>
                    </td>
                  </tr>
                ))}

                {quarterlyData.length === 0 && (
                  <tr>
                    <td colSpan={6} className={`px-4 py-4 text-center text-sm transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                      }`}>
                      No quarterly data available
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
};

export default Dashboard;