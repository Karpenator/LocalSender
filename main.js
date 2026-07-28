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

// ---- Сетевые константы ----
const FILE_PORT = 5000;      // TCP: приём файлов
const DISCOVERY_PORT = 5001; // UDP: обнаружение устройств
const SIGNAL_PORT = 5002;    // Socket.IO: статусы, пинг, чат

const ANNOUNCE_INTERVAL = 5000; // как часто объявляем о себе в сеть
const PEER_TIMEOUT = 20000;     // через сколько считаем устройство пропавшим

// Уникальный ID запуска — чтобы надёжно отличать свои же пакеты от чужих
// (сравнение по IP не работает, если у машины несколько интерфейсов).
const INSTANCE_ID = `${os.hostname()}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

let mainWindow;
let serverSocket;
let ioServer;
let settings = {};
let peerSockets = new Map(); // ip -> socket client
let peerLastSeen = new Map(); // ip -> timestamp последнего hello
let discoverySocket = null;
let announceTimer = null;
let reaperTimer = null;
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

            // Папка может не существовать (например, диск отключён или путь удалён) —
            // без этой проверки ошибка потока роняла всё приложение.
            try {
              fs.mkdirSync(savePath, { recursive: true });
            } catch (e) {}

            // Защита от path traversal: имя файла приходит по сети,
            // поэтому берём только базовое имя, без каталогов вида ../../
            const safeName = path.basename(filename).replace(/[\\/]/g, '_') || 'file';
            filename = safeName;
            filePath = path.join(savePath, safeName);

            // Не перезаписываем существующий файл — добавляем (1), (2)...
            if (fs.existsSync(filePath)) {
              const ext = path.extname(safeName);
              const base = path.basename(safeName, ext);
              let n = 1;
              while (fs.existsSync(path.join(savePath, `${base} (${n})${ext}`))) n++;
              filePath = path.join(savePath, `${base} (${n})${ext}`);
            }

            writeStream = fs.createWriteStream(filePath);
            writeStream.on('error', (err) => {
              console.error('Write stream error:', err.message);
              if (mainWindow && mainWindow.webContents) {
                mainWindow.webContents.send('discovery-error', {
                  message: `Не удалось сохранить "${filename}": ${err.message}`
                });
              }
              try { client.destroy(); } catch (e) {}
            });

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

  serverSocket.on('error', (err) => {
    console.error('File server error:', err.message);
    if (mainWindow && mainWindow.webContents) {
      mainWindow.webContents.send('discovery-error', {
        message: err.code === 'EADDRINUSE'
          ? `TCP-порт ${FILE_PORT} занят. Приём файлов не работает.`
          : `Ошибка файлового сервера: ${err.message}`
      });
    }
  });

  // 0.0.0.0 — слушаем на всех интерфейсах, иначе приём с других машин не работает
  serverSocket.listen(FILE_PORT, '0.0.0.0', () => {
    console.log(`File server listening on port ${FILE_PORT}`);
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

  server.on('error', (err) => {
    console.error('Socket.IO server error:', err.message);
    if (mainWindow && mainWindow.webContents) {
      mainWindow.webContents.send('discovery-error', {
        message: err.code === 'EADDRINUSE'
          ? `Порт ${SIGNAL_PORT} занят. Обнаружение и чат не работают.`
          : `Ошибка сигнального сервера: ${err.message}`
      });
    }
  });

  server.listen(SIGNAL_PORT, '0.0.0.0', () => {
    console.log(`Socket.IO server listening on port ${SIGNAL_PORT}`);
  });
}

// Подключение к обнаруженному устройству по Socket.IO
function connectToPeer(ip, name) {
  if (isOwnAddress(ip) || peerSockets.has(ip)) return;

  // Резервируем место сразу, чтобы параллельные hello-пакеты
  // не создали несколько сокетов к одному и тому же устройству.
  peerSockets.set(ip, null);

  const socket = io(`http://${ip}:${SIGNAL_PORT}`, {
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 2000,
    reconnectionDelayMax: 10000,
    timeout: 5000,
    transports: ['websocket', 'polling']
  });

  // Пинг-таймер держим снаружи обработчика connect, иначе при каждом
  // переподключении создавался бы новый setInterval и дублировались слушатели.
  let pingInterval = null;

  const stopPing = () => {
    if (pingInterval) {
      clearInterval(pingInterval);
      pingInterval = null;
    }
  };

  socket.on('connect', () => {
    peerSockets.set(ip, socket);
    peerLastSeen.set(ip, Date.now());

    socket.emit('get-status', (status) => {
      if (mainWindow && mainWindow.webContents) {
        mainWindow.webContents.send('device-found', {
          ip,
          name: status && status.name ? status.name : name
        });
      }
    });

    stopPing();
    pingInterval = setInterval(() => {
      const start = Date.now();
      socket.emit('ping-check', start, (origTime) => {
        const rtt = Date.now() - origTime;
        peerLastSeen.set(ip, Date.now());
        if (mainWindow && mainWindow.webContents) {
          mainWindow.webContents.send('device-ping', { ip, ping: rtt });
        }
      });
    }, 4000);
  });

  socket.on('disconnect', () => {
    stopPing();
    if (mainWindow && mainWindow.webContents) {
      mainWindow.webContents.send('device-lost', { ip });
    }
  });

  socket.on('connect_error', () => {
    // Тихо игнорируем ошибки подключения во время сканирования:
    // мы «стучимся» по всей подсети, и большинство адресов ожидаемо не отвечают.
  });
}

