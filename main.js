const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const net = require('net');
const fs = require('fs');
const os = require('os');
const dgram = require('dgram');
const http = require('http');
const { Server } = require('socket.io');
const { io } = require('socket.io-client');
const archiver = require('archiver');

// Отключение GPU
app.commandLine.appendSwitch('disable-software-rasterizer');
app.commandLine.appendSwitch('disable-gpu-sandbox');
app.disableHardwareAcceleration();

let mainWindow;
let serverSocket;
let ioServer;
let settings = {};
let peerSockets = new Map(); // ip -> socket client
let filesTransferredCount = 0;
let totalBytesSent = 0;

// Загрузка настроек
function loadSettings() {
  const settingsPath = path.join(app.getPath('userData'), 'settings.json');
  try {
    const data = fs.readFileSync(settingsPath, 'utf8');
    settings = JSON.parse(data);
  } catch (e) {
    settings = {
      avatarPath: null,
      savePath: app.getPath('downloads'),
      localName: 'Me'
    };
  }
}

// Сохранение настроек
function saveSettings(newSettings) {
  settings = { ...settings, ...newSettings };
  const settingsPath = path.join(app.getPath('userData'), 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 750,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js')
    }
  });

  mainWindow.loadFile('index.html');
}

// Запуск TCP сервера приема файлов (порт 5000)
function startFileServer() {
  serverSocket = net.createServer((client) => {
    let buffer = Buffer.alloc(0);
    let expectedHeaderLength = 12;
    let headerReceived = false;
    let filename = '';
    let fileSize = 0;
    let receivedSize = 0;
    let startTime = Date.now();
    let lastReceivedSize = 0;
    let lastTime = startTime;
    let filePath = '';
    let writeStream = null;

    client.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);

      if (!headerReceived) {
        if (buffer.length >= expectedHeaderLength) {
          const filenameLength = buffer.readInt32BE(0);

          if (buffer.length >= 4 + filenameLength + 8) {
            filename = buffer.slice(4, 4 + filenameLength).toString();
            fileSize = Number(buffer.readBigUInt64BE(4 + filenameLength));

            buffer = buffer.slice(4 + filenameLength + 8);
            headerReceived = true;

            const savePath = settings.savePath || app.getPath('downloads');
            filePath = path.join(savePath, filename);
            writeStream = fs.createWriteStream(filePath);

            if (buffer.length > 0) {
              receivedSize += buffer.length;
              writeStream.write(buffer);

              const now = Date.now();
              const duration = (now - lastTime) / 1000;
              let speed = 0;
              if (duration >= 0.2) {
                speed = (receivedSize - lastReceivedSize) / duration;
                lastReceivedSize = receivedSize;
                lastTime = now;
              }

              if (mainWindow && mainWindow.webContents) {
                mainWindow.webContents.send('file-receive-progress', {
                  filename,
                  progress: Math.round((receivedSize / fileSize) * 100),
                  size: fileSize,
                  receivedSize,
                  speed,
                  path: filePath
                });
              }
            }

            client.on('data', (dataChunk) => {
              receivedSize += dataChunk.length;
              writeStream.write(dataChunk);

              const now = Date.now();
              const duration = (now - lastTime) / 1000;
              let speed = 0;
              if (duration >= 0.2) {
                speed = (receivedSize - lastReceivedSize) / duration;
                lastReceivedSize = receivedSize;
                lastTime = now;
              }

              if (mainWindow && mainWindow.webContents) {
                mainWindow.webContents.send('file-receive-progress', {
                  filename,
                  progress: Math.round((receivedSize / fileSize) * 100),
                  size: fileSize,
                  receivedSize,
                  speed,
                  path: filePath
                });
              }
            });

            client.on('end', () => {
              if (writeStream) writeStream.end();
              filesTransferredCount++;
              if (mainWindow && mainWindow.webContents) {
                mainWindow.webContents.send('file-received', {
                  filename,
                  size: fileSize,
                  path: filePath
                });
              }
            });
          }
        }
      }
    });

    client.on('error', (err) => {
      console.error('File server client error:', err);
    });
  });

  serverSocket.listen(5000, () => {
    console.log('File server listening on port 5000');
  });
}

