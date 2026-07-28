const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  sendFile: (targetIP, filePath) => ipcRenderer.invoke('send-file', targetIP, filePath),
  selectFilesOrFolders: () => ipcRenderer.invoke('select-files-or-folders'),
  sendChat: (targetIP, text) => ipcRenderer.invoke('send-chat', targetIP, text),
  onDeviceFound: (callback) => ipcRenderer.on('device-found', callback),
  onDeviceLost: (callback) => ipcRenderer.on('device-lost', callback),
  onDevicePing: (callback) => ipcRenderer.on('device-ping', callback),
  onFileReceived: (callback) => ipcRenderer.on('file-received', callback),
  onFileSendProgress: (callback) => ipcRenderer.on('file-send-progress', callback),
  onFileReceiveProgress: (callback) => ipcRenderer.on('file-receive-progress', callback),
  onChatMessageReceived: (callback) => ipcRenderer.on('chat-message-received', callback),
  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (settings) => ipcRenderer.invoke('save-settings', settings),
  selectAvatar: () => ipcRenderer.invoke('select-avatar'),
  selectSavePath: () => ipcRenderer.invoke('select-save-path'),
  getLocalIP: () => ipcRenderer.invoke('get-local-ip'),
  getDefaultSavePath: () => ipcRenderer.invoke('get-default-save-path'),
  scanNetwork: () => ipcRenderer.invoke('scan-network')
});
