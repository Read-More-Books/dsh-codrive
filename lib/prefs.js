// Plugin-level preferences shared by the host and its settings page.
// Kept deliberately small and local: never contains credentials or telemetry.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { defaultStateRoot, normalizeFsPath, resolveWorkspace } from './core.js';
import { DEFAULT_UPDATE_CHECK_MINUTES, UPDATE_CHECK_MINUTES } from './update.js';
import { DEFAULT_CONTEXT_BUDGETS, isDefaultContextBudget, normalizeContextBudget } from './context-budget.js';

export const EVENT_LIMITS = Object.freeze([10, 20, 30, 50]);
export const USER_DICTIONARY_MAX = 100;
export const USER_DICTIONARY_TERM_MAX = 40;
export const WORKER_ROUTE_TEXT_MAX = 200;
export const WORKER_ROUTE_EFFORT_MAX = 32;
export const WORKER_ROUTE_MAX_TOKENS_LIMIT = 2_000_000;
export const PLAN_REVIEW_MODES = Object.freeze(['off', 'changes', 'always']);
export const PROMPT_MODES = Object.freeze(['compact', 'full']);
export const INTEGRATION_MODES = Object.freeze(['on_demand', 'always']);
export const PRESET_NAMES = Object.freeze(['economy', 'full']);
export const WORKER_DEFAULT_MAX_TOKENS = 8192;
export const WORKER_DEFAULT_EFFORT = 'off';
export const WORKER_DEFAULT_TOKEN_BUDGET = 200_000;
export const WORKER_TOKEN_BUDGET_LIMIT = 50_000_000;
const DEFAULTS = Object.freeze({ enabled: true, eventLimit: 10, updateCheckMinutes: DEFAULT_UPDATE_CHECK_MINUTES });

function pickMode(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

function normalizeMaxTokens(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > WORKER_ROUTE_MAX_TOKENS_LIMIT) throw new RangeError('WORKER_ROUTE_MAX_TOKENS_INVALID');
  return n;
}

function normalizeTokenBudget(value) {
  if (value === null) return 0;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > WORKER_TOKEN_BUDGET_LIMIT) throw new RangeError('WORKER_TOKEN_BUDGET_INVALID');
  return n;
}

/** Optional maxTokens/effort defaults for every worker when the route does not override them. */
export function normalizeWorkerDefaults(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new RangeError('WORKER_DEFAULTS_INVALID');
  const maxTokens = normalizeMaxTokens(raw.maxTokens);
  const effort = normalizeRouteText(raw.effort, WORKER_ROUTE_EFFORT_MAX);
  if (raw.effort !== undefined && raw.effort !== null && raw.effort !== '' && !effort) throw new RangeError('WORKER_DEFAULTS_INVALID');
  const clean = {};
  if (maxTokens !== undefined) clean.maxTokens = maxTokens;
  if (effort) clean.effort = effort;
  return Object.keys(clean).length ? clean : null;
}

const ECONOMY_PRESET = Object.freeze({
  planReviewMode: 'changes',
  routingPromptMode: 'compact',
  workerBriefingMode: 'compact',
  integrationMode: 'on_demand',
  workerDefaults: Object.freeze({ maxTokens: WORKER_DEFAULT_MAX_TOKENS, effort: WORKER_DEFAULT_EFFORT }),
  workerTokenBudget: WORKER_DEFAULT_TOKEN_BUDGET,
  contextBudget: Object.freeze({ ...DEFAULT_CONTEXT_BUDGETS }),
});

const FULL_PRESET = Object.freeze({
  planReviewMode: 'always',
  routingPromptMode: 'full',
  workerBriefingMode: 'full',
  integrationMode: 'always',
  workerDefaults: null,
  workerTokenBudget: 0,
  contextBudget: null,
});

function normalizeRouteText(value, max) {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text || Array.from(text).length > max) return undefined;
  return text;
}

/**
 * Optional route for codrive-spawned workers: provider/model (together),
 * maxTokens and reasoning effort. An empty or null value inherits the main
 * session's route, preserving the historical behavior.
 */
