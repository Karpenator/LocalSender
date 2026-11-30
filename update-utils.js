const fs = require('fs');
const http = require('http');
const https = require('https');

const GITHUB_REPO = 'Karpenator/LocalSender';
const RELEASE_PAGE_URL = `https://github.com/${GITHUB_REPO}/releases`;
const API_BASE_URL = `https://api.github.com/repos/${GITHUB_REPO}`;
const USER_AGENT = 'LocalSender-Updater/1.0';

const TRUSTED_GITHUB_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'codeload.github.com'
]);

function isTrustedGithubUrl(rawUrl, allowLocalHttpForTests = false) {
  try {
    const parsed = new URL(rawUrl);
    if (allowLocalHttpForTests && parsed.protocol === 'http:' &&
        (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
      return true;
    }
    if (parsed.protocol !== 'https:') return false;
    if (TRUSTED_GITHUB_HOSTS.has(parsed.hostname)) return true;
    return parsed.hostname.endsWith('.githubusercontent.com') ||
      parsed.hostname.endsWith('.githubassets.com');
  } catch (error) {
    return false;
  }
}

function normalizeVersion(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  const exactMatch = trimmed.match(/^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/i);
  if (exactMatch) return exactMatch[1];
  const embeddedMatch = trimmed.match(/v?(\d+\.\d+\.\d+)/i);
  return embeddedMatch ? embeddedMatch[1] : '';
}

function compareSemver(versionA, versionB) {
  const cleanA = normalizeVersion(versionA);
  const cleanB = normalizeVersion(versionB);
  if (!cleanA && !cleanB) return 0;
  if (cleanA && !cleanB) return 1;
  if (!cleanA && cleanB) return -1;

  const [coreA, preA] = cleanA.split('-', 2);
  const [coreB, preB] = cleanB.split('-', 2);
  const partsA = coreA.split('.').map((n) => parseInt(n, 10) || 0);
  const partsB = coreB.split('.').map((n) => parseInt(n, 10) || 0);

  for (let i = 0; i < 3; i++) {
    const a = partsA[i] || 0;
    const b = partsB[i] || 0;
    if (a > b) return 1;
    if (a < b) return -1;
  }

  if (!preA && preB) return 1;
  if (preA && !preB) return -1;
  if (preA && preB && preA !== preB) return preA > preB ? 1 : -1;
  return 0;
}

function normalizeCommit(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().toLowerCase();
  return /^[0-9a-f]{7,40}$/.test(trimmed) ? trimmed : '';
}

function commitsMatch(commitA, commitB) {
  const a = normalizeCommit(commitA);
  const b = normalizeCommit(commitB);
  if (!a || !b) return false;
  return a.startsWith(b) || b.startsWith(a);
}

function extractCommitFromText(text) {
  if (typeof text !== 'string' || !text) return '';
  const patterns = [
    /@\s*([0-9a-f]{7,40})\b/i,
    /Коммит[^`\n]*`([0-9a-f]{7,40})`/i,
    /commit[^`\n]*`([0-9a-f]{7,40})`/i
  ];
  for (const regex of patterns) {
    const match = text.match(regex);
    if (match && match[1]) return match[1].toLowerCase();
  }
  return '';
}

function extractVersionFromAssets(assets) {
  if (!Array.isArray(assets)) return '';
  for (const asset of assets) {
    const v = normalizeVersion(asset && asset.name);
    if (v) return v;
  }
  return '';
}

function mapAsset(asset) {
  if (!asset || typeof asset !== 'object') return null;
  return {
    id: asset.id || null,
    name: String(asset.name || ''),
    size: Number(asset.size) || 0,
    downloadUrl: String(asset.browser_download_url || ''),
    apiUrl: String(asset.url || ''),
    contentType: String(asset.content_type || '')
  };
}

function parseReleaseMetadata(releaseJson, manifestJson = null) {
  if (!releaseJson || typeof releaseJson !== 'object') {
    throw new Error('Некорректный ответ GitHub Releases API');
  }

  const rawAssets = Array.isArray(releaseJson.assets) ? releaseJson.assets : [];
  const assets = rawAssets.map(mapAsset).filter(Boolean);

  const windowsPortableAsset = assets.find((a) => /\.exe$/i.test(a.name) && /portable/i.test(a.name)) || null;
  const windowsSetupAsset = assets.find((a) => /\.exe$/i.test(a.name) && /setup/i.test(a.name)) ||
    assets.find((a) => /\.exe$/i.test(a.name) && !/portable/i.test(a.name)) ||
    null;
  const androidApkAsset = assets.find((a) => /\.apk$/i.test(a.name)) || null;
  const manifestAsset = assets.find((a) => a.name === 'latest-manifest.json') || null;

  const tagName = String(releaseJson.tag_name || '');
  const title = String(releaseJson.name || tagName || 'Release');
  const notes = String(releaseJson.body || '').trim();

  const version = normalizeVersion(manifestJson && manifestJson.version) ||
    normalizeVersion(tagName) ||
    extractVersionFromAssets(assets) ||
    normalizeVersion(title) ||
    '1.0.0';

  const commit = normalizeCommit(manifestJson && manifestJson.commit) ||
    normalizeCommit(manifestJson && manifestJson.shortCommit) ||
    extractCommitFromText(title) ||
    extractCommitFromText(notes) ||
    normalizeCommit(releaseJson.target_commitish);

  const builtAt = (manifestJson && typeof manifestJson.builtAt === 'string' && manifestJson.builtAt) ||
    String(releaseJson.published_at || releaseJson.created_at || '');

  return {
    tagName,
    title,
    version,
    commit,
    shortCommit: commit ? commit.slice(0, 7) : '',
    publishedAt: builtAt,
    htmlUrl: String(releaseJson.html_url || RELEASE_PAGE_URL),
    notes,
    windowsSetupAsset,
    windowsPortableAsset,
    androidApkAsset,
    manifestAsset
  };
}

function selectWindowsAsset(remoteInfo, isPortable) {
  if (!remoteInfo) return null;
  if (isPortable) {
    return remoteInfo.windowsPortableAsset || remoteInfo.windowsSetupAsset || null;
  }
  return remoteInfo.windowsSetupAsset || remoteInfo.windowsPortableAsset || null;
}

function evaluateUpdate(localInfo = {}, remoteInfo = {}) {
  const localVersion = normalizeVersion(localInfo.version) || '0.0.0';
  const remoteVersion = normalizeVersion(remoteInfo.version) || localVersion;
  const localCommit = normalizeCommit(localInfo.commit);
  const remoteCommit = normalizeCommit(remoteInfo.commit);

  const semverCmp = compareSemver(remoteVersion, localVersion);

  if (semverCmp > 0) {
    return {
      updateAvailable: true,
      reason: 'newer-version',
      localVersion,
      remoteVersion,
      localCommit: localCommit.slice(0, 7),
      remoteCommit: remoteCommit.slice(0, 7)
    };
  }

  if (semverCmp < 0) {
    return {
      updateAvailable: false,
      reason: 'local-newer',
      localVersion,
      remoteVersion,
      localCommit: localCommit.slice(0, 7),
      remoteCommit: remoteCommit.slice(0, 7)
    };
  }

  // Версии совпадают (например, rolling-релиз "latest" после нового коммита в ветку)
  if (localCommit && remoteCommit) {
    if (commitsMatch(localCommit, remoteCommit)) {
      return {
        updateAvailable: false,
        reason: 'up-to-date',
        localVersion,
        remoteVersion,
        localCommit: localCommit.slice(0, 7),
        remoteCommit: remoteCommit.slice(0, 7)
      };
    }

    const localTime = Date.parse(localInfo.builtAt || '');
    const remoteTime = Date.parse(remoteInfo.publishedAt || '');
    if (Number.isFinite(localTime) && Number.isFinite(remoteTime) && localTime > remoteTime + 60000) {
      return {
        updateAvailable: false,
        reason: 'local-newer-commit',
        localVersion,
        remoteVersion,
        localCommit: localCommit.slice(0, 7),
        remoteCommit: remoteCommit.slice(0, 7)
      };
    }

    return {
      updateAvailable: true,
      reason: 'newer-commit',
      localVersion,
      remoteVersion,
      localCommit: localCommit.slice(0, 7),
      remoteCommit: remoteCommit.slice(0, 7)
    };
  }

  return {
    updateAvailable: false,
    reason: 'same-version',
    localVersion,
    remoteVersion,
    localCommit: localCommit.slice(0, 7),
    remoteCommit: remoteCommit.slice(0, 7)
  };
}

function buildRequestHeaders(options = {}) {
  return {
    'User-Agent': USER_AGENT,
    Accept: options.accept || 'application/vnd.github+json'
  };
}

function performHttpGet(rawUrl, options = {}, redirectCount = 0) {
  const allowLocalHttp = Boolean(options.allowLocalHttpForTests);
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 20000;

  return new Promise((resolve, reject) => {
    if (redirectCount > 5) {
      reject(new Error('Слишком много перенаправлений при обращении к GitHub'));
      return;
    }
    if (!isTrustedGithubUrl(rawUrl, allowLocalHttp)) {
      reject(new Error(`Недопустимый URL обновления: ${rawUrl}`));
      return;
    }

    const parsed = new URL(rawUrl);
    const transport = parsed.protocol === 'http:' ? http : https;
    const headers = buildRequestHeaders(options);

    const req = transport.get(rawUrl, { headers, timeout: timeoutMs }, (res) => {
      const status = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        res.resume();
        let nextUrl;
        try {
          nextUrl = new URL(res.headers.location, rawUrl).toString();
        } catch (err) {
          reject(new Error('Некорректный адрес перенаправления'));
          return;
        }
        // При переходе на CDN сбрасываем Accept на */*
        const nextOptions = {
          ...options,
          accept: options.redirectAccept || '*/*'
        };
        performHttpGet(nextUrl, nextOptions, redirectCount + 1).then(resolve, reject);
        return;
      }

      resolve({ req, res, finalUrl: rawUrl });
    });

    if (options.signal) {
      if (options.signal.aborted) {
        req.destroy(new Error('Загрузка отменена пользователем'));
        return;
      }
      const onAbort = () => {
        req.destroy(new Error('Загрузка отменена пользователем'));
      };
      options.signal.addEventListener('abort', onAbort, { once: true });
      req.once('close', () => options.signal.removeEventListener('abort', onAbort));
    }

    req.once('timeout', () => {
      req.destroy(new Error('Превышено время ожидания ответа от GitHub'));
    });
    req.once('error', reject);
  });
}

