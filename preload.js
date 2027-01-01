const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('arcAPI', {
  getChromeProfiles: () => ipcRenderer.invoke('get-chrome-profiles'),
  getChromeExtensions: (profileId) => ipcRenderer.invoke('get-chrome-extensions', profileId),
  loadWorkspaceExtensions: (payload) => ipcRenderer.invoke('load-workspace-extensions', payload),
  unloadWorkspaceExtension: (payload) => ipcRenderer.invoke('unload-workspace-extension', payload),
  setWorkspaceAdBlock: (payload) => ipcRenderer.invoke('set-workspace-adblock', payload),
  getAdBlockCosmetics: (url) => ipcRenderer.invoke('get-adblock-cosmetics', url),
  setAnonymousProxy: (payload) => ipcRenderer.invoke('set-anonymous-proxy', payload),
  newTorCircuit: (partition) => ipcRenderer.invoke('new-tor-circuit', partition),
  getTorCircuit: () => ipcRenderer.invoke('get-tor-circuit'),
  openExtensionPopup: (payload) => ipcRenderer.invoke('open-extension-popup', payload),
  loadConfig: () => ipcRenderer.invoke('load-config'),
  saveConfig: (config) => ipcRenderer.invoke('save-config', config),
  saveConfigSync: (config) => ipcRenderer.sendSync('save-config-sync', config),
  captureRegion: (rect) => ipcRenderer.invoke('capture-region', rect),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  readOfficeFile: (filePath) => ipcRenderer.invoke('read-office-file', filePath),
  onWebviewSelection: (cb) => ipcRenderer.on('webview-selection', (_e, data) => cb(data)),
  onWebviewSearch: (cb) => ipcRenderer.on('webview-search', (_e, text) => cb(text)),
  onShortcutTriggered: (cb) => ipcRenderer.on('shortcut-triggered', (_e, action) => cb(action)),
  setShortcutsPaused: (paused) => ipcRenderer.invoke('set-shortcuts-paused', paused),
  toggleAppFullscreen: () => ipcRenderer.invoke('toggle-app-fullscreen'),
  onWebviewFullscreen: (cb) => ipcRenderer.on('webview-fullscreen', (_e, active) => cb(active)),
  onWebviewOpenTab: (cb) => ipcRenderer.on('webview-open-tab', (_e, url) => cb(url)),
  convertOfficeToPdf: (filePath) => ipcRenderer.invoke('convert-office-to-pdf', filePath)
});
