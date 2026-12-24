const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,
  openDirectory: () => ipcRenderer.invoke('dialog:openDirectory'),
  getInitialCwd: () => ipcRenderer.invoke('app:getInitialCwd'),
  getSessionToken: () => ipcRenderer.invoke('app:getSessionToken'),
  getWebChatAuthStatus: (presets) => ipcRenderer.invoke('accounts:getStatus', presets),
  openAuthWindow: (url, title) => ipcRenderer.invoke('accounts:openAuthWindow', { url, title }),
  clearWebChatSession: (url) => ipcRenderer.invoke('accounts:clearSession', { url }),
});
