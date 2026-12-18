// Plugin-level preferences shared by the host and its settings page.
// Kept deliberately small and local: never contains credentials or telemetry.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { defaultStateRoot, normalizeFsPath, resolveWorkspace } from './core.js';
import { DEFAULT_UPDATE_CHECK_MINUTES, UPDATE_CHECK_MINUTES } from './update.js';

export const EVENT_LIMITS = Object.freeze([10, 20, 30, 50]);
export const USER_DICTIONARY_MAX = 100;
export const USER_DICTIONARY_TERM_MAX = 40;
const DEFAULTS = Object.freeze({ enabled: true, eventLimit: 10, updateCheckMinutes: DEFAULT_UPDATE_CHECK_MINUTES });

/** Model corrections must keep these user terms verbatim. Returns a clean, deduplicated list. */
export function normalizeUserDictionary(raw) {
  if (!Array.isArray(raw)) throw new RangeError('USER_DICTIONARY_INVALID');
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') throw new RangeError('USER_DICTIONARY_INVALID');
    const term = item.replace(/\s+/g, ' ').trim();
    if (!term || Array.from(term).length > USER_DICTIONARY_TERM_MAX) throw new RangeError('USER_DICTIONARY_TERM_INVALID');
    const key = term.toLocaleLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(term);
    }
  }
  if (out.length > USER_DICTIONARY_MAX) throw new RangeError('USER_DICTIONARY_TOO_MANY');
  return out;
}

export function createPrefs({ root = defaultStateRoot(), now = () => new Date() } = {}) {
  const file = join(root, 'settings.json');
  const clean = (raw) => {
    const src = raw && typeof raw === 'object' ? raw : {};
    const overrides = {};
    if (src.workspaceOverrides && typeof src.workspaceOverrides === 'object') {
      for (const [sessionId, value] of Object.entries(src.workspaceOverrides)) {
        if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 200 || typeof value !== 'string' || !value.trim() || value.length > 1000) continue;
        try { overrides[sessionId] = resolveWorkspace(value, []).path; } catch { /* drop invalid legacy entries */ }
      }
    }
    let userDictionary = [];
    try { userDictionary = normalizeUserDictionary(src.userDictionary ?? []); } catch { userDictionary = []; }
    return {
      version: 1,
      enabled: src.enabled !== false,
      eventLimit: EVENT_LIMITS.includes(Number(src.eventLimit)) ? Number(src.eventLimit) : DEFAULTS.eventLimit,
      updateCheckMinutes: UPDATE_CHECK_MINUTES.includes(Number(src.updateCheckMinutes)) ? Number(src.updateCheckMinutes) : DEFAULTS.updateCheckMinutes,
      updatedAt: typeof src.updatedAt === 'string' ? src.updatedAt : null,
      userDictionary,
      workspaceOverrides: overrides,
    };
  };
  let cached = null;
  function read() {
    if (cached) return cached;
    let raw = null;
    try { if (existsSync(file)) raw = JSON.parse(readFileSync(file, 'utf8')); } catch { raw = null; }
    cached = clean(raw);
    return cached;
  }
  function commit(next) {
    mkdirSync(dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    renameSync(temporary, file);
    cached = next;
    return next;
  }
  return {
    file,
    read,
    get enabled() { return read().enabled; },
    setEnabled(value) {
      const next = { ...read(), enabled: value === true, updatedAt: now().toISOString() };
      return commit(next);
    },
    get eventLimit() { return read().eventLimit; },
    setEventLimit(value) {
      const n = Number(value);
      if (!EVENT_LIMITS.includes(n)) throw new RangeError('EVENT_LIMIT_NOT_ALLOWED');
      return commit({ ...read(), eventLimit: n, updatedAt: now().toISOString() });
    },
    get updateCheckMinutes() { return read().updateCheckMinutes; },
    setUpdateCheckMinutes(value) {
      const n = Number(value);
      if (!UPDATE_CHECK_MINUTES.includes(n)) throw new RangeError('UPDATE_CHECK_INTERVAL_NOT_ALLOWED');
      return commit({ ...read(), updateCheckMinutes: n, updatedAt: now().toISOString() });
    },
    get userDictionary() { return read().userDictionary; },
    setUserDictionary(value) {
      return commit({ ...read(), userDictionary: normalizeUserDictionary(value), updatedAt: now().toISOString() });
    },
    overrideFor(sessionId) {
      return typeof sessionId === 'string' ? read().workspaceOverrides[sessionId] || null : null;
    },
    setOverride(sessionId, folder) {
      const overrides = { ...read().workspaceOverrides };
      if (folder === null || folder === undefined || folder === '') delete overrides[sessionId];
      else overrides[sessionId] = normalizeFsPath(folder);
      return commit({ ...read(), workspaceOverrides: overrides, updatedAt: now().toISOString() });
    },
  };
}