// Постоянный UDP-сокет обнаружения: СЛУШАЕТ порт 5001 и отвечает на чужие "hello".
// Без этого слушателя пакеты обнаружения уходили в никуда и устройства не находили друг друга.
function startDiscoveryServer() {
  discoverySocket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

  discoverySocket.on('error', (err) => {
    console.error('Discovery socket error:', err.message);
    if (mainWindow && mainWindow.webContents) {
      mainWindow.webContents.send('discovery-error', {
        message: err.code === 'EADDRINUSE'
          ? `UDP-порт ${DISCOVERY_PORT} уже занят другой программой. Обнаружение устройств не работает.`
          : `Ошибка обнаружения: ${err.message}`
      });
    }
    try { discoverySocket.close(); } catch (e) {}
    discoverySocket = null;
  });

  discoverySocket.on('message', (msg, rinfo) => {
    let data;
    try {
      data = JSON.parse(msg.toString());
    } catch (e) {
      return; // чужой/битый трафик на этом порту — игнорируем
    }

    if (!data || (data.type !== 'hello' && data.type !== 'hello-reply')) return;
    // Не реагируем на собственные пакеты (в т.ч. пришедшие с другого интерфейса)
    if (data.instanceId && data.instanceId === INSTANCE_ID) return;

    // Доверяем реальному адресу отправителя, а не полю ip внутри пакета:
    // за NAT/VPN/несколькими интерфейсами объявленный ip часто оказывается неверным.
    const peerIP = rinfo.address;
    if (isOwnAddress(peerIP)) return;

    const peerName = data.name || `Device-${peerIP.split('.').pop()}`;
    peerLastSeen.set(peerIP, Date.now());
    connectToPeer(peerIP, peerName);

    // На "hello" отвечаем напрямую — так вторая сторона узнает о нас мгновенно,
    // даже если её широковещательные пакеты блокируются.
    if (data.type === 'hello') {
      sendDiscoveryPacket('hello-reply', peerIP, DISCOVERY_PORT);
    }
  });

  discoverySocket.bind(DISCOVERY_PORT, () => {
    try {
      discoverySocket.setBroadcast(true);
    } catch (e) {}
    console.log(`Discovery server listening on UDP port ${DISCOVERY_PORT}`);
    scanNetwork();
  });
}

function buildDiscoveryPayload(type) {
  return Buffer.from(JSON.stringify({
    type,
    instanceId: INSTANCE_ID,
    ip: getLocalIP(),
    name: settings.localName || os.hostname()
  }));
}

function sendDiscoveryPacket(type, address, port) {
  if (!discoverySocket) return;
  const payload = buildDiscoveryPayload(type);
  try {
    discoverySocket.send(payload, 0, payload.length, port, address, () => {});
  } catch (e) {}
}

// Все локальные IPv4-адреса машины (может быть несколько интерфейсов)
function getLocalAddresses() {
  const result = [];
  for (const iface of Object.values(os.networkInterfaces())) {
    if (!iface) continue;
    for (const alias of iface) {
      if (alias.family === 'IPv4' && !alias.internal) {
        result.push(alias);
      }
    }
  }
  return result;
}

