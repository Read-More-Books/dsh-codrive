// Task-level route policy. Explicit only: no guessed provider names, no silent
// downgrade of a running/reused worker. Presets are configured per workspace.
export const ROUTE_PRESET_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
export const ROUTE_LIMITS = { provider: 120, model: 180, effort: 60, maxTokens: 1_000_000 };

export function routeError(message, code = 'ROUTE_INVALID') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function cleanText(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

export function validatePresetName(name) {
  if (typeof name !== 'string' || !ROUTE_PRESET_NAME.test(name) || name === 'inherit') {
    throw routeError('路由预设名必须匹配 ' + ROUTE_PRESET_NAME.source + '，且不能叫 inherit', 'ROUTE_PRESET_INVALID');
  }
  return name;
}

/**
 * Validate an explicit route object. Undefined/null/{} means inherit: no
 * agentOptions are sent at all. A preset must already exist in this workspace.
 * Returns null for inherit, or a normalized explicit route object.
 */
export function resolveRoute(raw, presets = {}) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw routeError('route 必须是对象，省略或 {} 表示继承宿主默认模型');
  const keys = Object.keys(raw);
  const allowed = new Set(['provider', 'model', 'reasoningEffort', 'maxTokens', 'preset']);
  for (const key of keys) if (!allowed.has(key)) throw routeError('route 含未知字段：' + key + '；不会猜测或忽略路由参数');
  if (Object.prototype.hasOwnProperty.call(raw, 'preset')) {
    if (keys.length !== 1) throw routeError('route.preset 不能和 provider/model/reasoningEffort/maxTokens 混写');
    const name = cleanText(raw.preset, 64);
    if (name === 'inherit') return null;
    validatePresetName(name);
    const definition = presets && typeof presets === 'object' ? presets[name] : null;
    if (!definition) throw routeError('路由预设 ' + name + ' 未配置；请由用户先 set_route_preset，不能静默改成继承或降档', 'ROUTE_PRESET_MISSING');
    return resolveRoute(definition, {});
  }
  const provider = cleanText(raw.provider, ROUTE_LIMITS.provider);
  const model = cleanText(raw.model, ROUTE_LIMITS.model);
  if (!keys.length) return null;
  if (!provider || !model) throw routeError('显式 route 必须同时给出非空 provider 和 model；只给一半不会被静默忽略');
  if ((raw.provider !== undefined && provider !== raw.provider.trim()) || (raw.model !== undefined && model !== raw.model.trim())) throw routeError('route.provider/model 必须是规范字符串');
  const route = { provider, model };
  if (raw.reasoningEffort !== undefined) {
    if (typeof raw.reasoningEffort !== 'string' || !raw.reasoningEffort.trim()) throw routeError('reasoningEffort 必须是非空字符串');
    route.reasoningEffort = cleanText(raw.reasoningEffort, ROUTE_LIMITS.effort);
    if (route.reasoningEffort !== raw.reasoningEffort.trim()) throw routeError('reasoningEffort 必须是规范字符串');
  }
  if (raw.maxTokens !== undefined) {
    if (!Number.isInteger(raw.maxTokens) || raw.maxTokens < 1 || raw.maxTokens > ROUTE_LIMITS.maxTokens) throw routeError('maxTokens 必须是 1–' + ROUTE_LIMITS.maxTokens + ' 的整数');
    route.maxTokens = raw.maxTokens;
  }
  return route;
}

export function routeFingerprint(route) {
  if (!route) return 'inherit';
  const r = resolveRoute(route, {});
  if (!r) return 'inherit';
  return JSON.stringify([r.provider, r.model, r.reasoningEffort || '', r.maxTokens ?? null]);
}

export function sameRoute(a, b) { return routeFingerprint(a) === routeFingerprint(b); }

export function agentOptionsForRoute(route) {
  if (!route) return undefined;
  const r = resolveRoute(route, {});
  if (!r) return undefined;
  const options = { provider: r.provider, model: r.model };
  if (r.reasoningEffort) options.reasoningEffort = r.reasoningEffort;
  if (r.maxTokens) options.maxTokens = r.maxTokens;
  return options;
}

export function describeRoute(route) {
  const r = route ? resolveRoute(route, {}) : null;
  if (!r) return '继承宿主默认（不传 agentOptions）';
  return r.provider + '/' + r.model + (r.reasoningEffort ? ' · effort=' + r.reasoningEffort : '') + (r.maxTokens ? ' · maxTokens=' + r.maxTokens : '');
}

/** Whether a new slice should start a fresh logical execution context. */
export function chooseContextMode({ mode = 'auto', lane = {}, runTokens = 0, policy = null, requestedRole, requestedRoute } = {}) {
  if (!['auto', 'warm', 'fresh'].includes(mode)) throw routeError('contextMode 只能是 auto、warm 或 fresh');
  const oldRole = lane.role || (lane.kind === 'integration' ? 'integrator' : 'generalist');
  const roleChanged = Boolean(requestedRole && requestedRole !== oldRole);
  const routeChanged = requestedRoute !== undefined && !sameRoute(requestedRoute, lane.route || null);
  if (roleChanged || routeChanged) {
    if (mode === 'warm') throw routeError('warm 继续原会话不能改变职责或路由；请使用 contextMode=fresh（新上下文）或 auto；不会静默沿用旧配置或降档', 'ROUTE_WARM_CONFLICT');
    return 'fresh';
  }
  if (mode !== 'auto') return mode;
  // Measured 2026-12-25: a 'short first reuse' still carried a previous
  // complete task's chat. Its cold uncached input alone cost more than the
  // whole fresh handoff. Auto therefore starts every subsequent slice with a
  // bounded handoff; warm remains available when the caller explicitly wants
  // to continue the same running conversation.
  if ((lane.runCount || 0) >= 1 || (lane.reuseCount || 0) >= 1) return 'fresh';
  if (runTokens >= (policy?.runMaxTokens || 3_000_000) * 0.8) return 'fresh';
  return 'warm';
}
