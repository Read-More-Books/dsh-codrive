// Local cost governance for co-drive. This is an observed-usage ledger, not a
// vendor invoice: the provider dashboard remains the source of truth for money.
// No model is called from this module and no runtime dependency is required.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveRoute, validatePresetName } from './task-routing.js';

export const REVIEW_PROMPT_VERSION = 'codrive-aux-v1';

export const DEFAULT_COST_POLICY = Object.freeze({
  enabled: true,
  runMaxTokens: 3_000_000,
  taskMaxTokens: 20_000_000,
  runMaxSteps: 150,
  runMaxToolCalls: 400,
  maxIdenticalTools: 4,
  runMaxWallMs: 45 * 60 * 1000,
  taskMaxWallMs: 8 * 60 * 60 * 1000,
  auxMaxTokensPerDay: 800_000,
});

// Early in-run convergence only. This ratio does not stop or raise a limit,
// reserve tokens, or call a model. One short inbox notice uses the host's
// existing turn; the hard stop below remains the authority at the limit.
export const BUDGET_CONVERGE_RATIO = 0.75;

const TOKEN_FIELDS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'];
const POLICY_KEYS = new Set(Object.keys(DEFAULT_COST_POLICY));

function nonNegInt(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function dayKey(now) {
  const d = now instanceof Date ? now : new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

export function normalizeUsage(usage) {
  const result = {};
  for (const field of TOKEN_FIELDS) result[field] = nonNegInt(usage?.[field]);
  const explicit = nonNegInt(usage?.totalTokens);
  const sum = result.inputTokens + result.outputTokens + result.cacheReadTokens + result.cacheWriteTokens;
  // Some providers fold reasoning into output. It is diagnostic only and must
  // not be added again to the token budget.
  result.totalTokens = Math.max(explicit, sum);
  return result;
}

export function usageTotal(usage) {
  return normalizeUsage(usage).totalTokens;
}

export function normalizeCostPolicy(patch = {}, base = DEFAULT_COST_POLICY) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    const error = new Error('费用策略必须是对象');
    error.code = 'COST_POLICY_INVALID';
    throw error;
  }
  const next = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (!POLICY_KEYS.has(key)) {
      const error = new Error('未知费用策略字段：' + key);
      error.code = 'COST_POLICY_INVALID';
      throw error;
    }
    if (key === 'enabled') {
      if (typeof value !== 'boolean') {
        const error = new Error('enabled 必须是布尔值');
        error.code = 'COST_POLICY_INVALID';
        throw error;
      }
      next.enabled = value;
    } else {
      if (!Number.isInteger(value) || value <= 0 || value > 1_000_000_000_000) {
        const error = new Error(key + ' 必须是正整数（毫秒/Token/次数按字段语义）');
        error.code = 'COST_POLICY_INVALID';
        throw error;
      }
      next[key] = value;
    }
  }
  return next;
}

export function normalizeGrant(input = {}) {
  const result = { runTokens: 0, taskTokens: 0, steps: 0, toolCalls: 0, runWallMs: 0, taskWallMs: 0 };
  for (const key of Object.keys(result)) {
    const n = input[key];
    if (n === undefined) continue;
    if (!Number.isInteger(n) || n < 0) {
      const error = new Error('预算追加值必须是非负整数');
      error.code = 'COST_GRANT_INVALID';
      throw error;
    }
    result[key] = n;
  }
  return result;
}

/** Increase limits explicitly; never resets observed usage. */
export function addBudgetGrant(current, patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    const error = new Error('预算追加必须是对象');
    error.code = 'COST_GRANT_INVALID';
    throw error;
  }
  const base = normalizeGrant(current || {});
  const allowed = new Set(['addTokens', 'addSteps', 'addToolCalls', 'addWallMs']);
  for (const key of Object.keys(patch)) {
    if (!allowed.has(key)) {
      const error = new Error('未知预算追加字段：' + key);
      error.code = 'COST_GRANT_INVALID';
      throw error;
    }
    const n = patch[key];
    if (!Number.isInteger(n) || n <= 0 || n > 1_000_000_000_000) {
      const error = new Error(key + ' 必须是正整数');
      error.code = 'COST_GRANT_INVALID';
      throw error;
    }
  }
  if (patch.addTokens) { base.runTokens += patch.addTokens; base.taskTokens += patch.addTokens; }
  if (patch.addSteps) base.steps += patch.addSteps;
  if (patch.addToolCalls) base.toolCalls += patch.addToolCalls;
  if (patch.addWallMs) { base.runWallMs += patch.addWallMs; base.taskWallMs += patch.addWallMs; }
  return base;
}

