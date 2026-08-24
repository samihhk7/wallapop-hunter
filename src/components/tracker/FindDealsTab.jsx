// FindDealsTab.jsx — adapted for Wallapop Hunter web suite
import React, { useState, useEffect } from 'react';
import { supabase } from '../../lib/supabase.ts';

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:3001';

// Lightweight axios-compatible shim that calls our Railway backend
const axios = {
  get: async (url) => {
    const { data: { session } } = await supabase.auth.getSession();
    const urlObj = new URL(url, 'http://localhost');
    const query = urlObj.searchParams.get('query') || '';
    const marketplaceId = urlObj.pathname.split('/').pop();

    if (marketplaceId !== 'wallapop') {
      return { data: { count: 0, results: [], message: 'Only Wallapop is supported.' } };
    }

    const params = new URLSearchParams({ keyword: query });
    const res = await fetch(`${API_URL}/api/scrape-simple?${params}`, {
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });
    if (!res.ok) throw new Error('Scrape failed');
    const json = await res.json();
    return { data: json };
  }
};
import {
  RefreshCw,
  Search,
  ShoppingCart,
  ExternalLink,
  AlertTriangle,
  Check,
  X,
  Filter,
  PlusCircle,
  Trash2
} from 'lucide-react';

// Marketplace configurations
const MARKETPLACES = [
  {
    id: 'wallapop',
    name: 'Wallapop',
    logo: '/wallapop-logo.png', // Add these images to your public folder
    color: '#12C7A7',
    baseUrl: 'https://es.wallapop.com/app/search?keywords='
  },
  {
    id: 'ebay',
    name: 'eBay',
    logo: '/ebay-logo.png',
    color: '#E53238',
    baseUrl: 'https://www.ebay.es/sch/i.html?_nkw='
  },
  {
    id: 'leboncoin',
    name: 'Leboncoin',
    logo: '/leboncoin-logo.png',
    color: '#F56B2A',
    baseUrl: 'https://www.leboncoin.fr/recherche?text='
  }
];

// Function to create SVG placeholder image
const createImagePlaceholder = (text, bgColor = '#cccccc') => {
  // Create SVG data URL string with the text, works in all browsers
  const svgString = encodeURIComponent(`
    <svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 100 100">
      <rect width="100" height="100" fill="${bgColor}"/>
      <text x="50" y="50" font-family="Arial" font-size="14" fill="white" 
        text-anchor="middle" dominant-baseline="middle">${text}</text>
    </svg>
  `);

  return `data:image/svg+xml;charset=UTF-8,${svgString}`;
};

// Function to handle missing logo images
const createMissingLogos = () => {
  // Check if the logos exist
  const logos = [
    '/wallapop-logo.png',
    '/ebay-logo.png',
    '/leboncoin-logo.png'
  ];

  // For each logo
  logos.forEach(logo => {
    // Create a test image element
    const img = new Image();
    img.onerror = () => {
      console.warn(`Logo ${logo} is missing. Using canvas to create placeholder.`);

      // Create a canvas element
      const canvas = document.createElement('canvas');
      canvas.width = 100;
      canvas.height = 100;
      const ctx = canvas.getContext('2d');

      // Draw a colored rectangle based on the logo name
      if (logo.includes('wallapop')) {
        ctx.fillStyle = '#12C7A7';
      } else if (logo.includes('ebay')) {
        ctx.fillStyle = '#E53238';
      } else if (logo.includes('leboncoin')) {
        ctx.fillStyle = '#F56B2A';
      } else {
        ctx.fillStyle = '#cccccc';
      }

      ctx.fillRect(0, 0, 100, 100);

      // Add text
      ctx.fillStyle = 'white';
      ctx.font = '14px Arial';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      // Extract name from logo path
      const name = logo.replace(/^\/|\.png$/g, '');
      ctx.fillText(name, 50, 50);

      // Convert to data URL and create blob
      const dataUrl = canvas.toDataURL('image/png');

      // Optional: If you want to create an object URL that can be used by img src
      fetch(dataUrl)
        .then(res => res.blob())
        .then(blob => {
          const blobUrl = URL.createObjectURL(blob);

          // Create a style tag to provide a CSS fallback
          const style = document.createElement('style');
          style.innerHTML = `
            img[src$="${logo}"], img[src$="${logo}"]:not([src]),
            img[src$="${logo}"][onerror], img[src$="${logo}"][src=""] {
              background-image: url(${blobUrl}) !important;
              background-size: contain !important;
              background-position: center !important;
              background-repeat: no-repeat !important;
            }
          `;
          document.head.appendChild(style);
        });
    };
    img.src = logo;
  });
};

