import React, { useState } from 'react';
import { Package, TrendingUp, DollarSign, CheckCircle, Edit, Save, X } from 'lucide-react';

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

// Format date for display in European format (DD/MM/YYYY)
const formatDisplayDate = (dateStr) => {
    try {
        if (!dateStr) return '';

        // Check if the date is already in European format (DD/MM/YYYY or DD-MM-YYYY)
        const europeanFormat = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/;
        const match = dateStr.match(europeanFormat);

        if (match) {
            const day = parseInt(match[1]);
            const month = parseInt(match[2]);
            const year = match[3];

            // Always assume European format (DD/MM/YYYY) - no ambiguity checking
            // Just validate that day and month are within valid ranges
            if (day >= 1 && day <= 31 && month >= 1 && month <= 12) {
                return `${day.toString().padStart(2, '0')}/${month.toString().padStart(2, '0')}/${year}`;
            }
        }

        // Try to parse as a Date object and format it
        const date = new Date(dateStr);
        if (!isNaN(date.getTime())) {
            return `${date.getDate().toString().padStart(2, '0')}/${(date.getMonth() + 1).toString().padStart(2, '0')}/${date.getFullYear()}`;
        }

        // If all else fails, return the original string
        return dateStr;
    } catch (e) {
        return dateStr;
    }
};