export function normalizeWorkerRoute(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new RangeError('WORKER_ROUTE_INVALID');
  const provider = normalizeRouteText(raw.provider, WORKER_ROUTE_TEXT_MAX);
  const model = normalizeRouteText(raw.model, WORKER_ROUTE_TEXT_MAX);
  const effort = normalizeRouteText(raw.effort, WORKER_ROUTE_EFFORT_MAX);
  const maxTokens = normalizeMaxTokens(raw.maxTokens);
  if ((raw.provider !== undefined && raw.provider !== null && raw.provider !== '' && !provider)
    || (raw.model !== undefined && raw.model !== null && raw.model !== '' && !model)
    || (raw.effort !== undefined && raw.effort !== null && raw.effort !== '' && !effort)) {
    throw new RangeError('WORKER_ROUTE_INVALID');
  }
  if ((provider && !model) || (!provider && model)) throw new RangeError('WORKER_ROUTE_PAIR_REQUIRED');
  const clean = {};
  if (provider) { clean.provider = provider; clean.model = model; }
  if (maxTokens !== undefined) clean.maxTokens = maxTokens;
  if (effort) clean.effort = effort;
  return Object.keys(clean).length ? clean : null;
}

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
    let workerRoute = null;
    try { workerRoute = normalizeWorkerRoute(src.workerRoute); } catch { workerRoute = null; }
    let reviewRoute = null;
    try { reviewRoute = normalizeWorkerRoute(src.reviewRoute); } catch { reviewRoute = null; }
    let workerDefaults = { maxTokens: WORKER_DEFAULT_MAX_TOKENS, effort: WORKER_DEFAULT_EFFORT };
    if (src.workerDefaults !== undefined) {
      try { workerDefaults = normalizeWorkerDefaults(src.workerDefaults); } catch { workerDefaults = { maxTokens: WORKER_DEFAULT_MAX_TOKENS, effort: WORKER_DEFAULT_EFFORT }; }
    }
    let workerTokenBudget = WORKER_DEFAULT_TOKEN_BUDGET;
    if (src.workerTokenBudget !== undefined) {
      try { workerTokenBudget = normalizeTokenBudget(src.workerTokenBudget); } catch { workerTokenBudget = WORKER_DEFAULT_TOKEN_BUDGET; }
    }
    let contextBudget = { ...DEFAULT_CONTEXT_BUDGETS };
    if (src.contextBudget !== undefined) {
      try { contextBudget = normalizeContextBudget(src.contextBudget); } catch { contextBudget = { ...DEFAULT_CONTEXT_BUDGETS }; }
    }
    return {
      version: 1,
      enabled: src.enabled !== false,
      eventLimit: EVENT_LIMITS.includes(Number(src.eventLimit)) ? Number(src.eventLimit) : DEFAULTS.eventLimit,
      updateCheckMinutes: UPDATE_CHECK_MINUTES.includes(Number(src.updateCheckMinutes)) ? Number(src.updateCheckMinutes) : DEFAULTS.updateCheckMinutes,
      updatedAt: typeof src.updatedAt === 'string' ? src.updatedAt : null,
      userDictionary,
      workerRoute,
      reviewRoute,
      workerDefaults,
      workerTokenBudget,
      contextBudget,
      planReviewMode: pickMode(src.planReviewMode, PLAN_REVIEW_MODES, 'changes'),
      routingPromptMode: pickMode(src.routingPromptMode, PROMPT_MODES, 'compact'),
      workerBriefingMode: pickMode(src.workerBriefingMode, PROMPT_MODES, 'compact'),
      integrationMode: pickMode(src.integrationMode, INTEGRATION_MODES, 'on_demand'),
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
    get workerRoute() { return read().workerRoute; },
    setWorkerRoute(value) {
      return commit({ ...read(), workerRoute: normalizeWorkerRoute(value), updatedAt: now().toISOString() });
    },
    get reviewRoute() { return read().reviewRoute; },
    setReviewRoute(value) {
      return commit({ ...read(), reviewRoute: normalizeWorkerRoute(value), updatedAt: now().toISOString() });
    },
    get workerDefaults() { return read().workerDefaults; },
    setWorkerDefaults(value) {
      return commit({ ...read(), workerDefaults: normalizeWorkerDefaults(value), updatedAt: now().toISOString() });
    },
    get workerTokenBudget() { return read().workerTokenBudget; },
    setWorkerTokenBudget(value) {
      return commit({ ...read(), workerTokenBudget: normalizeTokenBudget(value), updatedAt: now().toISOString() });
    },
    get contextBudget() { return read().contextBudget; },
    setContextBudget(value) {
      return commit({ ...read(), contextBudget: normalizeContextBudget(value), updatedAt: now().toISOString() });
    },
    get planReviewMode() { return read().planReviewMode; },
    setPlanReviewMode(value) {
      if (!PLAN_REVIEW_MODES.includes(value)) throw new RangeError('PLAN_REVIEW_MODE_INVALID');
      return commit({ ...read(), planReviewMode: value, updatedAt: now().toISOString() });
    },
    get routingPromptMode() { return read().routingPromptMode; },
    setRoutingPromptMode(value) {
      if (!PROMPT_MODES.includes(value)) throw new RangeError('PROMPT_MODE_INVALID');
      return commit({ ...read(), routingPromptMode: value, updatedAt: now().toISOString() });
    },
    get workerBriefingMode() { return read().workerBriefingMode; },
    setWorkerBriefingMode(value) {
      if (!PROMPT_MODES.includes(value)) throw new RangeError('PROMPT_MODE_INVALID');
      return commit({ ...read(), workerBriefingMode: value, updatedAt: now().toISOString() });
    },
    get integrationMode() { return read().integrationMode; },
    setIntegrationMode(value) {
      if (!INTEGRATION_MODES.includes(value)) throw new RangeError('INTEGRATION_MODE_INVALID');
      return commit({ ...read(), integrationMode: value, updatedAt: now().toISOString() });
    },
    isEconomyPreset() {
      const r = read();
      const d = r.workerDefaults;
      return r.planReviewMode === ECONOMY_PRESET.planReviewMode
        && r.routingPromptMode === ECONOMY_PRESET.routingPromptMode
        && r.workerBriefingMode === ECONOMY_PRESET.workerBriefingMode
        && r.integrationMode === ECONOMY_PRESET.integrationMode
        && r.workerTokenBudget > 0
        && Boolean(d && d.maxTokens === ECONOMY_PRESET.workerDefaults.maxTokens && d.effort === ECONOMY_PRESET.workerDefaults.effort)
        && isDefaultContextBudget(r.contextBudget);
    },
    applyPreset(name) {
      const preset = name === 'economy' ? ECONOMY_PRESET : name === 'full' ? FULL_PRESET : null;
      if (!preset) throw new RangeError('PRESET_UNKNOWN');
      return commit({
        ...read(),
        ...preset,
        workerDefaults: preset.workerDefaults ? { ...preset.workerDefaults } : null,
        contextBudget: preset.contextBudget ? { ...preset.contextBudget } : null,
        updatedAt: now().toISOString(),
      });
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