async function fetchJsonHttps(rawUrl, options = {}) {
  const { res } = await performHttpGet(rawUrl, {
    ...options,
    accept: options.accept || 'application/vnd.github+json'
  });

  const chunks = [];
  let total = 0;
  for await (const chunk of res) {
    total += chunk.length;
    if (total > 5 * 1024 * 1024) {
      res.destroy();
      throw new Error('Ответ сервера обновлений превышает допустимый размер');
    }
    chunks.push(chunk);
  }

  const bodyText = Buffer.concat(chunks).toString('utf8');
  const status = res.statusCode || 0;

  if (status === 404) {
    const err = new Error(
      `Релиз не найден на GitHub (HTTP 404). Убедитесь, что в репозитории ${GITHUB_REPO} опубликован релиз и репозиторий открыт (Public).`
    );
    err.statusCode = 404;
    throw err;
  }
  if (status === 401 || status === 403) {
    const err = new Error(
      'Доступ ограничен или превышен лимит запросов GitHub API (HTTP 403). Попробуйте чуть позже.'
    );
    err.statusCode = status;
    throw err;
  }
  if (status < 200 || status >= 300) {
    const err = new Error(`Ошибка GitHub API (HTTP ${status})`);
    err.statusCode = status;
    throw err;
  }

  try {
    return JSON.parse(bodyText);
  } catch (error) {
    throw new Error('Не удалось разобрать JSON-ответ от GitHub Releases');
  }
}