const StockOverview = ({ investments, onUpdateInvestment, darkMode = false, onViewHistory = null }) => {
    const [editingItem, setEditingItem] = useState(null);
    const [editForm, setEditForm] = useState({});

    // Filter unsold and sold items
    const unsoldItems = investments.filter(item => {
        const status = item.status || 'Pending';
        return status.toUpperCase() !== 'SOLD';
    });

    const soldItems = investments.filter(item => {
        const status = item.status || 'Pending';
        return status.toUpperCase() === 'SOLD';
    });

    // Calculate inventory metrics
    const inventoryValue = unsoldItems.reduce((sum, item) => {
        const resellPrice = parseFloat(item.resellPrice) || 0;
        const units = parseInt(item.units) || 1;
        return sum + (resellPrice * units);
    }, 0);

    const inventoryUnits = unsoldItems.reduce((sum, item) => sum + (parseInt(item.units) || 1), 0);

    // Calculate sales metrics
    const salesRevenue = soldItems.reduce((sum, item) => {
        const resellPrice = parseFloat(item.resellPrice) || 0;
        const units = parseInt(item.units) || 1;
        return sum + (resellPrice * units);
    }, 0);

    const salesUnits = soldItems.reduce((sum, item) => sum + (parseInt(item.units) || 1), 0);

    // Helper function to start editing an item
    const startEditing = (item, index, isSold = false) => {
        const editKey = `${item.quarter}-${item.description}-${item.date}-${index}-${isSold ? 'sold' : 'unsold'}`;
        setEditingItem(editKey);
        setEditForm({
            description: item.description || '',
            date: item.date || '',
            units: item.units || 1,
            purchasePrice: item.purchasePrice || '',
            parts: item.parts || '',
            resellPrice: item.resellPrice || '',
            status: item.status || 'Pending'
        });
    };

    // Helper function to cancel editing
    const cancelEditing = () => {
        setEditingItem(null);
        setEditForm({});
    };

    // Helper function to save changes
    const saveChanges = (originalItem, index, isSold = false) => {
        // Validate required fields
        if (!editForm.description || !editForm.date || !editForm.units || !editForm.purchasePrice || !editForm.resellPrice) {
            alert('Please fill in all required fields');
            return;
        }

        // Validate units is a positive number
        const units = parseInt(editForm.units);
        if (isNaN(units) || units < 1) {
            alert('Units must be a positive number');
            return;
        }

        // Validate prices are valid numbers
        const purchasePrice = parseFloat(editForm.purchasePrice);
        const parts = parseFloat(editForm.parts) || 0;
        const resellPrice = parseFloat(editForm.resellPrice);

        if (isNaN(purchasePrice) || purchasePrice < 0) {
            alert('Purchase price must be a valid positive number');
            return;
        }

        if (isNaN(resellPrice) || resellPrice < 0) {
            alert('Resell price must be a valid positive number');
            return;
        }

        // Calculate new profit
        const totalCost = purchasePrice + parts;
        const profit = resellPrice - totalCost;

        // Create updated item
        const updatedItem = {
            ...originalItem,
            description: editForm.description,
            date: editForm.date,
            units: units,
            purchasePrice: purchasePrice,
            parts: parts > 0 ? parts : undefined,
            resellPrice: resellPrice,
            profit: profit,
            status: editForm.status
        };

        // Call the update function passed from parent
        if (onUpdateInvestment) {
            onUpdateInvestment(originalItem, updatedItem);
        }

        // Clear editing state
        cancelEditing();
    };

    // Helper function to get item key for editing
    const getItemKey = (item, index, isSold = false) => {
        return `${item.quarter}-${item.description}-${item.date}-${index}-${isSold ? 'sold' : 'unsold'}`;
    };

    return (
        <div className="space-y-6">
            {/* Summary Cards for Stock */}
            <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                <div className={`p-4 rounded-lg shadow transition-colors duration-200 ${darkMode ? 'bg-panel' : 'bg-white'}`}>
                    <div className="flex items-center">
                        <div className="rounded-full bg-accent/15 p-3 mr-4">
                            <Package className="h-6 w-6 text-accent-light" />
                        </div>
                        <div>
                            <h3 className={`text-sm font-medium transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>Current Inventory</h3>
                            <div className={`text-2xl font-bold mt-1 transition-colors duration-200 ${darkMode ? 'text-white' : 'text-ink'}`}>{unsoldItems.length} items</div>
                            <p className={`text-xs mt-1 transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>{inventoryUnits} units</p>
                        </div>
                    </div>
                </div>

                <div className={`p-4 rounded-lg shadow transition-colors duration-200 ${darkMode ? 'bg-panel' : 'bg-white'}`}>
                    <div className="flex items-center">
                        <div className="rounded-full bg-accent/15 p-3 mr-4">
                            <DollarSign className="h-6 w-6 text-accent-light" />
                        </div>
                        <div>
                            <h3 className={`text-sm font-medium transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>Inventory Value</h3>
                            <div className={`text-2xl font-bold mt-1 transition-colors duration-200 ${darkMode ? 'text-white' : 'text-ink'}`}>€{inventoryValue.toFixed(2)}</div>
                            <p className={`text-xs mt-1 transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>Expected value</p>
                        </div>
                    </div>
                </div>

                <div className={`p-4 rounded-lg shadow transition-colors duration-200 ${darkMode ? 'bg-panel' : 'bg-white'}`}>
                    <div className="flex items-center">
                        <div className="rounded-full bg-green-500/15 p-3 mr-4">
                            <CheckCircle className="h-6 w-6 text-green-400" />
                        </div>
                        <div>
                            <h3 className={`text-sm font-medium transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>Total Sales</h3>
                            <div className={`text-2xl font-bold mt-1 transition-colors duration-200 ${darkMode ? 'text-white' : 'text-ink'}`}>{soldItems.length} items</div>
                            <p className={`text-xs mt-1 transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>{salesUnits} units sold</p>
                        </div>
                    </div>
                </div>

                <div className={`p-4 rounded-lg shadow transition-colors duration-200 ${darkMode ? 'bg-panel' : 'bg-white'}`}>
                    <div className="flex items-center">
                        <div className="rounded-full bg-purple-500/15 p-3 mr-4">
                            <TrendingUp className="h-6 w-6 text-purple-400" />
                        </div>
                        <div>
                            <h3 className={`text-sm font-medium transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>Sales Revenue</h3>
                            <div className={`text-2xl font-bold mt-1 transition-colors duration-200 ${darkMode ? 'text-white' : 'text-ink'}`}>€{salesRevenue.toFixed(2)}</div>
                            <p className={`text-xs mt-1 transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>Total realized</p>
                        </div>
                    </div>
                </div>
            </div>

            {/* Current Inventory Section */}
            <div className={`rounded-lg shadow transition-colors duration-200 ${darkMode ? 'bg-panel' : 'bg-white'}`}>
                <div className={`px-6 py-4 border-b transition-colors duration-200 ${darkMode ? 'border-line' : 'border-line'}`}>
                    <h2 className={`text-lg font-medium transition-colors duration-200 ${darkMode ? 'text-white' : 'text-ink'}`}>Current Inventory ({unsoldItems.length} items)</h2>
                </div>
                <div className="overflow-x-auto">
                    <table className="w-full divide-y">
                        <thead className={`transition-colors duration-200 ${darkMode ? 'bg-line' : 'bg-panel'}`}>
                            <tr>
                                <th className={`px-6 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inkfaint'}`}>Item</th>
                                <th className={`px-6 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inkfaint'}`}>Quarter</th>
                                <th className={`px-6 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inkfaint'}`}>Purchase Date</th>
                                <th className={`px-6 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inkfaint'}`}>Units</th>
                                <th className={`px-6 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inkfaint'}`}>Total Cost</th>
                                <th className={`px-6 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inkfaint'}`}>Expected Value</th>
                                <th className={`px-6 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inkfaint'}`}>Expected Profit</th>
                                <th className={`px-6 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inkfaint'}`}>Status</th>
                                <th className={`px-6 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inkfaint'}`}>Actions</th>
                            </tr>
                        </thead>
                        <tbody className={`divide-y transition-colors duration-200 ${darkMode ? 'bg-panel divide-line' : 'bg-white divide-line'}`}>
                            {unsoldItems
                                .sort((a, b) => {
                                    const dateA = parseEuropeanDate(a.date);
                                    const dateB = parseEuropeanDate(b.date);
                                    return (dateB || new Date(0)) - (dateA || new Date(0));
                                })
                                .map((item, index) => {
                                    const units = parseInt(item.units) || 1;
                                    const purchasePrice = parseFloat(item.purchasePrice) || 0;
                                    const partsPrice = parseFloat(item.parts) || 0;
                                    const totalCost = (purchasePrice + partsPrice) * units;
                                    const resellPrice = parseFloat(item.resellPrice) || 0;
                                    const expectedValue = resellPrice * units;
                                    const expectedProfit = (parseFloat(item.profit) || 0) * units;

                                    const itemKey = getItemKey(item, index, false);
                                    const isEditing = editingItem === itemKey;

                                    if (isEditing) {
                                        return (
                                            <tr key={index} className={`transition-colors duration-200 ${darkMode ? 'bg-accent-dark/30' : 'bg-accent/10'}`}>
                                                <td className="px-6 py-4 text-sm">
                                                    <input
                                                        type="text"
                                                        value={editForm.description}
                                                        onChange={(e) => setEditForm({ ...editForm, description: e.target.value })}
                                                        className={`w-full p-1 border rounded text-sm transition-colors duration-200 ${darkMode
                                                                ? 'bg-line border-line2 text-ink2 placeholder-inkfaint'
                                                                : 'bg-white border-line2 text-ink placeholder-inkfaint'
                                                            }`}
                                                        placeholder="Item description"
                                                    />
                                                </td>
                                                <td className={`px-6 py-4 text-sm transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink'}`}>{item.quarter}</td>
                                                <td className="px-6 py-4 text-sm">
                                                    <input
                                                        type="text"
                                                        value={editForm.date}
                                                        onChange={(e) => setEditForm({ ...editForm, date: e.target.value })}
                                                        className={`w-full p-1 border rounded text-sm transition-colors duration-200 ${darkMode
                                                                ? 'bg-line border-line2 text-ink2 placeholder-inkfaint'
                                                                : 'bg-white border-line2 text-ink placeholder-inkfaint'
                                                            }`}
                                                        placeholder="DD/MM/YYYY"
                                                    />
                                                </td>
                                                <td className="px-6 py-4 text-sm">
                                                    <input
                                                        type="number"
                                                        value={editForm.units}
                                                        onChange={(e) => setEditForm({ ...editForm, units: parseInt(e.target.value) || 1 })}
                                                        className={`w-full p-1 border rounded text-sm transition-colors duration-200 ${darkMode
                                                                ? 'bg-line border-line2 text-ink2'
                                                                : 'bg-white border-line2 text-ink'
                                                            }`}
                                                        min="1"
                                                    />
                                                </td>
                                                <td className={`px-6 py-4 text-sm transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink'}`}>
                                                    €{((parseFloat(editForm.purchasePrice) || 0) + (parseFloat(editForm.parts) || 0) * (parseInt(editForm.units) || 1)).toFixed(2)}
                                                    <div className="mt-1 space-y-1">
                                                        <input
                                                            type="number"
                                                            value={editForm.purchasePrice}
                                                            onChange={(e) => setEditForm({ ...editForm, purchasePrice: e.target.value })}
                                                            className={`w-full p-1 border rounded text-xs transition-colors duration-200 ${darkMode
                                                                    ? 'bg-line border-line2 text-ink2 placeholder-inkfaint'
                                                                    : 'bg-white border-line2 text-ink placeholder-inkfaint'
                                                                }`}
                                                            placeholder="Purchase price"
                                                            step="0.01"
                                                        />
                                                        <input
                                                            type="number"
                                                            value={editForm.parts}
                                                            onChange={(e) => setEditForm({ ...editForm, parts: e.target.value })}
                                                            className={`w-full p-1 border rounded text-xs transition-colors duration-200 ${darkMode
                                                                    ? 'bg-line border-line2 text-ink2 placeholder-inkfaint'
                                                                    : 'bg-white border-line2 text-ink placeholder-inkfaint'
                                                                }`}
                                                            placeholder="Parts price"
                                                            step="0.01"
                                                        />
                                                    </div>
                                                </td>
                                                <td className={`px-6 py-4 text-sm transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink'}`}>
                                                    €{((parseFloat(editForm.resellPrice) || 0) * (parseInt(editForm.units) || 1)).toFixed(2)}
                                                    <input
                                                        type="number"
                                                        value={editForm.resellPrice}
                                                        onChange={(e) => setEditForm({ ...editForm, resellPrice: e.target.value })}
                                                        className={`w-full p-1 border rounded text-xs mt-1 transition-colors duration-200 ${darkMode
                                                                ? 'bg-line border-line2 text-ink2 placeholder-inkfaint'
                                                                : 'bg-white border-line2 text-ink placeholder-inkfaint'
                                                            }`}
                                                        placeholder="Resell price"
                                                        step="0.01"
                                                    />
                                                </td>
                                                <td className={`px-6 py-4 text-sm transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink'}`}>
                                                    €{(((parseFloat(editForm.resellPrice) || 0) - (parseFloat(editForm.purchasePrice) || 0) - (parseFloat(editForm.parts) || 0)) * (parseInt(editForm.units) || 1)).toFixed(2)}
                                                </td>
                                                <td className="px-6 py-4 text-sm">
                                                    <select
                                                        value={editForm.status}
                                                        onChange={(e) => setEditForm({ ...editForm, status: e.target.value })}
                                                        className={`w-full p-1 border rounded text-xs transition-colors duration-200 ${darkMode
                                                                ? 'bg-line border-line2 text-ink2'
                                                                : 'bg-white border-line2 text-ink'
                                                            }`}
                                                    >
                                                        <option value="Pending">Pending</option>
                                                        <option value="Listed">Listed</option>
                                                        <option value="BEING REPAIRED">Being Repaired</option>
                                                        <option value="MISSING">Missing</option>
                                                        <option value="SOLD">Sold</option>
                                                    </select>
                                                </td>
                                                <td className="px-6 py-4 text-sm">
                                                    <div className="flex space-x-1">
                                                        <button
                                                            onClick={() => saveChanges(item, index, false)}
                                                            className="inline-flex items-center px-2 py-1 bg-green-600 text-white rounded text-xs hover:bg-green-700 transition-colors duration-200"
                                                        >
                                                            <Save className="h-3 w-3 mr-1" />
                                                            Save
                                                        </button>
                                                        <button
                                                            onClick={cancelEditing}
                                                            className="inline-flex items-center px-2 py-1 bg-line2 text-white rounded text-xs hover:bg-line transition-colors duration-200"
                                                        >
                                                            <X className="h-3 w-3 mr-1" />
                                                            Cancel
                                                        </button>
                                                    </div>
                                                </td>
                                            </tr>
                                        );
                                    }

                                    return (
                                        <tr key={index}>
                                            <td className={`px-6 py-4 text-sm font-medium max-w-xs transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink'}`}>
                                                <div className="truncate" title={item.description}>
                                                    {item.description}
                                                </div>
                                            </td>
                                            <td className={`px-6 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>{item.quarter}</td>
                                            <td className={`px-6 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>{formatDisplayDate(item.date)}</td>
                                            <td className={`px-6 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>{units}</td>
                                            <td className={`px-6 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>€{totalCost.toFixed(2)}</td>
                                            <td className={`px-6 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>€{expectedValue.toFixed(2)}</td>
                                            <td className={`px-6 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${expectedProfit > 0
                                                    ? (darkMode ? 'text-green-400' : 'text-green-600')
                                                    : (darkMode ? 'text-red-400' : 'text-red-600')
                                                }`}>
                                                €{expectedProfit.toFixed(2)}
                                            </td>
                                            <td className="px-6 py-4 whitespace-nowrap text-sm">
                                                <span className={`inline-flex items-center px-2 py-1 rounded-full text-xs font-medium ${item.status && item.status.toUpperCase() === 'MISSING'
                                                    ? 'bg-yellow-900/40 text-yellow-400 border border-yellow-700/50'
                                                    : item.status && item.status.toUpperCase() === 'BEING REPAIRED'
                                                        ? 'bg-orange-900/40 text-orange-400 border border-orange-700/50'
                                                        : item.status && item.status.toUpperCase() === 'LISTED'
                                                            ? 'bg-accent/15 text-accent-light'
                                                            : 'bg-line text-ink'
                                                    }`}>
                                                    {item.status || 'Pending'}
                                                </span>
                                            </td>
                                            <td className="px-6 py-4 text-sm">
                                                <div className="flex gap-2">
                                                    <button
                                                        onClick={() => startEditing(item, index, false)}
                                                        className="inline-flex items-center px-2 py-1 bg-accent text-white rounded text-xs hover:bg-accent-dark transition-colors duration-200"
                                                    >
                                                        <Edit className="h-3 w-3 mr-1" />
                                                        Edit
                                                    </button>
                                                    {item.wallapopUrl && onViewHistory && (
                                                        <button
                                                            onClick={() => onViewHistory(item.wallapopUrl)}
                                                            className="inline-flex items-center px-2 py-1 border border-line2 text-inksoft rounded text-xs hover:text-white hover:border-accent transition-colors duration-200"
                                                            title="View price history in Hunter"
                                                        >
                                                            📈
                                                        </button>
                                                    )}
                                                </div>
                                            </td>
                                        </tr>
                                    );
                                })}

                            {unsoldItems.length === 0 && (
                                <tr>
                                    <td colSpan={9} className={`px-6 py-4 text-center text-sm transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>
                                        No items in inventory
                                    </td>
                                </tr>
                            )}
                        </tbody>
                    </table>
                </div>
            </div>

            {/* Historical Sales Section */}
            <div className={`rounded-lg shadow transition-colors duration-200 ${darkMode ? 'bg-panel' : 'bg-white'}`}>
                <div className={`px-6 py-4 border-b transition-colors duration-200 ${darkMode ? 'border-line' : 'border-line'}`}>
                    <h2 className={`text-lg font-medium transition-colors duration-200 ${darkMode ? 'text-white' : 'text-ink'}`}>Historical Sales ({soldItems.length} items)</h2>
                </div>
                <div className="overflow-x-auto">
                    <table className="w-full divide-y">
                        <thead className={`transition-colors duration-200 ${darkMode ? 'bg-line' : 'bg-panel'}`}>
                            <tr>
                                <th className={`px-6 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inkfaint'}`}>Item</th>
                                <th className={`px-6 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inkfaint'}`}>Quarter</th>
                                <th className={`px-6 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inkfaint'}`}>Purchase Date</th>
                                <th className={`px-6 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inkfaint'}`}>Units</th>
                                <th className={`px-6 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inkfaint'}`}>Total Cost</th>
                                <th className={`px-6 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inkfaint'}`}>Sale Price</th>
                                <th className={`px-6 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inkfaint'}`}>Profit</th>
                                <th className={`px-6 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inkfaint'}`}>Margin</th>
                                <th className={`px-6 py-3 text-left text-xs font-medium uppercase tracking-wider transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-inkfaint'}`}>Actions</th>
                            </tr>
                        </thead>
                        <tbody className={`divide-y transition-colors duration-200 ${darkMode ? 'bg-panel divide-line' : 'bg-white divide-line'}`}>
                            {soldItems
                                .sort((a, b) => {
                                    const dateA = parseEuropeanDate(a.date);
                                    const dateB = parseEuropeanDate(b.date);
                                    return (dateB || new Date(0)) - (dateA || new Date(0));
                                })
                                .map((item, index) => {
                                    const units = parseInt(item.units) || 1;
                                    const purchasePrice = parseFloat(item.purchasePrice) || 0;
                                    const partsPrice = parseFloat(item.parts) || 0;
                                    const totalCost = (purchasePrice + partsPrice) * units;
                                    const resellPrice = parseFloat(item.resellPrice) || 0;
                                    const saleValue = resellPrice * units;
                                    const totalProfit = (parseFloat(item.profit) || 0) * units;
                                    const margin = totalCost > 0 ? (totalProfit / totalCost * 100) : 0;

                                    const itemKey = getItemKey(item, index, true);
                                    const isEditing = editingItem === itemKey;

                                    if (isEditing) {
                                        return (
                                            <tr key={index} className={`transition-colors duration-200 ${darkMode ? 'bg-accent-dark/30' : 'bg-accent/10'}`}>
                                                <td className="px-6 py-4 text-sm">
                                                    <input
                                                        type="text"
                                                        value={editForm.description}
                                                        onChange={(e) => setEditForm({ ...editForm, description: e.target.value })}
                                                        className={`w-full p-1 border rounded text-sm transition-colors duration-200 ${darkMode
                                                                ? 'bg-line border-line2 text-ink2 placeholder-inkfaint'
                                                                : 'bg-white border-line2 text-ink placeholder-inkfaint'
                                                            }`}
                                                        placeholder="Item description"
                                                    />
                                                </td>
                                                <td className={`px-6 py-4 text-sm transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink'}`}>{item.quarter}</td>
                                                <td className="px-6 py-4 text-sm">
                                                    <input
                                                        type="text"
                                                        value={editForm.date}
                                                        onChange={(e) => setEditForm({ ...editForm, date: e.target.value })}
                                                        className={`w-full p-1 border rounded text-sm transition-colors duration-200 ${darkMode
                                                                ? 'bg-line border-line2 text-ink2 placeholder-inkfaint'
                                                                : 'bg-white border-line2 text-ink placeholder-inkfaint'
                                                            }`}
                                                        placeholder="DD/MM/YYYY"
                                                    />
                                                </td>
                                                <td className="px-6 py-4 text-sm">
                                                    <input
                                                        type="number"
                                                        value={editForm.units}
                                                        onChange={(e) => setEditForm({ ...editForm, units: parseInt(e.target.value) || 1 })}
                                                        className={`w-full p-1 border rounded text-sm transition-colors duration-200 ${darkMode
                                                                ? 'bg-line border-line2 text-ink2'
                                                                : 'bg-white border-line2 text-ink'
                                                            }`}
                                                        min="1"
                                                    />
                                                </td>
                                                <td className={`px-6 py-4 text-sm transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink'}`}>
                                                    €{((parseFloat(editForm.purchasePrice) || 0) + (parseFloat(editForm.parts) || 0) * (parseInt(editForm.units) || 1)).toFixed(2)}
                                                    <div className="mt-1 space-y-1">
                                                        <input
                                                            type="number"
                                                            value={editForm.purchasePrice}
                                                            onChange={(e) => setEditForm({ ...editForm, purchasePrice: e.target.value })}
                                                            className={`w-full p-1 border rounded text-xs transition-colors duration-200 ${darkMode
                                                                    ? 'bg-line border-line2 text-ink2 placeholder-inkfaint'
                                                                    : 'bg-white border-line2 text-ink placeholder-inkfaint'
                                                                }`}
                                                            placeholder="Purchase price"
                                                            step="0.01"
                                                        />
                                                        <input
                                                            type="number"
                                                            value={editForm.parts}
                                                            onChange={(e) => setEditForm({ ...editForm, parts: e.target.value })}
                                                            className={`w-full p-1 border rounded text-xs transition-colors duration-200 ${darkMode
                                                                    ? 'bg-line border-line2 text-ink2 placeholder-inkfaint'
                                                                    : 'bg-white border-line2 text-ink placeholder-inkfaint'
                                                                }`}
                                                            placeholder="Parts price"
                                                            step="0.01"
                                                        />
                                                    </div>
                                                </td>
                                                <td className={`px-6 py-4 text-sm transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink'}`}>
                                                    €{((parseFloat(editForm.resellPrice) || 0) * (parseInt(editForm.units) || 1)).toFixed(2)}
                                                    <input
                                                        type="number"
                                                        value={editForm.resellPrice}
                                                        onChange={(e) => setEditForm({ ...editForm, resellPrice: e.target.value })}
                                                        className={`w-full p-1 border rounded text-xs mt-1 transition-colors duration-200 ${darkMode
                                                                ? 'bg-line border-line2 text-ink2 placeholder-inkfaint'
                                                                : 'bg-white border-line2 text-ink placeholder-inkfaint'
                                                            }`}
                                                        placeholder="Resell price"
                                                        step="0.01"
                                                    />
                                                </td>
                                                <td className={`px-6 py-4 text-sm transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink'}`}>
                                                    €{(((parseFloat(editForm.resellPrice) || 0) - (parseFloat(editForm.purchasePrice) || 0) - (parseFloat(editForm.parts) || 0)) * (parseInt(editForm.units) || 1)).toFixed(2)}
                                                </td>
                                                <td className={`px-6 py-4 text-sm transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink'}`}>
                                                    {(() => {
                                                        const editTotalCost = ((parseFloat(editForm.purchasePrice) || 0) + (parseFloat(editForm.parts) || 0)) * (parseInt(editForm.units) || 1);
                                                        const editTotalProfit = ((parseFloat(editForm.resellPrice) || 0) - (parseFloat(editForm.purchasePrice) || 0) - (parseFloat(editForm.parts) || 0)) * (parseInt(editForm.units) || 1);
                                                        const editMargin = editTotalCost > 0 ? (editTotalProfit / editTotalCost * 100) : 0;
                                                        return `${editMargin.toFixed(1)}%`;
                                                    })()}
                                                </td>
                                                <td className="px-6 py-4 text-sm">
                                                    <div className="flex space-x-1">
                                                        <button
                                                            onClick={() => saveChanges(item, index, true)}
                                                            className="inline-flex items-center px-2 py-1 bg-green-600 text-white rounded text-xs hover:bg-green-700 transition-colors duration-200"
                                                        >
                                                            <Save className="h-3 w-3 mr-1" />
                                                            Save
                                                        </button>
                                                        <button
                                                            onClick={cancelEditing}
                                                            className="inline-flex items-center px-2 py-1 bg-line2 text-white rounded text-xs hover:bg-line transition-colors duration-200"
                                                        >
                                                            <X className="h-3 w-3 mr-1" />
                                                            Cancel
                                                        </button>
                                                    </div>
                                                </td>
                                            </tr>
                                        );
                                    }

                                    return (
                                        <tr key={index} className={`transition-colors duration-200 ${darkMode ? 'bg-green-900/20' : 'bg-green-50'}`}>
                                            <td className={`px-6 py-4 text-sm font-medium max-w-xs transition-colors duration-200 ${darkMode ? 'text-ink2' : 'text-ink'}`}>
                                                <div className="truncate" title={item.description}>
                                                    {item.description}
                                                </div>
                                            </td>
                                            <td className={`px-6 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>{item.quarter}</td>
                                            <td className={`px-6 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>{formatDisplayDate(item.date)}</td>
                                            <td className={`px-6 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>{units}</td>
                                            <td className={`px-6 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>€{totalCost.toFixed(2)}</td>
                                            <td className={`px-6 py-4 whitespace-nowrap text-sm transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>€{saleValue.toFixed(2)}</td>
                                            <td className={`px-6 py-4 whitespace-nowrap text-sm font-medium transition-colors duration-200 ${totalProfit > 0
                                                    ? (darkMode ? 'text-green-400' : 'text-green-600')
                                                    : (darkMode ? 'text-red-400' : 'text-red-600')
                                                }`}>
                                                €{totalProfit.toFixed(2)}
                                            </td>
                                            <td className={`px-6 py-4 whitespace-nowrap text-sm font-medium transition-colors duration-200 ${margin > 0
                                                    ? (darkMode ? 'text-green-400' : 'text-green-600')
                                                    : (darkMode ? 'text-red-400' : 'text-red-600')
                                                }`}>
                                                {margin.toFixed(1)}%
                                            </td>
                                            <td className="px-6 py-4 text-sm">
                                                <div className="flex gap-2">
                                                    <button
                                                        onClick={() => startEditing(item, index, true)}
                                                        className="inline-flex items-center px-2 py-1 bg-accent text-white rounded text-xs hover:bg-accent-dark transition-colors duration-200"
                                                    >
                                                        <Edit className="h-3 w-3 mr-1" />
                                                        Edit
                                                    </button>
                                                    {item.wallapopUrl && onViewHistory && (
                                                        <button
                                                            onClick={() => onViewHistory(item.wallapopUrl)}
                                                            className="inline-flex items-center px-2 py-1 border border-line2 text-inksoft rounded text-xs hover:text-white hover:border-accent transition-colors duration-200"
                                                            title="View price history in Hunter"
                                                        >
                                                            📈
                                                        </button>
                                                    )}
                                                </div>
                                            </td>
                                        </tr>
                                    );
                                })}

                            {soldItems.length === 0 && (
                                <tr>
                                    <td colSpan={9} className={`px-6 py-4 text-center text-sm transition-colors duration-200 ${darkMode ? 'text-inkfaint' : 'text-inkfaint'}`}>
                                        No sales recorded yet
                                    </td>
                                </tr>
                            )}
                        </tbody>
                    </table>
                </div>
            </div>
        </div>
    );
};

export default StockOverview;