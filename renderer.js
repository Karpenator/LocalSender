const usersContainer = document.getElementById('usersContainer');
const logElement = document.getElementById('log');
const refreshBtn = document.getElementById('refreshBtn');
const settingsBtn = document.getElementById('settingsBtn');
const clearLogBtn = document.getElementById('clearLog');
const deviceCountEl = document.getElementById('deviceCount');
const statDevicesEl = document.getElementById('statDevices');
const statFilesEl = document.getElementById('statFiles');
const statTotalSentEl = document.getElementById('statTotalSent');
const statSpeedEl = document.getElementById('statSpeed');

let settings = {
  avatarPath: null,
  savePath: null,
  localName: 'Me'
};

let localIP = '127.0.0.1';
const discoveredDevices = new Map(); // ip -> { name, ip, ping, ... }
let filesTransferred = 0;
let totalBytesSent = 0;

// Чтение настроек
async function loadSettings() {
  try {
    const savedSettings = await window.electronAPI.getSettings();
    if (savedSettings) {
      settings = { ...settings, ...savedSettings };
    }
    if (!settings.savePath) {
      settings.savePath = await window.electronAPI.getDefaultSavePath();
    }
  } catch (e) {
    console.error('Could not load settings:', e);
    settings.savePath = await window.electronAPI.getDefaultSavePath();
  }
}

// Форматирование байтов
function formatBytes(bytes) {
  if (bytes === 0 || isNaN(bytes)) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

// Форматирование скорости
function formatSpeed(bytesPerSec) {
  if (!bytesPerSec || isNaN(bytesPerSec)) return '0 KB/s';
  return formatBytes(bytesPerSec) + '/s';
}

// Создание аватара устройства
function createAvatar(ip, name, isLocal = false) {
  const avatar = document.createElement('div');
  avatar.className = `avatar ${isLocal ? 'avatar-local' : ''}`;
  avatar.dataset.ip = ip;
  avatar.id = `device-${ip.replace(/\./g, '-')}`;

  const initial = name ? name.charAt(0).toUpperCase() : '?';

  let avatarContent = '';
  if (isLocal && settings.avatarPath) {
    avatarContent = `<img src="file://${settings.avatarPath}" style="width: 64px; height: 64px; border-radius: 50%; object-fit: cover;" />`;
  } else {
    avatarContent = initial;
  }

  avatar.innerHTML = `
    ${isLocal ? '<div class="avatar-badge">You</div>' : ''}
    <div class="avatar-circle">
      ${avatarContent}
      <div class="avatar-online-dot"></div>
    </div>
    <div class="avatar-name">${name}</div>
    <div class="avatar-ip">${ip}</div>
    <div class="avatar-ping" id="ping-${ip.replace(/\./g, '-')}">${isLocal ? 'Local' : 'Connecting...'}</div>
    
    ${!isLocal ? `
      <div class="avatar-actions">
        <button class="send-btn primary" title="Send files or folders">Send</button>
        <button class="chat-btn" title="Chat">Chat</button>
      </div>
    ` : ''}

    <div class="card-progress-container" id="progress-${ip.replace(/\./g, '-')}">
      <div class="card-progress-bar">
        <div class="card-progress-fill" id="progress-fill-${ip.replace(/\./g, '-')}"></div>
      </div>
      <div class="card-progress-info">
        <span id="progress-text-${ip.replace(/\./g, '-')}">0%</span>
        <span id="speed-text-${ip.replace(/\./g, '-')}">0 MB/s</span>
      </div>
    </div>

    <div class="drop-indicator">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
        <polyline points="17 8 12 3 7 8"/>
        <line x1="12" y1="3" x2="12" y2="15"/>
      </svg>
    </div>
  `;

  if (!isLocal) {
    const sendBtn = avatar.querySelector('.send-btn');
    sendBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await selectAndSendFiles(ip);
    });

    const chatBtn = avatar.querySelector('.chat-btn');
    chatBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openChatModal(ip, name);
    });
  }

  setupDragDrop(avatar, ip, isLocal);
  return avatar;
}