async function fetchLatestReleaseInfo(options = {}) {
  const apiBase = options.apiBaseUrl || API_BASE_URL;
  let releaseJson;

  try {
    releaseJson = await fetchJsonHttps(`${apiBase}/releases/latest`, options);
  } catch (error) {
    if (error && error.statusCode === 404) {
      // На случай если опубликован только pre-release без флага latest
      const list = await fetchJsonHttps(`${apiBase}/releases?per_page=1`, options);
      if (Array.isArray(list) && list.length > 0) {
        releaseJson = list[0];
      } else {
        throw error;
      }
    } else {
      throw error;
    }
  }

  let manifestJson = null;
  const preliminary = parseReleaseMetadata(releaseJson, null);
  if (preliminary.manifestAsset && preliminary.manifestAsset.downloadUrl) {
    try {
      manifestJson = await fetchJsonHttps(preliminary.manifestAsset.downloadUrl, {
        ...options,
        accept: 'application/json',
        redirectAccept: 'application/json'
      });
    } catch (error) {
      // Если манифест недоступен — используем метаданные самого релиза.
    }
  }

  return parseReleaseMetadata(releaseJson, manifestJson);
}

async function downloadReleaseAsset(asset, destinationPath, options = {}) {
  if (!asset || !asset.downloadUrl) {
    throw new Error('В релизе не найден установочный файл для вашей платформы');
  }

  const targetUrl = asset.downloadUrl;
  const tempPath = `${destinationPath}.part`;

  try { fs.unlinkSync(tempPath); } catch (e) {}

  const { res } = await performHttpGet(targetUrl, {
    ...options,
    timeoutMs: options.timeoutMs || 60000,
    accept: '*/*',
    redirectAccept: '*/*'
  });

  const status = res.statusCode || 0;
  if (status < 200 || status >= 300) {
    res.resume();
    throw new Error(`Не удалось скачать файл обновления (HTTP ${status})`);
  }

  const totalBytes = Number(res.headers['content-length']) || Number(asset.size) || 0;
  let downloadedBytes = 0;
  let lastReportTime = Date.now();
  let lastReportBytes = 0;
  let speedBytesPerSec = 0;
  let magicBuffer = Buffer.alloc(0);

  await new Promise((resolve, reject) => {
    const fileStream = fs.createWriteStream(tempPath, { flags: 'w' });
    let finished = false;

    const fail = (err) => {
      if (finished) return;
      finished = true;
      res.destroy();
      fileStream.destroy();
      reject(err);
    };

    if (options.signal) {
      if (options.signal.aborted) {
        fail(new Error('Загрузка отменена пользователем'));
        return;
      }
      const onAbort = () => fail(new Error('Загрузка отменена пользователем'));
      options.signal.addEventListener('abort', onAbort, { once: true });
      fileStream.once('close', () => options.signal.removeEventListener('abort', onAbort));
    }

    res.on('data', (chunk) => {
      if (magicBuffer.length < 4) {
        magicBuffer = Buffer.concat([magicBuffer, chunk.subarray(0, 4 - magicBuffer.length)]);
      }
      downloadedBytes += chunk.length;
      const now = Date.now();
      const dt = (now - lastReportTime) / 1000;
      if (dt >= 0.2) {
        speedBytesPerSec = Math.round((downloadedBytes - lastReportBytes) / dt);
        lastReportBytes = downloadedBytes;
        lastReportTime = now;
      }
      if (typeof options.onProgress === 'function') {
        const percent = totalBytes > 0
          ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
          : 0;
        options.onProgress({
          downloadedBytes,
          totalBytes,
          percent,
          speedBytesPerSec
        });
      }
    });

    res.once('error', fail);
    fileStream.once('error', fail);
    fileStream.once('finish', () => {
      if (finished) return;
      finished = true;
      fileStream.close(() => resolve());
    });

    res.pipe(fileStream);
  }).catch((error) => {
    try { fs.unlinkSync(tempPath); } catch (e) {}
    throw error;
  });

  if (totalBytes > 0 && downloadedBytes !== totalBytes) {
    try { fs.unlinkSync(tempPath); } catch (e) {}
    throw new Error(`Файл обновления скачан не полностью (${downloadedBytes} из ${totalBytes} байт)`);
  }

  if (options.expectExeMagic !== false && /\.exe$/i.test(asset.name)) {
    if (magicBuffer.length < 2 || magicBuffer[0] !== 0x4d || magicBuffer[1] !== 0x5a) {
      try { fs.unlinkSync(tempPath); } catch (e) {}
      throw new Error('Скачанный файл повреждён или не является исполняемым файлом Windows (.exe)');
    }
  }

  try { fs.unlinkSync(destinationPath); } catch (e) {}
  fs.renameSync(tempPath, destinationPath);

  if (typeof options.onProgress === 'function') {
    options.onProgress({
      downloadedBytes,
      totalBytes: totalBytes || downloadedBytes,
      percent: 100,
      speedBytesPerSec
    });
  }

  return {
    filePath: destinationPath,
    size: downloadedBytes
  };
}

module.exports = {
  GITHUB_REPO,
  RELEASE_PAGE_URL,
  API_BASE_URL,
  isTrustedGithubUrl,
  normalizeVersion,
  compareSemver,
  normalizeCommit,
  commitsMatch,
  parseReleaseMetadata,
  selectWindowsAsset,
  evaluateUpdate,
  fetchJsonHttps,
  fetchLatestReleaseInfo,
  downloadReleaseAsset
};