export function effectiveBudget(policy, grants = {}) {
  const g = normalizeGrant(grants);
  return {
    runMaxTokens: policy.runMaxTokens + g.runTokens,
    taskMaxTokens: policy.taskMaxTokens + g.taskTokens,
    runMaxSteps: policy.runMaxSteps + g.steps,
    runMaxToolCalls: policy.runMaxToolCalls + g.toolCalls,
    maxIdenticalTools: policy.maxIdenticalTools,
    runMaxWallMs: policy.runMaxWallMs + g.runWallMs,
    taskMaxWallMs: policy.taskMaxWallMs + g.taskWallMs,
    auxMaxTokensPerDay: policy.auxMaxTokensPerDay,
  };
}

export function estimateInputTokens(input) {
  const bytes = Buffer.byteLength(String(input ?? ''), 'utf8');
  // Deliberately conservative for mixed Chinese/ASCII JSON prompts. Unknown
  // tokenization can only reserve more, never silently spend more.
  return Math.ceil(bytes / 2.2);
}

/**
 * Pure budget verdict. run = current worker round; task = cumulative observed
 * usage for this lane across rounds, including archived context.
 */
export function evaluateBudget({ policy, lane, run = {}, task = {}, grants = {}, now = Date.now() }) {
  if (!policy.enabled) return null;
  const b = effectiveBudget(policy, grants);
  const at = now instanceof Date ? now.getTime() : Number(now);
  const started = Date.parse(lane?.startedAt || '') || at;
  const wall = Math.max(0, at - started);
  const checks = [
    ['runTokens', nonNegInt(run.tokens), b.runMaxTokens],
    ['taskTokens', nonNegInt(task.tokens), b.taskMaxTokens],
    ['steps', nonNegInt(run.steps), b.runMaxSteps],
    ['toolCalls', nonNegInt(run.toolCalls), b.runMaxToolCalls],
    ['wallMs', wall, b.runMaxWallMs],
    ['taskWallMs', nonNegInt(task.wallMs), b.taskMaxWallMs],
  ];
  for (const [kind, used, limit] of checks) {
    if (used > limit) return { kind, used, limit, runCount: lane?.runCount || 1, at: new Date(at).toISOString(), policy: 'local-observed-usage' };
  }
  return null;
}

export function budgetLabel(stop) {
  const names = {
    runTokens: '本轮 Token', taskTokens: '本任务累计 Token', steps: '本轮模型步骤',
    toolCalls: '本轮工具调用', wallMs: '本轮墙钟时间', taskWallMs: '本任务累计墙钟时间',
    identicalTools: '重复相同工具调用',
  };
  return names[stop?.kind] || stop?.kind || '预算';
}

/** Pure early-warning verdict for the current round, before the hard stop.
 * Task-wide limits stay hard budgets; a new explicit round gets its own runway. */
export function budgetRunway({ policy, lane, run = {}, grants = {}, now = Date.now(), ratio = BUDGET_CONVERGE_RATIO } = {}) {
  if (!policy?.enabled) return null;
  const b = effectiveBudget(policy, grants);
  const at = now instanceof Date ? now.getTime() : Number(now);
  const started = Date.parse(lane?.startedAt || '') || at;
  const wall = Math.max(0, at - started);
  const checks = [
    ['runTokens', nonNegInt(run.tokens), b.runMaxTokens],
    ['steps', nonNegInt(run.steps), b.runMaxSteps],
    ['toolCalls', nonNegInt(run.toolCalls), b.runMaxToolCalls],
    ['wallMs', wall, b.runMaxWallMs],
  ];
  let nearest = null;
  for (const [kind, used, limit] of checks) {
    // Exactly at the limit still has no overrun; one more step would stop the run.
    if (limit > 0 && used >= ratio * limit && used <= limit) {
      const share = used / limit;
      if (!nearest || share > nearest.share) nearest = { kind, used, limit, share };
    }
  }
  return nearest ? { kind: nearest.kind, used: nearest.used, limit: nearest.limit, runCount: lane?.runCount || 1, at: new Date(at).toISOString(), ratio } : null;
}

