const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const net = require('net');
const fs = require('fs');
const os = require('os');
const dgram = require('dgram');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const { Server } = require('socket.io');
const { io } = require('socket.io-client');
const { ZipArchive } = require('archiver');
const {
  createTransferHeader,
  parseTransferHeader,
  sanitizeFilename,
  buildUniqueRelativePath,
  normalizeRemoteAddress
} = require('./transfer-utils');
const {
  RELEASE_PAGE_URL,
  isTrustedGithubUrl,
  selectWindowsAsset,
  evaluateUpdate,
  fetchLatestReleaseInfo,
  downloadReleaseAsset
} = require('./update-utils');

// Отключение GPU
app.commandLine.appendSwitch('disable-software-rasterizer');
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
let signalHttpServer;
let ioServer;
let settings = {};
const peerSockets = new Map(); // ip -> socket client
const peerLastSeen = new Map(); // ip -> timestamp последнего hello
const reservedReceivePaths = new Set();
let reservedReceiveBytes = 0;
let discoverySocket = null;
let announceTimer = null;
let reaperTimer = null;
let filesSentCount = 0;
let filesReceivedCount = 0;
let totalBytesSent = 0;

function sendToRenderer(channel, data) {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
  try {
    mainWindow.webContents.send(channel, data);
  } catch (error) {
    // Окно могло закрыться между проверкой и отправкой IPC.
  }
}

function cleanText(value, fallback, maxLength = 80) {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return cleaned ? cleaned.slice(0, maxLength) : fallback;
}

function normalizeSettings(value = {}) {
  const defaults = {
    avatarPath: null,
    savePath: app.getPath('downloads'),
    localName: 'Me'
  };

  const normalized = { ...defaults };
  normalized.localName = cleanText(value.localName, defaults.localName);

  if (typeof value.savePath === 'string' && path.isAbsolute(value.savePath)) {
    normalized.savePath = path.normalize(value.savePath);
  }
  if (typeof value.avatarPath === 'string' && path.isAbsolute(value.avatarPath)) {
    normalized.avatarPath = path.normalize(value.avatarPath);
  }

  return normalized;
}

// Загрузка настроек
function loadSettings() {
  const settingsPath = path.join(app.getPath('userData'), 'settings.json');
  try {
    settings = normalizeSettings(JSON.parse(fs.readFileSync(settingsPath, 'utf8')));
  } catch (error) {
    settings = normalizeSettings();
  }
}

// Сохранение настроек через временный файл, чтобы сбой записи не повредил settings.json.
function saveSettings(newSettings) {
  settings = normalizeSettings({ ...settings, ...newSettings });
  const settingsPath = path.join(app.getPath('userData'), 'settings.json');
  const temporaryPath = `${settingsPath}.tmp`;
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(temporaryPath, JSON.stringify(settings, null, 2));
  fs.renameSync(temporaryPath, settingsPath);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 750,
    minWidth: 760,
    minHeight: 600,
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      preload: path.join(__dirname, 'preload.js')
    }
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  mainWindow.webContents.once('did-finish-load', () => {
    // На macOS сетевые соединения продолжают жить после закрытия окна.
    // При повторном открытии восстанавливаем карточки уже подключённых устройств.
    for (const [ip, socket] of peerSockets.entries()) {
      if (!socket || !socket.connected) continue;
      socket.emit('get-status', (status) => {
        sendToRenderer('device-found', {
          ip,
          name: cleanText(status && status.name, `Device-${ip.split('.').pop()}`)
        });
      });
    }
  });
  mainWindow.loadFile('index.html');
}

// Резервируем уникальное имя, учитывая и файлы, которые принимаются параллельно,
// а также сохраняя структуру вложенных папок (например, Folder/sub/file (1).jpg).
function reserveReceivePath(directory, filename) {
  let candidate = path.join(directory, buildUniqueRelativePath(filename, 0));
  let suffix = 1;

  while (fs.existsSync(candidate) || reservedReceivePaths.has(candidate)) {
    candidate = path.join(directory, buildUniqueRelativePath(filename, suffix));
    suffix++;
  }

  reservedReceivePaths.add(candidate);
  return candidate;
}

