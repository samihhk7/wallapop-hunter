import { app, BrowserWindow, ipcMain, shell, powerSaveBlocker } from 'electron'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer'
import pLimit from 'p-limit'

// ---------------------------------------------------------
// 1. CONFIGURATION
// ---------------------------------------------------------
const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// OPTIMIZATION: Tighter sleep times (Human-like but fast)
const randomSleep = (min: number, max: number) => {
  const ms = Math.floor(Math.random() * (max - min + 1) + min);
  return new Promise(resolve => setTimeout(resolve, ms));
};

process.env.DIST = path.join(__dirname, '../dist')
process.env.VITE_PUBLIC = app.isPackaged ? process.env.DIST : path.join(__dirname, '../public')

let win: BrowserWindow | null
const VITE_DEV_SERVER_URL = process.env['VITE_DEV_SERVER_URL']

// Global browser instance for cancellation
let activeBrowser: any = null;

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      sandbox: true,
    },
  })

  // Open external links in default browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http')) shell.openExternal(url)
    return { action: 'deny' }
  })

  if (VITE_DEV_SERVER_URL) {
    win.loadURL(VITE_DEV_SERVER_URL)
  } else {
    win.loadFile(path.join(process.env.DIST, 'index.html'))
  }
}

const sendUpdate = (msg: string, progress: number) => {
  if (win) {
    win.webContents.send('scan-progress', { message: msg, percent: progress });
  }
};

// ---------------------------------------------------------
// INSOMNIA MODE (Prevent Sleep)
// ---------------------------------------------------------
let insomniaId: number | null = null;

ipcMain.handle('toggle-insomnia', (event, enable: boolean) => {
  if (enable) {
    if (insomniaId === null) {
      insomniaId = powerSaveBlocker.start('prevent-display-sleep');
      console.log(`☕ Insomnia Mode ON (ID: ${insomniaId})`);
    }
  } else {
    if (insomniaId !== null) {
      powerSaveBlocker.stop(insomniaId);
      console.log(`😴 Insomnia Mode OFF (ID: ${insomniaId})`);
      insomniaId = null;
    }
  }
  return insomniaId !== null;
});

// ---------------------------------------------------------
// KILL SCAN - Force Stop Current Scan
// ---------------------------------------------------------
ipcMain.handle('kill-scan', async () => {
  console.log('🛑 Kill scan requested');
  if (activeBrowser) {
    try {
      await activeBrowser.close();
      activeBrowser = null;
      sendUpdate("Scan cancelled by user", 0);
      console.log('✅ Browser killed successfully');
      return true;
    } catch (error) {
      console.error('❌ Error killing browser:', error);
      activeBrowser = null;
      return false;
    }
  }
  console.log('⚠️ No active browser to kill');
  return false;
});

