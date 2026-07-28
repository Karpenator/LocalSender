const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  // В Electron 32+ свойство File.path удалено, поэтому Drag & Drop
  // возвращал undefined. Путь теперь берём через webUtils.getPathForFile().
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch (e) {
      return file && file.path ? file.path : null;
    }
  },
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
  onDiscoveryError: (callback) => ipcRenderer.on('discovery-error', callback),
  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (settings) => ipcRenderer.invoke('save-settings', settings),
  selectAvatar: () => ipcRenderer.invoke('select-avatar'),
  selectSavePath: () => ipcRenderer.invoke('select-save-path'),
  getLocalIP: () => ipcRenderer.invoke('get-local-ip'),
  getDefaultSavePath: () => ipcRenderer.invoke('get-default-save-path'),
  scanNetwork: () => ipcRenderer.invoke('scan-network')
});