// Выбор и отправка файлов/папок
async function selectAndSendFiles(targetIP) {
  try {
    const filePaths = await window.electronAPI.selectFilesOrFolders();
    if (!filePaths || filePaths.length === 0) return;

    for (const filePath of filePaths) {
      const fileName = filePath.split(/[\\/]/).pop();
      log(`Sending "${fileName}" to ${targetIP}...`, 'info');
      await window.electronAPI.sendFile(targetIP, filePath);
      log(`✓ Successfully sent "${fileName}" to ${targetIP}`, 'success');
      filesTransferred++;
      updateStats();
    }
  } catch (error) {
    log(`✗ Error sending file: ${error}`, 'error');
  }
}

// Настройка Drag & Drop
function setupDragDrop(element, ip, isLocal) {
  element.addEventListener('dragover', (e) => {
    e.preventDefault();
    element.classList.add('avatar-drag-over');
    element.querySelector('.drop-indicator').classList.add('active');
  });

  element.addEventListener('dragleave', () => {
    element.classList.remove('avatar-drag-over');
    element.querySelector('.drop-indicator').classList.remove('active');
  });

  element.addEventListener('drop', async (e) => {
    e.preventDefault();
    element.classList.remove('avatar-drag-over');
    element.querySelector('.drop-indicator').classList.remove('active');

    const targetIP = isLocal ? '127.0.0.1' : ip;
    const files = Array.from(e.dataTransfer.files);
    for (const file of files) {
      try {
        // file.path больше не существует в современных версиях Electron
        const filePath = window.electronAPI.getPathForFile(file);
        if (!filePath) {
          log(`✗ Не удалось определить путь к "${file.name}"`, 'error');
          continue;
        }
        log(`Sending "${file.name}" to ${isLocal ? 'yourself' : ip}...`, 'info');
        await window.electronAPI.sendFile(targetIP, filePath);
        log(`✓ Successfully sent "${file.name}"`, 'success');
        filesTransferred++;
        updateStats();
      } catch (error) {
        log(`✗ Error sending ${file.name}: ${error}`, 'error');
      }
    }
  });
}

// Добавление устройства в список
function addDevice(ip, name) {
  if (ip === localIP) return;

  if (discoveredDevices.has(ip)) {
    // Обновляем имя если изменилось
    const dev = discoveredDevices.get(ip);
    if (dev.name !== name) {
      dev.name = name;
      const nameEl = document.querySelector(`#device-${ip.replace(/\./g, '-')} .avatar-name`);
      if (nameEl) nameEl.textContent = name;
    }
    return;
  }

  discoveredDevices.set(ip, { ip, name });
  
  // Удаляем empty state если есть
  const emptyState = usersContainer.querySelector('.empty-state');
  if (emptyState) emptyState.remove();

  const avatar = createAvatar(ip, name, false);
  usersContainer.appendChild(avatar);

  updateDeviceCount();
  log(`Device connected: ${name} (${ip})`, 'info');
}

// Удаление устройства
function removeDevice(ip) {
  if (discoveredDevices.has(ip)) {
    discoveredDevices.delete(ip);
    const el = document.querySelector(`#device-${ip.replace(/\./g, '-')}`);
    if (el) el.remove();
    updateDeviceCount();
    log(`Device disconnected: ${ip}`, 'info');

    if (discoveredDevices.size === 0) {
      renderEmptyState();
    }
  }
}

function updateDeviceCount() {
  const count = discoveredDevices.size;
  deviceCountEl.textContent = count;
  statDevicesEl.textContent = count + 1; // +1 включая себя
}

function renderEmptyState() {
  if (discoveredDevices.size === 0 && !usersContainer.querySelector('.avatar-local')) {
    // Локальное устройство всегда есть, но если никого кроме нет:
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.innerHTML = 'No other devices found on your network yet. Click Refresh to scan.';
    usersContainer.appendChild(empty);
  }
}

