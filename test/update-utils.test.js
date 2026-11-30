const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  normalizeVersion,
  compareSemver,
  parseReleaseMetadata,
  selectWindowsAsset,
  evaluateUpdate,
  fetchLatestReleaseInfo,
  downloadReleaseAsset
} = require('../update-utils');

test('compareSemver and normalizeVersion handle tags and versions', () => {
  assert.equal(normalizeVersion('v1.2.3'), '1.2.3');
  assert.equal(normalizeVersion('LocalSender-Setup-1.0.5.exe'), '1.0.5');
  assert.equal(normalizeVersion('LocalSender-1.0.0-Android.apk'), '1.0.0');
  assert.equal(normalizeVersion('1.0.0-beta.1'), '1.0.0-beta.1');
  assert.equal(normalizeVersion('latest'), '');

  assert.equal(compareSemver('1.0.1', '1.0.0'), 1);
  assert.equal(compareSemver('v2.0.0', '1.9.9'), 1);
  assert.equal(compareSemver('1.0.0', '1.0.0'), 0);
  assert.equal(compareSemver('1.0.0-beta.1', '1.0.0'), -1);
});

test('parseReleaseMetadata and evaluateUpdate support both semver and rolling latest commits', () => {
  const sampleRelease = {
    tag_name: 'latest',
    name: 'LocalSender — Актуальная сборка (main @ a1b2c3d)',
    body: '### Готовые сборки\n- **Коммит**: `a1b2c3d`',
    published_at: '2026-11-29T12:00:00Z',
    html_url: 'https://github.com/Karpenator/LocalSender/releases/tag/latest',
    assets: [
      {
        id: 101,
        name: 'LocalSender-Setup-1.0.0.exe',
        size: 100115529,
        browser_download_url: 'https://github.com/Karpenator/LocalSender/releases/download/latest/LocalSender-Setup-1.0.0.exe',
        url: 'https://api.github.com/repos/Karpenator/LocalSender/releases/assets/101'
      },
      {
        id: 102,
        name: 'LocalSender-Portable-1.0.0.exe',
        size: 99873632,
        browser_download_url: 'https://github.com/Karpenator/LocalSender/releases/download/latest/LocalSender-Portable-1.0.0.exe',
        url: 'https://api.github.com/repos/Karpenator/LocalSender/releases/assets/102'
      },
      {
        id: 103,
        name: 'LocalSender-1.0.0-Android.apk',
        size: 5129079,
        browser_download_url: 'https://github.com/Karpenator/LocalSender/releases/download/latest/LocalSender-1.0.0-Android.apk',
        url: 'https://api.github.com/repos/Karpenator/LocalSender/releases/assets/103'
      }
    ]
  };

  const parsed = parseReleaseMetadata(sampleRelease, {
    version: '1.0.0',
    commit: 'a1b2c3d4e5f67890',
    builtAt: '2026-11-29T12:00:00Z'
  });

  assert.equal(parsed.version, '1.0.0');
  assert.equal(parsed.shortCommit, 'a1b2c3d');
  assert.equal(selectWindowsAsset(parsed, false).name, 'LocalSender-Setup-1.0.0.exe');
  assert.equal(selectWindowsAsset(parsed, true).name, 'LocalSender-Portable-1.0.0.exe');
  assert.equal(parsed.androidApkAsset.name, 'LocalSender-1.0.0-Android.apk');

  // Same commit -> up to date
  const sameCommitEval = evaluateUpdate(
    { version: '1.0.0', commit: 'a1b2c3d' },
    parsed
  );
  assert.equal(sameCommitEval.updateAvailable, false);
  assert.equal(sameCommitEval.reason, 'up-to-date');

  // Older commit on same version -> update available
  const newerCommitEval = evaluateUpdate(
    { version: '1.0.0', commit: '0001112', builtAt: '2026-11-28T10:00:00Z' },
    parsed
  );
  assert.equal(newerCommitEval.updateAvailable, true);
  assert.equal(newerCommitEval.reason, 'newer-commit');

  // Older semver -> update available
  const newerVerEval = evaluateUpdate(
    { version: '0.9.5', commit: 'a1b2c3d' },
    parsed
  );
  assert.equal(newerVerEval.updateAvailable, true);
  assert.equal(newerVerEval.reason, 'newer-version');
});

test('fetchLatestReleaseInfo and downloadReleaseAsset follow redirects and verify MZ header', async () => {
  const fakeExePayload = Buffer.concat([
    Buffer.from([0x4d, 0x5a, 0x90, 0x00]), // MZ header
    Buffer.alloc(64 * 1024, 0xab)
  ]);

  const cdnServer = http.createServer((req, res) => {
    if (req.url === '/blob/manifest.json') {
      const body = JSON.stringify({
        version: '1.0.0',
        commit: 'fedcba9876543210',
        builtAt: '2026-11-29T15:00:00Z'
      });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
      return;
    }
    if (req.url === '/blob/setup.exe') {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': fakeExePayload.length
      });
      res.end(fakeExePayload);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => cdnServer.listen(0, '127.0.0.1', resolve));
  const cdnPort = cdnServer.address().port;

  const apiServer = http.createServer((req, res) => {
    if (req.url === '/releases/latest') {
      const apiPort = apiServer.address().port;
      const body = JSON.stringify({
        tag_name: 'latest',
        name: 'LocalSender — Актуальная сборка',
        html_url: 'https://github.com/Karpenator/LocalSender/releases/tag/latest',
        published_at: '2026-11-29T15:00:00Z',
        assets: [
          {
            id: 1,
            name: 'latest-manifest.json',
            size: 95,
            browser_download_url: `http://127.0.0.1:${apiPort}/dl/manifest`,
            url: `http://127.0.0.1:${apiPort}/assets/1`
          },
          {
            id: 2,
            name: 'LocalSender-Setup-1.0.0.exe',
            size: fakeExePayload.length,
            browser_download_url: `http://127.0.0.1:${apiPort}/dl/setup`,
            url: `http://127.0.0.1:${apiPort}/assets/2`
          }
        ]
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
      return;
    }
    if (req.url === '/dl/manifest') {
      res.writeHead(302, { Location: `http://localhost:${cdnPort}/blob/manifest.json` });
      res.end();
      return;
    }
    if (req.url === '/dl/setup') {
      res.writeHead(302, { Location: `http://localhost:${cdnPort}/blob/setup.exe` });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
  const apiPort = apiServer.address().port;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-update-test-'));
  try {
    const info = await fetchLatestReleaseInfo({
      apiBaseUrl: `http://127.0.0.1:${apiPort}`,
      allowLocalHttpForTests: true
    });

    assert.equal(info.shortCommit, 'fedcba9');
    assert.ok(info.windowsSetupAsset);

    const progressEvents = [];
    const destFile = path.join(tmpDir, 'LocalSender-Setup-1.0.0.exe');
    const saved = await downloadReleaseAsset(info.windowsSetupAsset, destFile, {
      allowLocalHttpForTests: true,
      onProgress: (p) => progressEvents.push(p)
    });

    assert.equal(saved.size, fakeExePayload.length);
    assert.deepEqual(fs.readFileSync(destFile), fakeExePayload);
    assert.ok(progressEvents.length >= 1);
    assert.equal(progressEvents[progressEvents.length - 1].percent, 100);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await new Promise((resolve) => apiServer.close(resolve));
    await new Promise((resolve) => cdnServer.close(resolve));
  }
});
