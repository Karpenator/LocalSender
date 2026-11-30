const { contextBridge, ipcRenderer, webUtils } = require('electron');

function subscribe(channel, callback) {
  if (typeof callback !== 'function') {
    throw new TypeError('IPC listener must be a function');
  }
  const listener = (_event, data) => callback(data);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('electronAPI', {
  // В Electron 32+ свойство File.path удалено, поэтому Drag & Drop
  // возвращал undefined. Путь теперь берём через webUtils.getPathForFile().
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch (error) {
      return file && file.path ? file.path : null;
    }
  },
  sendFile: (targetIP, filePath) => ipcRenderer.invoke('send-file', targetIP, filePath),
  selectFilesOrFolders: () => ipcRenderer.invoke('select-files-or-folders'),
  sendChat: (targetIP, text) => ipcRenderer.invoke('send-chat', targetIP, text),
  onDeviceFound: (callback) => subscribe('device-found', callback),
  onDeviceLost: (callback) => subscribe('device-lost', callback),
  onDevicePing: (callback) => subscribe('device-ping', callback),
  onFileReceived: (callback) => subscribe('file-received', callback),
  onFileReceiveError: (callback) => subscribe('file-receive-error', callback),
  onFileSendProgress: (callback) => subscribe('file-send-progress', callback),
  onFileReceiveProgress: (callback) => subscribe('file-receive-progress', callback),
  onChatMessageReceived: (callback) => subscribe('chat-message-received', callback),
  onDiscoveryError: (callback) => subscribe('discovery-error', callback),
  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (settings) => ipcRenderer.invoke('save-settings', settings),
  selectAvatar: () => ipcRenderer.invoke('select-avatar'),
  selectSavePath: () => ipcRenderer.invoke('select-save-path'),
  getLocalIP: () => ipcRenderer.invoke('get-local-ip'),
  getDefaultSavePath: () => ipcRenderer.invoke('get-default-save-path'),
  scanNetwork: () => ipcRenderer.invoke('scan-network'),
  connectPeer: (ip) => ipcRenderer.invoke('connect-peer', ip),
  getStats: () => ipcRenderer.invoke('get-stats'),
  cancelSendFile: () => ipcRenderer.send('cancel-send-file'),
  getAppVersionInfo: () => ipcRenderer.invoke('get-app-version-info'),
  checkAppUpdate: () => ipcRenderer.invoke('check-app-update'),
  downloadAndInstallUpdate: () => ipcRenderer.invoke('download-and-install-update'),
  cancelAppUpdate: () => ipcRenderer.send('cancel-app-update'),
  openReleasePage: (url) => ipcRenderer.invoke('open-release-page', url),
  onUpdateDownloadProgress: (callback) => subscribe('update-download-progress', callback)
});