// Обновление пинга
function updateDevicePing(ip, ping) {
  const pingEl = document.getElementById(`ping-${ip.replace(/\./g, '-')}`);
  if (pingEl) {
    pingEl.textContent = `${ping} ms`;
  }
}

// Логирование
function log(message, type = 'info') {
  const timestamp = new Date().toLocaleTimeString();
  const entry = document.createElement('div');
  entry.className = `log-entry log-${type}`;
  entry.innerHTML = `
    <span class="log-time">[${timestamp}]</span>
    <span class="log-level"></span>
    <span class="log-message">${message}</span>
  `;
  logElement.appendChild(entry);
  logElement.scrollTop = logElement.scrollHeight;
}

// Обновление прогресс-бара на карточке
function updateCardProgress(ip, progress, speed, isSending) {
  const cardId = ip.replace(/\./g, '-');
  const container = document.getElementById(`progress-${cardId}`);
  const fill = document.getElementById(`progress-fill-${cardId}`);
  const text = document.getElementById(`progress-text-${cardId}`);
  const speedText = document.getElementById(`speed-text-${cardId}`);

  if (container && fill && text && speedText) {
    container.classList.add('active');
    fill.style.width = `${progress}%`;
    text.textContent = `${progress}%`;
    speedText.textContent = formatSpeed(speed);

    if (progress >= 100) {
      setTimeout(() => {
        container.classList.remove('active');
        fill.style.width = '0%';
      }, 2000);
    }
  }
}

// Обновление статистики
function updateStats() {
  statFilesEl.textContent = filesTransferred;
}

// Модальное окно настроек
function openSettings() {
  const modal = document.getElementById('settingsModal');
  document.getElementById('displayNameInput').value = settings.localName;
  document.getElementById('avatarPathInput').value = settings.avatarPath || '';
  document.getElementById('savePathInput').value = settings.savePath;
  modal.classList.add('active');
}

// Модальное окно чата
function openChatModal(targetIP, targetName) {
  let chatModal = document.getElementById('chatModal');
  if (!chatModal) {
    chatModal = document.createElement('div');
    chatModal.id = 'chatModal';
    chatModal.className = 'modal-overlay';
    chatModal.innerHTML = `
      <div class="modal">
        <h2 id="chatModalTitle">Chat</h2>
        <p>Send instant message</p>
        <div class="chat-messages" id="chatMessagesContainer"></div>
        <div class="field" style="margin-bottom: 0;">
          <input type="text" id="chatInputText" placeholder="Type a message..." />
        </div>
        <div class="modal-actions">
          <button id="closeChatBtn">Close</button>
          <button class="primary" id="sendChatBtn">Send</button>
        </div>
      </div>
    `;
    document.body.appendChild(chatModal);

    document.getElementById('closeChatBtn').addEventListener('click', () => {
      chatModal.classList.remove('active');
    });

    const sendMsg = async () => {
      const input = document.getElementById('chatInputText');
      const text = input.value.trim();
      if (!text || !chatModal.targetIP) return;

      try {
        await window.electronAPI.sendChat(chatModal.targetIP, text);
        appendChatMessage(settings.localName, text, true);
        input.value = '';
      } catch (err) {
        log(`Failed to send chat: ${err}`, 'error');
      }
    };

    document.getElementById('sendChatBtn').addEventListener('click', sendMsg);
    document.getElementById('chatInputText').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') sendMsg();
    });
  }

  chatModal.targetIP = targetIP;
  document.getElementById('chatModalTitle').textContent = `Chat with ${targetName} (${targetIP})`;
  document.getElementById('chatMessagesContainer').innerHTML = '';
  chatModal.classList.add('active');
}

function appendChatMessage(sender, text, isOutgoing) {
  const container = document.getElementById('chatMessagesContainer');
  if (!container) return;

  const msgDiv = document.createElement('div');
  msgDiv.className = `chat-msg ${isOutgoing ? 'outgoing' : 'incoming'}`;
  msgDiv.innerHTML = `
    <div class="chat-sender">${sender}</div>
    <div>${escapeHtml(text)}</div>
  `;
  container.appendChild(msgDiv);
  container.scrollTop = container.scrollHeight;
}

