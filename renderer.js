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
let transferStatusTimer = null;
const discoveredDevices = new Map();
const chatHistories = new Map();

function deviceKey(ip) {
  return String(ip).replace(/[^a-zA-Z0-9_-]/g, '-');
}

function errorMessage(error) {
  return error && error.message ? error.message : String(error);
}

async function loadSettings() {
  try {
    const savedSettings = await window.electronAPI.getSettings();
    if (savedSettings) settings = { ...settings, ...savedSettings };
    if (!settings.savePath) {
      settings.savePath = await window.electronAPI.getDefaultSavePath();
    }
  } catch (error) {
    console.error('Could not load settings:', error);
    settings.savePath = await window.electronAPI.getDefaultSavePath();
  }
}

function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const index = Math.min(sizes.length - 1, Math.floor(Math.log(value) / Math.log(1024)));
  return `${parseFloat((value / Math.pow(1024, index)).toFixed(1))} ${sizes[index]}`;
}

function formatSpeed(bytesPerSecond) {
  return `${formatBytes(bytesPerSecond)}/s`;
}

function avatarFileUrl(filePath) {
  const normalized = String(filePath).replace(/\\/g, '/');
  const prefix = normalized.startsWith('/') ? 'file://' : 'file:///';
  return encodeURI(`${prefix}${normalized}`).replace(/#/g, '%23').replace(/\?/g, '%3F');
}

function createAvatar(ip, name, isLocal = false) {
  const safeIP = String(ip);
  const safeName = String(name || 'Unknown device').slice(0, 80);
  const key = deviceKey(safeIP);
  const avatar = document.createElement('div');
  avatar.className = `avatar${isLocal ? ' avatar-local' : ''}`;
  avatar.dataset.ip = safeIP;
  avatar.id = `device-${key}`;

  avatar.innerHTML = `
    ${isLocal ? '<div class="avatar-badge">Вы</div>' : ''}
    <div class="avatar-circle">
      <span class="avatar-initial"></span>
      <div class="avatar-online-dot"></div>
    </div>
    <div class="avatar-name"></div>
    <div class="avatar-ip"></div>
    <div class="avatar-ping" id="ping-${key}"></div>
    ${!isLocal ? `
      <div class="avatar-actions">
        <button class="send-btn primary" title="Отправить файлы или папки">Отправить</button>
        <button class="chat-btn" title="Открыть чат">Чат</button>
      </div>
    ` : ''}
    <div class="card-progress-container" id="progress-${key}">
      <div class="card-progress-bar">
        <div class="card-progress-fill" id="progress-fill-${key}"></div>
      </div>
      <div class="card-progress-info">
        <span id="progress-text-${key}">0%</span>
        <span id="speed-text-${key}">0 B/s</span>
        <button class="cancel-btn" id="cancel-btn-${key}" style="display:none;">Отмена</button>
      </div>
    </div>
    <div class="drop-indicator">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
        <polyline points="17 8 12 3 7 8"/>
        <line x1="12" y1="3" x2="12" y2="15"/>
      </svg>
    </div>
  `;

  avatar.querySelector('.avatar-name').textContent = safeName;
  avatar.querySelector('.avatar-ip').textContent = safeIP;
  avatar.querySelector('.avatar-ping').textContent = isLocal ? 'Локальное устройство' : 'Подключение…';

  const initial = avatar.querySelector('.avatar-initial');
  initial.textContent = safeName.charAt(0).toUpperCase() || '?';
  if (isLocal && settings.avatarPath) {
    const image = document.createElement('img');
    image.className = 'avatar-image';
    image.alt = '';
    image.src = avatarFileUrl(settings.avatarPath);
    initial.replaceWith(image);
  }

  const cancelBtn = avatar.querySelector(`#cancel-btn-${key}`);
  if (cancelBtn) {
    cancelBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      window.electronAPI.cancelSendFile();
      log('Отправка отменена пользователем', 'info');
    });
  }

  if (!isLocal) {
    avatar.querySelector('.send-btn').addEventListener('click', async (event) => {
      event.stopPropagation();
      await selectAndSendFiles(safeIP);
    });
    avatar.querySelector('.chat-btn').addEventListener('click', (event) => {
      event.stopPropagation();
      const currentName = discoveredDevices.get(safeIP)?.name || safeName;
      openChatModal(safeIP, currentName);
    });
  }

  setupDragDrop(avatar, safeIP, isLocal);
  return avatar;
}

