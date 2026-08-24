"use strict";
const electron = require("electron");
electron.contextBridge.exposeInMainWorld("ipcRenderer", {
  on(...args) {
    const [channel, listener] = args;
    return electron.ipcRenderer.on(channel, (event, ...args2) => listener(event, ...args2));
  },
  off(...args) {
    const [channel, ...omit] = args;
    return electron.ipcRenderer.off(channel, ...omit);
  },
  send(...args) {
    const [channel, ...omit] = args;
    return electron.ipcRenderer.send(channel, ...omit);
  },
  invoke(...args) {
    const [channel, ...omit] = args;
    return electron.ipcRenderer.invoke(channel, ...omit);
  }
});
electron.contextBridge.exposeInMainWorld("api", {
  // Scraper Engine
  scrape: (keyword, min, max, depth, mustInclude, deepScan, sortBy) => electron.ipcRenderer.invoke("scrape", keyword, min, max, depth, mustInclude, deepScan, sortBy),
  onProgress: (callback) => electron.ipcRenderer.on("scan-progress", (_event, data) => callback(data)),
  killScan: () => electron.ipcRenderer.invoke("kill-scan"),
  // <--- FIXED: Comma added here
  toggleInsomnia: (enable) => electron.ipcRenderer.invoke("toggle-insomnia", enable),
  // Vault / CRM Integration
  getVaultData: () => electron.ipcRenderer.invoke("vault-get-data"),
  addToVault: (item) => electron.ipcRenderer.invoke("vault-add-item", item)
});