const FindDealsTab = ({ onAddInvestment, darkMode = false }) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedMarketplaces, setSelectedMarketplaces] = useState(['wallapop']);
  const [isSearching, setIsSearching] = useState(false);
  const [searchResults, setSearchResults] = useState({});
  const [error, setError] = useState(null);
  const [lastUpdated, setLastUpdated] = useState(null);
  const [priceRange, setPriceRange] = useState({ min: 0, max: 5000 });
  const [condition, setCondition] = useState('all');
  const [savedSearches, setSavedSearches] = useState([]);

  // Load saved searches from localStorage on component mount and create missing logos
  useEffect(() => {
    const saved = localStorage.getItem('savedSearches');
    if (saved) {
      try {
        setSavedSearches(JSON.parse(saved));
      } catch (err) {
        console.error('Error loading saved searches:', err);
      }
    }

    // Create missing logos if needed
    createMissingLogos();
  }, []);

  // Save searches to localStorage when changed
  useEffect(() => {
    if (savedSearches.length > 0) {
      localStorage.setItem('savedSearches', JSON.stringify(savedSearches));
    }
  }, [savedSearches]);

  // Function to save a search
  const saveSearch = () => {
    if (!searchTerm) return;

    const newSearch = {
      id: Date.now(),
      term: searchTerm,
      marketplaces: [...selectedMarketplaces],
      date: new Date().toISOString()
    };

    setSavedSearches(prev => [newSearch, ...prev]);
  };

  // Function to load a saved search
  const loadSearch = (search) => {
    setSearchTerm(search.term);
    setSelectedMarketplaces(search.marketplaces);
  };

  // Function to delete a saved search
  const deleteSearch = (id) => {
    setSavedSearches(prev => prev.filter(search => search.id !== id));
  };

  // Function to toggle marketplace selection
  const toggleMarketplace = (marketplaceId) => {
    setSelectedMarketplaces(prev => {
      if (prev.includes(marketplaceId)) {
        return prev.filter(id => id !== marketplaceId);
      } else {
        return [...prev, marketplaceId];
      }
    });
  };

  // Function to open marketplace search directly
  const openMarketplaceSearch = (marketplaceId) => {
    if (!searchTerm) return;

    const marketplace = MARKETPLACES.find(m => m.id === marketplaceId);
    if (marketplace) {
      window.open(marketplace.baseUrl + encodeURIComponent(searchTerm), '_blank');
    }
  };

  // Main search function - Now using real API calls with robust error handling
  const searchDeals = async () => {
    if (!searchTerm) {
      setError('Please enter a search term');
      return;
    }

    if (selectedMarketplaces.length === 0) {
      setError('Please select at least one marketplace');
      return;
    }

    setIsSearching(true);
    setError(null);

    // Initialize results object
    const results = {};

    try {
      // For each selected marketplace, make an API call to the scraper backend
      for (const marketplaceId of selectedMarketplaces) {
        try {
          console.log(`Fetching results from ${marketplaceId}...`);

          // Call the scraper backend API with timeout
          const response = await Promise.race([
            axios.get(`/api/scrape/${marketplaceId}?query=${encodeURIComponent(searchTerm)}`),
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error('Request timeout')), 30000)
            )
          ]);

          console.log(`Received ${response.data.count} results from ${marketplaceId}`);

          // Store the results
          results[marketplaceId] = {
            marketplace: response.data.marketplace,
            count: response.data.count,
            listings: response.data.listings,
            // Add marketplace color and branding
            color: MARKETPLACES.find(m => m.id === marketplaceId).color,
            logo: MARKETPLACES.find(m => m.id === marketplaceId).logo
          };
        } catch (err) {
          console.error(`Error fetching from ${marketplaceId}:`, err);

          // Generate fallback mock data if API call fails
          const mockListings = [];

          for (let i = 0; i < 5; i++) {
            mockListings.push({
              id: `${marketplaceId}-mock-${i}`,
              title: `${searchTerm} - Mock Item ${i + 1} (API Error Fallback)`,
              price: 100 + (i * 50),
              condition: i % 2 === 0 ? 'New' : 'Used',
              location: 'Spain',
              image: `/api/placeholder/400/400?text=${marketplaceId}`,
              url: MARKETPLACES.find(m => m.id === marketplaceId).baseUrl + encodeURIComponent(searchTerm),
              posted: 'Mock data (API error)',
              description: 'This is mock data shown because the API request failed.',
              marketplace: `${MARKETPLACES.find(m => m.id === marketplaceId).name} (Mock)`
            });
          }

          results[marketplaceId] = {
            marketplace: `${MARKETPLACES.find(m => m.id === marketplaceId).name} (Mock)`,
            count: mockListings.length,
            listings: mockListings,
            color: MARKETPLACES.find(m => m.id === marketplaceId).color,
            logo: MARKETPLACES.find(m => m.id === marketplaceId).logo
          };

          console.log(`Generated ${mockListings.length} mock results for ${marketplaceId} due to API error`);
        }
      }

      setSearchResults(results);
      setLastUpdated(new Date());
    } catch (err) {
      console.error('Error searching deals:', err);
      setError('Error fetching results. Please try again later.');
    } finally {
      setIsSearching(false);
    }
  };

  // Filter results based on price range and condition
  const getFilteredResults = () => {
    const filtered = {};

    Object.keys(searchResults).forEach(marketplaceId => {
      const result = searchResults[marketplaceId];

      // Filter listings based on current filters
      const filteredListings = result.listings.filter(listing => {
        // Check price range
        if (listing.price < priceRange.min || listing.price > priceRange.max) {
          return false;
        }

        // Check condition
        if (condition !== 'all' && !listing.condition.toLowerCase().includes(condition.toLowerCase())) {
          return false;
        }

        return true;
      });

      // Only include marketplace if it has results after filtering
      if (filteredListings.length > 0) {
        filtered[marketplaceId] = {
          ...result,
          listings: filteredListings,
          count: filteredListings.length
        };
      }
    });

    return filtered;
  };

  // Aggregate all listings across marketplaces for comparison view
  const getAllListings = () => {
    const filtered = getFilteredResults();
    let allListings = [];

    Object.keys(filtered).forEach(marketplaceId => {
      const result = filtered[marketplaceId];
      allListings = [
        ...allListings,
        ...result.listings.map(listing => ({
          ...listing,
          marketplace: result.marketplace,
          marketplaceColor: result.color,
          marketplaceLogo: result.logo
        }))
      ];
    });

    // Sort by price
    allListings.sort((a, b) => a.price - b.price);

    return allListings;
  };

  // Handler for adding a listing as an investment
  const handleAddAsInvestment = (listing) => {
    // Get current date in Spanish format (DD-MM-YYYY)
    const now = new Date();
    const day = String(now.getDate()).padStart(2, '0');
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const year = now.getFullYear();
    const todayDate = `${day}-${month}-${year}`;

    // Create new investment item
    const newInvestment = {
      description: listing.title,
      purchasePrice: listing.price.toString(),
      partsPrice: '0',
      expectedResellPrice: Math.round(listing.price * 1.3).toString(), // Suggest 30% markup
      status: 'Pending',
      date: todayDate,
      units: 1,
      source: listing.marketplace,
      sourceUrl: listing.url
    };

    // Call the parent's onAddInvestment function
    onAddInvestment(newInvestment);
  };

  // Render the component
  return (
    <div className={`p-6 rounded-lg shadow transition-colors duration-200 ${darkMode ? 'bg-gray-800' : 'bg-white'}`}>
      <h2 className={`text-xl font-bold mb-4 flex items-center transition-colors duration-200 ${darkMode ? 'text-white' : 'text-gray-900'}`}>
        <Search className="h-5 w-5 mr-2 text-blue-600" />
        Find Deals
      </h2>

      {/* Legal disclaimer */}
      <div className={`p-4 mb-6 rounded-md border transition-colors duration-200 ${darkMode
          ? 'bg-yellow-900/20 border-yellow-700'
          : 'bg-yellow-50 border-yellow-200'
        }`}>
        <div className="flex items-start">
          <AlertTriangle className={`h-5 w-5 mr-2 flex-shrink-0 mt-0.5 transition-colors duration-200 ${darkMode ? 'text-yellow-400' : 'text-yellow-600'
            }`} />
          <div className={`text-sm transition-colors duration-200 ${darkMode ? 'text-yellow-200' : 'text-yellow-800'
            }`}>
            <p className="font-medium mb-1">Important Information</p>
            <p>This feature uses web scraping for price comparison. In a production environment:</p>
            <ul className="list-disc ml-5 mt-1 space-y-1">
              <li>Check the Terms of Service of each marketplace</li>
              <li>Consider using official APIs when available</li>
              <li>Implement rate limiting to avoid being blocked</li>
              <li>Respect robots.txt and add appropriate delays between requests</li>
            </ul>
          </div>
        </div>
      </div>

      <div className="space-y-6">
        {/* Search controls */}
        <div className="space-y-4">
          <div className="flex flex-col md:flex-row gap-4">
            <div className="flex-grow space-y-2">
              <label htmlFor="search-term" className={`block text-sm font-medium transition-colors duration-200 ${darkMode ? 'text-gray-300' : 'text-gray-700'
                }`}>Search Term</label>
              <input
                id="search-term"
                className={`border p-2 w-full rounded-md transition-colors duration-200 ${darkMode
                    ? 'bg-gray-700 border-gray-600 text-gray-200 placeholder-gray-400'
                    : 'bg-white border-gray-300 text-gray-900 placeholder-gray-500'
                  }`}
                placeholder="e.g., MacBook Pro 2019"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    searchDeals();
                  }
                }}
              />
            </div>

            <div className="flex items-end space-x-2">
              <button
                onClick={searchDeals}
                disabled={isSearching}
                className="inline-flex items-center px-4 py-2 border border-transparent rounded-md shadow-sm text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:bg-blue-300 transition-colors duration-200"
              >
                {isSearching ? (
                  <>
                    <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                    Searching...
                  </>
                ) : (
                  <>
                    <Search className="h-4 w-4 mr-2" />
                    Search
                  </>
                )}
              </button>

              <button
                onClick={saveSearch}
                disabled={!searchTerm}
                className={`inline-flex items-center px-3 py-2 border rounded-md shadow-sm text-sm font-medium transition-colors duration-200 ${darkMode
                    ? 'border-gray-600 text-gray-300 bg-gray-700 hover:bg-gray-600 disabled:bg-gray-800 disabled:text-gray-500'
                    : 'border-gray-300 text-gray-700 bg-white hover:bg-gray-50 disabled:bg-gray-100 disabled:text-gray-400'
                  }`}
              >
                <PlusCircle className="h-4 w-4 mr-1" />
                Save
              </button>
            </div>
          </div>

          {/* Marketplace selection */}
          <div>
            <label className={`block text-sm font-medium mb-2 transition-colors duration-200 ${darkMode ? 'text-gray-300' : 'text-gray-700'
              }`}>Marketplaces</label>
            <div className="flex flex-wrap gap-2">
              {MARKETPLACES.map(marketplace => (
                <div key={marketplace.id} className="flex">
                  <button
                    className={`inline-flex items-center px-3 py-1.5 rounded-l-md text-sm font-medium border transition-colors duration-200 ${selectedMarketplaces.includes(marketplace.id)
                        ? `${darkMode ? 'border-gray-600' : 'border-gray-300'}`
                        : `${darkMode ? 'bg-gray-700 text-gray-400 border-gray-600' : 'bg-gray-100 text-gray-600 border-gray-300'}`
                      }`}
                    onClick={() => toggleMarketplace(marketplace.id)}
                    style={selectedMarketplaces.includes(marketplace.id)
                      ? { backgroundColor: `${marketplace.color}20`, borderColor: `${marketplace.color}40`, color: marketplace.color }
                      : {}}
                  >
                    {selectedMarketplaces.includes(marketplace.id)
                      ? <Check className="h-3.5 w-3.5 mr-1" />
                      : <span className="h-3.5 w-3.5 mr-1" />}
                    {marketplace.name}
                  </button>
                  <button
                    className={`inline-flex items-center px-2 py-1.5 rounded-r-md border border-l-0 text-sm transition-colors duration-200 ${darkMode
                        ? 'border-gray-600 bg-gray-700 hover:bg-gray-600'
                        : 'border-gray-300 bg-gray-50 hover:bg-gray-100'
                      }`}
                    onClick={() => openMarketplaceSearch(marketplace.id)}
                    title={`Search directly on ${marketplace.name}`}
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>

          {/* Filters - only show when there are results */}
          {Object.keys(searchResults).length > 0 && (
            <div className={`border rounded-md p-4 transition-colors duration-200 ${darkMode
                ? 'border-gray-600 bg-gray-700'
                : 'border-gray-200 bg-gray-50'
              }`}>
              <h3 className={`text-sm font-medium mb-3 flex items-center transition-colors duration-200 ${darkMode ? 'text-gray-300' : 'text-gray-700'
                }`}>
                <Filter className="h-4 w-4 mr-1" />
                Filters
              </h3>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* Price Range Filter */}
                <div>
                  <label className={`block text-xs font-medium mb-1 transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                    }`}>
                    Price Range: €{priceRange.min} - €{priceRange.max}
                  </label>
                  <div className="flex items-center space-x-2">
                    <input
                      type="range"
                      min="0"
                      max="5000"
                      step="50"
                      value={priceRange.min}
                      onChange={(e) => setPriceRange({ ...priceRange, min: parseInt(e.target.value) })}
                      className="w-full"
                    />
                    <span className={`text-xs font-medium transition-colors duration-200 ${darkMode ? 'text-gray-300' : 'text-gray-700'
                      }`}>to</span>
                    <input
                      type="range"
                      min="0"
                      max="5000"
                      step="50"
                      value={priceRange.max}
                      onChange={(e) => setPriceRange({ ...priceRange, max: parseInt(e.target.value) })}
                      className="w-full"
                    />
                  </div>
                </div>

                {/* Condition Filter */}
                <div>
                  <label className={`block text-xs font-medium mb-1 transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                    }`}>
                    Condition
                  </label>
                  <select
                    value={condition}
                    onChange={(e) => setCondition(e.target.value)}
                    className={`border rounded-md p-1.5 text-sm w-full transition-colors duration-200 ${darkMode
                        ? 'bg-gray-600 border-gray-500 text-gray-200'
                        : 'bg-white border-gray-300 text-gray-900'
                      }`}
                  >
                    <option value="all">All Conditions</option>
                    <option value="new">New</option>
                    <option value="like new">Like New</option>
                    <option value="good">Good</option>
                    <option value="parts">For Parts/Repair</option>
                  </select>
                </div>
              </div>
            </div>
          )}

          {/* Saved Searches */}
          {savedSearches.length > 0 && (
            <div className={`border rounded-md overflow-hidden transition-colors duration-200 ${darkMode ? 'border-gray-600' : 'border-gray-200'
              }`}>
              <h3 className={`px-4 py-2 text-sm font-medium border-b transition-colors duration-200 ${darkMode
                  ? 'bg-gray-700 border-gray-600 text-gray-300'
                  : 'bg-gray-50 border-gray-200 text-gray-700'
                }`}>
                Saved Searches
              </h3>
              <div className="max-h-40 overflow-y-auto">
                {savedSearches.map(search => (
                  <div
                    key={search.id}
                    className={`border-b last:border-0 flex justify-between items-center px-4 py-2 transition-colors duration-200 ${darkMode
                        ? 'border-gray-600 hover:bg-gray-700'
                        : 'border-gray-100 hover:bg-gray-50'
                      }`}
                  >
                    <button
                      className={`text-left flex-grow text-sm py-1 transition-colors duration-200 ${darkMode ? 'text-gray-200' : 'text-gray-900'
                        }`}
                      onClick={() => loadSearch(search)}
                    >
                      <span className="font-medium">{search.term}</span>
                      <span className={`text-xs ml-2 transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                        }`}>
                        {search.marketplaces.map(id => MARKETPLACES.find(m => m.id === id)?.name || id).join(', ')}
                      </span>
                    </button>
                    <button
                      onClick={() => deleteSearch(search.id)}
                      className={`transition-colors duration-200 ${darkMode
                          ? 'text-gray-500 hover:text-red-400'
                          : 'text-gray-400 hover:text-red-500'
                        }`}
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Error message */}
        {error && (
          <div className={`p-4 rounded-md flex items-center transition-colors duration-200 ${darkMode
              ? 'bg-red-900/20 text-red-300'
              : 'bg-red-50 text-red-700'
            }`}>
            <AlertTriangle className={`h-5 w-5 mr-2 transition-colors duration-200 ${darkMode ? 'text-red-400' : 'text-red-500'
              }`} />
            {error}
          </div>
        )}

        {/* Results section */}
        {isSearching ? (
          <div className={`border rounded-lg p-8 flex flex-col items-center justify-center transition-colors duration-200 ${darkMode
              ? 'border-gray-600 bg-gray-700'
              : 'border-gray-200 bg-gray-50'
            }`}>
            <RefreshCw className="h-8 w-8 text-blue-500 animate-spin mb-4" />
            <p className={`transition-colors duration-200 ${darkMode ? 'text-gray-300' : 'text-gray-600'
              }`}>Searching across marketplaces...</p>
            <p className={`text-sm mt-1 transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
              }`}>This may take a moment as we gather the latest prices</p>
          </div>
        ) : Object.keys(searchResults).length > 0 && (
          <div className="space-y-8">
            <div className="flex justify-between items-center">
              <h3 className={`text-lg font-medium transition-colors duration-200 ${darkMode ? 'text-white' : 'text-gray-900'
                }`}>
                Results ({getAllListings().length} items found)
              </h3>
              {lastUpdated && (
                <p className={`text-xs transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                  }`}>
                  Last updated: {lastUpdated.toLocaleTimeString()}
                </p>
              )}
            </div>

            {/* Unified view - all marketplace results combined */}
            <div className={`border rounded-lg overflow-hidden shadow-sm transition-colors duration-200 ${darkMode ? 'border-gray-600' : 'border-gray-200'
              }`}>
              <div className={`px-4 py-2 border-b font-medium transition-colors duration-200 ${darkMode
                  ? 'bg-gray-700 border-gray-600 text-gray-300'
                  : 'bg-gray-50 border-gray-200 text-gray-900'
                }`}>
                All Listings (Lowest Price First)
              </div>
              <div className={`divide-y transition-colors duration-200 ${darkMode ? 'divide-gray-600' : 'divide-gray-200'
                }`}>
                {getAllListings().map(listing => (
                  <div key={listing.id} className={`p-4 flex flex-col md:flex-row gap-4 transition-colors duration-200 ${darkMode ? 'hover:bg-gray-700' : 'hover:bg-gray-50'
                    }`}>
                    <div className={`md:w-24 md:h-24 rounded-md flex-shrink-0 flex items-center justify-center transition-colors duration-200 ${darkMode ? 'bg-gray-600' : 'bg-gray-100'
                      }`}>
                      <img
                        src={listing.image}
                        alt={listing.title || 'Product image'}
                        className="object-cover w-full h-full rounded-md"
                        onError={(e) => {
                          e.target.onerror = null; // Prevent infinite error loop

                          // Create a placeholder image as a data URL (works without server)
                          const canvas = document.createElement('canvas');
                          canvas.width = 100;
                          canvas.height = 100;
                          const ctx = canvas.getContext('2d');

                          // Background color based on marketplace
                          let bgColor = '#cccccc';
                          if (listing.marketplaceColor) {
                            bgColor = listing.marketplaceColor;
                          } else if (listing.marketplace) {
                            if (listing.marketplace.toLowerCase().includes('wallapop')) {
                              bgColor = '#12C7A7';
                            } else if (listing.marketplace.toLowerCase().includes('ebay')) {
                              bgColor = '#E53238';
                            } else if (listing.marketplace.toLowerCase().includes('leboncoin')) {
                              bgColor = '#F56B2A';
                            }
                          }

                          // Draw colored background
                          ctx.fillStyle = bgColor;
                          ctx.fillRect(0, 0, 100, 100);

                          // Add text
                          ctx.fillStyle = 'white';
                          ctx.font = 'bold 14px Arial';
                          ctx.textAlign = 'center';
                          ctx.textBaseline = 'middle';

                          // Show price if available, otherwise marketplace name
                          const text = listing.price ? `€${listing.price}` :
                            (listing.marketplace ? listing.marketplace.split(' ')[0] : 'Product');
                          ctx.fillText(text, 50, 50);

                          // Set src to data URL
                          e.target.src = canvas.toDataURL('image/png');
                        }}
                      />
                    </div>

                    <div className="flex-grow space-y-1">
                      <div className="flex items-start justify-between">
                        <h4 className={`font-medium transition-colors duration-200 ${darkMode ? 'text-gray-200' : 'text-gray-900'
                          }`}>{listing.title}</h4>
                        <span className={`text-lg font-bold ml-2 transition-colors duration-200 ${darkMode ? 'text-gray-200' : 'text-gray-900'
                          }`}>€{typeof listing.price === 'number' ? listing.price : parseInt(listing.price || 0)}</span>
                      </div>

                      <p className={`text-sm line-clamp-2 transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-600'
                        }`}>{listing.description || "No description available"}</p>

                      <div className="flex items-center flex-wrap gap-2 mt-2">
                        <span
                          className="inline-flex items-center px-2 py-1 rounded-full text-xs font-medium"
                          style={{
                            backgroundColor: `${listing.marketplaceColor}20`,
                            color: listing.marketplaceColor
                          }}
                        >
                          {listing.marketplace}
                        </span>

                        <span className={`inline-flex items-center px-2 py-1 rounded-full text-xs font-medium transition-colors duration-200 ${darkMode
                            ? 'bg-gray-600 text-gray-300'
                            : 'bg-gray-100 text-gray-800'
                          }`}>
                          {listing.condition}
                        </span>

                        <span className={`text-xs transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                          }`}>
                          {listing.location} • {listing.posted}
                        </span>
                      </div>
                    </div>

                    <div className="flex md:flex-col md:justify-center gap-2">
                      <button
                        onClick={() => handleAddAsInvestment(listing)}
                        className="inline-flex items-center px-3 py-1.5 border border-transparent text-sm font-medium rounded-md shadow-sm text-white bg-blue-600 hover:bg-blue-700 transition-colors duration-200"
                      >
                        <ShoppingCart className="h-4 w-4 mr-1" />
                        Add
                      </button>

                      <a
                        href={listing.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={`inline-flex items-center justify-center px-3 py-1.5 border text-sm font-medium rounded-md transition-colors duration-200 ${darkMode
                            ? 'border-gray-600 text-gray-300 bg-gray-700 hover:bg-gray-600'
                            : 'border-gray-300 text-gray-700 bg-white hover:bg-gray-50'
                          }`}
                      >
                        <ExternalLink className="h-4 w-4 mr-1" />
                        View
                      </a>
                    </div>
                  </div>
                ))}

                {getAllListings().length === 0 && (
                  <div className={`p-8 text-center transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                    }`}>
                    No listings match your current filters.
                  </div>
                )}
              </div>
            </div>

            {/* Individual marketplace sections */}
            {Object.keys(getFilteredResults()).map(marketplaceId => {
              const result = getFilteredResults()[marketplaceId];
              return (
                <div key={marketplaceId} className={`border rounded-lg overflow-hidden shadow-sm transition-colors duration-200 ${darkMode ? 'border-gray-600' : 'border-gray-200'
                  }`}>
                  <div
                    className={`px-4 py-2 border-b font-medium flex items-center justify-between transition-colors duration-200 ${darkMode ? 'border-gray-600' : 'border-gray-200'
                      }`}
                    style={{ backgroundColor: `${result.color}10` }}
                  >
                    <div className="flex items-center">
                      <span className="font-medium" style={{ color: result.color }}>
                        {result.marketplace}
                      </span>
                      <span className={`ml-2 text-sm transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-600'
                        }`}>
                        ({result.count} listings)
                      </span>
                    </div>

                    <a
                      href={`${MARKETPLACES.find(m => m.id === marketplaceId).baseUrl}${encodeURIComponent(searchTerm)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={`text-xs flex items-center transition-colors duration-200 ${darkMode
                          ? 'text-gray-400 hover:text-gray-300'
                          : 'text-gray-500 hover:text-gray-700'
                        }`}
                    >
                      View on site
                      <ExternalLink className="h-3 w-3 ml-1" />
                    </a>
                  </div>

                  <div className={`max-h-96 overflow-y-auto divide-y transition-colors duration-200 ${darkMode ? 'divide-gray-600' : 'divide-gray-200'
                    }`}>
                    {result.listings.map(listing => (
                      <div key={listing.id} className={`p-4 flex flex-col md:flex-row gap-4 transition-colors duration-200 ${darkMode ? 'hover:bg-gray-700' : 'hover:bg-gray-50'
                        }`}>
                        <div className={`md:w-20 md:h-20 rounded-md flex-shrink-0 flex items-center justify-center transition-colors duration-200 ${darkMode ? 'bg-gray-600' : 'bg-gray-100'
                          }`}>
                          <img
                            src={listing.image}
                            alt={listing.title || 'Product image'}
                            className="object-cover w-full h-full rounded-md"
                            onError={(e) => {
                              e.target.onerror = null;
                              const color = result.color || '#cccccc';
                              const text = listing.price ? `€${listing.price}` :
                                (result.marketplace ? result.marketplace.split(' ')[0] : 'Product');
                              e.target.src = createImagePlaceholder(text, color);
                            }}
                          />
                        </div>

                        <div className="flex-grow space-y-1">
                          <div className="flex items-start justify-between">
                            <h4 className={`font-medium transition-colors duration-200 ${darkMode ? 'text-gray-200' : 'text-gray-900'
                              }`}>{listing.title}</h4>
                            <span className={`text-lg font-bold ml-2 transition-colors duration-200 ${darkMode ? 'text-gray-200' : 'text-gray-900'
                              }`}>€{typeof listing.price === 'number' ? listing.price : parseInt(listing.price || 0)}</span>
                          </div>

                          <p className={`text-sm line-clamp-2 transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-600'
                            }`}>{listing.description || "No description available"}</p>

                          <div className="flex items-center flex-wrap gap-2">
                            <span className={`inline-flex items-center px-2 py-1 rounded-full text-xs font-medium transition-colors duration-200 ${darkMode
                                ? 'bg-gray-600 text-gray-300'
                                : 'bg-gray-100 text-gray-800'
                              }`}>
                              {listing.condition}
                            </span>

                            <span className={`text-xs transition-colors duration-200 ${darkMode ? 'text-gray-400' : 'text-gray-500'
                              }`}>
                              {listing.location} • {listing.posted}
                            </span>
                          </div>
                        </div>

                        <div className="flex md:flex-col md:justify-center gap-2">
                          <button
                            onClick={() => handleAddAsInvestment(listing)}
                            className="inline-flex items-center px-3 py-1.5 border border-transparent text-sm font-medium rounded-md shadow-sm text-white bg-blue-600 hover:bg-blue-700 transition-colors duration-200"
                          >
                            <ShoppingCart className="h-4 w-4 mr-1" />
                            Add
                          </button>

                          <a
                            href={listing.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className={`inline-flex items-center justify-center px-3 py-1.5 border text-sm font-medium rounded-md transition-colors duration-200 ${darkMode
                                ? 'border-gray-600 text-gray-300 bg-gray-700 hover:bg-gray-600'
                                : 'border-gray-300 text-gray-700 bg-white hover:bg-gray-50'
                              }`}
                          >
                            <ExternalLink className="h-4 w-4 mr-1" />
                            View
                          </a>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};

export default FindDealsTab;