async function refreshStats() {
  try {
    const stats = await window.electronAPI.getStats();
    statFilesEl.textContent = String(stats.filesSent || 0);
    statTotalSentEl.textContent = formatBytes(stats.totalBytesSent || 0);
  } catch (error) {
    console.error('Could not load transfer stats:', error);
  }
}

async function sendPath(targetIP, filePath, displayName) {
  log(`Отправка «${displayName}» на ${targetIP}…`, 'info');
  const result = await window.electronAPI.sendFile(targetIP, filePath);
  log(`Файл «${result.filename || displayName}» успешно отправлен на ${targetIP}`, 'success');
  await refreshStats();
}

async function selectAndSendFiles(targetIP) {
  try {
    const filePaths = await window.electronAPI.selectFilesOrFolders();
    if (!filePaths || filePaths.length === 0) return;

    for (const filePath of filePaths) {
      const fileName = filePath.split(/[\\/]/).pop();
      await sendPath(targetIP, filePath, fileName);
    }
  } catch (error) {
    log(`Ошибка отправки: ${errorMessage(error)}`, 'error');
  }
}

function setupDragDrop(element, ip, isLocal) {
  const indicator = element.querySelector('.drop-indicator');

  element.addEventListener('dragover', (event) => {
    event.preventDefault();
    element.classList.add('avatar-drag-over');
    indicator.classList.add('active');
  });

  element.addEventListener('dragleave', (event) => {
    if (event.relatedTarget && element.contains(event.relatedTarget)) return;
    element.classList.remove('avatar-drag-over');
    indicator.classList.remove('active');
  });

  element.addEventListener('drop', async (event) => {
    event.preventDefault();
    element.classList.remove('avatar-drag-over');
    indicator.classList.remove('active');

    const targetIP = isLocal ? '127.0.0.1' : ip;
    for (const file of Array.from(event.dataTransfer.files)) {
      try {
        const filePath = window.electronAPI.getPathForFile(file);
        if (!filePath) {
          log(`Не удалось определить путь к «${file.name}»`, 'error');
          continue;
        }
        await sendPath(targetIP, filePath, file.name);
      } catch (error) {
        log(`Ошибка отправки «${file.name}»: ${errorMessage(error)}`, 'error');
      }
    }
  });
}

function addDevice(ip, name) {
  const safeIP = String(ip || '');
  const safeName = String(name || `Device-${safeIP.split('.').pop()}`).slice(0, 80);
  if (!safeIP || safeIP === localIP) return;

  if (discoveredDevices.has(safeIP)) {
    const device = discoveredDevices.get(safeIP);
    if (device.name !== safeName) {
      device.name = safeName;
      const nameElement = document.querySelector(`#device-${deviceKey(safeIP)} .avatar-name`);
      if (nameElement) nameElement.textContent = safeName;
    }
    return;
  }

  discoveredDevices.set(safeIP, { ip: safeIP, name: safeName });
  usersContainer.querySelector('.empty-state')?.remove();
  usersContainer.appendChild(createAvatar(safeIP, safeName));
  updateDeviceCount();
  log(`Подключено устройство: ${safeName} (${safeIP})`, 'info');
}

function removeDevice(ip) {
  const safeIP = String(ip || '');
  if (!discoveredDevices.has(safeIP)) return;

  discoveredDevices.delete(safeIP);
  document.getElementById(`device-${deviceKey(safeIP)}`)?.remove();
  updateDeviceCount();
  log(`Устройство отключено: ${safeIP}`, 'info');
  renderEmptyState();
}

function updateDeviceCount() {
  const count = discoveredDevices.size;
  deviceCountEl.textContent = String(count);
  statDevicesEl.textContent = String(count + 1);
}

function renderEmptyState() {
  if (discoveredDevices.size > 0 || usersContainer.querySelector('.empty-state')) return;
  const empty = document.createElement('div');
  empty.className = 'empty-state';
  empty.textContent = 'Другие устройства пока не найдены. Нажмите «Обновить», чтобы повторить поиск.';
  usersContainer.appendChild(empty);
}

function updateDevicePing(ip, ping) {
  const pingElement = document.getElementById(`ping-${deviceKey(ip)}`);
  if (pingElement) pingElement.textContent = `${Math.round(ping)} мс`;
}

function log(message, type = 'info') {
  const entry = document.createElement('div');
  entry.className = `log-entry log-${type}`;

  const time = document.createElement('span');
  time.className = 'log-time';
  time.textContent = `[${new Date().toLocaleTimeString()}]`;
  const level = document.createElement('span');
  level.className = 'log-level';
  const text = document.createElement('span');
  text.className = 'log-message';
  text.textContent = String(message);

  entry.append(time, level, text);
  logElement.appendChild(entry);
  logElement.scrollTop = logElement.scrollHeight;
}

