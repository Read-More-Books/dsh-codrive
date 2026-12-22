// Version discovery and timers. Downloading/installing lives in update-install.js.
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export const CURRENT_VERSION = pkg.version;
// Server-owned allowlist. The settings page and prefs both read this list, so
// there is no second set of interval values in the client.
export const UPDATE_CHECK_MINUTES = Object.freeze([30, 60, 180, 360, 720, 1440]);
export const DEFAULT_UPDATE_CHECK_MINUTES = 360;
export const UPDATE_CHECK_OPTIONS = Object.freeze([
  { minutes: 30, label: '每 30 分钟' },
  { minutes: 60, label: '每小时' },
  { minutes: 180, label: '每 3 小时' },
  { minutes: 360, label: '每 6 小时（默认）' },
  { minutes: 720, label: '每 12 小时' },
  { minutes: 1440, label: '每天' },
].map(Object.freeze));
export const UPDATE_INTERVAL_MS = DEFAULT_UPDATE_CHECK_MINUTES * 60 * 1000;
const FAILURE_RETRY_MS = 5 * 60 * 1000;
export const REPO = Object.freeze({
  owner: 'Read-More-Books',
  name: 'dsh-codrive',
  url: 'https://github.com/Read-More-Books/dsh-codrive',
  releasesUrl: 'https://github.com/Read-More-Books/dsh-codrive/releases',
});
const CODELOAD = `https://codeload.github.com/${REPO.owner}/${REPO.name}/tar.gz/refs`;

function parseVersion(value) {
  const match = String(value ?? '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] ? match[4].split('.') : [] };
}

/** Semantic-version comparison; returns null when either value is not a valid version. */
export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i += 1) {
    if (left.core[i] !== right.core[i]) return left.core[i] > right.core[i] ? 1 : -1;
  }
  if (!left.pre.length || !right.pre.length) return left.pre.length === right.pre.length ? 0 : (left.pre.length ? -1 : 1);
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i += 1) {
    if (left.pre[i] === right.pre[i]) continue;
    if (left.pre[i] === undefined) return -1;
    if (right.pre[i] === undefined) return 1;
    const an = /^\d+$/.test(left.pre[i]);
    const bn = /^\d+$/.test(right.pre[i]);
    if (an && bn) return Number(left.pre[i]) > Number(right.pre[i]) ? 1 : -1;
    if (an !== bn) return an ? -1 : 1;
    return left.pre[i] > right.pre[i] ? 1 : -1;
  }
  return 0;
}

async function getJson(fetchImpl, url, headers, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const response = await fetchImpl(url, { headers, signal: controller.signal });
    if (!response || !response.ok) throw new Error(`HTTP ${response ? response.status : 'unknown'}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Prefer the latest GitHub Release; repositories without releases fall back to package.json on main. */
export async function fetchLatest({ fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('当前环境不支持网络检查');
  const headers = { accept: 'application/vnd.github+json', 'user-agent': `dsh-codrive/${CURRENT_VERSION}` };
  let firstError = '';
  try {
    const release = await getJson(fetchImpl, `https://api.github.com/repos/${REPO.owner}/${REPO.name}/releases/latest`, headers, timeoutMs);
    if (parseVersion(release?.tag_name)) {
      const tag = String(release.tag_name).trim();
      return {
        version: tag.replace(/^v/, ''),
        source: 'release',
        url: typeof release.html_url === 'string' ? release.html_url : REPO.releasesUrl,
        publishedAt: typeof release.published_at === 'string' ? release.published_at : null,
        archiveUrl: `${CODELOAD}/tags/${encodeURIComponent(tag)}`,
        sha256: null,
      };
    }
    firstError = 'Release 版本号无效';
  } catch (error) {
    firstError = error instanceof Error ? error.message : String(error);
  }
  try {
    const manifest = await getJson(fetchImpl, `https://raw.githubusercontent.com/${REPO.owner}/${REPO.name}/main/package.json`, { accept: 'application/json', 'user-agent': headers['user-agent'] }, timeoutMs);
    if (parseVersion(manifest?.version)) {
      return {
        version: String(manifest.version).trim().replace(/^v/, ''),
        source: 'package',
        url: REPO.url,
        publishedAt: null,
        // The other published archive source is the immutable-by-tag tarball.
        // For a repository without Releases, GitHub's main codeload archive is
        // the update source; package.json is checked again after extraction.
        archiveUrl: `${CODELOAD}/heads/main`,
        sha256: null,
      };
    }
    throw new Error('package.json 版本号无效');
  } catch (error) {
    const second = error instanceof Error ? error.message : String(error);
    throw new Error(`无法获取最新版本（${firstError}；${second}）`);
  }
}

