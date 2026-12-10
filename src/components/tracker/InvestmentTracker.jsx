import React, { useState, useEffect, useCallback, useRef } from 'react';
import StockOverview from './StockOverview';
import * as XLSX from 'xlsx';
import * as db from '../../lib/db.ts';
import {
  RefreshCw,
  Check,
  PlusCircle,
  Search,
  AlertCircle,
  ShoppingCart,
  Download,
  Save,
  Trash2,
  BarChart2,
  Calendar,
  Package,
  Calculator,
  Tag
} from 'lucide-react';
import Dashboard from './Dashboard';

const initialSampleData = [];
const sampleQuarters = [`${new Date().getFullYear()}-Q${Math.ceil((new Date().getMonth() + 1) / 3)}`];

export default function InvestmentTracker({ darkMode = false, onBack = null, pendingItem = null, onConsumePendingItem = null, onViewHistory = null }) {

  // Create a ref for sample data that can be updated
  const [sampleInvestmentData, setSampleInvestmentData] = useState(initialSampleData);

  // State for the investment data
  const [investments, setInvestments] = useState([]);
  const [quarters, setQuarters] = useState([]);
  const [selectedQuarter, setSelectedQuarter] = useState("2024-Q4");
  const [activeTab, setActiveTab] = useState('dashboard');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(null);
  const [showDashboard, setShowDashboard] = useState(false);
  const isElectron = false;

  // State for new investment form
  const [newItem, setNewItem] = useState(() => {
    // Get current date in CET timezone for the default date in European format
    const now = new Date();
    // Use Spanish locale format (DD/MM/YYYY)
    const options = { timeZone: 'Europe/Paris', day: '2-digit', month: '2-digit', year: 'numeric' };
    const cetDate = new Intl.DateTimeFormat('es-ES', options).format(now).replace(/\//g, '-');

    return {
      description: '',
      purchasePrice: '',
      partsPrice: '',
      expectedResellPrice: '',
      status: 'Pending', // Default status
      date: cetDate, // Default to today in DD-MM-YYYY format using CET timezone
      units: 1, // Default to 1 unit
      // Hunter context, only populated when this form was pre-filled via "Send to Empire"
      wallapopUrl: '',
      image: '',
      hunterScore: null,
      sellerRating: null,
      sellerReviews: null,
      views: null,
      likes: null,
    };
  });

  // "Send to Empire" bridge: Hunter hands over a scored item, we prefill the Add
  // form with it and jump straight there — replaces Empire's old built-in scraper.
  useEffect(() => {
    if (!pendingItem) return;
    const now = new Date();
    const options = { timeZone: 'Europe/Paris', day: '2-digit', month: '2-digit', year: 'numeric' };
    const cetDate = new Intl.DateTimeFormat('es-ES', options).format(now).replace(/\//g, '-');
    setNewItem(prev => ({
      ...prev,
      description: pendingItem.description || '',
      purchasePrice: pendingItem.price != null ? String(pendingItem.price) : '',
      partsPrice: '',
      expectedResellPrice: '',
      status: 'Pending',
      date: cetDate,
      units: 1,
      wallapopUrl: pendingItem.url || '',
      image: pendingItem.image || '',
      hunterScore: pendingItem.hunterScore ?? null,
      sellerRating: pendingItem.sellerRating ?? null,
      sellerReviews: pendingItem.sellerReviews ?? null,
      views: pendingItem.views ?? null,
      likes: pendingItem.likes ?? null,
    }));
    setActiveTab('add');
    if (onConsumePendingItem) onConsumePendingItem();
  }, [pendingItem]);

  // State for lot management
  const [showLotManagement, setShowLotManagement] = useState(false);
  const [lotDetails, setLotDetails] = useState({
    lotName: '',
    totalAmount: '',
    vendor: '',
    lotDate: '',
    autoCalculate: true
  });

  // State for year-quarter management
  const [currentYear, setCurrentYear] = useState(new Date().getFullYear());


  // Apply dark mode to document body
  useEffect(() => {
    if (darkMode) {
      document.body.classList.add('dark');
      document.body.style.backgroundColor = '#1f212b';
    } else {
      document.body.classList.remove('dark');
      document.body.style.backgroundColor = '#f3f4f6';
    }
  }, [darkMode]);

  // Update lot management visibility when units change
  useEffect(() => {
    if (parseInt(newItem.units) > 1) {
      setShowLotManagement(true);
      // Auto-populate lot date with item date if empty
      if (!lotDetails.lotDate && newItem.date) {
        setLotDetails(prev => ({
          ...prev,
          lotDate: newItem.date
        }));
      }
    } else {
      setShowLotManagement(false);
      // Reset lot details when going back to single unit
      setLotDetails({
        lotName: '',
        totalAmount: '',
        vendor: '',
        lotDate: '',
        autoCalculate: true
      });
    }
  }, [newItem.units, newItem.date]);

  // Auto-calculate per-unit price when lot details change
  useEffect(() => {
    if (lotDetails.autoCalculate && lotDetails.totalAmount && newItem.units > 1) {
      const totalAmount = parseFloat(lotDetails.totalAmount);
      const units = parseInt(newItem.units);
      if (!isNaN(totalAmount) && units > 0) {
        const pricePerUnit = (totalAmount / units).toFixed(2);
        setNewItem(prev => ({
          ...prev,
          purchasePrice: pricePerUnit
        }));
      }
    }
  }, [lotDetails.totalAmount, lotDetails.autoCalculate, newItem.units]);

  // CSV Conversion Functions
  const convertInvestmentsToCsv = (investments) => {
    const headers = ['Quarter', 'Description', 'Date', 'Units', 'PurchasePrice', 'Parts', 'ResellPrice', 'Profit', 'Status', 'LotName', 'LotId', 'Vendor', 'LotDate', 'LotTotalAmount'];
    const rows = investments.map(item => [
      item.quarter || '',
      `"${(item.description || '').replace(/"/g, '""')}"`, // Escape quotes
      item.date || '',
      item.units || 1,
      item.purchasePrice || 0,
      item.parts || 0,
      item.resellPrice || 0,
      item.profit || 0,
      item.status || 'Pending',
      item.lotName || '',
      item.lotId || '',
      item.vendor || '',
      item.lotDate || '',
      item.lotTotalAmount || ''
    ]);

    return [headers, ...rows].map(row => row.join(',')).join('\n');
  };

  const parseCsvData = (csvString) => {
    try {
      const lines = csvString.trim().split('\n');
      if (lines.length < 2) {
        console.log('CSV file is empty or has no data rows');
        return { investments: [], quarters: [] };
      }

      const headers = lines[0].split(',');
      const investments = [];
      const quarters = new Set();

      for (let i = 1; i < lines.length; i++) {
        if (lines[i].trim()) {
          // Handle CSV parsing with quoted fields
          const values = [];
          let current = '';
          let inQuotes = false;

          for (let j = 0; j < lines[i].length; j++) {
            const char = lines[i][j];
            if (char === '"') {
              inQuotes = !inQuotes;
            } else if (char === ',' && !inQuotes) {
              values.push(current);
              current = '';
            } else {
              current += char;
            }
          }
          values.push(current); // Add the last value

          const investment = {
            quarter: values[0] || '',
            description: (values[1] || '').replace(/^"|"$/g, '').replace(/""/g, '"'), // Remove outer quotes and unescape
            date: values[2] || '',
            units: parseInt(values[3]) || 1,
            purchasePrice: parseFloat(values[4]) || 0,
            parts: parseFloat(values[5]) || 0,
            resellPrice: parseFloat(values[6]) || 0,
            profit: parseFloat(values[7]) || 0,
            status: values[8] || 'Pending',
            // Lot management fields
            lotName: values[9] || '',
            lotId: values[10] || '',
            vendor: values[11] || '',
            lotDate: values[12] || '',
            lotTotalAmount: parseFloat(values[13]) || undefined
          };

          if (investment.quarter && investment.description) {
            investments.push(investment);
            quarters.add(investment.quarter);
          }
        }
      }

      return {
        investments,
        quarters: Array.from(quarters).sort()
      };
    } catch (error) {
      console.error('Error parsing CSV:', error);
      return { investments: [], quarters: [] };
    }
  };

  // ─── Supabase data layer ───────────────────────────────────
  // Upserts the given list (by id). Deleting is explicit — see deleteInvestment and
  // clearAllData — because an upsert can never remove a row from the database.
  const saveDataToFile = async (list = investments) => {
    try {
      await db.saveVaultItems(list);
      return true;
    } catch (e) {
      console.error('saveVaultItems', e);
      setError(`Could not save to the cloud: ${e.message}`);
      return false;
    }
  };

  const loadDataFromFile = async () => {
    try {
      const items = await db.loadVaultItems();
      if (items.length > 0) {
        // Normalise field names from DB (snake_case) to tracker format (camelCase)
        const normalised = items.map(i => ({
          ...i,
          purchasePrice: i.purchasePrice ?? i.purchase_price ?? 0,
          parts: i.parts ?? 0,
          resellPrice: i.resellPrice ?? i.resell_price ?? 0,
          expectedResellPrice: i.resellPrice ?? i.resell_price ?? 0,
        }));
        setInvestments(normalised);
        const qSet = new Set(normalised.map(i => i.quarter).filter(Boolean));
        const qArr = Array.from(qSet).sort();
        setQuarters(qArr);
        if (qArr.length) setSelectedQuarter(qArr[qArr.length - 1]);
        return true;
      }
      return false;
    } catch (e) {
      console.error('loadVaultItems', e);
      return false;
    }
  };

  // Load data when component mounts
  useEffect(() => {
    const loadInitialData = async () => {
      setIsLoading(true);

      // Try to load from Supabase
      const loaded = await loadDataFromFile();

      if (!loaded) {
        // Nothing in the Vault yet (or the load failed — db shows that error)
        setInvestments(initialSampleData);
        setQuarters(sampleQuarters);
        setSelectedQuarter(sampleQuarters[sampleQuarters.length - 1]);
      }

      setIsLoading(false);
    };

    loadInitialData();
  }, []);

  // Auto-save when data changes
  useEffect(() => {
    if (investments.length > 0) {
      // Debounce saves to avoid too frequent writes
      const timeoutId = setTimeout(() => {
        saveDataToFile();
      }, 500);

      return () => clearTimeout(timeoutId);
    }
  }, [investments, quarters, selectedQuarter]);

  // Update sample data when investments change
  useEffect(() => {
    if (investments.length > 0) {
      setSampleInvestmentData(investments);
    }
  }, [investments]);

  // Delete every Vault item. This used to only clear the screen: the rows stayed in
  // Supabase and came back on the next load.
  const clearAllData = async () => {
    if (!window.confirm(`Delete all ${investments.length} items from your Vault? This cannot be undone.`)) return;
    const ok = await db.deleteAllVaultItems();
    if (!ok) {
      setError('Could not delete your Vault items. Nothing was removed.');
      return;
    }
    setInvestments(initialSampleData);
    setQuarters(sampleQuarters);
    setSelectedQuarter(sampleQuarters[sampleQuarters.length - 1]);
  };

  // Set today's date in the form using CET timezone with European format
  const setTodayDate = () => {
    const now = new Date();
    const options = { timeZone: 'Europe/Paris', day: '2-digit', month: '2-digit', year: 'numeric' };
    const cetDate = new Intl.DateTimeFormat('es-ES', options).format(now).replace(/\//g, '-');

    setNewItem({
      ...newItem,
      date: cetDate
    });
  };

  // Generate lot ID
  const generateLotId = () => {
    const timestamp = Date.now().toString(36);
    const random = Math.random().toString(36).substr(2, 5);
    return `LOT-${timestamp}-${random}`.toUpperCase();
  };

  // Helper function to parse European date formats (DD/MM/YYYY or DD-MM-YYYY)
  const parseEuropeanDate = (dateStr) => {
    if (!dateStr) return null;

    try {
      const europeanFormat = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/;
      const match = dateStr.match(europeanFormat);

      if (match) {
        const day = parseInt(match[1]);
        const month = parseInt(match[2]);
        const year = parseInt(match[3]);

        if (day >= 1 && day <= 31 && month >= 1 && month <= 12) {
          const dateObj = new Date(year, month - 1, day);
          if (dateObj.getDate() === day && dateObj.getMonth() === (month - 1) && dateObj.getFullYear() === year) {
            return dateObj;
          }
        }
      }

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

  // Format date for display in European format (DD/MM/YYYY)
  const formatDisplayDate = (dateStr) => {
    try {
      if (!dateStr) return '';

      const europeanFormat = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/;
      const match = dateStr.match(europeanFormat);

      if (match) {
        const day = parseInt(match[1]);
        const month = parseInt(match[2]);
        const year = match[3];

        if (day >= 1 && day <= 31 && month >= 1 && month <= 12) {
          return `${day.toString().padStart(2, '0')}/${month.toString().padStart(2, '0')}/${year}`;
        }
      }

      const date = new Date(dateStr);
      if (!isNaN(date.getTime())) {
        return `${date.getDate().toString().padStart(2, '0')}/${(date.getMonth() + 1).toString().padStart(2, '0')}/${date.getFullYear()}`;
      }

      return dateStr;
    } catch (e) {
      return dateStr;
    }
  };

  // Helper function to determine quarter from date
  const getQuarterFromDate = (date) => {
    let dateObj;

    if (date instanceof Date) {
      dateObj = date;
    } else if (typeof date === 'string') {
      const europeanFormat = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/;
      const match = date.match(europeanFormat);

      if (match) {
        const day = parseInt(match[1]);
        const month = parseInt(match[2]);
        const year = parseInt(match[3]);

        if (day >= 1 && day <= 31 && month >= 1 && month <= 12) {
          dateObj = new Date(year, month - 1, day);
        } else {
          return null;
        }
      } else {
        dateObj = new Date(date);
      }
    } else {
      return null;
    }

    if (!dateObj || isNaN(dateObj.getTime())) {
      return null;
    }

    const year = dateObj.getFullYear();
    const month = dateObj.getMonth();

    let quarter;
    if (month <= 2) quarter = 1;
    else if (month <= 5) quarter = 2;
    else if (month <= 8) quarter = 3;
    else quarter = 4;

    return `${year}-Q${quarter}`;
  };

  // Handle file upload (Excel)
  const handleFileUpload = (event) => {
    const file = event.target.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (e) => {
      const data = new Uint8Array(e.target.result);
      processExcelData(data);
    };
    reader.readAsArrayBuffer(file);
  };

  // Process Excel data (keeping existing functionality)
  const processExcelData = (data) => {
    try {
      setIsLoading(true);
      const workbook = XLSX.read(data, {
        cellStyles: true,
        cellFormulas: true,
        cellDates: true,
        cellNF: true,
        sheetStubs: true
      });

      const firstSheetName = workbook.SheetNames[0];
      const worksheet = workbook.Sheets[firstSheetName];
      const jsonData = [];
      const range = XLSX.utils.decode_range(worksheet['!ref'] || 'A1');
      const quarterSet = new Set();
      let currentQuarter = '';
      let currentYear = new Date().getFullYear();
      let headers = [];
      let headerIndices = {};

      const exactHeaders = {
        "ITEM": "description",
        "Date": "date",
        "Unit": "units",
        "Parts": "parts",
        "Price": "purchasePrice",
        "Resell price": "resellPrice",
        "Profit": "profit",
        "STATUS": "status"
      };

      for (let r = range.s.r; r <= range.e.r; r++) {
        const row = [];
        for (let c = range.s.c; c <= range.e.c; c++) {
          const cell_address = { c, r };
          const cell_ref = XLSX.utils.encode_cell(cell_address);
          const cell = worksheet[cell_ref];
          row.push(cell ? cell.v : null);
        }

        if (row[0] && typeof row[0] === 'string') {
          const yearQuarterFormat = row[0].match(/^(\d{4})-Q([1-4])$/);
          if (yearQuarterFormat) {
            currentYear = yearQuarterFormat[1];
            const quarterNum = yearQuarterFormat[2];
            currentQuarter = `${currentYear}-Q${quarterNum}`;
            quarterSet.add(currentQuarter);
            continue;
          }

          const quarterYearFormat = row[0].match(/^Q([1-4])\s+(\d{4})$/);
          if (quarterYearFormat) {
            const quarterNum = quarterYearFormat[1];
            currentYear = quarterYearFormat[2];
            currentQuarter = `${currentYear}-Q${quarterNum}`;
            quarterSet.add(currentQuarter);
            continue;
          }

          const justQuarterFormat = row[0].match(/^Q([1-4])$/);
          if (justQuarterFormat) {
            const quarterNum = justQuarterFormat[1];
            currentQuarter = `${currentYear}-Q${quarterNum}`;
            quarterSet.add(currentQuarter);
            continue;
          }
        }

        if (row[0] && typeof row[0] === 'string' && /^\d{4}$/.test(row[0])) {
          currentYear = row[0];
          continue;
        }

        if (row[0] === 'ITEM') {
          headers = row;
          headers.forEach((header, index) => {
            if (header && exactHeaders.hasOwnProperty(header)) {
              headerIndices[header] = index;
            }
          });
          continue;
        }

        if (!row[0] || row[0] === ' ' || row[1] === 'TOTAL') {
          continue;
        }

        if (headers.length > 0 && row[0]) {
          const getColumnValue = (headerName, defaultValue = null) => {
            const index = headerIndices[headerName];
            return (index !== undefined && row[index] !== undefined) ? row[index] : defaultValue;
          };

          let dateValue = getColumnValue('Date');
          if (dateValue instanceof Date) {
            dateValue = `${dateValue.getDate().toString().padStart(2, '0')}/${(dateValue.getMonth() + 1).toString().padStart(2, '0')}/${dateValue.getFullYear()}`;
          } else if (dateValue && typeof dateValue !== 'string') {
            dateValue = String(dateValue);
          }

          let unitsValue = getColumnValue('Unit', 1);
          unitsValue = parseInt(unitsValue) || 1;

          let itemQuarter = currentQuarter;
          if (!itemQuarter && dateValue) {
            const derivedQuarter = getQuarterFromDate(dateValue);
            if (derivedQuarter) {
              itemQuarter = derivedQuarter;
              quarterSet.add(derivedQuarter);
            }
          }

          const item = {
            id: db.newVaultId(),
            quarter: itemQuarter,
            description: getColumnValue('ITEM'),
            date: dateValue,
            units: unitsValue,
            parts: getColumnValue('Parts'),
            purchasePrice: getColumnValue('Price'),
            resellPrice: getColumnValue('Resell price'),
            profit: getColumnValue('Profit'),
            status: getColumnValue('STATUS', 'Pending')
          };
          jsonData.push(item);
        }
      }

      // Importing replaces the Vault. Before, it only replaced the screen: the old
      // rows stayed in Supabase and the imported ones (saved without ids) were
      // inserted again on every autosave.
      const previousIds = investments.map(i => i.id).filter(Boolean);
      if (previousIds.length > 0 && !window.confirm(
        `Importing replaces your ${previousIds.length} current Vault items with the ${jsonData.length} in this file. Continue?`
      )) {
        setIsLoading(false);
        return;
      }

      const sortedQuarters = [...quarterSet].sort();
      setInvestments(jsonData);
      setQuarters(sortedQuarters);
      setSelectedQuarter(sortedQuarters[0] || '');

      // Save the new rows first; only once that worked, remove the old ones —
      // so a failed import never leaves you with an empty Vault.
      saveDataToFile(jsonData).then(async (saved) => {
        if (saved && previousIds.length > 0) {
          const removed = await db.deleteVaultItems(previousIds);
          if (!removed) setError('Imported, but some old items could not be removed. Reload to check.');
        }
        setIsLoading(false);
      });
    } catch (error) {
      console.error('Error reading Excel file:', error);
      setError('Failed to load investment data. Please check the file format.');
      setIsLoading(false);
    }
  };

  // Export data to CSV (replacing Excel export)
  const exportToCsv = () => {
    const csvData = convertInvestmentsToCsv(investments);
    const blob = new Blob([csvData], { type: 'text/csv' });
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'INVESTMENTSXMAIN.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.URL.revokeObjectURL(url);
  };

  // Add new quarter
  const addNewQuarter = () => {
    const year = currentYear;
    const lastQuarter = quarters.filter(q => q.startsWith(`${year}-`)).length + 1;

    if (lastQuarter > 4) {
      alert('You already have all 4 quarters for this year.');
      return;
    }

    const newQuarter = `${year}-Q${lastQuarter}`;

    if (quarters.includes(newQuarter)) {
      alert(`Quarter ${newQuarter} already exists.`);
      return;
    }

    const updatedQuarters = [...quarters, newQuarter].sort();
    setQuarters(updatedQuarters);
    setSelectedQuarter(newQuarter);
  };

  // Calculate summary statistics for the selected quarter
  const calculateQuarterSummary = (quarter) => {
    const quarterItems = investments.filter(item => item.quarter === quarter);
    const soldItems = quarterItems.filter(item => item.status && item.status.toUpperCase() === 'SOLD');

    const totalUnits = quarterItems.reduce((sum, item) => sum + (parseInt(item.units) || 1), 0);
    const soldUnits = soldItems.reduce((sum, item) => sum + (parseInt(item.units) || 1), 0);

    const totalInvested = quarterItems.reduce((sum, item) => {
      const purchasePrice = parseFloat(item.purchasePrice) || 0;
      const partsPrice = parseFloat(item.parts) || 0;
      const units = parseInt(item.units) || 1;
      return sum + ((purchasePrice + partsPrice) * units);
    }, 0);

    const totalExpectedValue = quarterItems.reduce((sum, item) => {
      const resellPrice = parseFloat(item.resellPrice) || 0;
      const units = parseInt(item.units) || 1;
      return sum + (resellPrice * units);
    }, 0);

    const totalExpectedProfit = quarterItems.reduce((sum, item) => {
      const profit = parseFloat(item.profit) || 0;
      const units = parseInt(item.units) || 1;
      return sum + (profit * units);
    }, 0);

    const actualValue = soldItems.reduce((sum, item) => {
      const resellPrice = parseFloat(item.resellPrice) || 0;
      const units = parseInt(item.units) || 1;
      return sum + (resellPrice * units);
    }, 0);

    const actualProfit = soldItems.reduce((sum, item) => {
      const profit = parseFloat(item.profit) || 0;
      const units = parseInt(item.units) || 1;
      return sum + (profit * units);
    }, 0);

    return {
      totalItems: quarterItems.length,
      totalUnits: totalUnits,
      totalInvested: totalInvested,
      totalExpectedValue: totalExpectedValue,
      totalExpectedProfit: totalExpectedProfit,
      actualValue: actualValue,
      actualProfit: actualProfit,
      soldItems: soldItems.length,
      soldUnits: soldUnits,
      pendingItems: quarterItems.filter(item => item.status && item.status.toUpperCase() !== 'SOLD').length,
      pendingUnits: totalUnits - soldUnits
    };
  };

  // Calculate summary statistics for all data
  const calculateTotalSummary = () => {
    const soldItems = investments.filter(item => item.status && item.status.toUpperCase() === 'SOLD');

    const totalUnits = investments.reduce((sum, item) => sum + (parseInt(item.units) || 1), 0);
    const soldUnits = soldItems.reduce((sum, item) => sum + (parseInt(item.units) || 1), 0);

    const totalInvested = investments.reduce((sum, item) => {
      const purchasePrice = parseFloat(item.purchasePrice) || 0;
      const partsPrice = parseFloat(item.parts) || 0;
      const units = parseInt(item.units) || 1;
      return sum + ((purchasePrice + partsPrice) * units);
    }, 0);

    const totalExpectedValue = investments.reduce((sum, item) => {
      const resellPrice = parseFloat(item.resellPrice) || 0;
      const units = parseInt(item.units) || 1;
      return sum + (resellPrice * units);
    }, 0);

    const totalExpectedProfit = investments.reduce((sum, item) => {
      const profit = parseFloat(item.profit) || 0;
      const units = parseInt(item.units) || 1;
      return sum + (profit * units);
    }, 0);

    const actualValue = soldItems.reduce((sum, item) => {
      const resellPrice = parseFloat(item.resellPrice) || 0;
      const units = parseInt(item.units) || 1;
      return sum + (resellPrice * units);
    }, 0);

    const actualProfit = soldItems.reduce((sum, item) => {
      const profit = parseFloat(item.profit) || 0;
      const units = parseInt(item.units) || 1;
      return sum + (profit * units);
    }, 0);

    return {
      totalItems: investments.length,
      totalUnits: totalUnits,
      totalInvested: totalInvested,
      totalValue: totalExpectedValue,
      totalProfit: totalExpectedProfit,
      actualValue: actualValue,
      actualProfit: actualProfit,
      soldItems: soldItems.length,
      soldUnits: soldUnits,
      pendingItems: investments.filter(item => item.status && item.status.toUpperCase() !== 'SOLD').length,
      pendingUnits: totalUnits - soldUnits
    };
  };

  // Add a new investment item (updated with lot management)
  const handleAddItem = () => {
    if (!newItem.description || !newItem.purchasePrice || !newItem.expectedResellPrice || !newItem.date || !newItem.units) {
      alert('Please fill in all required fields');
      return;
    }

    // Validate lot details if lot management is enabled
    if (showLotManagement && parseInt(newItem.units) > 1) {
      if (!lotDetails.lotName) {
        alert('Please provide a lot name for multi-unit purchases');
        return;
      }
      if (lotDetails.autoCalculate && !lotDetails.totalAmount) {
        alert('Please provide the total amount for auto-calculation');
        return;
      }
    }

    const purchasePrice = parseFloat(newItem.purchasePrice) || 0;
    const partsPrice = parseFloat(newItem.partsPrice) || 0;
    const resellPrice = parseFloat(newItem.expectedResellPrice);
    const units = parseInt(newItem.units) || 1;
    const totalCost = purchasePrice + partsPrice;
    const profitPerUnit = resellPrice - totalCost;

    let dateObj;
    try {
      const dateParts = newItem.date.split('-');
      if (dateParts.length === 3) {
        const day = parseInt(dateParts[0]);
        const month = parseInt(dateParts[1]);
        const year = parseInt(dateParts[2]);
        dateObj = new Date(year, month - 1, day);
      } else {
        dateObj = new Date(newItem.date);
      }

      if (isNaN(dateObj.getTime())) {
        throw new Error('Invalid date');
      }
    } catch (e) {
      alert('Please enter a valid date in DD-MM-YYYY format');
      return;
    }

    const dateStr = `${dateObj.getDate().toString().padStart(2, '0')}/${(dateObj.getMonth() + 1).toString().padStart(2, '0')}/${dateObj.getFullYear()}`;
    const autoQuarter = getQuarterFromDate(dateObj);

    if (!autoQuarter) {
      alert('Unable to determine quarter from date. Please check the date format.');
      return;
    }

    if (!quarters.includes(autoQuarter)) {
      setQuarters(prev => [...prev, autoQuarter].sort());
    }

    // Generate lot information if applicable
    let lotInfo = {};
    if (showLotManagement && units > 1) {
      const lotId = generateLotId();
      lotInfo = {
        lotId: lotId,
        lotName: lotDetails.lotName,
        vendor: lotDetails.vendor || '',
        lotDate: lotDetails.lotDate || dateStr,
        lotTotalAmount: parseFloat(lotDetails.totalAmount) || undefined
      };
    }

    // Create multiple investment entries for multi-unit lots
    const newInvestments = [];

    for (let i = 0; i < units; i++) {
      const newInvestment = {
        id: db.newVaultId(),
        quarter: autoQuarter,
        description: units > 1 ? `${newItem.description} (Unit ${i + 1}/${units})` : newItem.description,
        date: dateStr,
        units: 1, // Each entry represents 1 unit
        purchasePrice: purchasePrice,
        parts: partsPrice > 0 ? partsPrice : undefined,
        resellPrice: resellPrice,
        profit: profitPerUnit,
        status: newItem.status,
        // Carried over when this came from Hunter's "Send to Empire" — otherwise blank
        wallapopUrl: newItem.wallapopUrl || undefined,
        image: newItem.image || undefined,
        hunterScore: newItem.hunterScore ?? undefined,
        sellerRating: newItem.sellerRating ?? undefined,
        sellerReviews: newItem.sellerReviews ?? undefined,
        views: newItem.views ?? undefined,
        likes: newItem.likes ?? undefined,
        ...lotInfo
      };
      newInvestments.push(newInvestment);
    }

    const updatedInvestments = [...investments, ...newInvestments];
    setInvestments(updatedInvestments);

    // Reset form
    const now = new Date();
    const options = { timeZone: 'Europe/Paris', day: '2-digit', month: '2-digit', year: 'numeric' };
    const cetDate = new Intl.DateTimeFormat('es-ES', options).format(now).replace(/\//g, '-');

    setNewItem({
      description: '',
      purchasePrice: '',
      partsPrice: '',
      expectedResellPrice: '',
      status: 'Pending',
      date: cetDate,
      units: 1,
      wallapopUrl: '',
      image: '',
      hunterScore: null,
      sellerRating: null,
      sellerReviews: null,
      views: null,
      likes: null,
    });

    // Reset lot details
    setLotDetails({
      lotName: '',
      totalAmount: '',
      vendor: '',
      lotDate: '',
      autoCalculate: true
    });

    setActiveTab('dashboard');
    setSelectedQuarter(autoQuarter);
  };

  // Update an existing investment item
  const updateInvestment = (originalItem, updatedItem) => {
    const updatedInvestments = investments.map(item => {
      if (originalItem.id) {
        return item.id === originalItem.id ? { ...updatedItem, id: originalItem.id } : item;
      }
      if (item.quarter === originalItem.quarter &&
        item.description === originalItem.description &&
        item.date === originalItem.date &&
        item.purchasePrice === originalItem.purchasePrice &&
        item.resellPrice === originalItem.resellPrice) {
        return updatedItem;
      }
      return item;
    });

    setInvestments(updatedInvestments);
  };

  // Finds an item's position in the full list — by id when it has one, else by the
  // old description/date/quarter match (which can hit the wrong row on duplicates).
  const findInvestmentIndex = (target) => {
    if (!target) return -1;
    if (target.id) return investments.findIndex(item => item.id === target.id);
    return investments.findIndex(item =>
      item.description === target.description &&
      item.date === target.date &&
      item.quarter === target.quarter
    );
  };

  // Mark an item as sold
  const markAsSold = (index) => {
    const itemToUpdate = investments.filter(item => item.quarter === selectedQuarter)[index];
    const actualIndex = findInvestmentIndex(itemToUpdate);
    if (actualIndex !== -1) {
      setInvestments(investments.map((item, i) => i === actualIndex ? { ...item, status: 'SOLD' } : item));
    }
  };

  // Delete an item — from Supabase first, then from the screen. It used to only
  // leave the screen, and came back on the next reload.
  const deleteInvestment = async (index) => {
    if (!window.confirm('Are you sure you want to delete this investment?')) return;
    const itemToDelete = investments.filter(item => item.quarter === selectedQuarter)[index];
    const actualIndex = findInvestmentIndex(itemToDelete);
    if (actualIndex === -1) return;

    if (itemToDelete.id) {
      const ok = await db.deleteVaultItem(itemToDelete.id);
      if (!ok) {
        setError('Could not delete that item. It is still in your Vault.');
        return;
      }
    }
    setInvestments(prev => prev.filter(item => item !== itemToDelete));
  };

  // Toggle dashboard view
  const toggleDashboard = () => {
    setShowDashboard(prev => !prev);
  };

  // If dashboard view is active, render the Dashboard component
  if (showDashboard) {
    return (
      <Dashboard
        investments={investments}
        goBack={() => setShowDashboard(false)}
        calculateTotalSummary={calculateTotalSummary}
        darkMode={darkMode}
      />
    );
  }

  // Helper to get quarter date range
  const getQuarterDateRange = (quarter) => {
    const match = quarter.match(/^(\d{4})-Q([1-4])$/);
    if (match) {
      const year = match[1];
      const quarterNum = match[2];
      const startMonth = (parseInt(quarterNum) - 1) * 3;
      const endMonth = startMonth + 2;

      const startDate = new Date(parseInt(year), startMonth, 1);
      const endDate = new Date(parseInt(year), endMonth + 1, 0);

      return {
        start: `${startDate.getDate().toString().padStart(2, '0')}/${(startDate.getMonth() + 1).toString().padStart(2, '0')}`,
        end: `${endDate.getDate().toString().padStart(2, '0')}/${(endDate.getMonth() + 1).toString().padStart(2, '0')}`,
        year
      };
    }
    return { start: '', end: '', year: '' };
  };

  // Main render
  return (
    <div className={`w-full max-w-screen-2xl mx-auto p-4 space-y-6 transition-colors duration-200 ${darkMode ? 'bg-void' : ''}`}>
      {/* Main Header */}
      <div className={`p-4 rounded-lg shadow mb-6 transition-colors duration-200 ${darkMode ? 'bg-panel' : 'bg-white'}`}>
        <div className="flex justify-between items-center">
          <div>
            <div className="flex items-center gap-3">
              {onBack && (
                <button onClick={onBack} className="text-sm text-inkfaint hover:text-white transition">← Hunt</button>
              )}
              <h1 className={`text-2xl font-bold transition-colors duration-200 ${darkMode ? 'text-white' : 'text-ink'}`}>Empire</h1>
            </div>
          </div>
          <div className="flex items-center space-x-3">
            <button
              onClick={toggleDashboard}
              className="inline-flex items-center px-4 py-2 border border-transparent rounded-md shadow-sm text-sm font-medium text-white bg-accent hover:bg-accent-dark transition-colors duration-200"
            >
              <BarChart2 className="h-4 w-4 mr-2" />
              Analytics Dashboard
            </button>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap gap-4">
          <div className="flex-grow">
            <label htmlFor="file-upload" className={`block text-sm font-medium mb-1 transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink2'}`}>
              Upload your INVESTMENTS.xlsx file:
            </label>
            <input
              id="file-upload"
              type="file"
              accept=".xlsx, .xls"
              onChange={handleFileUpload}
              className={`mt-1 block w-full text-sm transition-colors duration-200
                        file:mr-4 file:py-2 file:px-4
                        file:rounded-md file:border-0
                        file:text-sm file:font-medium
                        file:bg-accent/10 file:text-accent-light
                        hover:file:bg-accent/15 ${darkMode
                  ? 'text-ink2 file:bg-accent-dark file:text-accent-light hover:file:bg-accent'
                  : 'text-inkfaint'
                }`}
            />
          </div>

          <div className="flex items-end space-x-2">
            <button
              onClick={clearAllData}
              className="inline-flex items-center px-4 py-2 border border-transparent rounded-md shadow-sm text-sm font-medium text-white bg-red-600 hover:bg-red-700 transition-colors duration-200"
            >
              <Trash2 className="h-4 w-4 mr-2" />
              Delete all data
            </button>
          </div>
        </div>

        {/* Data status */}
        {investments.length > 0 && (
          <div className={`mt-4 text-sm transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inksoft'}`}>
            <p>Data loaded: {investments.length} investments across {quarters.length} quarters</p>
            <p>Total value: €{calculateTotalSummary().totalInvested.toFixed(2)} invested,
              €{calculateTotalSummary().totalValue.toFixed(2)} expected value,
              €{calculateTotalSummary().totalProfit.toFixed(2)} potential profit
            </p>
            <p>Total items: {calculateTotalSummary().totalUnits} units ({calculateTotalSummary().soldUnits} sold, {calculateTotalSummary().pendingUnits} pending)</p>
          </div>
        )}
      </div>

      {/* Tabs */}
      <div className={`border-b mb-4 transition-colors duration-200 ${darkMode ? 'border-line' : 'border-line'}`}>
        <div className="flex flex-wrap -mb-px">
          {[
            { id: 'dashboard', label: 'Dashboard' },
            { id: 'add', label: 'Add New Investment' },
            { id: 'stock', label: 'Stock Overview' }
          ].map(tab => (
            <button
              key={tab.id}
              className={`mr-2 py-2 px-4 font-medium transition-colors duration-200 ${activeTab === tab.id
                  ? `border-b-2 border-accent ${darkMode ? 'text-accent-light' : 'text-accent-light'}`
                  : `${darkMode ? 'text-inkfaint hover:text-white' : 'text-inkfaint hover:text-white'}`
                }`}
              onClick={() => setActiveTab(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Save/delete problems: a banner you can dismiss, not a screen that hides your data */}
      {error && (
        <div role="alert" className="mb-4 flex items-center gap-3 rounded-lg border border-red-700 bg-red-900/30 p-3 text-sm text-red-300">
          <AlertCircle className="h-5 w-5 flex-none" />
          <span className="flex-1">{error}</span>
          <button type="button" onClick={() => setError(null)} className="rounded px-2 py-1 text-red-200 hover:bg-red-900/50">Dismiss</button>
        </div>
      )}

      {/* Dashboard Tab */}
      {activeTab === 'dashboard' && (
        <div className="space-y-4">
          {isLoading ? (
            <div className={`flex items-center justify-center h-64 p-6 rounded-lg shadow transition-colors duration-200 ${darkMode ? 'bg-panel' : 'bg-white'}`}>
              <RefreshCw className={`animate-spin h-8 w-8 mr-2 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`} />
              <span className={darkMode ? 'text-ink2' : 'text-ink2'}>Loading investment data...</span>
            </div>
          ) : investments.length === 0 ? (
            <div className={`flex flex-col items-center justify-center h-64 p-6 rounded-lg shadow transition-colors duration-200 ${darkMode ? 'bg-panel' : 'bg-white'}`}>
              <p className={`mb-4 transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>
                No investment data loaded. Please upload your INVESTMENTS.xlsx file to get started or add investments manually.
              </p>
              <button
                onClick={() => setActiveTab('add')}
                className="inline-flex items-center px-4 py-2 border border-transparent rounded-md shadow-sm text-sm font-medium text-white bg-accent hover:bg-accent-dark transition-colors duration-200"
              >
                <PlusCircle className="h-4 w-4 mr-2" />
                Add First Investment
              </button>
            </div>
          ) : (
            <>
              {/* Quarter selector and export */}
              <div className={`p-4 rounded-lg shadow transition-colors duration-200 ${darkMode ? 'bg-panel' : 'bg-white'}`}>
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div className="flex flex-wrap items-center gap-4">
                    <div>
                      <label htmlFor="quarter-select" className={`block text-sm font-medium mb-1 transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink2'}`}>Select Quarter:</label>
                      <select
                        id="quarter-select"
                        className={`border rounded-md p-2 transition-colors duration-200 ${darkMode
                            ? 'bg-line border-line2 text-ink2'
                            : 'bg-white border-line2 text-ink'
                          }`}
                        value={selectedQuarter}
                        onChange={(e) => setSelectedQuarter(e.target.value)}
                      >
                        {quarters.map(quarter => (
                          <option key={quarter} value={quarter}>
                            {quarter} {selectedQuarter === quarter && getQuarterDateRange(quarter).start ?
                              `(${getQuarterDateRange(quarter).start} - ${getQuarterDateRange(quarter).end})` : ''}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label htmlFor="year-input" className={`block text-sm font-medium mb-1 transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink2'}`}>Year for New Quarter:</label>
                      <div className="flex items-center space-x-2">
                        <input
                          id="year-input"
                          type="number"
                          className={`border rounded-md p-2 w-24 transition-colors duration-200 ${darkMode
                              ? 'bg-line border-line2 text-ink2'
                              : 'bg-white border-line2 text-ink'
                            }`}
                          value={currentYear}
                          onChange={(e) => setCurrentYear(parseInt(e.target.value))}
                          min="2000"
                          max="2100"
                        />
                        <button
                          onClick={addNewQuarter}
                          className="inline-flex items-center px-3 py-2 border border-transparent rounded-md shadow-sm text-sm font-medium text-white bg-accent hover:bg-accent-dark transition-colors duration-200"
                        >
                          <PlusCircle className="h-4 w-4 mr-1" />
                          Add Q
                        </button>
                      </div>
                    </div>
                  </div>

                  <button
                    onClick={exportToCsv}
                    className="inline-flex items-center px-4 py-2 border border-transparent rounded-md shadow-sm text-sm font-medium text-white bg-green-600 hover:bg-green-700 transition-colors duration-200"
                  >
                    <Download className="h-4 w-4 mr-2" />
                    Export CSV
                  </button>
                </div>
              </div>

              {/* Quarter details and date range */}
              {selectedQuarter && (
                <div className={`p-4 rounded-lg shadow transition-colors duration-200 ${darkMode ? 'bg-panel' : 'bg-white'}`}>
                  <h2 className={`text-lg font-medium transition-colors duration-200 ${darkMode ? 'text-white' : 'text-ink'}`}>{selectedQuarter}</h2>
                  {getQuarterDateRange(selectedQuarter).start && (
                    <p className={`text-sm transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>
                      {getQuarterDateRange(selectedQuarter).start} - {getQuarterDateRange(selectedQuarter).end}, {getQuarterDateRange(selectedQuarter).year}
                    </p>
                  )}
                </div>
              )}

              {/* Summary cards */}
              {selectedQuarter && (
                <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                  {[
                    {
                      title: 'Investments',
                      value: `€${calculateQuarterSummary(selectedQuarter).totalInvested.toFixed(2)}`,
                      subtitle: `${calculateQuarterSummary(selectedQuarter).totalItems} items (${calculateQuarterSummary(selectedQuarter).totalUnits} units)`
                    },
                    {
                      title: 'Expected Returns',
                      value: `€${calculateQuarterSummary(selectedQuarter).totalExpectedValue.toFixed(2)}`,
                      subtitle: `+€${calculateQuarterSummary(selectedQuarter).totalExpectedProfit.toFixed(2)} profit`
                    },
                    {
                      title: 'Actual Returns',
                      value: `€${calculateQuarterSummary(selectedQuarter).actualValue.toFixed(2)}`,
                      subtitle: `+€${calculateQuarterSummary(selectedQuarter).actualProfit.toFixed(2)} realized profit`
                    },
                    {
                      title: 'Status',
                      value: `${calculateQuarterSummary(selectedQuarter).soldUnits} / ${calculateQuarterSummary(selectedQuarter).totalUnits}`,
                      subtitle: `Units sold (${calculateQuarterSummary(selectedQuarter).soldItems} / ${calculateQuarterSummary(selectedQuarter).totalItems} items)`
                    }
                  ].map((card, index) => (
                    <div key={index} className={`p-4 rounded-lg shadow transition-colors duration-200 ${darkMode ? 'bg-panel' : 'bg-white'}`}>
                      <h3 className={`text-sm font-medium transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>{card.title}</h3>
                      <div className={`text-2xl font-bold mt-1 transition-colors duration-200 ${darkMode ? 'text-white' : 'text-ink'}`}>
                        {card.value}
                      </div>
                      <p className={`text-xs mt-1 transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>
                        {card.subtitle}
                      </p>
                    </div>
                  ))}
                </div>
              )}

              {/* Investments table */}
              <div className={`rounded-lg shadow overflow-x-auto transition-colors duration-200 ${darkMode ? 'bg-panel' : 'bg-white'}`}>
                <table className="w-full divide-y table-fixed">
                  <thead className={`transition-colors duration-200 ${darkMode ? 'bg-line' : 'bg-panel'}`}>
                    <tr>
                      {['Item', 'Date', 'Units', 'Purchase Price', 'Parts Price', 'Expected Resell', 'Profit', 'Status', 'Lot Info', 'Actions'].map((header, index) => (
                        <th key={index} className={`px-6 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inkfaint'
                          } ${index === 0 ? 'w-1/5' : index === 8 ? 'w-[12%]' : 'w-[8%]'}`}>
                          {header}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className={`divide-y transition-colors duration-200 ${darkMode ? 'bg-panel divide-line' : 'bg-white divide-line'}`}>
                    {investments
                      .filter(item => item.quarter === selectedQuarter)
                      .map((item, index) => (
                        <tr
                          key={index}
                          className={`transition-colors duration-200 ${item.status && item.status.toUpperCase() === 'SOLD'
                            ? (darkMode ? 'bg-green-900/20' : 'bg-green-50')
                            : ''
                            }`}
                        >
                          <td className={`px-6 py-4 text-sm font-medium break-words transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink'}`}>
                            {item.description}
                            {item.lotName && (
                              <div className="text-xs mt-1 text-accent-light">
                                <Package className="h-3 w-3 inline mr-1" />
                                {item.lotName}
                              </div>
                            )}
                          </td>
                          <td className={`px-6 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>
                            {formatDisplayDate(item.date)}
                          </td>
                          <td className={`px-6 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>
                            {item.units || 1}
                          </td>
                          <td className={`px-6 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>€{parseFloat(item.purchasePrice || 0).toFixed(2)}</td>
                          <td className={`px-6 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>
                            {item.parts ? `€${parseFloat(item.parts).toFixed(2)}` : '-'}
                          </td>
                          <td className={`px-6 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>€{parseFloat(item.resellPrice || 0).toFixed(2)}</td>
                          <td className={`px-6 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${parseFloat(item.profit || 0) > 0
                            ? (darkMode ? 'text-green-400' : 'text-green-600')
                            : (darkMode ? 'text-red-400' : 'text-red-600')
                            }`}>
                            €{parseFloat(item.profit || 0).toFixed(2)}
                          </td>
                          <td className="px-6 py-4 whitespace-nowrap text-sm">
                            <span className={`inline-flex items-center px-2 py-1 rounded-full text-xs font-medium ${item.status && item.status.toUpperCase() === 'SOLD'
                              ? 'bg-green-900/40 text-green-400 font-bold border border-green-700/50'
                              : item.status && item.status.toUpperCase() === 'MISSING'
                                ? 'bg-yellow-900/40 text-yellow-400 border border-yellow-700/50'
                                : item.status && item.status.toUpperCase() === 'BEING REPAIRED'
                                  ? 'bg-orange-900/40 text-orange-400 border border-orange-700/50'
                                  : 'bg-accent/15 text-accent-light'
                              }`}>
                              {item.status || 'Pending'}
                            </span>
                          </td>
                          <td className={`px-6 py-4 text-sm transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>
                            {item.lotId ? (
                              <div className="space-y-1">
                                <div className="flex items-center">
                                  <Tag className="h-3 w-3 mr-1" />
                                  <span className="text-xs font-mono">{item.lotId}</span>
                                </div>
                                {item.vendor && (
                                  <div className="text-xs">{item.vendor}</div>
                                )}
                                {item.lotTotalAmount && (
                                  <div className="text-xs">
                                    Total: €{item.lotTotalAmount.toFixed(0)}
                                  </div>
                                )}
                              </div>
                            ) : (
                              <span className="text-xs">-</span>
                            )}
                          </td>
                          <td className="px-6 py-4">
                            <div className="flex flex-wrap gap-2">
                              {item.status && typeof item.status === 'string' &&
                                item.status.toUpperCase() !== 'SOLD' && (
                                  <button
                                    onClick={() => markAsSold(index)}
                                    className="inline-flex items-center px-2 py-1 border border-transparent text-xs leading-4 font-medium rounded-md text-white bg-accent hover:bg-accent-dark transition-colors duration-200"
                                  >
                                    <Check className="h-3 w-3 mr-1" />
                                    <span>Sold</span>
                                  </button>
                                )}
                              <button
                                onClick={() => deleteInvestment(index)}
                                className="inline-flex items-center px-2 py-1 border border-transparent text-xs leading-4 font-medium rounded-md text-white bg-red-600 hover:bg-red-700 transition-colors duration-200"
                              >
                                <Trash2 className="h-3 w-3 mr-1" />
                                <span>Delete</span>
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}

                    {investments.filter(item => item.quarter === selectedQuarter).length === 0 && (
                      <tr>
                        <td colSpan={10} className={`px-6 py-4 text-center text-sm transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>
                          No investments found for this quarter
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}

      {/* Add New Investment Tab */}
      {activeTab === 'add' && (
        <div className={`p-6 rounded-lg shadow transition-colors duration-200 ${darkMode ? 'bg-panel' : 'bg-white'}`}>
          <h2 className={`text-xl font-bold mb-4 transition-colors duration-200 ${darkMode ? 'text-white' : 'text-ink'}`}>Add New Investment</h2>
          {newItem.hunterScore != null && (
            <div className="flex items-center gap-3 mb-4 p-3 rounded-lg bg-accent/10 border border-accent/30">
              {newItem.image && <img src={newItem.image} className="w-10 h-10 rounded object-cover flex-shrink-0" />}
              <div className="text-xs text-ink2">
                <span className="font-bold text-accent-light">🎯 From Hunter</span> — scored {newItem.hunterScore}
                {newItem.sellerRating != null && <> · seller {newItem.sellerRating}★ ({newItem.sellerReviews ?? 0})</>}
                {(newItem.views != null || newItem.likes != null) && <> · 👁️ {newItem.views ?? 0} ❤️ {newItem.likes ?? 0}</>}
              </div>
            </div>
          )}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="space-y-2">
              <label htmlFor="description" className={`block text-sm font-medium transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink2'}`}>Item Description</label>
              <input
                id="description"
                className={`border p-2 w-full rounded-md transition-colors duration-200 ${darkMode
                    ? 'bg-line border-line2 text-ink2 placeholder-inkfaint'
                    : 'bg-white border-line2 text-ink placeholder-inkfaint'
                  }`}
                placeholder="MacBook Pro 2021, M1 Pro, 512GB"
                value={newItem.description}
                onChange={(e) => setNewItem({ ...newItem, description: e.target.value })}
              />
            </div>

            <div className="space-y-2">
              <label htmlFor="purchase-date" className={`block text-sm font-medium transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink2'}`}>Purchase Date (DD-MM-YYYY)</label>
              <div className="flex gap-2">
                <input
                  id="purchase-date"
                  type="text"
                  className={`border p-2 flex-grow rounded-md transition-colors duration-200 ${darkMode
                      ? 'bg-line border-line2 text-ink2 placeholder-inkfaint'
                      : 'bg-white border-line2 text-ink placeholder-inkfaint'
                    }`}
                  placeholder="DD-MM-YYYY"
                  value={newItem.date}
                  onChange={(e) => setNewItem({ ...newItem, date: e.target.value })}
                />
                <button
                  onClick={setTodayDate}
                  className={`inline-flex items-center px-3 py-2 border text-sm leading-4 font-medium rounded-md transition-colors duration-200 ${darkMode
                      ? 'border-line2 text-ink2 bg-line hover:bg-line2'
                      : 'border-line2 text-ink2 bg-white hover:bg-line'
                    }`}
                  title="Set to Today"
                >
                  <Calendar className="h-4 w-4 mr-1" />
                  Today
                </button>
              </div>
              <p className="text-xs text-green-600">Quarter will be automatically determined from date</p>
            </div>

            <div className="space-y-2">
              <label htmlFor="units" className={`block text-sm font-medium transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink2'}`}>Units</label>
              <input
                id="units"
                type="number"
                min="1"
                className={`border p-2 w-full rounded-md transition-colors duration-200 ${darkMode
                    ? 'bg-line border-line2 text-ink2 placeholder-inkfaint'
                    : 'bg-white border-line2 text-ink placeholder-inkfaint'
                  }`}
                placeholder="1"
                value={newItem.units}
                onChange={(e) => setNewItem({ ...newItem, units: Math.max(1, parseInt(e.target.value) || 1) })}
              />
              <p className={`text-xs transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>
                {parseInt(newItem.units) > 1 ? 'Multiple units - Lot management will be enabled' : 'Single unit purchase'}
              </p>
            </div>

            <div className="space-y-2">
              <label htmlFor="purchasePrice" className={`block text-sm font-medium transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink2'}`}>
                Purchase Price per Unit (€)
                {showLotManagement && lotDetails.autoCalculate && <span className="text-xs text-accent-light ml-1">(Auto-calculated)</span>}
              </label>
              <input
                id="purchasePrice"
                type="number"
                className={`border p-2 w-full rounded-md transition-colors duration-200 ${darkMode
                    ? 'bg-line border-line2 text-ink2 placeholder-inkfaint'
                    : 'bg-white border-line2 text-ink placeholder-inkfaint'
                  } ${showLotManagement && lotDetails.autoCalculate ? 'bg-accent/10' : ''}`}
                placeholder="500"
                value={newItem.purchasePrice}
                onChange={(e) => setNewItem({ ...newItem, purchasePrice: e.target.value })}
                readOnly={showLotManagement && lotDetails.autoCalculate}
              />
            </div>

            <div className="space-y-2">
              <label htmlFor="partsPrice" className={`block text-sm font-medium transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink2'}`}>Parts Price per Unit (€)</label>
              <input
                id="partsPrice"
                type="number"
                className={`border p-2 w-full rounded-md transition-colors duration-200 ${darkMode
                    ? 'bg-line border-line2 text-ink2 placeholder-inkfaint'
                    : 'bg-white border-line2 text-ink placeholder-inkfaint'
                  }`}
                placeholder="50"
                value={newItem.partsPrice}
                onChange={(e) => setNewItem({ ...newItem, partsPrice: e.target.value })}
              />
              <p className={`text-xs transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>Cost of additional parts needed for repair/completion</p>
            </div>

            <div className="space-y-2">
              <label htmlFor="expectedResellPrice" className={`block text-sm font-medium transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink2'}`}>Expected Resell Price per Unit (€)</label>
              <input
                id="expectedResellPrice"
                type="number"
                className={`border p-2 w-full rounded-md transition-colors duration-200 ${darkMode
                    ? 'bg-line border-line2 text-ink2 placeholder-inkfaint'
                    : 'bg-white border-line2 text-ink placeholder-inkfaint'
                  }`}
                placeholder="700"
                value={newItem.expectedResellPrice}
                onChange={(e) => setNewItem({ ...newItem, expectedResellPrice: e.target.value })}
              />
            </div>

            <div className="space-y-2">
              <label htmlFor="status" className={`block text-sm font-medium transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink2'}`}>Status</label>
              <select
                id="status"
                className={`border rounded-md p-2 w-full transition-colors duration-200 ${darkMode
                    ? 'bg-line border-line2 text-ink2'
                    : 'bg-white border-line2 text-ink'
                  }`}
                value={newItem.status}
                onChange={(e) => setNewItem({ ...newItem, status: e.target.value })}
              >
                <option value="Pending">Pending</option>
                <option value="Listed">Listed</option>
                <option value="SOLD">SOLD</option>
                <option value="MISSING">MISSING</option>
                <option value="BEING REPAIRED">BEING REPAIRED</option>
              </select>
            </div>
          </div>

          {/* Lot Management Section */}
          {showLotManagement && (
            <div className={`mt-6 p-4 border rounded-lg transition-colors duration-200 ${darkMode
                ? 'border-accent bg-accent-dark/10'
                : 'border-accent-light bg-accent/10'
              }`}>
              <h3 className={`text-lg font-medium mb-4 flex items-center transition-colors duration-200 ${darkMode ? 'text-accent-light' : 'text-accent-light'
                }`}>
                <Package className="h-5 w-5 mr-2" />
                Lot Management
                <span className="ml-2 text-sm font-normal opacity-75">({newItem.units} units)</span>
              </h3>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <label className={`block text-sm font-medium transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink2'
                    }`}>Lot Name *</label>
                  <input
                    type="text"
                    className={`border p-2 w-full rounded-md transition-colors duration-200 ${darkMode
                        ? 'bg-line border-line2 text-ink2 placeholder-inkfaint'
                        : 'bg-white border-line2 text-ink placeholder-inkfaint'
                      }`}
                    placeholder="e.g., MacBook Pro Batch #1"
                    value={lotDetails.lotName}
                    onChange={(e) => setLotDetails({ ...lotDetails, lotName: e.target.value })}
                  />
                </div>

                <div className="space-y-2">
                  <label className={`block text-sm font-medium transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink2'
                    }`}>Vendor (Optional)</label>
                  <input
                    type="text"
                    className={`border p-2 w-full rounded-md transition-colors duration-200 ${darkMode
                        ? 'bg-line border-line2 text-ink2 placeholder-inkfaint'
                        : 'bg-white border-line2 text-ink placeholder-inkfaint'
                      }`}
                    placeholder="e.g., TechSupplier Ltd"
                    value={lotDetails.vendor}
                    onChange={(e) => setLotDetails({ ...lotDetails, vendor: e.target.value })}
                  />
                </div>

                <div className="space-y-2">
                  <label className={`block text-sm font-medium transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink2'
                    }`}>Lot Date</label>
                  <input
                    type="text"
                    className={`border p-2 w-full rounded-md transition-colors duration-200 ${darkMode
                        ? 'bg-line border-line2 text-ink2 placeholder-inkfaint'
                        : 'bg-white border-line2 text-ink placeholder-inkfaint'
                      }`}
                    placeholder="DD-MM-YYYY"
                    value={lotDetails.lotDate}
                    onChange={(e) => setLotDetails({ ...lotDetails, lotDate: e.target.value })}
                  />
                </div>

                <div className="space-y-2">
                  <label className={`block text-sm font-medium transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink2'
                    }`}>
                    Total Amount Paid (€)
                    {lotDetails.autoCalculate && <span className="text-xs text-accent-light ml-1">(for auto-calc)</span>}
                  </label>
                  <input
                    type="number"
                    className={`border p-2 w-full rounded-md transition-colors duration-200 ${darkMode
                        ? 'bg-line border-line2 text-ink2 placeholder-inkfaint'
                        : 'bg-white border-line2 text-ink placeholder-inkfaint'
                      }`}
                    placeholder="3000"
                    value={lotDetails.totalAmount}
                    onChange={(e) => setLotDetails({ ...lotDetails, totalAmount: e.target.value })}
                  />
                </div>
              </div>

              <div className="mt-4">
                <label className={`flex items-center transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink2'
                  }`}>
                  <input
                    type="checkbox"
                    checked={lotDetails.autoCalculate}
                    onChange={(e) => setLotDetails({ ...lotDetails, autoCalculate: e.target.checked })}
                    className="mr-2"
                  />
                  <Calculator className="h-4 w-4 mr-1" />
                  Auto-calculate price per unit (Total ÷ Units)
                </label>
              </div>

              {lotDetails.autoCalculate && lotDetails.totalAmount && newItem.units > 1 && (
                <div className={`mt-3 p-3 rounded-md transition-colors duration-200 ${darkMode ? 'bg-green-900/20' : 'bg-green-100'
                  }`}>
                  <p className={`text-sm transition-colors duration-200 ${darkMode ? 'text-green-400' : 'text-green-700'
                    }`}>
                    <Calculator className="h-4 w-4 inline mr-1" />
                    Auto-calculated: €{lotDetails.totalAmount} ÷ {newItem.units} units = €{(parseFloat(lotDetails.totalAmount) / parseInt(newItem.units)).toFixed(2)} per unit
                  </p>
                </div>
              )}
            </div>
          )}

          {/* Expected profit calculation */}
          {(newItem.purchasePrice || newItem.partsPrice) && newItem.expectedResellPrice && (
            <div className={`mt-4 p-4 rounded-md space-y-2 transition-colors duration-200 ${darkMode ? 'bg-line' : 'bg-panel'}`}>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <p className={`text-sm transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inksoft'}`}>Purchase Price (per unit): <span className="font-medium">€{parseFloat(newItem.purchasePrice || 0).toFixed(2)}</span></p>
                  <p className={`text-sm transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inksoft'}`}>Parts Price (per unit): <span className="font-medium">€{parseFloat(newItem.partsPrice || 0).toFixed(2)}</span></p>
                  <p className={`text-sm transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inksoft'}`}>Total Cost (per unit): <span className="font-medium">€{(parseFloat(newItem.purchasePrice || 0) + parseFloat(newItem.partsPrice || 0)).toFixed(2)}</span></p>
                  <p className={`text-sm transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inksoft'}`}>Units: <span className="font-medium">{newItem.units || 1}</span></p>
                  <p className={`text-sm transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inksoft'}`}>Total Investment: <span className="font-medium">€{((parseFloat(newItem.purchasePrice || 0) + parseFloat(newItem.partsPrice || 0)) * (newItem.units || 1)).toFixed(2)}</span></p>
                </div>
                <div>
                  <p className={`text-sm transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inksoft'}`}>Expected Resell Price (per unit): <span className="font-medium">€{parseFloat(newItem.expectedResellPrice || 0).toFixed(2)}</span></p>
                  <p className={`text-sm transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inksoft'}`}>Total Resell Value: <span className="font-medium">€{(parseFloat(newItem.expectedResellPrice || 0) * (newItem.units || 1)).toFixed(2)}</span></p>
                  <p className={`font-medium mt-2 transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink'}`}>Expected Profit (per unit):
                    <span className={`ml-2 ${parseFloat(newItem.expectedResellPrice) - parseFloat(newItem.purchasePrice || 0) - parseFloat(newItem.partsPrice || 0) > 0
                      ? 'text-green-600'
                      : 'text-red-600'
                      }`}>
                      €{(parseFloat(newItem.expectedResellPrice) - parseFloat(newItem.purchasePrice || 0) - parseFloat(newItem.partsPrice || 0)).toFixed(2)}
                    </span>
                  </p>
                  <p className={`font-medium transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink'}`}>Total Expected Profit:
                    <span className={`ml-2 ${parseFloat(newItem.expectedResellPrice) - parseFloat(newItem.purchasePrice || 0) - parseFloat(newItem.partsPrice || 0) > 0
                      ? 'text-green-600'
                      : 'text-red-600'
                      }`}>
                      €{((parseFloat(newItem.expectedResellPrice) - parseFloat(newItem.purchasePrice || 0) - parseFloat(newItem.partsPrice || 0)) * (newItem.units || 1)).toFixed(2)}
                    </span>
                  </p>
                </div>
              </div>
              {newItem.date && (
                <div className={`pt-2 border-t mt-2 transition-colors duration-200 ${darkMode ? 'border-line2' : 'border-line'}`}>
                  <p className={`text-sm transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inksoft'}`}>Selected Date: <span className="font-medium">{formatDisplayDate(newItem.date)}</span></p>
                  <p className={`text-sm transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inksoft'}`}>Assigned Quarter: <span className="font-medium">{getQuarterFromDate(newItem.date) || 'Unknown'}</span></p>
                  {showLotManagement && (
                    <p className={`text-sm transition-colors duration-200 ${darkMode ? 'text-accent-light' : 'text-accent-light'}`}>
                      Will create {newItem.units} individual entries with lot tracking
                    </p>
                  )}
                </div>
              )}
            </div>
          )}

          <button
            onClick={handleAddItem}
            className="mt-6 inline-flex items-center px-4 py-2 border border-transparent text-sm font-medium rounded-md shadow-sm text-white bg-accent hover:bg-accent-dark transition-colors duration-200"
          >
            <PlusCircle className="h-4 w-4 mr-2" />
            Add {showLotManagement ? `Lot (${newItem.units} items)` : 'Item'}
          </button>
        </div>
      )}

      {/* Stock Overview Tab */}
      {activeTab === 'stock' && (
        <StockOverview
          investments={investments}
          onUpdateInvestment={updateInvestment}
          darkMode={darkMode}
          onViewHistory={onViewHistory}
        />
      )}

      {/* Save notification */}
      {investments.length > 0 && (
        <div className={`fixed bottom-4 right-4 p-2 rounded-md text-sm shadow-md transition-colors duration-200 ${darkMode ? 'bg-green-900 text-green-200' : 'bg-green-100 text-green-800'
          }`}>
          <div className="flex items-center">
            <Save className="h-4 w-4 mr-1" />
            {'✓ Saved to cloud'}
          </div>
        </div>
      )}
    </div>
  );
}

// (exported at top as named export)