// Запуск TCP сервера приема файлов (порт 5000)
function startFileServer() {
  // allowHalfOpen позволяет подтвердить запись на диск до закрытия соединения.
  serverSocket = net.createServer({ allowHalfOpen: true }, (client) => {
    let headerBuffer = Buffer.alloc(0);
    let headerReceived = false;
    let filename = '';
    let fileSize = 0;
    let receivedSize = 0;
    let lastReceivedSize = 0;
    let lastTime = Date.now();
    let currentSpeed = 0;
    let filePath = null;
    let temporaryPath = null;
    let writeStream = null;
    let reservedBytes = 0;
    let finishing = false;
    let settled = false;
    const senderIP = normalizeRemoteAddress(client.remoteAddress);

    client.setTimeout(60000);

    const releaseReceiveReservation = () => {
      if (reservedBytes > 0) {
        reservedReceiveBytes = Math.max(0, reservedReceiveBytes - reservedBytes);
        reservedBytes = 0;
      }
    };

    const removePartialFile = () => {
      if (temporaryPath) {
        try { fs.unlinkSync(temporaryPath); } catch (error) {
          if (error.code !== 'ENOENT') console.error('Could not remove partial file:', error.message);
        }
      }
      if (filePath) reservedReceivePaths.delete(filePath);
      releaseReceiveReservation();
    };

    const abortTransfer = (message, error = null) => {
      if (settled) return;
      settled = true;
      const details = error && error.message ? `${message}: ${error.message}` : message;
      console.error(`Incoming transfer failed${filename ? ` (${filename})` : ''}: ${details}`);
      sendToRenderer('file-receive-error', { filename, message: details });

      if (writeStream && !writeStream.closed) {
        writeStream.once('close', removePartialFile);
        writeStream.destroy();
      } else {
        removePartialFile();
      }
      if (!client.destroyed) {
        if (client.writable) client.end('LS1 ERROR\n', () => client.destroy());
        else client.destroy();
      }
    };

    const finalizeTransfer = () => {
      if (settled || !finishing || !temporaryPath || !filePath) return;

      try {
        // Между началом и концом передачи файл мог создать другой процесс.
        if (fs.existsSync(filePath)) {
          const baseDir = settings.savePath || app.getPath('downloads');
          reservedReceivePaths.delete(filePath);
          filePath = reserveReceivePath(baseDir, filename);
          fs.mkdirSync(path.dirname(filePath), { recursive: true });
        }
        fs.renameSync(temporaryPath, filePath);
        temporaryPath = null;
        reservedReceivePaths.delete(filePath);
        releaseReceiveReservation();
        settled = true;
        filesReceivedCount++;
        sendToRenderer('file-received', {
          filename,
          size: fileSize,
          path: filePath,
          senderIP
        });
        // Закрываем ответную половину сокета только после успешного rename.
        // Отсутствие служебных байтов сохраняет совместимость со старыми клиентами.
        if (!client.destroyed && client.writable) client.end();
      } catch (error) {
        abortTransfer('Не удалось завершить сохранение файла', error);
      }
    };

    const openDestination = (incomingFilename) => {
      const savePath = settings.savePath || app.getPath('downloads');
      fs.mkdirSync(savePath, { recursive: true });

      if (typeof fs.statfsSync === 'function') {
        const disk = fs.statfsSync(savePath);
        const availableBytes = Number(disk.bavail) * Number(disk.bsize);
        const safetyMargin = 16 * 1024 * 1024;
        if (Number.isFinite(availableBytes) && fileSize + reservedReceiveBytes + safetyMargin > availableBytes) {
          throw new Error('Недостаточно свободного места для входящего файла');
        }
      }
      reservedBytes = fileSize;
      reservedReceiveBytes += reservedBytes;

      filename = sanitizeFilename(incomingFilename);
      filePath = reserveReceivePath(savePath, filename);
      // Prevent writing outside savePath (directory traversal protection)
      const resolvedSave = path.resolve(savePath);
      const resolvedFile = path.resolve(filePath);
      if (!resolvedFile.startsWith(resolvedSave + path.sep) && resolvedFile !== resolvedSave) {
        throw new Error('Недопустимое имя файла');
      }
      temporaryPath = path.join(
        savePath,
        `.localsender-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.part`
      );
      fs.mkdirSync(path.dirname(temporaryPath), { recursive: true });
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      writeStream = fs.createWriteStream(temporaryPath, { flags: 'wx' });
      writeStream.on('error', (error) => abortTransfer('Не удалось записать файл', error));
      writeStream.on('close', finalizeTransfer);
    };

    const reportProgress = () => {
      const now = Date.now();
      const duration = (now - lastTime) / 1000;
      if (duration >= 0.2) {
        currentSpeed = (receivedSize - lastReceivedSize) / duration;
        lastReceivedSize = receivedSize;
        lastTime = now;
      }

      sendToRenderer('file-receive-progress', {
        filename,
        progress: fileSize === 0 ? 100 : Math.min(100, Math.round((receivedSize / fileSize) * 100)),
        size: fileSize,
        receivedSize,
        speed: currentSpeed,
        path: filePath,
        senderIP
      });
    };

    const writePayload = (chunk) => {
      if (settled || finishing || chunk.length === 0) return;
      const remaining = fileSize - receivedSize;
      if (chunk.length > remaining) {
        abortTransfer('Отправитель передал больше данных, чем указано в заголовке');
        return;
      }

      receivedSize += chunk.length;
      if (!writeStream.write(chunk)) {
        client.pause();
        writeStream.once('drain', () => {
          if (!settled && !finishing) client.resume();
        });
      }
      reportProgress();
    };

    client.on('data', (chunk) => {
      if (settled || finishing) return;

      if (!headerReceived) {
        headerBuffer = Buffer.concat([headerBuffer, chunk]);
        let parsed;
        try {
          parsed = parseTransferHeader(headerBuffer);
        } catch (error) {
          abortTransfer('Некорректный заголовок передачи', error);
          return;
        }
        if (!parsed) return;

        try {
          fileSize = parsed.fileSize;
          openDestination(parsed.filename);
        } catch (error) {
          abortTransfer('Не удалось подготовить папку загрузки', error);
          return;
        }

        headerReceived = true;
        headerBuffer = null;
        writePayload(parsed.payload);
        return;
      }

      writePayload(chunk);
    });

    client.on('end', () => {
      if (settled) return;
      if (!headerReceived) {
        abortTransfer('Соединение закрыто до получения заголовка');
        return;
      }
      if (receivedSize !== fileSize) {
        abortTransfer(`Получено ${receivedSize} из ${fileSize} байт`);
        return;
      }

      finishing = true;
      reportProgress();
      writeStream.end();
    });

    client.on('timeout', () => abortTransfer('Тайм-аут получения файла'));
    client.on('error', (error) => abortTransfer('Ошибка сетевого соединения', error));
    client.on('close', () => {
      if (!settled && !finishing) abortTransfer('Соединение прервано до окончания передачи');
    });
  });

  serverSocket.on('error', (error) => {
    console.error('File server error:', error.message);
    sendToRenderer('discovery-error', {
      message: error.code === 'EADDRINUSE'
        ? `TCP-порт ${FILE_PORT} занят. Приём файлов не работает.`
        : `Ошибка файлового сервера: ${error.message}`
    });
  });

  // 0.0.0.0 — слушаем на всех интерфейсах, иначе приём с других машин не работает
  serverSocket.listen(FILE_PORT, '0.0.0.0', () => {
    console.log(`File server listening on port ${FILE_PORT}`);
  });
}