function isOwnAddress(ip) {
  return getLocalAddresses().some((a) => a.address === ip);
}

// Вычисляем широковещательный адрес подсети из IP и маски.
// Работает для любых масок (/24, /16, /22 ...), а не только 192.168.x.x
function getBroadcastAddresses() {
  const addresses = [];
  for (const alias of getLocalAddresses()) {
    if (!alias.netmask) continue;
    const ipParts = alias.address.split('.').map(Number);
    const maskParts = alias.netmask.split('.').map(Number);
    if (ipParts.length !== 4 || maskParts.length !== 4) continue;
    const bcast = ipParts.map((part, i) => (part | (~maskParts[i] & 255))).join('.');
    if (!addresses.includes(bcast)) addresses.push(bcast);
  }
  // 255.255.255.255 как запасной вариант — помогает, когда маска нестандартная
  if (!addresses.includes('255.255.255.255')) addresses.push('255.255.255.255');
  return addresses;
}

// Объявление о себе: широковещательно + точечный обход подсети (на случай,
// если роутер/точка доступа фильтрует broadcast — частая причина «не вижу второй ПК»).
function scanNetwork() {
  if (!discoverySocket) return;

  for (const bcast of getBroadcastAddresses()) {
    sendDiscoveryPacket('hello', bcast, DISCOVERY_PORT);
  }

  // Точечный unicast-обход /24 подсети каждого интерфейса
  for (const alias of getLocalAddresses()) {
    const maskParts = alias.netmask ? alias.netmask.split('.').map(Number) : null;
    // сканируем только достаточно узкие сети, чтобы не слать тысячи пакетов
    if (!maskParts || maskParts[0] !== 255 || maskParts[1] !== 255 || maskParts[2] !== 255) continue;

    const prefix = alias.address.split('.').slice(0, 3).join('.');
    for (let i = 1; i <= 254; i++) {
      const target = `${prefix}.${i}`;
      if (target === alias.address) continue;
      sendDiscoveryPacket('hello', target, DISCOVERY_PORT);
    }
  }
}

// Убираем устройства, которые давно не подавали признаков жизни
function startPeerReaper() {
  reaperTimer = setInterval(() => {
    const now = Date.now();
    for (const [ip, lastSeen] of peerLastSeen.entries()) {
      if (now - lastSeen > PEER_TIMEOUT) {
        peerLastSeen.delete(ip);
        const socket = peerSockets.get(ip);
        if (socket) {
          try { socket.close(); } catch (e) {}
          peerSockets.delete(ip);
        }
        if (mainWindow && mainWindow.webContents) {
          mainWindow.webContents.send('device-lost', { ip });
        }
      }
    }
  }, 5000);
}

function getLocalIP() {
  const addresses = getLocalAddresses();
  // Приоритет отдаём приватным LAN-адресам (192.168.x, 10.x, 172.16-31.x),
  // чтобы не выбрать по ошибке адрес VPN/виртуального адаптера или APIPA (169.254.x).
  const isPrivate = (ip) => /^192\.168\./.test(ip) || /^10\./.test(ip) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip);

  const preferred = addresses.find((a) => isPrivate(a.address));
  if (preferred) return preferred.address;

  const nonLinkLocal = addresses.find((a) => !/^169\.254\./.test(a.address));
  if (nonLinkLocal) return nonLinkLocal.address;

  return addresses.length ? addresses[0].address : '127.0.0.1';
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

      client.connect(FILE_PORT, targetIP, () => {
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
  startDiscoveryServer();
  startPeerReaper();

  // Периодически объявляем о себе: устройство, включённое позже, всё равно нас найдёт
  // (раньше обнаружение было одноразовым при запуске).
  announceTimer = setInterval(() => {
    if (!discoverySocket) return;
    for (const bcast of getBroadcastAddresses()) {
      sendDiscoveryPacket('hello', bcast, DISCOVERY_PORT);
    }
  }, ANNOUNCE_INTERVAL);

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  if (announceTimer) clearInterval(announceTimer);
  if (reaperTimer) clearInterval(reaperTimer);
  if (discoverySocket) {
    try { discoverySocket.close(); } catch (e) {}
  }
});

app.on('window-all-closed', function () {
  if (process.platform !== 'darwin') app.quit();
});
