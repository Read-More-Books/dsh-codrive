import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CURRENT_VERSION,
  REPO,
  UPDATE_INTERVAL_MS,
  compareVersions,
  createUpdateChecker,
  fetchLatest,
} from '../lib/update.js';

const json = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, async json() { return body; } });
const RELEASE_URL = `https://api.github.com/repos/${REPO.owner}/${REPO.name}/releases/latest`;
const PACKAGE_URL = `https://raw.githubusercontent.com/${REPO.owner}/${REPO.name}/main/package.json`;

test('semantic versions compare numerically, including prereleases and invalid input', () => {
  assert.equal(compareVersions('0.15.0', '0.14.0'), 1);
  assert.equal(compareVersions('v0.14.0', '0.14.0'), 0);
  assert.equal(compareVersions('0.15.0', '1.0.0'), -1);
  assert.equal(compareVersions('1.0.0-beta.2', '1.0.0-beta.11'), -1);
  assert.equal(compareVersions('1.0.0', '1.0.0-rc.1'), 1);
  assert.equal(compareVersions('not-a-version', '1.0.0'), null);
  assert.equal(compareVersions('1.0.0', undefined), null);
});

test('latest version prefers a GitHub release and keeps the release link', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return json({ tag_name: 'v2.3.0', html_url: 'https://github.com/Read-More-Books/dsh-codrive/releases/tag/v2.3.0', published_at: '2026-12-17T00:00:00Z' });
  };
  const latest = await fetchLatest({ fetchImpl });
  assert.equal(calls.length, 1, 'release found, no manifest fallback needed');
  assert.equal(calls[0].url, RELEASE_URL);
  assert.equal(calls[0].options.headers['user-agent'], `dsh-codrive/${CURRENT_VERSION}`);
  assert.ok(calls[0].options.signal instanceof AbortSignal);
  assert.deepEqual(latest, {
    version: '2.3.0',
    source: 'release',
    url: 'https://github.com/Read-More-Books/dsh-codrive/releases/tag/v2.3.0',
    publishedAt: '2026-12-17T00:00:00Z',
  });
});

test('a repository without releases falls back to main package.json', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url === RELEASE_URL) return json({ message: 'Not Found' }, 404);
    return json({ name: 'dsh-codrive', version: '0.16.0' });
  };
  const latest = await fetchLatest({ fetchImpl });
  assert.deepEqual(urls, [RELEASE_URL, PACKAGE_URL]);
  assert.deepEqual(latest, { version: '0.16.0', source: 'package', url: REPO.url, publishedAt: null });
});

test('two failed sources and an aborted request both surface as unavailable checks', async () => {
  const checker = createUpdateChecker({
    current: '0.14.0',
    fetchImpl: async () => { throw new Error('offline'); },
  });
  const result = await checker.check();
  assert.equal(result.status, 'unavailable');
  assert.equal(result.currentVersion, '0.14.0');
  assert.equal(result.latestVersion, null);
  assert.match(result.error, /无法获取最新版本/);
  assert.match(result.error, /offline/);

  let aborted = false;
  const stalled = (url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => { aborted = true; reject(new Error('timed out')); }, { once: true });
  });
  await assert.rejects(fetchLatest({ fetchImpl: stalled, timeoutMs: 5 }), /无法获取最新版本/);
  assert.equal(aborted, true);
});

test('update checker reports available/current/ahead, caches success, and force refreshes', async () => {
  let at = Date.UTC(2026, 11, 17, 0, 0, 0);
  let calls = 0;
  let remoteVersion = '0.15.0';
  const checker = createUpdateChecker({
    current: '0.14.0',
    now: () => at,
    fetchImpl: async () => { calls += 1; return json({ tag_name: `v${remoteVersion}`, html_url: `${REPO.url}/releases/tag/v${remoteVersion}` }); },
  });
  assert.equal(checker.currentVersion, '0.14.0');
  assert.equal(checker.repoUrl, REPO.url);

  const found = await checker.check();
  assert.equal(found.status, 'available');
  assert.equal(found.latestVersion, '0.15.0');
  assert.equal(found.releaseUrl, `${REPO.url}/releases/tag/v0.15.0`);
  assert.equal(found.error, null);
  assert.equal(found.cached, undefined);
  const cached = await checker.check();
  assert.equal(cached.cached, true);
  assert.equal(calls, 1, 'success is reused within six hours');
  await checker.check({ force: true });
  assert.equal(calls, 2, 'manual check bypasses cache');

  at += UPDATE_INTERVAL_MS;
  remoteVersion = '0.14.0';
  assert.equal((await checker.check()).status, 'current');
  remoteVersion = '0.13.9';
  assert.equal((await checker.check({ force: true })).status, 'ahead');
  remoteVersion = 'not-semver';
  const invalid = await checker.check({ force: true });
  assert.equal(invalid.status, 'unavailable');
  assert.match(invalid.error, /Release 版本号无效/);
  assert.match(invalid.error, /package\.json 版本号无效/);
});

test('failed checks retry sooner and concurrent checks share one request', async () => {
  let failures = true;
  let calls = 0;
  let at = Date.UTC(2026, 11, 17, 0, 0, 0);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const checker = createUpdateChecker({
    current: '1.0.0',
    now: () => at,
    fetchImpl: async () => {
      calls += 1;
      if (failures) { await gate; throw new Error('network down'); }
      return json({ tag_name: 'v1.1.0' });
    },
  });
  const first = checker.check();
  const second = checker.check();
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls, 2, 'one check tries Release then package.json; the in-flight check is reused');
  assert.equal(a.status, 'unavailable');
  assert.equal(b.status, 'unavailable');
  failures = false;
  assert.equal((await checker.check()).status, 'unavailable', 'failure is cached briefly');
  assert.equal(calls, 2);
  at += 5 * 60 * 1000;
  assert.equal((await checker.check()).status, 'available', 'failed check retries after five minutes');
  assert.equal(calls, 3);
});