export function createUpdateChecker({
  current = CURRENT_VERSION,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  intervalMs = UPDATE_INTERVAL_MS,
  timeoutMs = 8000,
} = {}) {
  let cached = null;
  let lastAttempt = 0;
  let inflight = null;
  let maxAgeMs = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : UPDATE_INTERVAL_MS;

  async function check({ force = false } = {}) {
    if (inflight) return inflight;
    const at = Number(now());
    if (!force && cached) {
      const retryAfter = cached.status === 'unavailable' ? Math.min(maxAgeMs, FAILURE_RETRY_MS) : maxAgeMs;
      if (at - lastAttempt < retryAfter) return { ...cached, cached: true };
    }
    lastAttempt = at;
    const checkedAt = new Date(at).toISOString();
    inflight = (async () => {
      try {
        const latest = await fetchLatest({ fetchImpl, timeoutMs });
        const cmp = compareVersions(latest.version, current);
        const status = cmp === null ? 'unavailable' : cmp > 0 ? 'available' : cmp < 0 ? 'ahead' : 'current';
        cached = {
          status,
          currentVersion: current,
          latestVersion: cmp === null ? null : latest.version,
          repoUrl: REPO.url,
          releaseUrl: latest.url || REPO.releasesUrl,
          source: latest.source,
          publishedAt: latest.publishedAt || null,
          archiveUrl: status === 'available' ? latest.archiveUrl || null : null,
          sha256: status === 'available' ? latest.sha256 || null : null,
          checkedAt,
          error: cmp === null ? '仓库版本号格式无法识别' : null,
        };
      } catch (error) {
        cached = {
          status: 'unavailable',
          currentVersion: current,
          latestVersion: null,
          repoUrl: REPO.url,
          releaseUrl: REPO.releasesUrl,
          source: null,
          publishedAt: null,
          archiveUrl: null,
          sha256: null,
          checkedAt,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      return { ...cached };
    })();
    try {
      return await inflight;
    } finally {
      inflight = null;
    }
  }

  return {
    check,
    currentVersion: current,
    repoUrl: REPO.url,
    get intervalMs() { return maxAgeMs; },
    setIntervalMs(nextMs) {
      if (!Number.isFinite(nextMs) || nextMs <= 0) throw new RangeError('UPDATE_INTERVAL_INVALID');
      maxAgeMs = nextMs;
      return maxAgeMs;
    },
  };
}

// Owns the background timer separately from fetching, so saving a new interval
// can re-arm that timer in place. `setTimer`/`clearTimer` are injectable for
// deterministic tests without waiting for real minutes to pass.
export function createUpdateScheduler({
  check,
  intervalMs = UPDATE_INTERVAL_MS,
  delayMs = 2500,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  onError = null,
} = {}) {
  if (typeof check !== 'function') throw new TypeError('UPDATE_SCHEDULER_CHECK_REQUIRED');
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new RangeError('UPDATE_INTERVAL_INVALID');
  if (!Number.isFinite(delayMs) || delayMs < 0) throw new RangeError('UPDATE_DELAY_INVALID');
  let currentMs = intervalMs;
  let timer = null;
  let stopped = false;
  let running = false;
  let queuedMs = null;

  function arm(ms) {
    if (stopped) return;
    if (timer !== null) clearTimer(timer);
    timer = setTimer(async () => {
      timer = null;
      running = true;
      try {
        await check();
      } catch (error) {
        if (typeof onError === 'function') onError(error);
      } finally {
        running = false;
        const next = queuedMs === null ? currentMs : queuedMs;
        queuedMs = null;
        if (!stopped) arm(next);
      }
    }, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  return {
    start() {
      if (!stopped && timer === null && !running) arm(delayMs);
    },
    reschedule(nextMs) {
      if (!Number.isFinite(nextMs) || nextMs <= 0) throw new RangeError('UPDATE_INTERVAL_INVALID');
      currentMs = nextMs;
      if (stopped) return;
      if (running) {
        queuedMs = nextMs;
        return;
      }
      arm(currentMs);
    },
    stop() {
      stopped = true;
      queuedMs = null;
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
    },
    get intervalMs() { return currentMs; },
  };
}