// Запуск Socket.IO сервера для обмена статусами, пингов и чата (порт 5002)
function startSocketIOServer() {
  signalHttpServer = http.createServer();
  ioServer = new Server(signalHttpServer, {
    cors: { origin: false },
    maxHttpBufferSize: 32 * 1024
  });

  ioServer.on('connection', (socket) => {
    const sourceIP = normalizeRemoteAddress(socket.handshake.address || socket.conn.remoteAddress);
    if (sourceIP && !isOwnAddress(sourceIP)) {
      peerLastSeen.set(sourceIP, Date.now());
      connectToPeer(sourceIP);
    }

    socket.on('ping-check', (timestamp, callback) => {
      if (sourceIP && !isOwnAddress(sourceIP)) peerLastSeen.set(sourceIP, Date.now());
      if (typeof callback === 'function' && Number.isFinite(timestamp)) callback(timestamp);
    });

    socket.on('get-status', (callback) => {
      if (sourceIP && !isOwnAddress(sourceIP)) peerLastSeen.set(sourceIP, Date.now());
      if (typeof callback === 'function') {
        callback({
          name: settings.localName || os.hostname(),
          ip: getLocalIP()
        });
      }
    });

    socket.on('chat-message', (data) => {
      const text = cleanText(data && data.text, '', 4000);
      if (!text || !sourceIP) return;
      if (!isOwnAddress(sourceIP)) {
        peerLastSeen.set(sourceIP, Date.now());
        connectToPeer(sourceIP, data && data.senderName);
      }
      sendToRenderer('chat-message-received', {
        senderName: cleanText(data && data.senderName, 'Unknown device'),
        text,
        timestamp: Number.isFinite(data && data.timestamp) ? data.timestamp : Date.now(),
        sourceIP
      });
    });
  });

  signalHttpServer.on('error', (error) => {
    console.error('Socket.IO server error:', error.message);
    sendToRenderer('discovery-error', {
      message: error.code === 'EADDRINUSE'
        ? `Порт ${SIGNAL_PORT} занят. Обнаружение и чат не работают.`
        : `Ошибка сигнального сервера: ${error.message}`
    });
  });

  signalHttpServer.listen(SIGNAL_PORT, '0.0.0.0', () => {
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
  peerSockets.set(ip, socket);

  // Пинг-таймер держим снаружи обработчика connect, иначе при каждом
  // переподключении создавался бы новый setInterval и дублировались слушатели.
  let pingInterval = null;

  const stopPing = () => {
    if (pingInterval) {
      clearInterval(pingInterval);
      pingInterval = null;
    }
  };

  const publishPeer = (peerName) => {
    sendToRenderer('device-found', {
      ip,
      name: cleanText(peerName, cleanText(name, `Device-${ip.split('.').pop()}`))
    });
  };

  socket.on('connect', () => {
    peerLastSeen.set(ip, Date.now());

    socket.emit('get-status', (status) => {
      publishPeer(status && status.name);
    });

    stopPing();
    pingInterval = setInterval(() => {
      const start = Date.now();
      socket.timeout(3000).emit('ping-check', start, (error, origTime) => {
        if (error || !Number.isFinite(origTime)) return;
        const rtt = Math.max(0, Date.now() - origTime);
        peerLastSeen.set(ip, Date.now());
        sendToRenderer('device-ping', { ip, ping: rtt });
      });
    }, 4000);
  });

  socket.on('peer-status', (status) => publishPeer(status && status.name));

  socket.on('disconnect', () => {
    stopPing();
    sendToRenderer('device-lost', { ip });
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

  discoverySocket.on('error', (error) => {
    console.error('Discovery socket error:', error.message);
    sendToRenderer('discovery-error', {
      message: error.code === 'EADDRINUSE'
        ? `UDP-порт ${DISCOVERY_PORT} уже занят другой программой. Обнаружение устройств не работает.`
        : `Ошибка обнаружения: ${error.message}`
    });
    try { discoverySocket.close(); } catch (closeError) {}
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
        sendToRenderer('device-lost', { ip });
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
function validateTransferTarget(targetIP) {
  if (typeof targetIP !== 'string' || net.isIP(targetIP) !== 4) {
    throw new Error('Некорректный IP-адрес получателя');
  }
  if (targetIP !== '127.0.0.1' && !peerSockets.has(targetIP)) {
    throw new Error('Устройство не найдено в локальной сети');
  }
}

function removeTemporaryFile(filePath) {
  if (!filePath) return;
  try { fs.unlinkSync(filePath); } catch (error) {
    if (error.code !== 'ENOENT') console.error('Could not remove temporary archive:', error.message);
  }
}

async function createDirectoryArchive(sourcePath) {
  const temporaryPath = path.join(
    app.getPath('temp'),
    `localsender-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.zip`
  );

  try {
    await new Promise((resolve, reject) => {
      const output = fs.createWriteStream(temporaryPath, { flags: 'wx' });
      const archive = new ZipArchive({ zlib: { level: 5 } });
      let complete = false;

      const fail = (error) => {
        if (complete) return;
        complete = true;
        output.destroy();
        reject(error);
      };

      output.once('close', () => {
        if (complete) return;
        complete = true;
        resolve();
      });
      output.once('error', fail);
      archive.once('error', fail);
      archive.once('warning', (error) => {
        if (error.code !== 'ENOENT') fail(error);
      });

      archive.pipe(output);
      archive.directory(sourcePath, false);
      archive.finalize().catch(fail);
    });
    return temporaryPath;
  } catch (error) {
    removeTemporaryFile(temporaryPath);
    throw error;
  }
}

async function sendFile(targetIP, targetPath, headerFilename = null, silent = false) {
  if (sendCancelled) {
    throw new Error('Отправка отменена пользователем');
  }
  validateTransferTarget(targetIP);
  if (typeof targetPath !== 'string' || !path.isAbsolute(targetPath)) {
    throw new Error('Некорректный путь к файлу');
  }

  const sourceStats = await fs.promises.stat(targetPath);
  let filePathToSend = targetPath;
  let filename = headerFilename || path.basename(targetPath);
  let temporaryArchive = null;

  try {
    if (sourceStats.isDirectory()) {
      const files = [];
      function traverse(dir) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) traverse(full);
          else if (entry.isFile()) files.push(full);
        }
      }
      traverse(targetPath);
      let totalSize = 0;
      for (const f of files) {
        try { totalSize += fs.statSync(f).size; } catch (e) {}
      }
      const folderName = path.basename(targetPath);
      if (files.length === 0) {
        throw new Error('Папка пуста — нет файлов для отправки');
      }
      let totalSent = 0;
      const folderStartTime = Date.now();
      const results = [];
      for (const file of files) {
        if (sendCancelled) {
          throw new Error('Отправка отменена пользователем');
        }
        const relPath = path.join(folderName, path.relative(targetPath, file)).replace(/\\/g, '/');
        const res = await sendFile(targetIP, file, relPath, true);
        results.push(res);
        totalSent += (res && typeof res.size === 'number') ? res.size : 0;
        const elapsedSeconds = Math.max(0.05, (Date.now() - folderStartTime) / 1000);
        const speed = Math.round(totalSent / elapsedSeconds);
        sendToRenderer('file-send-progress', {
          targetIP,
          filename: folderName,
          progress: totalSize === 0 ? 100 : Math.min(100, Math.round((totalSent / totalSize) * 100)),
          size: totalSize,
          sentSize: totalSent,
          speed
        });
      }
      return { filename: folderName, size: totalSize, multi: results };
    } else if (!sourceStats.isFile()) {
      throw new Error('Можно отправлять только файлы и папки');
    }

    const fileStats = await fs.promises.stat(filePathToSend);
    const fileSize = fileStats.size;
    const actualFilename = filename;
    const header = createTransferHeader(actualFilename, fileSize);

    await new Promise((resolve, reject) => {
      const client = new net.Socket();
      let readStream = null;
      let sourceEnded = false;
      let completed = false;
      let transferError = null;
      let receiverResponse = '';
      let sentSize = 0;
      let lastSentSize = 0;
      let lastTime = Date.now();
      let currentSpeed = 0;

      const finish = (error = null) => {
        if (completed) return;
        completed = true;
        currentSendSocket = null;
        if (readStream && !readStream.destroyed) readStream.destroy();
        if (!client.destroyed) client.destroy();
        if (error) reject(error);
        else resolve();
      };

      const reportProgress = () => {
        const now = Date.now();
        const duration = (now - lastTime) / 1000;
        if (duration >= 0.2) {
          currentSpeed = (sentSize - lastSentSize) / duration;
          lastSentSize = sentSize;
          lastTime = now;
        }
        if (!silent) {
          sendToRenderer('file-send-progress', {
            targetIP,
            filename: actualFilename,
            progress: fileSize === 0 ? 100 : Math.min(100, Math.round((sentSize / fileSize) * 100)),
            size: fileSize,
            sentSize,
            speed: currentSpeed
          });
        }
      };

      client.setTimeout(60000);
      client.on('data', (chunk) => {
        if (receiverResponse.length < 1024) receiverResponse += chunk.toString('utf8');
      });
      client.once('timeout', () => finish(new Error('Тайм-аут подключения или передачи')));
      client.once('error', (error) => finish(error));
      client.once('close', (hadError) => {
        if (completed) return;
        if (receiverResponse.startsWith('LS1 ERROR')) {
          finish(new Error('Получатель не смог сохранить файл'));
        } else if (!hadError && sourceEnded && sentSize === fileSize && !transferError) {
          // Пустой ответ допустим для совместимости со старыми версиями LocalSender.
          finish();
        } else {
          finish(transferError || new Error('Соединение закрыто до окончания передачи'));
        }
      });

      client.connect(FILE_PORT, targetIP, () => {
        currentSendSocket = client;
        client.write(header);
        readStream = fs.createReadStream(
          filePathToSend,
          fileSize > 0 ? { start: 0, end: fileSize - 1 } : undefined
        );

        readStream.on('data', (chunk) => {
          sentSize += chunk.length;
          reportProgress();
        });
        readStream.once('error', (error) => {
          transferError = error;
          finish(error);
        });
        readStream.once('end', () => {
          sourceEnded = true;
          reportProgress();
          if (sentSize !== fileSize) {
            transferError = new Error(`Прочитано ${sentSize} из ${fileSize} байт`);
            finish(transferError);
          }
        });
        readStream.pipe(client);
      });
    });

    filesSentCount++;
    totalBytesSent += fileSize;
    return { filename: actualFilename, size: fileSize };
  } finally {
    removeTemporaryFile(temporaryArchive);
  }
}

// Отправка файла или папки в локальной сети.
ipcMain.handle('send-file', async (event, targetIP, targetPath) => {
  sendCancelled = false;
  return sendFile(targetIP, targetPath);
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
  const safeText = cleanText(text, '', 4000);
  if (!safeText) throw new Error('Сообщение не может быть пустым');
  if (!socket || !socket.connected) {
    throw new Error('Устройство не подключено к чату');
  }

  socket.emit('chat-message', {
    senderName: settings.localName || os.hostname(),
    text: safeText,
    timestamp: Date.now()
  });
  return true;
});

ipcMain.handle('get-settings', async () => ({ ...settings }));

ipcMain.handle('save-settings', async (event, newSettings) => {
  saveSettings(newSettings && typeof newSettings === 'object' ? newSettings : {});
  if (ioServer) ioServer.emit('peer-status', { name: settings.localName });
  scanNetwork();
  return { ...settings };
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

ipcMain.handle('connect-peer', async (_event, rawIP) => {
  const ip = typeof rawIP === 'string' ? rawIP.trim() : '';
  if (net.isIP(ip) !== 4) {
    throw new Error('Введите корректный IPv4-адрес (например, 192.168.1.45)');
  }
  if (isOwnAddress(ip) || ip === '127.0.0.1') {
    throw new Error('Это IP-адрес текущего компьютера');
  }
  peerLastSeen.set(ip, Date.now());
  sendDiscoveryPacket('hello', ip, DISCOVERY_PORT);
  connectToPeer(ip);
  return ip;
});

ipcMain.handle('get-stats', async () => ({
  filesSent: filesSentCount,
  filesReceived: filesReceivedCount,
  totalBytesSent
}));

let currentSendSocket = null;
let sendCancelled = false;
let cachedLocalBuildInfo = null;
let lastCheckedReleaseInfo = null;
let currentUpdateAbortController = null;

function getLocalBuildInfo() {
  if (cachedLocalBuildInfo) return cachedLocalBuildInfo;

  let version = app.getVersion() || '1.0.0';
  let commit = '';
  let builtAt = '';

  const buildInfoPath = path.join(__dirname, 'assets', 'build-info.json');
  try {
    if (fs.existsSync(buildInfoPath)) {
      const parsed = JSON.parse(fs.readFileSync(buildInfoPath, 'utf8'));
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        version = parsed.version.trim();
      }
      if (typeof parsed.commit === 'string') {
        commit = parsed.commit.trim().toLowerCase();
      }
      if (typeof parsed.builtAt === 'string') {
        builtAt = parsed.builtAt.trim();
      }
    }
  } catch (error) {}

  if (!commit && !app.isPackaged) {
    try {
      commit = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: __dirname,
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore']
      }).trim().toLowerCase();
    } catch (error) {}
  }

  cachedLocalBuildInfo = {
    version,
    commit,
    shortCommit: commit ? commit.slice(0, 7) : '',
    builtAt,
    isPackaged: Boolean(app.isPackaged),
    isPortable: Boolean(process.env.PORTABLE_EXECUTABLE_FILE),
    releasePageUrl: RELEASE_PAGE_URL
  };
  return cachedLocalBuildInfo;
}

function launchPortableSelfUpdate(downloadedExePath, targetPortableExePath) {
  const psScript = [
    '$src = $env:LS_UPDATE_SRC',
    '$dst = $env:LS_UPDATE_DST',
    'for ($i = 0; $i -lt 35; $i++) {',
    '  Start-Sleep -Milliseconds 700',
    '  try {',
    '    Copy-Item -LiteralPath $src -Destination $dst -Force -ErrorAction Stop',
    '    Remove-Item -LiteralPath $src -Force -ErrorAction SilentlyContinue',
    '    Start-Process -FilePath $dst',
    '    exit 0',
    '  } catch {}',
    '}',
    'Start-Process -FilePath $src'
  ].join('\n');

  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
    {
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        LS_UPDATE_SRC: downloadedExePath,
        LS_UPDATE_DST: targetPortableExePath
      }
    }
  );
  child.unref();
}

ipcMain.handle('get-app-version-info', async () => {
  return getLocalBuildInfo();
});

ipcMain.handle('check-app-update', async () => {
  const local = getLocalBuildInfo();
  const remote = await fetchLatestReleaseInfo();
  lastCheckedReleaseInfo = remote;

  const selectedAsset = selectWindowsAsset(remote, local.isPortable);
  const evaluation = evaluateUpdate(local, remote);

  return {
    local,
    remote: {
      tagName: remote.tagName,
      title: remote.title,
      version: remote.version,
      commit: remote.commit,
      shortCommit: remote.shortCommit,
      publishedAt: remote.publishedAt,
      htmlUrl: remote.htmlUrl,
      notes: remote.notes,
      selectedAsset: selectedAsset
        ? { name: selectedAsset.name, size: selectedAsset.size }
        : null
    },
    ...evaluation
  };
});

ipcMain.handle('download-and-install-update', async () => {
  if (currentUpdateAbortController) {
    throw new Error('Загрузка обновления уже выполняется');
  }

  const local = getLocalBuildInfo();
  const remote = lastCheckedReleaseInfo || await fetchLatestReleaseInfo();
  lastCheckedReleaseInfo = remote;

  const asset = selectWindowsAsset(remote, local.isPortable);
  if (!asset) {
    throw new Error('В релизе GitHub не найден установочный .exe файл для Windows');
  }

  const safeAssetName = path.basename(asset.name).replace(/[^a-zA-Z0-9._-]/g, '_') || 'LocalSender-Update.exe';
  const destinationDir = local.isPackaged ? app.getPath('temp') : (settings.savePath || app.getPath('downloads'));
  fs.mkdirSync(destinationDir, { recursive: true });
  const destinationPath = path.join(destinationDir, safeAssetName);

  currentUpdateAbortController = new AbortController();
  try {
    await downloadReleaseAsset(asset, destinationPath, {
      signal: currentUpdateAbortController.signal,
      onProgress: (progress) => {
        sendToRenderer('update-download-progress', progress);
      }
    });
  } finally {
    currentUpdateAbortController = null;
  }

  if (!local.isPackaged) {
    shell.showItemInFolder(destinationPath);
    return {
      action: 'saved-dev',
      filePath: destinationPath
    };
  }

  if (local.isPortable && process.env.PORTABLE_EXECUTABLE_FILE) {
    launchPortableSelfUpdate(destinationPath, process.env.PORTABLE_EXECUTABLE_FILE);
    setTimeout(() => app.quit(), 250);
    return {
      action: 'installing-portable',
      filePath: destinationPath
    };
  }

  const installer = spawn(destinationPath, [], {
    detached: true,
    stdio: 'ignore'
  });
  installer.unref();
  setTimeout(() => app.quit(), 300);

  return {
    action: 'installing-setup',
    filePath: destinationPath
  };
});

ipcMain.on('cancel-app-update', () => {
  if (currentUpdateAbortController) {
    currentUpdateAbortController.abort();
  }
});

ipcMain.handle('open-release-page', async (_event, rawUrl) => {
  const targetUrl = (typeof rawUrl === 'string' && isTrustedGithubUrl(rawUrl))
    ? rawUrl
    : RELEASE_PAGE_URL;
  await shell.openExternal(targetUrl);
  return true;
});

ipcMain.on('cancel-send-file', () => {
  sendCancelled = true;
  if (currentSendSocket && !currentSendSocket.destroyed) {
    try { currentSendSocket.destroy(); } catch (e) {}
  }
  currentSendSocket = null;
});

const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!app.isReady()) return;
    if (!mainWindow) createWindow();
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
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

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on('before-quit', () => {
  if (announceTimer) clearInterval(announceTimer);
  if (reaperTimer) clearInterval(reaperTimer);

  for (const socket of peerSockets.values()) {
    if (socket) {
      try { socket.close(); } catch (error) {}
    }
  }
  peerSockets.clear();

  if (discoverySocket) {
    try { discoverySocket.close(); } catch (error) {}
    discoverySocket = null;
  }
  if (serverSocket) {
    try { serverSocket.close(); } catch (error) {}
  }
  if (ioServer) {
    try { ioServer.close(); } catch (error) {}
  } else if (signalHttpServer) {
    try { signalHttpServer.close(); } catch (error) {}
  }
});

app.on('window-all-closed', function () {
  if (process.platform !== 'darwin') app.quit();
});
