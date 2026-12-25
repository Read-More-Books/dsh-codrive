// Pure helpers for bounded model-facing context and tool outputs.
// These limits only shape what this plugin injects/returns; they never rewrite
// the durable journal, living design or verification evidence on disk.

export const DEFAULT_CONTEXT_BUDGETS = Object.freeze({
  briefChars: 4500,
  specChars: 5000,
  historyChars: 5000,
  historyItems: 8,
  laneListChars: 4000,
  evidenceChars: 1200,
  workerPromptChars: 4000,
  transcriptReadBytes: 524288,
  reviewDedupWindowMs: 120000,
  reviewDebounceMs: 300,
  reviewFailureBackoffMs: 30000,
  integrationCooldownMs: 60000,
});

const INTEGER_FIELDS = Object.freeze({
  briefChars: [500, 50000],
  specChars: [500, 50000],
  historyChars: [500, 50000],
  historyItems: [1, 100],
  laneListChars: [500, 50000],
  evidenceChars: [100, 10000],
  workerPromptChars: [500, 50000],
  transcriptReadBytes: [4096, 8 * 1024 * 1024],
  reviewDedupWindowMs: [0, 10 * 60 * 1000],
  reviewDebounceMs: [0, 10000],
  reviewFailureBackoffMs: [0, 10 * 60 * 1000],
  integrationCooldownMs: [0, 10 * 60 * 1000],
});

export function normalizeContextBudget(raw) {
  if (raw === null) return null;
  if (raw === undefined) return { ...DEFAULT_CONTEXT_BUDGETS };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new RangeError('CONTEXT_BUDGET_INVALID');
  const clean = {};
  for (const [key, [min, max]] of Object.entries(INTEGER_FIELDS)) {
    const value = raw[key] === undefined ? DEFAULT_CONTEXT_BUDGETS[key] : Number(raw[key]);
    if (!Number.isInteger(value) || value < min || value > max) throw new RangeError(`CONTEXT_BUDGET_${key.toUpperCase()}_INVALID`);
    clean[key] = value;
  }
  return clean;
}

export function isDefaultContextBudget(budget) {
  if (!budget || typeof budget !== 'object') return false;
  return Object.keys(DEFAULT_CONTEXT_BUDGETS).every((key) => budget[key] === DEFAULT_CONTEXT_BUDGETS[key]);
}

/**
 * Bound one model-facing text. maxChars <= 0 or missing disables truncation.
 * Keeps the beginning and a small tail, with a pointer to the full source.
 */
export function budgetText(value, maxChars = 0, pointer = '') {
  const source = String(value ?? '');
  const max = Number(maxChars) || 0;
  if (max <= 0 || source.length <= max) return source;
  const marker = pointer ? `\n…[已按上下文预算截断；完整内容请用 ${pointer}]…\n` : '\n…[已按上下文预算截断]…\n';
  const keep = Math.max(0, max - marker.length);
  if (keep < 40) return source.slice(0, Math.max(0, max - 1)) + '…';
  const head = Math.ceil(keep * 0.68);
  const tail = Math.max(0, keep - head);
  return `${source.slice(0, head)}${marker}${tail > 0 ? source.slice(source.length - tail) : ''}`;
}

/** Compact window selection: keep the newest `limit` items unless limit <= 0. */
export function recentWindow(items, limit = 0) {
  const list = Array.isArray(items) ? items : [];
  const max = Number(limit) || 0;
  return max > 0 && list.length > max ? list.slice(-max) : list.slice();
}