function updateTransferStatus(label, progress, speed) {
  if (transferStatusTimer) clearTimeout(transferStatusTimer);
  statSpeedEl.textContent = `${label}: ${progress}% · ${formatSpeed(speed)}`;
  if (progress >= 100) {
    transferStatusTimer = setTimeout(() => {
      statSpeedEl.textContent = 'Готово';
    }, 2000);
  }
}

function updateCardProgress(ip, progress, speed, isSending) {
  const key = deviceKey(ip);
  const container = document.getElementById(`progress-${key}`);
  const fill = document.getElementById(`progress-fill-${key}`);
  const text = document.getElementById(`progress-text-${key}`);
  const speedText = document.getElementById(`speed-text-${key}`);
  const safeProgress = Math.max(0, Math.min(100, Number(progress) || 0));

  updateTransferStatus(isSending ? 'Отправка' : 'Получение', safeProgress, speed);
  if (!container || !fill || !text || !speedText) return;

  container.classList.add('active');
  fill.style.width = `${safeProgress}%`;
  text.textContent = `${safeProgress}%`;
  speedText.textContent = formatSpeed(speed);

  const cancelBtn = document.getElementById(`cancel-btn-${key}`);
  if (cancelBtn) cancelBtn.style.display = (safeProgress > 0 && safeProgress < 100) ? 'inline-block' : 'none';

  if (safeProgress >= 100) {
    setTimeout(() => {
      container.classList.remove('active');
      fill.style.width = '0%';
      if (cancelBtn) cancelBtn.style.display = 'none';
    }, 2000);
  }
}

function openSettings() {
  document.getElementById('displayNameInput').value = settings.localName || 'Me';
  document.getElementById('avatarPathInput').value = settings.avatarPath || '';
  document.getElementById('savePathInput').value = settings.savePath || '';
  document.getElementById('settingsModal').classList.add('active');
}