function emptyFile() {
  return { schema: 1, policy: null, reviewCache: {}, grants: {}, routePresets: {}, rows: [], laneTotals: {}, toolRuns: {}, aux: { day: dayKey(new Date()), spent: 0, estimated: 0, calls: 0, saved: 0 } };
}

function workspaceId(workspace) { return workspace?.key || workspace?.path || 'unknown'; }
function safeFileId(value) { return createHash('sha256').update(String(value)).digest('hex').slice(0, 24); }

export function createCostControl({ root, now = () => new Date(), maxRows = 20_000 } = {}) {
  if (!root) throw new Error('cost-control 需要持久化目录');
  const dir = join(root, 'cost-control');
  const fileOf = (workspace) => join(dir, safeFileId(workspaceId(workspace)) + '.json');
  const flights = new Map();
  const reservations = new Map();
  const memory = new Map();

  function load(workspace) {
    const file = fileOf(workspace);
    let parsed = emptyFile();
    if (existsSync(file)) {
      try { parsed = { ...emptyFile(), ...JSON.parse(readFileSync(file, 'utf8')) }; }
      catch { parsed = emptyFile(); }
    }
    parsed.policy = normalizeCostPolicy(parsed.policy || {});
    parsed.reviewCache = parsed.reviewCache && typeof parsed.reviewCache === 'object' ? parsed.reviewCache : {};
    parsed.grants = parsed.grants && typeof parsed.grants === 'object' ? parsed.grants : {};
    parsed.rows = Array.isArray(parsed.rows) ? parsed.rows : [];
    parsed.laneTotals = parsed.laneTotals && typeof parsed.laneTotals === 'object' ? parsed.laneTotals : {};
    parsed.toolRuns = parsed.toolRuns && typeof parsed.toolRuns === 'object' ? parsed.toolRuns : {};
    parsed.routePresets = parsed.routePresets && typeof parsed.routePresets === 'object' ? parsed.routePresets : {};
    const today = dayKey(now());
    parsed.aux = parsed.aux && typeof parsed.aux === 'object' ? parsed.aux : {};
    if (parsed.aux.day !== today) parsed.aux = { day: today, spent: 0, estimated: 0, calls: 0, saved: parsed.aux.saved || 0 };
    if (Array.isArray(parsed.rows)) parsed.rows = parsed.rows.slice(-maxRows);
    return parsed;
  }

  function save(workspace, state) {
    mkdirSync(dir, { recursive: true });
    const file = fileOf(workspace);
    const tmp = file + '.' + process.pid + '.' + Math.random().toString(16).slice(2) + '.tmp';
    state.rows = state.rows.slice(-maxRows);
    state.schema = 1;
    writeFileSync(tmp, JSON.stringify(state), 'utf8');
    renameSync(tmp, file);
  }

  function mutate(workspace, fn) {
    const state = load(workspace);
    const value = fn(state);
    save(workspace, state);
    return value;
  }

  function getPolicy(workspace) { return load(workspace).policy; }
  function setPolicy(workspace, patch) { return mutate(workspace, (state) => { state.policy = normalizeCostPolicy(patch, state.policy); return state.policy; }); }
  function getPresets(workspace) { return load(workspace).routePresets; }
  function setPreset(workspace, name, rawRoute) {
    const preset = validatePresetName(name);
    if (rawRoute && typeof rawRoute === 'object' && Object.prototype.hasOwnProperty.call(rawRoute, 'preset')) {
      const error = new Error('路由预设必须是显式 provider/model，不能引用 inherit 或另一个预设');
      error.code = 'ROUTE_INVALID';
      throw error;
    }
    const route = resolveRoute(rawRoute, {});
    if (!route) {
      const error = new Error('路由预设必须是显式 provider/model，不能是 inherit 或另一个预设引用');
      error.code = 'ROUTE_INVALID';
      throw error;
    }
    return mutate(workspace, (state) => { state.routePresets[preset] = route; return state.routePresets; });
  }
  function deletePreset(workspace, name) {
    const preset = validatePresetName(name);
    return mutate(workspace, (state) => { delete state.routePresets[preset]; return state.routePresets; });
  }

  function recordUsage(workspace, raw = {}) {
    const at = raw.at || now().toISOString();
    const usage = normalizeUsage(raw.usage || {});
    const row = {
      at,
      role: ['main', 'worker', 'router', 'auxiliary'].includes(raw.role) ? raw.role : 'unattributed',
      trigger: String(raw.trigger || raw.kind || 'unknown').slice(0, 100),
      ...(raw.sessionId ? { sessionId: String(raw.sessionId).slice(0, 200) } : {}),
      ...(raw.laneId ? { laneId: String(raw.laneId).slice(0, 100) } : {}),
      ...(Number.isInteger(raw.runCount) ? { runCount: raw.runCount } : {}),
      ...(raw.provider ? { provider: String(raw.provider).slice(0, 100) } : {}),
      ...(raw.model ? { model: String(raw.model).slice(0, 160) } : {}),
      ...(raw.effort ? { effort: String(raw.effort).slice(0, 60) } : {}),
      ...(raw.estimated ? { estimated: true } : {}),
      usage,
      total: usage.totalTokens,
    };
    return mutate(workspace, (state) => {
      state.rows.push(row);
      if (raw.role === 'worker' && raw.laneId) {
        const key = String(raw.laneId);
        const prev = state.laneTotals[key] || { tokens: 0, calls: 0 };
        state.laneTotals[key] = { tokens: prev.tokens + row.total, calls: prev.calls + 1 };
      }
      if (row.role === 'auxiliary' || row.role === 'router') {
        state.aux.spent = nonNegInt(state.aux.spent) + row.total;
        state.aux.calls = nonNegInt(state.aux.calls) + 1;
        if (raw.estimated) state.aux.estimated = nonNegInt(state.aux.estimated) + row.total;
      }
      return row;
    });
  }

  function runStats(workspace, laneId, runCount) {
    const state = load(workspace);
    const rows = state.rows.filter((r) => r.role === 'worker' && r.laneId === laneId && r.runCount === runCount);
    const tokens = rows.reduce((a, r) => a + nonNegInt(r.total), 0);
    const tool = state.toolRuns[laneId + ':' + runCount] || { calls: 0, counts: {} };
    return { tokens, steps: rows.length, toolCalls: nonNegInt(tool.calls), counts: tool.counts || {} };
  }

  function taskStats(workspace, laneId) {
    const state = load(workspace);
    return state.laneTotals[laneId] || { tokens: 0, calls: 0 };
  }

  function checkLane(workspace, lane, at = now()) {
    const state = load(workspace);
    if (!state.policy.enabled) return null;
    const run = runStats(workspace, lane.id, lane.runCount || 1);
    const totals = state.laneTotals[lane.id] || { tokens: 0, calls: 0 };
    const running = Date.parse(lane.startedAt || '') || at.getTime();
    // A reused lane is still one logical task. Add only historically archived
    // rounds with both timestamps; never invent durations for unfinished ones.
    const archivedWall = (lane.assignmentHistory || []).reduce((sum, old) => {
      const from = Date.parse(old.startedAt || ''), to = Date.parse(old.endedAt || '');
      return Number.isFinite(from) && Number.isFinite(to) && to >= from ? sum + (to - from) : sum;
    }, 0);
    return evaluateBudget({ policy: state.policy, lane, run, task: { tokens: totals.tokens, wallMs: archivedWall + Math.max(0, at.getTime() - running) }, grants: state.grants[lane.id], now: at });
  }

  function noteToolCall(workspace, { laneId, runCount = 1, sessionId = '', name = '', args = '' }) {
    if (!laneId) return { calls: 0, identical: 0, fingerprint: '' };
    const fingerprint = createHash('sha256').update(String(name)).update('\0').update(typeof args === 'string' ? args : JSON.stringify(args ?? null)).digest('hex');
    return mutate(workspace, (state) => {
      const key = laneId + ':' + runCount;
      const tool = state.toolRuns[key] || { calls: 0, counts: {}, last: '' };
      tool.calls = nonNegInt(tool.calls) + 1;
      tool.counts[fingerprint] = nonNegInt(tool.counts[fingerprint]) + 1;
      tool.last = fingerprint;
      state.toolRuns[key] = tool;
      return { calls: tool.calls, identical: tool.counts[fingerprint], fingerprint, name: String(name).slice(0, 80) };
    });
  }

  function grantBudget(workspace, laneId, patch) {
    return mutate(workspace, (state) => {
      state.grants[laneId] = addBudgetGrant(state.grants[laneId], patch);
      return state.grants[laneId];
    });
  }

  function reserveAux(workspace, { kind = 'auxiliary', input = '', maxTokens = 0 } = {}) {
    const state = load(workspace);
    const policy = state.policy;
    const amount = Math.max(1, estimateInputTokens(input) + nonNegInt(maxTokens));
    const reserved = [...reservations.values()].filter((r) => r.workspaceKey === workspaceId(workspace)).reduce((a, r) => a + r.amount, 0);
    const spent = nonNegInt(state.aux.spent) + reserved;
    if (spent + amount > policy.auxMaxTokensPerDay) {
      const error = new Error('辅助模型日预算已到上限（已观测/预留 ' + spent + ' + 本次预留 ' + amount + ' > ' + policy.auxMaxTokensPerDay + '）；主任务与原话不受影响。可由用户显式提高 auxMaxTokensPerDay 后继续。');
      error.code = 'COST_GUARD_AUX_BUDGET';
      throw error;
    }
    const id = randomUUID();
    reservations.set(id, { id, workspaceKey: workspaceId(workspace), amount, kind, startedAt: now().toISOString() });
    return id;
  }

  function settleAux(workspace, { reservationId, ok, usage, error } = {}) {
    const r = reservationId ? reservations.get(reservationId) : null;
    if (reservationId) reservations.delete(reservationId);
    const actual = normalizeUsage(usage || {});
    const known = actual.totalTokens > 0;
    const amount = known ? actual.totalTokens : (r?.amount || 0);
    if (!amount && ok) return null;
    recordUsage(workspace, {
      at: now().toISOString(), role: 'auxiliary', trigger: r?.kind || 'auxiliary', usage: known ? usage : { totalTokens: amount },
      estimated: !known,
    });
    return { amount, estimated: !known };
  }

  // Router usage is recorded live from host session events. Its reservation
  // only holds capacity while the activation runs; release it on settlement
  // without adding the same usage a second time.
  function releaseAux(_workspace, reservationId) {
    if (reservationId) reservations.delete(reservationId);
  }

  function auxStatus(workspace) {
    const state = load(workspace);
    const reserved = [...reservations.values()].filter((r) => r.workspaceKey === workspaceId(workspace)).reduce((a, r) => a + r.amount, 0);
    return { day: state.aux.day, spent: nonNegInt(state.aux.spent), reserved, remaining: Math.max(0, state.policy.auxMaxTokensPerDay - nonNegInt(state.aux.spent) - reserved), limit: state.policy.auxMaxTokensPerDay, calls: nonNegInt(state.aux.calls), estimated: nonNegInt(state.aux.estimated), saved: nonNegInt(state.aux.saved) };
  }

  function rememberReview(workspace, key, value) {
    return mutate(workspace, (state) => {
      const keys = Object.keys(state.reviewCache);
      if (keys.length >= 120) {
        keys.sort((a, b) => String(state.reviewCache[a].at).localeCompare(String(state.reviewCache[b].at)));
        for (const k of keys.slice(0, keys.length - 100)) delete state.reviewCache[k];
      }
      state.reviewCache[key] = { at: now().toISOString(), value };
      return value;
    });
  }

  async function once(workspace, key, fn, { cache = true } = {}) {
    if (cache) {
      const saved = load(workspace).reviewCache[key];
      if (saved) {
        mutate(workspace, (s) => { s.aux.saved = nonNegInt(s.aux.saved) + 1; });
        return { value: saved.value, cached: true };
      }
    }
    const flightKey = workspaceId(workspace) + ':' + key;
    if (flights.has(flightKey)) return { value: await flights.get(flightKey), cached: false, shared: true };
    const flight = Promise.resolve().then(fn);
    flights.set(flightKey, flight);
    try {
      const value = await flight;
      if (cache) rememberReview(workspace, key, value);
      return { value, cached: false };
    } finally {
      flights.delete(flightKey);
    }
  }

  function auxKey({ kind, raw = '', context = '', selection = {}, promptVersion = REVIEW_PROMPT_VERSION, maxTokens = 0 }) {
    return createHash('sha256').update(JSON.stringify([kind, promptVersion, raw, context, selection?.provider || '', selection?.model || '', selection?.reasoningEffort || '', maxTokens])).digest('hex');
  }

  function summary(workspace, lanes = []) {
    const state = load(workspace);
    const today = dayKey(now());
    const onDay = (r) => { const t = Date.parse(r.at); return Number.isFinite(t) && dayKey(new Date(t)) === today; };
    const rows = state.rows.filter(onDay);
    const totals = { calls: rows.length, tokens: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
    const byRole = {};
    const aux = auxStatus(workspace);
    for (const row of rows) {
      totals.tokens += nonNegInt(row.total);
      for (const field of ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens']) totals[field] += nonNegInt(row.usage?.[field]);
      const role = row.role || 'unattributed';
      if (!byRole[role]) byRole[role] = { calls: 0, tokens: 0 };
      byRole[role].calls += 1; byRole[role].tokens += nonNegInt(row.total);
    }
    const cached = totals.cacheReadTokens;
    const cachedShare = totals.tokens ? cached / totals.tokens : 0;
    const expenseTokens = totals.inputTokens + totals.outputTokens + totals.cacheWriteTokens;
    const laneRows = lanes.map((lane) => {
      const lt = state.laneTotals[lane.id] || { tokens: 0, calls: 0 };
      const run = runStats(workspace, lane.id, lane.runCount || 1);
      const runTokenRows = state.rows.filter((r) => r.role === 'worker' && r.laneId === lane.id && r.runCount === (lane.runCount || 1));
      const dayRows = runTokenRows.filter(onDay);
      const eff = effectiveBudget(state.policy, state.grants[lane.id]);
      return {
        laneId: lane.id, title: lane.title, status: lane.status, role: lane.role || 'generalist', runCount: lane.runCount || 0,
        calls: lt.calls, tokens: lt.tokens, todayTokens: dayRows.reduce((a, r) => a + nonNegInt(r.total), 0), roundTokens: run.tokens, roundSteps: run.steps, toolCalls: run.toolCalls,
        budget: { ...eff, grant: normalizeGrant(state.grants[lane.id]) }, budgetStop: lane.budgetStop || null,
      };
    });
    return {
      source: 'local-observed-usage-not-vendor-invoice', day: today, policy: state.policy, routePresets: state.routePresets, totals,
      cacheReadShare: cachedShare, nonCachedShare: totals.tokens ? 1 - cachedShare : 0,
      byRole, byLane: laneRows, auxiliary: aux, rowsRetained: state.rows.length,
      note: '这是本机观测到的宿主 usage 汇总，不是供应商账单或 RMB 报价；跨工作区总账以供应商控制台为准。',
    };
  }

  return { load, save, mutate, getPolicy, setPolicy, getPresets, setPreset, deletePreset, recordUsage, runStats, taskStats, checkLane, noteToolCall, grantBudget, reserveAux, settleAux, releaseAux, auxStatus, rememberReview, once, auxKey, summary, dayKey, fileOf, _memory: memory };
}
