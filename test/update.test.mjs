import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CURRENT_VERSION,
  DEFAULT_UPDATE_CHECK_MINUTES,
  REPO,
  UPDATE_CHECK_MINUTES,
  UPDATE_CHECK_OPTIONS,
  UPDATE_INTERVAL_MS,
  compareVersions,
  createUpdateChecker,
  createUpdateScheduler,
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
    archiveUrl: 'https://codeload.github.com/Read-More-Books/dsh-codrive/tar.gz/refs/tags/v2.3.0',
    sha256: null,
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
  assert.deepEqual(latest, {
    version: '0.16.0',
    source: 'package',
    url: REPO.url,
    publishedAt: null,
    archiveUrl: 'https://codeload.github.com/Read-More-Books/dsh-codrive/tar.gz/refs/heads/main',
    sha256: null,
  });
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
  assert.equal(found.archiveUrl, 'https://codeload.github.com/Read-More-Books/dsh-codrive/tar.gz/refs/tags/v0.15.0');
  assert.equal(found.sha256, null);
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

test('update check interval is a server-owned six-hour default with bounded options', () => {
  assert.equal(DEFAULT_UPDATE_CHECK_MINUTES, 360);
  assert.equal(UPDATE_INTERVAL_MS, 360 * 60 * 1000);
  assert.deepEqual([...UPDATE_CHECK_MINUTES], [30, 60, 180, 360, 720, 1440]);
  assert.equal(UPDATE_CHECK_OPTIONS.length, UPDATE_CHECK_MINUTES.length);
  assert.deepEqual(UPDATE_CHECK_OPTIONS.map((o) => o.minutes), [...UPDATE_CHECK_MINUTES]);
  for (const option of UPDATE_CHECK_OPTIONS) {
    assert.ok(Number.isInteger(option.minutes) && option.minutes > 0);
    assert.equal(typeof option.label, 'string');
    assert.ok(option.label.trim().length > 0);
  }
  assert.ok(UPDATE_CHECK_OPTIONS.some((o) => o.minutes === 360 && o.label.includes('默认')));
  assert.ok(Object.isFrozen(UPDATE_CHECK_OPTIONS) && UPDATE_CHECK_OPTIONS.every(Object.isFrozen));
});

test('update checker accepts a live interval change and uses it for cache expiry', async () => {
  let at = Date.UTC(2026, 11, 18, 0, 0, 0);
  let calls = 0;
  const checker = createUpdateChecker({
    current: '0.18.0',
    now: () => at,
    fetchImpl: async () => { calls += 1; return json({ tag_name: 'v0.19.0' }); },
  });
  assert.equal(checker.intervalMs, UPDATE_INTERVAL_MS);
  assert.equal((await checker.check()).status, 'available');
  at += 29 * 60 * 1000;
  assert.equal((await checker.check()).cached, true);
  assert.equal(calls, 1);
  assert.equal(checker.setIntervalMs(30 * 60 * 1000), 30 * 60 * 1000);
  assert.equal(checker.intervalMs, 30 * 60 * 1000);
  at += 2 * 60 * 1000;
  const afterChange = await checker.check();
  assert.equal(afterChange.cached, undefined, 'the shorter chosen interval is honored immediately');
  assert.equal(calls, 2);
  checker.setIntervalMs(24 * 60 * 60 * 1000);
  at += 60 * 60 * 1000;
  assert.equal((await checker.check()).cached, true, 'a longer interval keeps the cached result longer');
  assert.equal(calls, 2);
  assert.throws(() => checker.setIntervalMs(0), /UPDATE_INTERVAL_INVALID/);
  assert.throws(() => checker.setIntervalMs('360'), /UPDATE_INTERVAL_INVALID/);
  assert.equal(checker.intervalMs, 24 * 60 * 60 * 1000, 'an invalid change leaves the previous interval intact');
});

test('update scheduler re-arms immediately, coalesces live reschedules, and stops cleanly', async () => {
  let nextId = 0;
  const timers = new Map();
  const setTimer = (fn, ms) => { const id = ++nextId; timers.set(id, { fn, ms }); return id; };
  const clearTimer = (id) => { timers.delete(id); };
  const pending = () => [...timers.values()].map((t) => t.ms);
  const fire = async (ms) => {
    const found = [...timers.entries()].find(([, t]) => t.ms === ms);
    if (!found) throw new Error(`no timer for ${ms}`);
    timers.delete(found[0]);
    await found[1].fn();
  };
  let calls = 0;
  let release = null;
  let gate = null;
  const scheduler = createUpdateScheduler({
    intervalMs: 6 * 60 * 60 * 1000,
    delayMs: 2500,
    setTimer,
    clearTimer,
    check: async () => {
      calls += 1;
      if (gate) await gate;
    },
  });
  assert.equal(scheduler.intervalMs, 6 * 60 * 60 * 1000);
  scheduler.start();
  scheduler.start();
  assert.deepEqual(pending(), [2500], 'start is idempotent and waits for the startup delay');
  await fire(2500);
  assert.equal(calls, 1);
  assert.deepEqual(pending(), [6 * 60 * 60 * 1000], 'a completed check uses the chosen interval');
  scheduler.reschedule(30 * 60 * 1000);
  assert.equal(scheduler.intervalMs, 30 * 60 * 1000);
  assert.deepEqual(pending(), [30 * 60 * 1000], 'idle reschedule clears the old timer and arms the new one');

  gate = new Promise((resolve) => { release = resolve; });
  const running = fire(30 * 60 * 1000);
  await Promise.resolve();
  assert.equal(calls, 2, 'timer fired and check is in flight');
  scheduler.reschedule(60 * 60 * 1000);
  assert.deepEqual(pending(), [], 'no overlapping timer while the current check is running');
  scheduler.reschedule(24 * 60 * 60 * 1000);
  assert.deepEqual(pending(), [], 'multiple live changes coalesce to the latest interval');
  release();
  await running;
  assert.deepEqual(pending(), [24 * 60 * 60 * 1000], 'the latest interval is armed after the in-flight check finishes');
  assert.throws(() => scheduler.reschedule(-1), /UPDATE_INTERVAL_INVALID/);
  assert.equal(scheduler.intervalMs, 24 * 60 * 60 * 1000);
  scheduler.stop();
  assert.deepEqual(pending(), []);
  scheduler.start();
  assert.deepEqual(pending(), [], 'a stopped scheduler cannot be restarted by accident');
});
