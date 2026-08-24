import { app, shell, BrowserWindow, ipcMain, powerSaveBlocker } from 'electron'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { spawn, ChildProcess } from 'node:child_process'
import fs from 'node:fs' // ✅ KEY IMPORT: Allows reading the CSV file
import path from 'node:path'

// Global reference to the Python process so we can kill it
let pythonProcess: ChildProcess | null = null;
let insomniaId: number | null = null;

function createWindow(): void {
  const mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#0f172a', // Slate-900 background
    titleBarStyle: 'hiddenInset', // Nice Mac traffic lights
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'), // ✅ Matches your structure
      sandbox: false,
      contextIsolation: true
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.whenReady().then(() => {
  electronApp.setAppUserModelId('com.electron')

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  createWindow()

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

// ---------------------------------------------------------
// 1. SCRAPER ENGINE HANDLER (Python Spawner)
// ---------------------------------------------------------
ipcMain.handle('scrape', async (_event, keyword, min, max, depth, mustInclude, deepScan, searchMode) => {
  return new Promise((resolve, reject) => {
    
    // Kill previous scan if running
    if (pythonProcess) {
      console.log('⚠️ Killing previous scan process...');
      pythonProcess.kill();
      pythonProcess = null;
    }

    console.log(`🚀 Starting Scan: ${keyword}`);

    // Path to Python script
    // Note: Ensure scraper.py is in src/main/scraper.py for this path to work in dev
    const scriptPath = app.isPackaged
      ? path.join(process.resourcesPath, 'scraper.py')
      : path.join(__dirname, '../../src/main/scraper.py'); 

    const args = [scriptPath, keyword, min, max, String(depth), mustInclude, String(deepScan), searchMode];
    console.log('Running:', 'python3', args.join(' '));

    pythonProcess = spawn('python3', args);

    let dataString = '';
    let errorString = '';

    // Listen for data
    const win = BrowserWindow.getAllWindows()[0];

    pythonProcess.stdout?.on('data', (data) => {
      const output = data.toString();
      try {
          // Check for progress updates
          const lines = output.split('\n');
          for (const line of lines) {
             if (line.trim().startsWith('{') && line.includes('progress')) {
                 const progressData = JSON.parse(line);
                 win?.webContents.send('scan-progress', progressData);
             } else {
                 dataString += line;
             }
          }
      } catch (e) {
          dataString += output;
      }
    });

    pythonProcess.stderr?.on('data', (data) => {
      const msg = data.toString();
      console.error(`[Python Error]: ${msg}`);
      errorString += msg;
    });

    // Handle completion
    pythonProcess.on('close', (code) => {
      console.log(`✅ Process exited with code ${code}`);
      pythonProcess = null;

      if (code === 0) {
        try {
            const jsonLines = dataString.trim().split('\n');
            let result = [];
            // Find the last valid JSON array in the output
            for (let i = jsonLines.length - 1; i >= 0; i--) {
                try {
                    const potentialJson = JSON.parse(jsonLines[i]);
                    if (Array.isArray(potentialJson)) {
                        result = potentialJson;
                        break;
                    }
                } catch (e) { continue; }
            }
            resolve(result);
        } catch (e) {
            reject(`Failed to parse JSON: ${e}`);
        }
      } else {
        reject(`Python script failed (Code ${code})`);
      }
    });
  });
});

// ---------------------------------------------------------
// 2. UTILITIES
// ---------------------------------------------------------

ipcMain.handle('kill-scan', () => {
    if (pythonProcess) {
        console.log('🛑 Kill command received.');
        pythonProcess.kill('SIGINT');
        setTimeout(() => {
            if (pythonProcess) pythonProcess.kill('SIGKILL');
            pythonProcess = null;
        }, 1000);
        return { success: true };
    }
    return { success: false };
});

ipcMain.handle('toggle-insomnia', (_event, enable: boolean) => {
    if (enable) {
        if (insomniaId === null) insomniaId = powerSaveBlocker.start('prevent-display-sleep');
    } else {
        if (insomniaId !== null) {
            powerSaveBlocker.stop(insomniaId);
            insomniaId = null;
        }
    }
    return true;
});

// ---------------------------------------------------------
// 3. VAULT SYSTEM (CSV Reader) - ✅ NEW ADDITION
// ---------------------------------------------------------
ipcMain.handle('vault-get-data', async () => {
  try {
    // 1. Point to the CSV file location
    // Going up from src/main/index.ts -> src/components/vault/INVESTMENTSXMAIN.csv
    const csvPath = join(__dirname, '../../src/components/vault/INVESTMENTSXMAIN.csv');

    if (!fs.existsSync(csvPath)) {
      console.error('❌ Vault CSV not found at:', csvPath);
      return [];
    }

    // 2. Read the file
    const rawData = fs.readFileSync(csvPath, 'utf-8');
    const lines = rawData.split('\n').filter(line => line.trim() !== '');
    
    if (lines.length === 0) return [];

    // 3. Parse Headers
    const headers = lines[0].split(',').map(h => h.trim().replace(/^"|"$/g, '')); 

    // 4. Parse Rows
    const items = lines.slice(1).map(line => {
      // Handle commas inside quotes
      const values = line.match(/(".*?"|[^",\s]+)(?=\s*,|\s*$)/g) || [];
      const cleanValues = values.map(v => v.replace(/^"|"$/g, '').trim()); 
      
      const entry: any = {};
      headers.forEach((h, index) => {
        // Convert numbers
        if (['purchasePrice', 'parts', 'resellPrice', 'profit', 'units'].includes(h)) {
             entry[h] = parseFloat(cleanValues[index]) || 0;
        } else {
             entry[h] = cleanValues[index] || "";
        }
      });
      return entry;
    });

    console.log(`💰 Vault loaded: ${items.length} items`);
    return items;

  } catch (error) {
    console.error('❌ Error reading vault:', error);
    return [];
  }
});