function ensureChatModal() {
  let chatModal = document.getElementById('chatModal');
  if (chatModal) return chatModal;

  chatModal = document.createElement('div');
  chatModal.id = 'chatModal';
  chatModal.className = 'modal-overlay';
  chatModal.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="chatModalTitle">
      <h2 id="chatModalTitle">Чат</h2>
      <p>Сообщения передаются напрямую по локальной сети</p>
      <div class="chat-messages" id="chatMessagesContainer"></div>
      <div class="field chat-input-field">
        <input type="text" id="chatInputText" maxlength="4000" placeholder="Введите сообщение…" />
      </div>
      <div class="modal-actions">
        <button id="closeChatBtn">Закрыть</button>
        <button class="primary" id="sendChatBtn">Отправить</button>
      </div>
    </div>
  `;
  document.body.appendChild(chatModal);

  document.getElementById('closeChatBtn').addEventListener('click', () => {
    chatModal.classList.remove('active');
  });

  const sendMessage = async () => {
    const input = document.getElementById('chatInputText');
    const text = input.value.trim();
    if (!text || !chatModal.targetIP) return;

    try {
      await window.electronAPI.sendChat(chatModal.targetIP, text);
      addChatMessage(chatModal.targetIP, settings.localName || 'Me', text, true);
      input.value = '';
    } catch (error) {
      log(`Не удалось отправить сообщение: ${errorMessage(error)}`, 'error');
    }
  };

  document.getElementById('sendChatBtn').addEventListener('click', sendMessage);
  document.getElementById('chatInputText').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') sendMessage();
  });
  return chatModal;
}

function renderChatMessage(sender, text, isOutgoing) {
  const container = document.getElementById('chatMessagesContainer');
  if (!container) return;

  const message = document.createElement('div');
  message.className = `chat-msg ${isOutgoing ? 'outgoing' : 'incoming'}`;
  const senderElement = document.createElement('div');
  senderElement.className = 'chat-sender';
  senderElement.textContent = String(sender);
  const textElement = document.createElement('div');
  textElement.textContent = String(text);
  message.append(senderElement, textElement);
  container.appendChild(message);
  container.scrollTop = container.scrollHeight;
}

function addChatMessage(targetIP, sender, text, isOutgoing) {
  const history = chatHistories.get(targetIP) || [];
  history.push({ sender, text, isOutgoing });
  if (history.length > 200) history.shift();
  chatHistories.set(targetIP, history);

  const modal = document.getElementById('chatModal');
  if (modal?.classList.contains('active') && modal.targetIP === targetIP) {
    renderChatMessage(sender, text, isOutgoing);
  }
}

function openChatModal(targetIP, targetName) {
  const chatModal = ensureChatModal();
  chatModal.targetIP = targetIP;
  document.getElementById('chatModalTitle').textContent = `Чат с ${targetName} (${targetIP})`;

  const container = document.getElementById('chatMessagesContainer');
  container.replaceChildren();
  for (const message of chatHistories.get(targetIP) || []) {
    renderChatMessage(message.sender, message.text, message.isOutgoing);
  }

  chatModal.classList.add('active');
  document.getElementById('chatInputText').focus();
}

function registerIpcListeners() {
  window.electronAPI.onDeviceFound((device) => addDevice(device.ip, device.name));
  window.electronAPI.onDeviceLost((data) => removeDevice(data.ip));
  window.electronAPI.onDevicePing((data) => updateDevicePing(data.ip, data.ping));
  window.electronAPI.onFileSendProgress((data) => {
    updateCardProgress(data.targetIP, data.progress, data.speed, true);
  });
  window.electronAPI.onFileReceiveProgress((data) => {
    updateCardProgress(localIP, data.progress, data.speed, false);
  });
  window.electronAPI.onFileReceived((fileInfo) => {
    log(`Получен файл «${fileInfo.filename}» (${formatBytes(fileInfo.size)}), сохранён в ${fileInfo.path}`, 'success');
  });
  window.electronAPI.onFileReceiveError((data) => {
    log(`Ошибка получения${data.filename ? ` «${data.filename}»` : ''}: ${data.message}`, 'error');
  });
  window.electronAPI.onDiscoveryError((data) => log(data.message, 'error'));
  window.electronAPI.onChatMessageReceived((data) => {
    const sourceIP = data.sourceIP;
    const knownName = discoveredDevices.get(sourceIP)?.name || data.senderName || sourceIP;
    addChatMessage(sourceIP, knownName, data.text, false);
    log(`Сообщение от ${knownName} (${sourceIP}): ${data.text}`, 'info');
  });
}

registerIpcListeners();

document.addEventListener('DOMContentLoaded', async () => {
  await loadSettings();
  localIP = await window.electronAPI.getLocalIP();

  document.querySelector('.avatar-local')?.remove();
  usersContainer.prepend(createAvatar(localIP, settings.localName, true));
  updateDeviceCount();
  renderEmptyState();
  await refreshStats();

  window.electronAPI.scanNetwork().catch((error) => {
    log(`Не удалось запустить поиск: ${errorMessage(error)}`, 'error');
  });

  refreshBtn.addEventListener('click', () => {
    log('Сканирование локальной сети…', 'info');
    window.electronAPI.scanNetwork().catch((error) => {
      log(`Ошибка сканирования: ${errorMessage(error)}`, 'error');
    });
  });

  settingsBtn.addEventListener('click', openSettings);
  clearLogBtn.addEventListener('click', () => logElement.replaceChildren());

  const settingsModal = document.getElementById('settingsModal');
  document.getElementById('cancelSettings').addEventListener('click', () => {
    settingsModal.classList.remove('active');
  });

  document.getElementById('browseAvatarBtn').addEventListener('click', async () => {
    const selectedPath = await window.electronAPI.selectAvatar();
    if (selectedPath) document.getElementById('avatarPathInput').value = selectedPath;
  });

  document.getElementById('browseSaveBtn').addEventListener('click', async () => {
    const selectedPath = await window.electronAPI.selectSavePath();
    if (selectedPath) document.getElementById('savePathInput').value = selectedPath;
  });

  document.getElementById('saveSettings').addEventListener('click', async () => {
    try {
      const newSettings = {
        localName: document.getElementById('displayNameInput').value || 'Me',
        avatarPath: document.getElementById('avatarPathInput').value || null,
        savePath: document.getElementById('savePathInput').value || settings.savePath
      };
      settings = await window.electronAPI.saveSettings(newSettings);
      settingsModal.classList.remove('active');

      document.querySelector('.avatar-local')?.remove();
      usersContainer.prepend(createAvatar(localIP, settings.localName, true));
      log('Настройки сохранены', 'success');
    } catch (error) {
      log(`Не удалось сохранить настройки: ${errorMessage(error)}`, 'error');
    }
  });

  log('Приложение успешно запущено', 'success');
  log(`Локальный IP-адрес: ${localIP}`, 'info');
});
