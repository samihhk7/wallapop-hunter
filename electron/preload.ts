import { ipcRenderer, contextBridge } from 'electron'

// --- 1. Expose Protected Methods (Internal Use) ---
contextBridge.exposeInMainWorld('ipcRenderer', {
  on(...args: Parameters<typeof ipcRenderer.on>) {
    const [channel, listener] = args
    return ipcRenderer.on(channel, (event, ...args) => listener(event, ...args))
  },
  off(...args: Parameters<typeof ipcRenderer.off>) {
    const [channel, ...omit] = args
    return ipcRenderer.off(channel, ...omit)
  },
  send(...args: Parameters<typeof ipcRenderer.send>) {
    const [channel, ...omit] = args
    return ipcRenderer.send(channel, ...omit)
  },
  invoke(...args: Parameters<typeof ipcRenderer.invoke>) {
    const [channel, ...omit] = args
    return ipcRenderer.invoke(channel, ...omit)
  },
})

// --- 2. Expose Public API (The Bridge to your App) ---
contextBridge.exposeInMainWorld('api', {
  
  // Scraper Engine
  scrape: (keyword: string, min: string, max: string, depth: number, mustInclude: string, deepScan: boolean, sortBy: string) => 
    ipcRenderer.invoke('scrape', keyword, min, max, depth, mustInclude, deepScan, sortBy),
  
  onProgress: (callback: (data: any) => void) => 
    ipcRenderer.on('scan-progress', (_event, data) => callback(data)),

  killScan: () => ipcRenderer.invoke('kill-scan'), // <--- FIXED: Comma added here

  toggleInsomnia: (enable: boolean) => ipcRenderer.invoke('toggle-insomnia', enable),

  // Vault / CRM Integration
  getVaultData: () => ipcRenderer.invoke('vault-get-data'),
  addToVault: (item: any) => ipcRenderer.invoke('vault-add-item', item),
})