// Запуск Socket.IO сервера для обмена статусами, пингов и чата (порт 5002)
function startSocketIOServer() {
  const server = http.createServer();
  ioServer = new Server(server, {
    cors: { origin: '*' }
  });

  ioServer.on('connection', (socket) => {
    socket.on('ping-check', (timestamp, callback) => {
      if (typeof callback === 'function') callback(timestamp);
    });

    socket.on('get-status', (callback) => {
      if (typeof callback === 'function') {
        callback({
          name: settings.localName || os.hostname(),
          avatarPath: settings.avatarPath,
          ip: getLocalIP()
        });
      }
    });

    socket.on('chat-message', (data) => {
      if (mainWindow && mainWindow.webContents) {
        mainWindow.webContents.send('chat-message-received', data);
      }
    });
  });

  server.listen(5002, () => {
    console.log('Socket.IO server listening on port 5002');
  });
}

// Подключение к обнаруженному устройству по Socket.IO
function connectToPeer(ip, name) {
  if (ip === getLocalIP() || peerSockets.has(ip)) return;

  const socket = io(`http://${ip}:5002`, {
    reconnection: true,
    reconnectionAttempts: 5,
    reconnectionDelay: 2000,
    timeout: 5000
  });

  socket.on('connect', () => {
    peerSockets.set(ip, socket);

    socket.emit('get-status', (status) => {
      if (mainWindow && mainWindow.webContents) {
        mainWindow.webContents.send('device-found', {
          ip,
          name: status && status.name ? status.name : name
        });
      }
    });

    // Периодический пинг
    const pingInterval = setInterval(() => {
      const start = Date.now();
      socket.emit('ping-check', start, (origTime) => {
        const rtt = Date.now() - origTime;
        if (mainWindow && mainWindow.webContents) {
          mainWindow.webContents.send('device-ping', { ip, ping: rtt });
        }
      });
    }, 4000);

    socket.on('disconnect', () => {
      clearInterval(pingInterval);
      peerSockets.delete(ip);
      if (mainWindow && mainWindow.webContents) {
        mainWindow.webContents.send('device-lost', { ip });
      }
    });
  });

  socket.on('connect_error', () => {
    // Тихо игнорируем ошибки подключения во время сканирования
  });
}

// Функция сканирования сети (UDP Broadcast + Socket.IO)
function scanNetwork() {
  const networkParts = getLocalIP().split('.').slice(0, 3).join('.');
  const broadcast = dgram.createSocket({ type: 'udp4', reuseAddr: true });

  broadcast.bind(() => {
    try {
      broadcast.setBroadcast(true);
    } catch (e) {}
  });

  const message = Buffer.from(JSON.stringify({
    type: 'hello',
    ip: getLocalIP(),
    name: settings.localName || os.hostname()
  }));

  for (let i = 1; i <= 254; i++) {
    const target = `${networkParts}.${i}`;
    if (target !== getLocalIP()) {
      broadcast.send(message, 0, message.length, 5001, target, (err) => {});
    }
  }

  setTimeout(() => {
    try { broadcast.close(); } catch (e) {}
  }, 2500);

  broadcast.on('message', (msg, rinfo) => {
    try {
      const data = JSON.parse(msg.toString());
      if (data.type === 'hello' && data.ip !== getLocalIP()) {
        connectToPeer(data.ip, data.name || `Device-${rinfo.address.split('.').pop()}`);
      }
    } catch (e) {}
  });
}

function getLocalIP() {
  const interfaces = os.networkInterfaces();
  for (const iface of Object.values(interfaces)) {
    for (const alias of iface) {
      if (!alias.internal && alias.family === 'IPv4') {
        return alias.address;
      }
    }
  }
  return '127.0.0.1';
}