function escapeHtml(str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Инициализация интерфейса
document.addEventListener('DOMContentLoaded', async () => {
  await loadSettings();
  localIP = await window.electronAPI.getLocalIP();

  // Добавление локального аватара
  const localAvatar = createAvatar(localIP, settings.localName, true);
  usersContainer.appendChild(localAvatar);

  // Сканирование сети
  window.electronAPI.scanNetwork();

  // Слушатели событий
  refreshBtn.addEventListener('click', () => {
    log('Сканирование сети...', 'info');
    // Список НЕ очищаем: уже подключённые устройства не присылают повторный
    // 'device-found', поэтому раньше после Обновить они исчезали навсегда.
    // Пропавшие устройства уберёт таймаут в main-процессе.
    window.electronAPI.scanNetwork();
  });

  settingsBtn.addEventListener('click', openSettings);
  clearLogBtn.addEventListener('click', () => { logElement.innerHTML = ''; });

  // Настройки модал кнокпи
  const settingsModal = document.getElementById('settingsModal');
  document.getElementById('cancelSettings').addEventListener('click', () => {
    settingsModal.classList.remove('active');
  });

  document.getElementById('browseAvatarBtn')?.addEventListener('click', async () => {
    const res = await window.electronAPI.selectAvatar();
    if (res) document.getElementById('avatarPathInput').value = res;
  });

  document.getElementById('browseSaveBtn')?.addEventListener('click', async () => {
    const res = await window.electronAPI.selectSavePath();
    if (res) document.getElementById('savePathInput').value = res;
  });

  document.getElementById('saveSettings').addEventListener('click', async () => {
    settings.localName = document.getElementById('displayNameInput').value || 'Me';
    settings.avatarPath = document.getElementById('avatarPathInput').value || null;
    settings.savePath = document.getElementById('savePathInput').value || settings.savePath;

    await window.electronAPI.saveSettings(settings);
    settingsModal.classList.remove('active');

    // Обновляем локальный аватар
    const localEl = document.querySelector('.avatar-local');
    if (localEl) localEl.remove();
    const newLocal = createAvatar(localIP, settings.localName, true);
    usersContainer.prepend(newLocal);

    log('Settings saved successfully', 'success');
  });

  // IPC события
  window.electronAPI.onDeviceFound((event, device) => {
    addDevice(device.ip, device.name);
  });

  window.electronAPI.onDeviceLost((event, data) => {
    removeDevice(data.ip);
  });

  window.electronAPI.onDevicePing((event, data) => {
    updateDevicePing(data.ip, data.ping);
  });

  window.electronAPI.onFileSendProgress((event, data) => {
    updateCardProgress(data.targetIP, data.progress, data.speed, true);
  });

  window.electronAPI.onFileReceiveProgress((event, data) => {
    // Для входящего прогресса можно отобразить на локальном устройстве или логировать
    const localCardId = localIP.replace(/\./g, '-');
    updateCardProgress(localIP, data.progress, data.speed, false);
  });

  window.electronAPI.onFileReceived((event, fileInfo) => {
    log(`✓ Received file: "${fileInfo.filename}" (${formatBytes(fileInfo.size)}) saved to ${fileInfo.path}`, 'success');
    filesTransferred++;
    updateStats();
  });

  window.electronAPI.onDiscoveryError((event, data) => {
    log(`✗ ${data.message}`, 'error');
  });

  window.electronAPI.onChatMessageReceived((event, data) => {
    log(`💬 Chat message from ${data.senderName}: ${data.text}`, 'info');
    openChatModal('unknown', data.senderName);
    appendChatMessage(data.senderName, data.text, false);
  });

  log('Application started successfully', 'success');
  log(`Listening on local IP: ${localIP}`, 'info');
});