// ---------------------------------------------------------
// 2. SCRAPER LOGIC
// ---------------------------------------------------------
ipcMain.handle('scrape', async (event, keyword, minPrice, maxPrice, depth, mustInclude, deepScan, sortBy) => {
  const scrolls = depth || 3; 
  console.log(`🔎 Scan Started: "${keyword}" | Sort: ${sortBy} | Speed: FAST`);
  
  sendUpdate("Initializing Ghost Browser...", 5);

  const browser = await puppeteer.launch({
    headless: "new", 
    defaultViewport: null,
    args: ['--start-maximized', '--no-sandbox', '--disable-setuid-sandbox'] 
  });
  
  // Store browser globally for cancellation
  activeBrowser = browser;
  
  const page = await browser.newPage();
  await page.setUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36");

  // --- SPEED HACK: Block Visuals on Main Page ---
  // This drastically reduces load time for the scrolling phase
  await page.setRequestInterception(true);
  page.on('request', (req) => {
      if (['font', 'image', 'media', 'stylesheet'].includes(req.resourceType())) req.abort();
      else req.continue();
  });

  let searchUrl = `https://es.wallapop.com/app/search?keywords=${encodeURIComponent(keyword)}&filters_source=search_box`;
  if (minPrice) searchUrl += `&min_sale_price=${minPrice}`;
  if (maxPrice) searchUrl += `&max_sale_price=${maxPrice}`;
  
  // Apply Sort Mode
  if (sortBy === 'newest') searchUrl += `&order_by=newest`;

  try {
    sendUpdate("Navigating...", 10);
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });

    // Cookie Consent (Fast Click)
    try {
      const cookieBtn = await page.waitForSelector('#onetrust-accept-btn-handler', { timeout: 2000 });
      if (cookieBtn) { 
        await cookieBtn.click(); 
        await randomSleep(500, 800); 
      }
    } catch (e) { }

    // --- SCROLLING LOOP ---
    for (let i = 0; i < scrolls; i++) {
      const percent = 10 + ((i / scrolls) * 20);
      sendUpdate(`Scrolling Page ${i + 1}/${scrolls}...`, percent);
      
      await page.evaluate(() => window.scrollBy(0, document.body.scrollHeight));
      await randomSleep(600, 1000); // Optimized wait

      const clicked = await page.evaluate(() => {
        const allHosts = Array.from(document.querySelectorAll('walla-button'));
        const host = allHosts.find(h => h.getAttribute('text')?.includes('Cargar más'));
        if (host && host.shadowRoot) {
          const btn = host.shadowRoot.querySelector('button');
          if (btn) { btn.click(); return true; }
        }
        return false;
      });
      if (clicked) await randomSleep(1000, 1500); // Shorter pause after click
    }

    sendUpdate("Extracting Items...", 35);
    try { await page.waitForSelector('a[href*="/item/"]', { timeout: 3000 }); } catch (e) { }

    const rawResults = await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('a[href*="/item/"]'));
      return cards.map(card => {
        const imgEl = card.querySelector('img');
        
        let title = "No Title";
        const titleEl = card.querySelector('h3') || card.querySelector('[class*="ItemCard__title"]');
        if (titleEl) {
          title = titleEl.innerText.trim();
        } else {
          const textLines = (card as HTMLElement).innerText.split('\n').filter(t => t.trim() !== '');
          title = textLines.find(t => !t.includes('€') && t.length > 3 && !/^\d+\s*\/\s*\d+$/.test(t)) || "No Title";
        }

        let price = "0 €";
        const priceEl = card.querySelector('[class*="ItemCard__price"]');
        if (priceEl) price = priceEl.innerText.trim();
        else {
             const textLines = (card as HTMLElement).innerText.split('\n');
             price = textLines.find(t => t.includes('€')) || "0 €";
        }

        const reservedBadge = card.querySelector('wallapop-badge[badge-type="reserved"]');
        const isReserved = !!reservedBadge; 

        return {
          title: title,
          price: price,
          image: imgEl?.getAttribute('src') || "",
          url: (card as HTMLAnchorElement).href,
          views: 0, likes: 0, is_hot: false, is_reserved: isReserved,
          time_ago: "", minutes_ago: 999999, description: "",
          sellerName: "Unknown", sellerRating: 0, sellerReviews: 0
        };
      });
    });

    let finalResults = rawResults;
    if (mustInclude && mustInclude.trim() !== "") {
      finalResults = rawResults.filter(item => item.title.toLowerCase().includes(mustInclude.toLowerCase()));
    }

    sendUpdate(`Found ${finalResults.length} Items. Deep Scanning...`, 40);

    // --- DEEP SCAN ---
    if (deepScan === true && finalResults.length > 0) {
      const limit = pLimit(4); // 4 concurrent tabs instead of 15
      let completed = 0;

      const parseTime = (str: string) => {
        if (!str) return 999999;
        str = str.toLowerCase();
        const num = parseInt(str.match(/(\d+)/)?.[1] || "0");
        if (str.includes('segundo')) return 1;
        if (str.includes('minut')) return num;
        if (str.includes('hora')) return num * 60;
        if (str.includes('día') || str.includes('dia')) return num * 60 * 24;
        return 999999;
      };

      await Promise.all(finalResults.map(item => limit(async () => {
        let tab: any;
        try {
          tab = await browser.newPage();
          await tab.setRequestInterception(true);
          tab.on('request', (req: any) => {
            if (['image', 'font', 'stylesheet', 'media'].includes(req.resourceType())) req.abort();
            else req.continue();
          });

          await tab.goto(item.url, { waitUntil: 'domcontentloaded', timeout: 20000 });
          await randomSleep(300, 600);

          const stats = await tab.evaluate(() => {
            let views = 0;
            const vEl = document.querySelector('span[aria-label="Views"], span[aria-label="Vistas"]');
            if (vEl && vEl.textContent) views = parseInt(vEl.textContent.replace(/\D/g, '')) || 0;

            let likes = 0;
            const favBtn = document.querySelector('button[class*="FavoriteCounterButton"], button[aria-label*="Favorit"], button[aria-label*="favorit"]');
            if (favBtn) {
              const txt = (favBtn as HTMLElement).innerText.trim();
              if (/^\d+$/.test(txt)) likes = parseInt(txt);
            }

            let timeText = "";
            const timeEl = document.querySelector('span[class*="ItemDetailStats__description"]');
            if (timeEl) timeText = timeEl.textContent?.trim() || "";

            let desc = "";
            const descEl = document.querySelector('[class*="ItemDetailTwoColumns__description"], .js__description');
            if (descEl) desc = descEl.textContent?.trim() || "";

            let sellerName = "Unknown";
            let sellerRating = 0.0;
            let sellerReviews = 0;

            const nameEl = document.querySelector('h2, [class*="ItemDetailSellerProfile__name"]');
            if (nameEl) sellerName = nameEl.textContent?.trim() || "Unknown";

            const rateEl = document.querySelector('[class*="ItemDetailSellerProfile__rating__score"]');
            if (rateEl) sellerRating = parseFloat(rateEl.textContent?.trim() || "0");

            const revEl = document.querySelector('[class*="ItemDetailSellerProfile__rating__reviews"]');
            if (revEl) {
              const m = (revEl.textContent || "").match(/(\d+)/);
              if (m) sellerReviews = parseInt(m[1]);
            }

            return { views, likes, timeText, desc, sellerName, sellerRating, sellerReviews };
          });

          item.views = stats.views;
          item.likes = stats.likes;
          item.time_ago = stats.timeText;
          item.description = stats.desc;
          item.sellerName = stats.sellerName;
          item.sellerRating = stats.sellerRating;
          item.sellerReviews = stats.sellerReviews;
          item.minutes_ago = parseTime(stats.timeText);
          if (item.views > 50 || item.likes > 3 || item.is_reserved) item.is_hot = true;

          await tab.close();
        } catch {
          try { if (tab) await tab.close(); } catch { /* ignore */ }
        }

        completed++;
        sendUpdate(`Deep scanning... ${completed}/${finalResults.length}`, 40 + (completed / finalResults.length) * 55);
      })));
    }

    sendUpdate("Done.", 100);
    activeBrowser = null; // Clear reference
    setTimeout(() => browser.close(), 1000); 
    return finalResults;

  } catch (error) {
    console.error("❌ Fatal Error:", error);
    activeBrowser = null; // Clear reference
    await browser.close();
    return [];
  }
})

// Lifecycle
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow() })
app.whenReady().then(createWindow)