// IPC обработчики
ipcMain.handle('send-file', async (event, targetIP, targetPath) => {
  return new Promise(async (resolve, reject) => {
    try {
      if (!fs.existsSync(targetPath)) {
        return reject('File or directory not found');
      }

      const stats = fs.statSync(targetPath);
      let filePathToSend = targetPath;
      let filename = path.basename(targetPath);
      let tempZipPath = null;

      // Если это директория - архивируем на лету в ZIP
      if (stats.isDirectory()) {
        filename = `${path.basename(targetPath)}.zip`;
        tempZipPath = path.join(app.getPath('temp'), `localsender_${Date.now()}_${filename}`);

        await new Promise((res, rej) => {
          const output = fs.createWriteStream(tempZipPath);
          const archive = archiver('zip', { zlib: { level: 5 } });

          output.on('close', () => res());
          archive.on('error', (err) => rej(err));

          archive.pipe(output);
          archive.directory(targetPath, false);
          archive.finalize();
        });

        filePathToSend = tempZipPath;
      }

      const client = new net.Socket();
      client.setTimeout(60000);

      client.connect(5000, targetIP, () => {
        const actualFilename = path.basename(filename);
        const fileSize = fs.statSync(filePathToSend).size;

        const filenameBuffer = Buffer.from(actualFilename);
        const headerBuffer = Buffer.alloc(4 + filenameBuffer.length + 8);

        headerBuffer.writeInt32BE(filenameBuffer.length, 0);
        filenameBuffer.copy(headerBuffer, 4);
        headerBuffer.writeBigUInt64BE(BigInt(fileSize), 4 + filenameBuffer.length);

        client.write(headerBuffer);

        const readStream = fs.createReadStream(filePathToSend);
        let sentSize = 0;
        let startTime = Date.now();
        let lastSentSize = 0;
        let lastTime = startTime;

        readStream.on('data', (chunk) => {
          sentSize += chunk.length;
          const now = Date.now();
          const duration = (now - lastTime) / 1000;
          let speed = 0;
          if (duration >= 0.2) {
            speed = (sentSize - lastSentSize) / duration;
            lastSentSize = sentSize;
            lastTime = now;
          }

          if (mainWindow && mainWindow.webContents) {
            mainWindow.webContents.send('file-send-progress', {
              targetIP,
              filename: actualFilename,
              progress: Math.round((sentSize / fileSize) * 100),
              size: fileSize,
              sentSize,
              speed
            });
          }
        });

        readStream.pipe(client);

        readStream.on('end', () => {
          filesTransferredCount++;
          totalBytesSent += fileSize;
          if (tempZipPath && fs.existsSync(tempZipPath)) {
            try { fs.unlinkSync(tempZipPath); } catch (e) {}
          }
          resolve(true);
        });
      });

      client.on('error', (err) => {
        if (tempZipPath && fs.existsSync(tempZipPath)) {
          try { fs.unlinkSync(tempZipPath); } catch (e) {}
        }
        reject(err.message);
      });

      client.on('timeout', () => {
        client.destroy();
        if (tempZipPath && fs.existsSync(tempZipPath)) {
          try { fs.unlinkSync(tempZipPath); } catch (e) {}
        }
        reject('Connection timeout');
      });

    } catch (err) {
      reject(err.message);
    }
  });
});

// Выбор файлов или папок через диалог
ipcMain.handle('select-files-or-folders', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile', 'openDirectory', 'multiSelections']
  });
  return result.filePaths || [];
});

ipcMain.handle('send-chat', async (event, targetIP, text) => {
  const socket = peerSockets.get(targetIP);
  if (socket) {
    socket.emit('chat-message', {
      senderName: settings.localName || os.hostname(),
      text,
      timestamp: Date.now()
    });
    return true;
  }
  throw new Error('Device not connected via Socket.IO');
});

ipcMain.handle('get-settings', async () => {
  return settings;
});

ipcMain.handle('save-settings', async (event, newSettings) => {
  saveSettings(newSettings);
});

ipcMain.handle('select-avatar', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile'],
    filters: [
      { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'bmp', 'gif'] },
      { name: 'All Files', extensions: ['*'] }
    ]
  });
  return result.filePaths[0] || null;
});

ipcMain.handle('select-save-path', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory']
  });
  return result.filePaths[0] || null;
});

ipcMain.handle('get-local-ip', async () => {
  return getLocalIP();
});

ipcMain.handle('get-default-save-path', async () => {
  return app.getPath('downloads');
});

ipcMain.handle('scan-network', async () => {
  scanNetwork();
});

ipcMain.handle('get-stats', async () => {
  return {
    filesTransferred: filesTransferredCount,
    totalBytesSent
  };
});

app.whenReady().then(() => {
  loadSettings();
  createWindow();
  startFileServer();
  startSocketIOServer();
  scanNetwork();

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', function () {
  if (process.platform !== 'darwin') app.quit();
});
