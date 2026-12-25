// Deterministic verification gate: cache a check only under its exact command,
// working tree, dependency files and runtime environment. A cached failure stays
// a failure. Full output goes to a log; model-facing feedback is bounded.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const SKIP_DIRS = new Set(['.git', 'node_modules', '.research', '.codrive-verify-cache', 'coverage']);
const DEP_FILES = ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'go.mod', 'go.sum', 'Cargo.toml', 'Cargo.lock', 'requirements.txt', 'pyproject.toml'];

export function fingerprintSource(root, { maxFiles = 20_000, maxBytes = 256 * 1024 * 1024 } = {}) {
  const hash = createHash('sha256');
  let files = 0;
  let bytes = 0;
  let truncated = false;
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated) return;
      if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name)); continue; }
      if (!entry.isFile()) continue;
      const file = join(dir, entry.name);
      let data;
      try { data = readFileSync(file); } catch { continue; }
      if (files >= maxFiles || bytes + data.length > maxBytes) { truncated = true; break; }
      files += 1; bytes += data.length;
      hash.update(relative(root, file).split(sep).join('/')); hash.update('\0'); hash.update(data); hash.update('\0');
    }
  };
  walk(root);
  return { digest: hash.digest('hex'), files, bytes, truncated };
}

export function dependencyFingerprint(root) {
  const hash = createHash('sha256');
  for (const name of DEP_FILES) {
    const file = join(root, name);
    if (!existsSync(file)) continue;
    try { hash.update(name); hash.update('\0'); hash.update(readFileSync(file)); hash.update('\0'); } catch { /* unreadable is absence in key */ }
  }
  return hash.digest('hex');
}

export function environmentFingerprint(extra = {}) {
  return createHash('sha256').update(JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version, ...extra })).digest('hex');
}

export function normalizeCheckCommand(command) { return String(command ?? '').replace(/^\s+|\s+$/g, ''); }

export function summarizeOutput(stdout = '', stderr = '', maxChars = 1800) {
  const clean = (s) => String(s || '').replace(/\x1b\[[0-9;]*m/g, '').replace(/\r\n/g, '\n');
  const err = clean(stderr).trim(); const out = clean(stdout).trim();
  const combined = [out, err].filter(Boolean).join('\n');
  if (combined.length <= maxChars) return combined;
  // Keep the tail: test runners and compilers put the actionable failure there.
  return '…[前文省略，完整输出见日志]…\n' + combined.slice(-maxChars);
}

export function createVerifyGate({ cacheRoot, now = () => new Date(), maxOutputBytes = 8 * 1024 * 1024 } = {}) {
  if (!cacheRoot) throw new Error('verify-gate 需要 cacheRoot');
  const cacheFile = join(cacheRoot, 'results.json');
  function load() { try { return JSON.parse(readFileSync(cacheFile, 'utf8')); } catch { return { schema: 1, entries: {} }; } }
  function save(state) {
    mkdirSync(cacheRoot, { recursive: true });
    const tmp = cacheFile + '.' + process.pid + '.tmp';
    writeFileSync(tmp, JSON.stringify(state), 'utf8'); renameSync(tmp, cacheFile);
  }
  function run({ workspacePath, cwd, command, timeoutMs = 120_000, maxSummaryChars = 1800, force = false, envFingerprint = '', extraKey = '' } = {}) {
    if (!workspacePath) throw new Error('verify-gate 需要 workspacePath');
    const work = resolve(cwd || workspacePath);
    const cmd = normalizeCheckCommand(command);
    if (!cmd) throw new Error('verify-gate 需要非空命令');
    const source = fingerprintSource(workspacePath);
    const deps = dependencyFingerprint(workspacePath);
    const env = environmentFingerprint({ extra: envFingerprint });
    const key = createHash('sha256').update(JSON.stringify(['verify-gate-v1', cmd, work, source.digest, source.truncated, deps, env, extraKey])).digest('hex');
    const state = load();
    const prior = state.entries[key];
    if (!force && prior) return { ...prior, cached: true, key };
    const started = now().getTime();
    const r = spawnSync(cmd, { cwd: work, shell: true, encoding: 'utf8', timeout: timeoutMs, maxBuffer: maxOutputBytes, windowsHide: true });
    const end = now().getTime();
    const exitCode = typeof r.status === 'number' ? r.status : null;
    const timedOut = Boolean(r.error && r.error.code === 'ETIMEDOUT');
    const ok = exitCode === 0 && !r.error && !timedOut;
    const stdout = r.stdout || ''; const stderr = r.stderr || '';
    const logId = key.slice(0, 16) + '-' + end;
    const logPath = join(cacheRoot, 'logs', logId + '.log');
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, ['$ ' + cmd, 'cwd=' + work, 'exitCode=' + exitCode, 'signal=' + (r.signal || ''), 'timedOut=' + timedOut, 'error=' + (r.error?.message || ''), '', '--- stdout ---', stdout, '', '--- stderr ---', stderr].join('\n'), 'utf8');
    const result = { ok, exitCode, signal: r.signal || null, timedOut, error: r.error?.message || '', command: cmd, cwd: work, key, logPath, durationMs: Math.max(0, end - started), at: new Date(end).toISOString(), fingerprint: { source: source.digest, truncated: source.truncated, dependencies: deps, environment: env }, summary: summarizeOutput(stdout, stderr, maxSummaryChars) };
    state.entries[key] = result;
    // Bounded index; logs remain on disk. Keep newest ~300.
    const keys = Object.keys(state.entries);
    if (keys.length > 300) keys.sort((a, b) => String(state.entries[a].at).localeCompare(String(state.entries[b].at)));
    for (const k of keys.slice(0, Math.max(0, keys.length - 300))) delete state.entries[k];
    save(state);
    return { ...result, cached: false };
  }
  return { run, cacheFile };
}

export function formatGateResult(result) {
  if (!result) return '';
  const status = result.ok ? (result.cached ? 'PASS（同输入缓存，不重复运行）' : 'PASS') : (result.cached ? 'FAIL（同输入上次失败，未重复运行）' : 'FAIL');
  return [status + ' · exit=' + result.exitCode + (result.timedOut ? ' · TIMEOUT' : '') + ' · ' + result.command, '完整日志：' + result.logPath,
    result.summary ? '有界输出摘要：\n' + result.summary : '（无输出）'].join('\n');
}

