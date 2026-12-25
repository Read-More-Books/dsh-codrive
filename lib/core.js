// Co-drive core: workspace-scoped shared state, validation, and rendering.
// Pure Node.js, no third-party dependencies. Every read/write takes an explicit
// workspace path; the host layer is responsible for deriving that path from a
// live session, never from client input.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { QUEUE_POLICY, orderedLanes, rankQuestions } from './queue.js';
import { analyzeRequest, normalizeConstraint } from './intake.js';
import {
  applyProgress as applyProgressPlan,
  reviewProgress as reviewProgressPlan,
  normalizeProgress,
  ProgressError,
  PROGRESS_STATUSES,
} from './progress.js';
import {
  AcceptanceError,
  normalizeAcceptanceItems,
  reconcileLane,
  summarize as summarizeAcceptance,
  acceptanceStatusLabel,
  renderChecks,
  archiveVerification,
} from './acceptance.js';

export const SCHEMA = 1;
export const LIMITS = {
  goal: 600,
  entryText: 2000,
  rationale: 1000,
  question: 500,
  context: 1200,
  optionLabel: 120,
  optionDescription: 400,
  comment: 1000,
  name: 80,
  title: 80,
  utterance: 4000,
  laneBrief: 3000,
  laneOutput: 6000,
  laneMap: 26,
  checkpointSummary: 1600,
  checkpointVerified: 1200,
  checkpointOpen: 1200,
  checkpointNext: 600,
  checkpointsPerLane: 12,
  assignmentsPerLane: 30,
  sourceQuote: 4000,
  parserName: 80,
  decisionBackground: 1200,
  decisionAlternative: 400,
  decisionAlternatives: 8,
  decisionCost: 1000,
  decisionBoundary: 800,
  supersedeReason: 1000,
};
export const RISKS = ['low', 'medium', 'high'];
export const SCOPES = {
  turn: { label: '本次', hint: '只对当前这一轮 / 这一步有效，下一轮不再沿用。' },
  session: { label: '本会话', hint: '只对当前这段对话有效，新会话不沿用。' },
  shared: { label: '共享库', hint: '写入工作区共享库，本工作区的成员可读取。不是跨团队发布。' },
};
export const PROVENANCE_ORIGINS = {
  human: '你写的',
  parser: '自动提取',
  agent: 'Agent 写入',
  policy: '按你的授权自动采用',
};
export const CONFIRMATION_STATES = {
  unconfirmed: '未确认草稿',
  confirmed: '用户已确认',
  policy: '按用户授权策略',
  ignored: '用户已忽略',
};
export const POLICY_MODES = {
  ask: { label: '先询问用户', hint: '仅当偏好、范围或外部条件必须由用户决定时，才把问题送入决策收件箱；可自行验证的事项直接完成。' },
  auto: { label: '按推荐自动放行', hint: '用户明确授权后，需要拍板且有推荐的问题自动采用推荐，无需等待。' },
};
export const LANE_STATUSES = {
  ready: '待启动',
  running: '推进中',
  parked: '已挂起',
  cancelling: '正在取消',
  done: '已完成',
  failed: '遇到错误',
  cancelled: '已取消',
};
export const KINDS = {
  constraint: {
    label: '硬约束',
    hint: '不能越过的边界：范围、预算、兼容性、验收口径…',
    definition: '用户明确要求必须遵守、不能自由取舍的边界条件；违反就要返工或验收不通过。',
    useFor: '明确的范围、预算、截止时间、兼容性、安全红线、验收硬指标。例：只改 dsh-codrive 目录，不动全局 profile。',
    notFor: '还在比较的方案、已经选定的路线（放已定决策），或实现说明、排查进展（放备注）。待用户拍板的取舍请用提问收件箱，不要写成硬约束。',
    placeholder: '例如：只改 dsh-codrive 目录，不动全局 profile',
  },
  decision: {
    label: '已定决策',
    hint: '已经拍板、无需再讨论的选择或取舍',
    definition: '在备选方案中已经选定并确定执行的方向，作用是避免成员重复讨论或走回头路。',
    useFor: '已经确定的技术选型、产品取舍、优先级；最好补一句理由。例：数据放 <DSH_HOME>/state/codrive，不进仓库。',
    notFor: '还没定的想法、仍需用户拍板的选项（放提问收件箱），以及不能违背的硬边界（放硬约束）。',
    placeholder: '例如：数据放 <DSH_HOME>/state/codrive，不放进仓库',
  },
  contract: {
    label: '接口契约',
    hint: '跨成员必须对齐的接口形状、字段、错误码或命名',
    definition: '多个成员或前后端之间必须一致遵守的接口形状、字段名、类型、错误码、文件格式或命名约定。',
    useFor: 'API 路由、请求/响应字段、状态枚举、函数签名、文件位置约定。例：POST /codrive/api/state → { ok, state }。',
    notFor: '产品路线的取舍（放已定决策）、实现细节（放备注），以及不可违反的用户限制（放硬约束）。',
    placeholder: '例如：POST /codrive/api/state → { ok, state }',
  },
  artifact: {
    label: '产物索引',
    hint: '关键文件、路径或交付物在哪里，方便别人直接接手',
    definition: '已经生成或已确定位置的关键文件、目录、交付物或证据，供其他成员直接查找。',
    useFor: '修改地图、设计稿、测试报告、构建产物及其用途。例：lib/core.js — 状态存储与校验。',
    notFor: '待办计划或想法（放目标/任务）、已作废的旧路径（及时移交或移除），以及没有实体的规范约定（放接口契约）。',
    placeholder: '例如：lib/core.js — 状态存储与校验',
  },
  note: {
    label: '备注',
    hint: '背景、风险提示、待观察事项；随简报给成员看，但不具备约束力',
    definition: '帮助理解上下文、规避风险或日后追溯的背景说明、观察记录；不规定必须做什么。',
    useFor: '复现环境、已知风险、历史缘由、排查线索、以后要留意的坑。例：Windows 下路径比较忽略大小写。',
    notFor: '必须遵守的限制（放硬约束）、已经拍板的决定（放已定决策）或已承诺交付的产物（放产物索引）。',
    placeholder: '例如：Windows 下路径比较忽略大小写',
  },
};
const KIND_KEYS = Object.keys(KINDS);
const MAX_EVENTS = 60;
const MAX_QUESTIONS = 400;
const MAX_ENTRIES = 600;
const MAX_LANES = 300;
const MAX_UTTERANCES = 120;

export class CoDriveError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CoDriveError';
    this.code = code;
  }
}
const fail = (code, message) => {
  throw new CoDriveError(code, message);
};
function laneAcceptanceItems(raw, requirementIds) {
  try { return normalizeAcceptanceItems(raw, requirementIds); }
  catch (error) { if (error instanceof AcceptanceError) fail(error.code, error.message); throw error; }
}

function nowDate(now) {
  const value = typeof now === 'function' ? now() : now;
  return value instanceof Date ? value : new Date(value ?? Date.now());
}
function iso(now) {
  return nowDate(now).toISOString();
}

/** Normalize line endings and trim; returns '' for non-strings. */
export function normalizeText(value) {
  return typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '';
}
function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}
function clip(value, max) {
  const chars = Array.from(String(value ?? ''));
  return chars.length <= max ? chars.join('') : `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
}
function requireText(value, field, max) {
  const text = normalizeText(value);
  if (!text) fail('EMPTY_FIELD', `${field}不能为空`);
  if (text.length > max) fail('TOO_LONG', `${field}最多 ${max} 个字符（当前 ${text.length}）`);
  return text;
}
function optionalText(value, field, max) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') fail('INVALID_FIELD', `${field}必须是文本`);
  return requireTextAllowEmpty(value, field, max);
}
function requireTextAllowEmpty(value, field, max) {
  const text = normalizeText(value);
  if (text.length > max) fail('TOO_LONG', `${field}最多 ${max} 个字符（当前 ${text.length}）`);
  return text;
}
function normalizeBy(by) {
  const role = by?.role === 'human' ? 'human' : 'agent';
  const name = clip(oneLine(by?.name) || (role === 'human' ? '用户' : 'agent'), LIMITS.name);
  const out = { role, name };
  if (role === 'agent' && typeof by?.sessionId === 'string' && by.sessionId) out.sessionId = by.sessionId;
  return out;
}

/** Legacy and current rows share one ownership rule: only people and explicit human protection win. */
function isHumanOwned(item) {
  return item?.by?.role === 'human' || item?.protectedByHuman === true;
}

/** Explicit lifetime of a rule/decision. Defaults to shared, never guessed as a hidden setting. */
export function inferScope(text) {
  const value = normalizeText(text);
  if (/(长期|以后|今后|之后每个|之后都|所有成员|全体成员|跨会话|本工作区|共享库|永久)/.test(value)) return 'shared';
  if (/本次|这一轮|这轮|仅本轮|当前回合|本回合|仅这一步|仅当前步骤/.test(value)) return 'turn';
  if (/本会话|这个会话|当前会话|本次会话|本对话|本次对话|当前对话/.test(value)) return 'session';
  return 'shared';
}

export function normalizeScope(raw, text = '') {
  if (raw === undefined || raw === null || raw === '') return inferScope(text);
  if (typeof raw === 'string' && Object.prototype.hasOwnProperty.call(SCOPES, raw)) return raw;
  fail('INVALID_SCOPE', '作用域必须是 turn（本次）/ session（本会话）/ shared（共享库）');
}

function cleanDecision(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  const fields = [
    ['background', '背景', LIMITS.decisionBackground],
    ['cost', '代价 / 后果', LIMITS.decisionCost],
    ['boundary', '适用边界', LIMITS.decisionBoundary],
  ];
  for (const [key, label, max] of fields) {
    const value = optionalText(src[key], `决策${label}`, max);
    if (value) out[key] = value;
  }
  let list = [];
  if (Array.isArray(src.alternatives)) list = src.alternatives;
  else if (typeof src.alternatives === 'string') list = src.alternatives.replace(/\r\n?/g, '\n').split('\n').map((x) => x.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/, ''));
  for (const item of list) {
    const value = optionalText(item, '备选方案', LIMITS.decisionAlternative);
    if (value && !out.alternatives?.includes(value)) {
      out.alternatives = out.alternatives || [];
      if (out.alternatives.length >= LIMITS.decisionAlternatives) fail('TOO_LONG', `备选方案最多 ${LIMITS.decisionAlternatives} 项`);
      out.alternatives.push(value);
    }
  }
  return out;
}

/** Decision rationale can be absent; every supplied field is normalized and bounded. */
export function normalizeDecision(raw) {
  const decision = cleanDecision(raw);
  return Object.keys(decision).length ? decision : null;
}

function normalizeProvenance(raw, by, extra = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const autoParser = extra.autoParsed === true || (by.role === 'agent' && by.name === REQUEST_PARSER.name);
  let origin = autoParser ? 'parser' : extra.autoResolved === true ? 'policy' : by.role === 'human' ? 'human' : 'agent';
  if (Object.prototype.hasOwnProperty.call(PROVENANCE_ORIGINS, src.origin) && src.origin !== 'human') origin = src.origin;
  if (src.origin === 'human' && by.role === 'human') origin = 'human';
  const out = { origin };
  const quote = normalizeText(src.quote);
  if (quote) out.quote = clip(quote, LIMITS.sourceQuote);
  if (origin === 'parser') {
    out.parser = clip(oneLine(src.parser) || by.name || '请求解析器', LIMITS.parserName);
    if (typeof src.utteranceId === 'string' && src.utteranceId) out.utteranceId = clip(oneLine(src.utteranceId), LIMITS.name);
    const reviewId = src.reviewId || extra.reviewId;
    if (typeof reviewId === 'string' && reviewId) out.reviewId = clip(oneLine(reviewId), LIMITS.name);
  }
  return out;
}

function initialEvidence(text, by, extra = {}, at = iso(nowDate())) {
  const provenance = normalizeProvenance(extra.provenance ?? extra, by, extra);
  // Origin says who first produced the words; confirmation says whether the
  // human adopted them. A parser draft the user confirmed keeps its parser
  // provenance and is still explicitly marked confirmed.
  const confirmation = by.role === 'human' || provenance.origin === 'human' ? 'confirmed' : provenance.origin === 'policy' ? 'policy' : 'unconfirmed';
  return {
    scope: normalizeScope(extra.scope, text),
    provenance,
    confirmation: confirmation === 'policy'
      ? { status: 'policy', at, by }
      : confirmation === 'confirmed'
        ? { status: 'confirmed', at, by }
        : { status: 'unconfirmed' },
    confirmationTrace: [],
    editState: 'original',
  };
}

function stampFor(entry) {
  return entry.at || entry.updatedAt || entry.createdAt || null;
}

// Old boards had implicit workspace-global rules and only a `by` author. Add
// explicit evidence without relabelling any agent/parser draft as human.
function upgradeEntryEvidence(state, at, by) {
  let changed = 0;
  const add = (item) => {
    if (!item || typeof item !== 'object') return;
    const legacyEvidence = !item.provenance || !item.confirmation || !item.scope || !item.editState || !Array.isArray(item.confirmationTrace);
    const before = JSON.stringify([item.scope, item.provenance, item.confirmation, item.confirmationTrace, item.editState]);
    item.scope = Object.prototype.hasOwnProperty.call(SCOPES, item.scope) ? item.scope : 'shared';
    if (!item.provenance || typeof item.provenance !== 'object') {
      item.provenance = normalizeProvenance({}, normalizeBy(item.by), { autoParsed: item.autoParsed === true, autoResolved: item.autoResolved === true });
    }
    if (!item.confirmation || typeof item.confirmation !== 'object') {
      const origin = item.provenance.origin;
      const status = origin === 'human' || item.protectedByHuman === true ? 'confirmed' : origin === 'policy' ? 'policy' : 'unconfirmed';
      item.confirmation = { status };
      if (status !== 'unconfirmed') item.confirmation.at = stampFor(item);
      if (status !== 'unconfirmed') item.confirmation.by = normalizeBy(item.by);
    }
    if (!Array.isArray(item.confirmationTrace)) item.confirmationTrace = [];
    if (!item.editState) item.editState = item.editedAt ? (isHumanOwned(item) ? 'human_edited' : 'agent_edited') : 'original';
    if (!Array.isArray(item.revisions)) item.revisions = [];
    if (legacyEvidence && item.confirmationTrace.length === 0) {
      item.confirmationTrace.push({ action: 'migrated', at, by: normalizeBy(by), note: '旧版数据补全：按原有归属记录，不代表新的确认' });
    }
    if (before !== JSON.stringify([item.scope, item.provenance, item.confirmation, item.confirmationTrace, item.editState])) changed += 1;
  };
  for (const entry of state.entries) add(entry);
  if (state.goal) {
    const before = JSON.stringify([state.goal.scope, state.goal.provenance, state.goal.confirmation, state.goal.editState]);
    const g = state.goal;
    g.scope = Object.prototype.hasOwnProperty.call(SCOPES, g.scope) ? g.scope : 'shared';
    if (!g.provenance || typeof g.provenance !== 'object') g.provenance = normalizeProvenance({}, normalizeBy(g.by), { autoParsed: g.autoParsed === true });
    if (!g.confirmation || typeof g.confirmation !== 'object') {
      const status = g.provenance.origin === 'human' ? 'confirmed' : 'unconfirmed';
      g.confirmation = { status, ...(status === 'confirmed' ? { at: g.at || at, by: normalizeBy(g.by) } : {}) };
    }
    if (!g.editState) g.editState = 'original';
    if (before !== JSON.stringify([g.scope, g.provenance, g.confirmation, g.editState])) changed += 1;
  }
  return changed;
}

/** Filesystem path → absolute, symlink-resolved, no trailing separator. */
export function normalizeFsPath(input) {
  if (typeof input !== 'string' || !input.trim()) fail('INVALID_PATH', '工作目录为空');
  let abs = resolve(input.trim());
  try {
    abs = realpathSync.native(abs);
  } catch {
    // Path may not exist yet: canonicalize the nearest existing ancestor so the
    // prefix still matches the canonicalized registry root (long/short names, junctions).
    const missing = [];
    let cursor = abs;
    for (;;) {
      const parent = dirname(cursor);
      if (parent === cursor) break;
      missing.unshift(basename(cursor));
      cursor = parent;
      try {
        abs = join(realpathSync.native(cursor), ...missing);
        break;
      } catch {
        /* keep walking up */
      }
    }
  }
  // Windows drive root ("C:\\") keeps its trailing separator; other trailing separators go.
  if (/^[A-Za-z]:\\$/.test(abs)) return abs;
  while (abs.length > 1 && (abs.endsWith(sep) || abs.endsWith('/'))) abs = abs.slice(0, -1);
  return abs;
}

/** Comparison key: case-insensitive on Windows, exact elsewhere. */
export function workspaceKey(normalizedPath) {
  return process.platform === 'win32' ? normalizedPath.toLowerCase() : normalizedPath;
}

function contains(parent, child) {
  if (child === parent) return true;
  const prefix = parent.endsWith(sep) ? parent : parent + sep;
  return child.startsWith(prefix);
}

/**
 * Map a session cwd to its owning registered workspace (longest ancestor).
 * Worktrees under <repo>/.agents/worktrees/<name> therefore share the repo's
 * board; an unregistered folder is its own isolated workspace.
 */
export function resolveWorkspace(cwd, roots = []) {
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  const normalized = normalizeFsPath(cwd);
  let best = null;
  for (const row of roots ?? []) {
    const raw = typeof row === 'string' ? row : row?.path;
    if (typeof raw !== 'string' || !raw.trim()) continue;
    let candidate;
    try {
      candidate = normalizeFsPath(raw);
    } catch {
      continue;
    }
    const a = workspaceKey(candidate);
    const b = workspaceKey(normalized);
    if (contains(a, b) && (!best || a.length > workspaceKey(best).length)) best = candidate;
  }
  const path = best ?? normalized;
  return { path, key: workspaceKey(path) };
}

export function workspaceFileName(key) {
  return `${createHash('sha256').update(key).digest('hex').slice(0, 32)}.json`;
}

export function defaultStateRoot(env = process.env) {
  const home = env.DSH_HOME?.trim() || join(homedir(), '.dsh');
  return join(home, 'state', 'codrive', 'workspaces');
}

function emptyState(workspace) {
  return {
    schema: SCHEMA,
    workspace,
    version: 0,
    createdAt: null,
    updatedAt: null,
    goal: null,
    entries: [],
    questions: [],
    policy: { mode: 'ask', confirmedAt: null, confirmedBy: null, updatedAt: null, updatedBy: null },
    lanes: [],
    utterances: [],
    events: [],
    progress: null,
    counters: { q: 0, e: 0, l: 0, u: 0 },
  };
}

function normalizePolicy(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    mode: src.mode === 'auto' ? 'auto' : 'ask',
    confirmedAt: typeof src.confirmedAt === 'string' ? src.confirmedAt : null,
    confirmedBy: src.confirmedBy && typeof src.confirmedBy === 'object' ? src.confirmedBy : null,
    updatedAt: typeof src.updatedAt === 'string' ? src.updatedAt : null,
    updatedBy: src.updatedBy && typeof src.updatedBy === 'object' ? src.updatedBy : null,
  };
}

function isState(value) {
  return (
    value &&
    typeof value === 'object' &&
    value.schema === SCHEMA &&
    Array.isArray(value.entries) &&
    Array.isArray(value.questions) &&
    Array.isArray(value.events) &&
    value.counters &&
    typeof value.counters === 'object'
  );
}

// Identity of entries produced by the deterministic local request parser. They
// are attributed to an agent tool, never to the human, until the human edits
// or confirms them (which is what creates protection).
export const REQUEST_PARSER = Object.freeze({ role: 'agent', name: '请求解析器' });
// Rationale written by releases <= 0.15.0 for automatically extracted entries.
// Only this exact legacy form (never “用户确认的解析” or handwritten text) is
// eligible for the one-time re-evaluation below.
const LEGACY_AUTO_RATIONALE = /^来自 (u-\d+) 的本地解析$/;
const AUTO_RATIONALE_PREFIX = '自动提取（未经用户确认）';
const AUTO_RETIRED_REQUEST = '自动解析误判：按新解析重新评估后不再成立';
const AUTO_RETIRED_TASK = '自动解析误判：原请求在新解析中不再产生此任务';
// A frozen snapshot of the goal extraction used through 0.16.x. It is only for
// recognising a goal that an older intake_record wrote automatically: such a
// goal must equal the old parser's output for the same utterance. Without this
// proof a short human edit performed right after an automatic draft would be
// mistaken for the old bug. Never use it to parse new requests.
const LEGACY_RULE = /(必须|务必|应当|应该|须|一定要|不要|不得|禁止|不能|不可|不允许|严禁|请勿|只能|仅能|仅可|只允许|需要|要保证|保留|不删除|不动|不修改|不触碰|不发送|不上传|不依赖|至少|至多|最多|最少|预算|不超过|不得超过|不低于|最好|建议|支持|兼容|避免|防止)/;
const LEGACY_ACTION = /(增加|添加|实现|支持|修复|优化|改成|改为|接入|提供|显示|同步|删除|整理|检查|分析|设计|增加|创建|合并|拆分|提升|降低)/;
const LEGACY_DECISION = /(已经决定|已确定|选定|采用|统一为|改成|改为)/;
function legacyAutoGoal(raw) {
  const plain = String(raw || '').replace(/\r/g, '').split('\n').map((line) => line.replace(/^\s*>\s?/, '')).join('\n');
  const list = plain.split(/[\n。；;！!？?]+/).map((s) => s.replace(/^[\s\-*•\d.、)）]+/, '').trim()).filter(Boolean);
  const goalParts = [], constraints = [], tasks = [];
  for (const s of list) {
    if (s.length < 2) continue;
    if (LEGACY_DECISION.test(s) && !LEGACY_RULE.test(s)) continue;
    if (LEGACY_RULE.test(s) && !/^(请|帮我|麻烦)/.test(s)) constraints.push(s);
    else if (LEGACY_ACTION.test(s) || /^(请|帮我|麻烦|需要)/.test(s)) tasks.push(s);
    else if (!LEGACY_RULE.test(s) && !/[?？]|为什么|怎么|是否|吗$/.test(s)) goalParts.push(s);
    if (LEGACY_RULE.test(s) && LEGACY_ACTION.test(s) && (goalParts.length === 0 || tasks.length === 0)) {
      if (goalParts.length === 0) goalParts.push(s);
      else if (tasks.length === 0) tasks.push(s);
    }
  }
  if (!goalParts.length) goalParts.push(list.find((s) => !/[?？]|为什么|怎么|是否|吗$/.test(s)) || list[0] || '');
  return goalParts[0] || '';
}

// Older releases attributed auto-extracted rules and task notes to the human.
// Re-evaluate the untouched ones against the current parser: entries that no
// longer follow are retired (restorable, never deleted; raw utterances stay
// byte-for-byte untouched). Still-valid rules are kept and normalized. Human
// additions, confirmations and any edited entry are never touched here.
function reEvaluateLegacyAutoEntries(state, at) {
  let relabelled = 0, normalized = 0, retired = 0, goalsCleared = 0;
  const utterances = new Map((state.utterances || []).filter((u) => u && typeof u.id === 'string').map((u) => [u.id, u]));
  for (const entry of state.entries) {
    if (!entry || entry.status !== 'active' || entry.editedAt || entry.protectedByHuman || entry.restoredAt) continue;
    if (entry.kind !== 'constraint' && !(entry.kind === 'note' && String(entry.text || '').startsWith('请求任务：'))) continue;
    const legacy = LEGACY_AUTO_RATIONALE.exec(String(entry.rationale || ''));
    // 0.16.x rows already carry the parser identity. Re-evaluate untouched
    // ones too, because the next parser can turn a former rule into a request
    // or drop a task the old analysis invented. A restored/edited/confirmed
    // row is owned by the user and never enters this loop.
    const modern = entry.autoParsed === true && entry.by && entry.by.name === REQUEST_PARSER.name && typeof entry.sourceUtteranceId === 'string';
    if (!legacy && !modern) continue;
    const utterance = utterances.get(legacy ? legacy[1] : entry.sourceUtteranceId);
    // Without the original words there is no evidence it was a misparse: keep it.
    if (!utterance || typeof utterance.text !== 'string') continue;
    const parsed = analyzeRequest(utterance.text);
    entry.by = { ...REQUEST_PARSER };
    entry.autoParsed = true;
    entry.sourceUtteranceId = utterance.id;
    const migrateRationale = () => { entry.rationale = `${AUTO_RATIONALE_PREFIX} · 来自 ${utterance.id} 的本地解析`; };
    if (entry.kind === 'constraint') {
      const oldNormalized = normalizeConstraint(entry.text);
      const accepted = parsed.constraints.find((text) => text === entry.text || text === oldNormalized);
      if (accepted) {
        if (entry.text !== accepted) { entry.text = accepted; normalized += 1; }
        if (legacy) {
          // Rewriting the legacy marker makes this migration idempotent:
          // kept rows no longer match LEGACY_AUTO_RATIONALE on next load.
          migrateRationale();
          relabelled += 1;
        }
        continue;
      }
      entry.status = 'retired';
      entry.retiredAt = at;
      entry.retiredBy = { ...REQUEST_PARSER };
      entry.retireReason = AUTO_RETIRED_REQUEST;
      retired += 1;
      continue;
    }
    const originalTask = String(entry.text).slice('请求任务：'.length);
    if (parsed.tasks.includes(originalTask)) {
      if (legacy) { migrateRationale(); relabelled += 1; }
      continue;
    }
    entry.status = 'retired';
    entry.retiredAt = at;
    entry.retiredBy = { ...REQUEST_PARSER };
    entry.retireReason = AUTO_RETIRED_TASK;
    retired += 1;
  }
  // 0.16.x intake_record also wrote its automatic goal as if the human had
  // typed it. The only safe evidence: it is still attributed to a human, has
  // no manual protection marker, was written within the same few milliseconds
  // as unconfirmed parser rows for one utterance, and its text is exactly what
  // that release's parser produced for that utterance. A genuine human goal —
  // even one that replaces a draft moments later — does not match the frozen
  // old-parser output and stays untouched.
  if (state.goal && !state.goal.autoParsed && state.goal.by?.role === 'human' && !state.goal.protectedByHuman) {
    const goalAt = Date.parse(state.goal.at);
    if (Number.isFinite(goalAt)) {
      let candidate = null;
      for (const entry of state.entries) {
        if (!entry || entry.autoParsed !== true || !entry.by || entry.by.name !== REQUEST_PARSER.name || typeof entry.sourceUtteranceId !== 'string') continue;
        // A human-edited or restored draft is owned by the user; it must not
        // serve as timing evidence that a neighbouring goal was auto-written.
        if (entry.editedAt || entry.protectedByHuman || entry.restoredAt) continue;
        const entryAt = Date.parse(entry.at);
        if (!Number.isFinite(entryAt) || Math.abs(entryAt - goalAt) > 50) continue;
        if (!candidate || Math.abs(entryAt - goalAt) < candidate.diff) candidate = { id: entry.sourceUtteranceId, diff: Math.abs(entryAt - goalAt) };
      }
      const utterance = candidate && utterances.get(candidate.id);
      if (utterance && typeof utterance.text === 'string' && state.goal.text === legacyAutoGoal(utterance.text)) {
        state.goal = null;
        goalsCleared += 1;
      }
    }
  }
  // A goal is the stable shared direction of the workspace, not a scratchpad
  // for the latest sentence. Keep goals that a human wrote, edited, confirmed
  // or explicitly assigned to an agent; automatic drafts never displace them.
  // Versions through 0.22.0 could persist an unconfirmed parser goal here.
  if (state.goal && state.goal.autoParsed === true && !isHumanOwned(state.goal) && state.goal.confirmation?.status !== 'confirmed') {
    state.goal = null;
    goalsCleared += 1;
  }
  return { changed: relabelled + normalized + retired + goalsCleared > 0, relabelled, normalized, retired, goalsCleared };
}

/** Public shape sent to the client (drops nothing secret; there is nothing secret here). */
export function publicState(state) {
  return {
    schema: state.schema,
    workspace: state.workspace,
    version: state.version,
    updatedAt: state.updatedAt,
    goal: state.goal,
    entries: state.entries,
    questions: state.questions,
    policy: state.policy ?? normalizePolicy(null),
    laneStatuses: LANE_STATUSES,
    lanes: state.lanes ?? [],
    utterances: state.utterances ?? [],
    questionQueue: rankQuestions(state.questions).map(({ question: _question, ...meta }) => meta),
    queuePolicy: QUEUE_POLICY,
    events: state.events,
    kinds: Object.fromEntries(Object.entries(KINDS).map(([key, v]) => [key, {
      label: v.label, hint: v.hint, definition: v.definition, useFor: v.useFor, notFor: v.notFor, placeholder: v.placeholder,
    }])),
    scopes: SCOPES,
    provenanceOrigins: PROVENANCE_ORIGINS,
    confirmationStates: CONFIRMATION_STATES,
    limits: LIMITS,
    progress: state.progress ?? null,
    progressStatuses: PROGRESS_STATUSES,
    warning: state.warning ?? null,
  };
}

export function createStore({ root = defaultStateRoot(), now = () => new Date() } = {}) {
  const fileOf = (workspace) => join(root, workspaceFileName(workspace.key));
  // Corruption was already surfaced on the first read. Keep surfacing it on
  // polling reads until a successful commit replaces the quarantined board.
  const warnings = new Map();
  function warnBlank(blank, workspace) {
    const warning = warnings.get(workspace.key);
    if (warning) Object.defineProperty(blank, 'warning', { value: warning, enumerable: false, configurable: true });
    return blank;
  }

  function load(workspace) {
    const file = fileOf(workspace);
    if (!existsSync(file)) return warnBlank(emptyState(workspace.path), workspace);
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (!isState(parsed)) throw new Error('unexpected schema');
      parsed.workspace = workspace.path;
      parsed.policy = normalizePolicy(parsed.policy);
      parsed.lanes = Array.isArray(parsed.lanes) ? parsed.lanes : [];
      for (const lane of parsed.lanes) {
        if (!Array.isArray(lane.acceptanceItems)) lane.acceptanceItems = [];
        if (!Array.isArray(lane.verificationHistory)) lane.verificationHistory = [];
        if (!Array.isArray(lane.assignmentHistory)) lane.assignmentHistory = [];
        if (!Number.isInteger(lane.reuseCount) || lane.reuseCount < 0) lane.reuseCount = 0;
        if (!Object.prototype.hasOwnProperty.call(lane, 'lastReuse')) lane.lastReuse = null;
      }
      parsed.utterances = Array.isArray(parsed.utterances) ? parsed.utterances : [];
      parsed.progress = normalizeProgress(parsed.progress);
      parsed.counters = {
        q: Number(parsed.counters.q) || 0,
        e: Number(parsed.counters.e) || 0,
        l: Number(parsed.counters.l) || 0,
        u: Number(parsed.counters.u) || 0,
      };
    } catch {
      // Keep evidence of corruption instead of silently overwriting it.
      let backup = null;
      try {
        backup = `${file}.corrupt-${nowDate(now).getTime()}`;
        renameSync(file, backup);
      } catch {
        /* best effort only */
      }
      const blank = emptyState(workspace.path);
      // Non-enumerable: the warning is surfaced to the UI/tools but never written
      // into a fresh state file. The original evidence stays in the .corrupt-* file.
      warnings.set(workspace.key, `本地共驾台数据无法读取，已隔离备份${backup ? `为 ${basename(backup)}` : '（原文件保留）'}。当前显示空状态；请先从备份恢复，避免把新内容写进空板。`);
      return warnBlank(blank, workspace);
    }
    const migration = reEvaluateLegacyAutoEntries(parsed, iso(now));
    const evidenceAdded = upgradeEntryEvidence(parsed, iso(now), REQUEST_PARSER);
    if (migration.changed) {
      try {
        const parts = [];
        if (migration.retired) parts.push(`撤回 ${migration.retired} 条自动误判`);
        if (migration.relabelled) parts.push(`保留 ${migration.relabelled} 条仍成立的自动提取并标记为解析器生成`);
        if (migration.normalized) parts.push(`规范表述 ${migration.normalized} 条`);
        if (migration.goalsCleared) parts.push(`清除 ${migration.goalsCleared} 个未经用户确认的自动目标（原话仍保留）`);
        commit(workspace, parsed, 'entry_migrated', `历史自动解析已按新规则重评：${parts.join('，')}；原话完整保留`, REQUEST_PARSER);
      } catch {
        // Still return the normalized view; a later successful write persists it.
      }
    } else if (evidenceAdded > 0) {
      try {
        commit(workspace, parsed, 'evidence_migrated', `已为 ${evidenceAdded} 项补全来源、确认状态与作用域（未改变原归属）`, REQUEST_PARSER);
      } catch {
        // Still return the normalized view; a later successful write persists it.
      }
    }
    return parsed;
  }

  function write(workspace, state) {
    mkdirSync(root, { recursive: true });
    const file = fileOf(workspace);
    const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
    // A fresh commit supersedes the quarantined board; do not leak the old
    // corruption warning on the state object returned to callers.
    delete state.warning;
    writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    renameSync(tmp, file);
    warnings.delete(workspace.key);
  }

  function event(state, type, text, by) {
    state.events.push({ at: state.updatedAt, type, text: clip(oneLine(text), 180), by: by ?? null });
    if (state.events.length > MAX_EVENTS) state.events.splice(0, state.events.length - MAX_EVENTS);
  }
  function commit(workspace, state, type, text, by) {
    state.schema = SCHEMA;
    state.workspace = workspace.path;
    state.version += 1;
    state.updatedAt = iso(now);
    if (!state.createdAt) state.createdAt = state.updatedAt;
    if (type) event(state, type, text, by);
    write(workspace, state);
  }
  function findEntry(state, id) {
    const entry = state.entries.find((e) => e.id === id);
    if (!entry) fail('NOT_FOUND', `找不到条目 ${clip(oneLine(id), 40)}`);
    return entry;
  }
  function findQuestion(state, id) {
    const question = state.questions.find((q) => q.id === id);
    if (!question) fail('NOT_FOUND', `找不到问题 ${clip(oneLine(id), 40)}`);
    return question;
  }
  function displayName(by) {
    return by?.role === 'human' ? '你' : by?.name || 'agent';
  }
  // Shared by a human click, an explicit user policy ("auto") and tests.
  // `meta` only records HOW the answer was obtained; the option itself always
  // comes from the question record, never from a model paraphrase.
  function answerState(workspace, state, question, option, comment, by, meta = {}) {
    const at = iso(now);
    question.status = 'answered';
    question.answer = {
      optionId: option.id,
      label: option.label,
      comment,
      at,
      delivered: false,
      ...(meta.auto === true ? { auto: true, policyMode: 'auto', answeredBy: 'policy' } : {}),
    };
    question.answeredAt = at;
    const decisionText = `${question.question} → ${option.label}`;
    state.counters.e += 1;
    const effectiveBy = meta.auto === true ? { role: 'agent', name: '自动放行' } : by;
    const entry = {
      id: `e-${state.counters.e}`,
      kind: 'decision',
      text: decisionText,
      rationale: comment || (meta.auto === true ? '用户已预先授权：按推荐自动采用' : option.description || ''),
      by: effectiveBy,
      at,
      status: 'active',
      sourceQuestionId: question.id,
      ...(meta.auto === true ? { autoResolved: true } : {}),
      ...initialEvidence(decisionText, effectiveBy, { autoResolved: meta.auto === true }, at),
    };
    state.entries.push(entry);
    commit(
      workspace,
      state,
      meta.auto === true ? 'question_auto_answered' : 'question_answered',
      meta.auto === true
        ? `${question.id} 已按用户授权自动采用推荐「${option.label}」`
        : `${question.id} 用户选择「${option.label}」`,
      meta.auto === true ? { role: 'agent', name: '自动放行' } : by,
    );
    return entry;
  }

  const store = {
    root,
    load,
    view(workspace) {
      return publicState(load(workspace));
    },

    setGoal(workspace, rawText, rawBy, extra = {}) {
      const text = requireText(rawText, '目标', LIMITS.goal);
      const by = normalizeBy(rawBy);
      const state = load(workspace);
      if (by.role === 'agent' && state.goal && isHumanOwned(state.goal)) {
        fail('HUMAN_PROTECTED', '这个目标是用户手写的，agent 不能直接覆盖。请用 codrive_ask 把修改建议交给用户拍板。');
      }
      const previous = state.goal?.text;
      const at = iso(now);
      state.goal = { text, by, at, ...initialEvidence(text, by, extra, at) };
      if (extra && extra.autoParsed === true) state.goal.autoParsed = true;
      if (extra && typeof extra.sourceUtteranceId === 'string' && extra.sourceUtteranceId) state.goal.sourceUtteranceId = extra.sourceUtteranceId;
      commit(workspace, state, 'goal', previous && previous !== text ? `目标已更新：${text}` : `目标已设定：${text}`, by);
      return state;
    },

    confirmGoal(workspace, rawBy) {
      const by = normalizeBy(rawBy);
      if (by.role !== 'human') fail('HUMAN_ONLY', '只有用户本人可以确认共驾台目标');
      const state = load(workspace);
      const goal = state.goal;
      if (!goal) fail('NOTHING_TO_UPDATE', '当前没有目标可确认');
      if (goal.confirmation?.status === 'confirmed' && isHumanOwned(goal)) return { state, goal, changed: false };
      const at = iso(now);
      const previous = goal.confirmation?.status || 'unconfirmed';
      goal.protectedByHuman = true;
      goal.humanConfirmedAt = at;
      goal.humanConfirmedBy = by;
      goal.confirmation = { status: 'confirmed', at, by };
      const trace = Array.isArray(goal.confirmationTrace) ? goal.confirmationTrace : [];
      trace.push({ action: 'confirmed', at, by, previous });
      goal.confirmationTrace = trace;
      commit(workspace, state, 'goal', `确认了自动提取的目标：${goal.text}`, by);
      return { state, goal, changed: true };
    },

    clearGoal(workspace, rawBy) {
      const by = normalizeBy(rawBy);
      const state = load(workspace);
      if (!state.goal) fail('NOTHING_TO_UPDATE', '当前没有目标可清除');
      state.goal = null;
      commit(workspace, state, 'goal', '目标已清除', by);
      return state;
    },

    addEntry(workspace, rawKind, rawText, rawRationale, rawBy, extra = {}) {
      const kind = typeof rawKind === 'string' ? rawKind.trim() : '';
      if (!KIND_KEYS.includes(kind)) fail('INVALID_KIND', `kind 必须是 ${KIND_KEYS.join(' / ')} 之一`);
      const text = requireText(rawText, '内容', LIMITS.entryText);
      const rationale = optionalText(rawRationale, '理由/补充', LIMITS.rationale);
      const by = normalizeBy(rawBy);
      const state = load(workspace);
      if (state.entries.filter((e) => e.status === 'active').length >= MAX_ENTRIES) {
        fail('LIMIT_REACHED', '生效中的条目已达上限，请先移除不再有效的条目');
      }
      const at = iso(now);
      const decision = kind === 'decision' ? normalizeDecision(extra?.decision) : null;
      if (decision) {
        const max = LIMITS.decisionBackground + LIMITS.decisionCost + LIMITS.decisionBoundary + LIMITS.decisionAlternatives * LIMITS.decisionAlternative;
        if (JSON.stringify(decision).length > max + 32) fail('TOO_LONG', '决策背景与选项过长，请精简后再保存');
      }
      state.counters.e += 1;
      const entry = {
        id: `e-${state.counters.e}`,
        kind,
        text,
        rationale,
        by,
        at,
        status: 'active',
        ...(extra && extra.autoParsed === true ? { autoParsed: true } : {}),
        ...(extra && typeof extra.sourceUtteranceId === 'string' && extra.sourceUtteranceId ? { sourceUtteranceId: extra.sourceUtteranceId } : {}),
        ...(decision ? { decision } : {}),
        ...initialEvidence(text, by, extra, at),
      };
      state.entries.push(entry);
      commit(workspace, state, 'entry_added', `新增${KINDS[kind].label}：${text}`, by);
      return { state, entry };
    },

    updateEntry(workspace, rawId, patch = {}, rawBy) {
      const by = normalizeBy(rawBy);
      const state = load(workspace);
      const entry = findEntry(state, typeof rawId === 'string' ? rawId : '');
      if (entry.status !== 'active') fail('RETIRED', `${entry.id} 已移除，不能再修改`);
      if (by.role === 'agent' && isHumanOwned(entry)) {
        fail('HUMAN_PROTECTED', `${entry.id} 是用户手写或确认过的内容，agent 不能直接改写。请保留原文，并用 codrive_ask 向用户提出修改建议。`);
      }
      let changed = false;
      const changedFields = [];
      const previous = { text: entry.text, rationale: entry.rationale || '' };
      const previousMeta = { scope: entry.scope, decision: entry.decision ? JSON.parse(JSON.stringify(entry.decision)) : null };
      if (patch.text !== undefined) {
        const nextText = requireText(patch.text, '内容', LIMITS.entryText);
        if (nextText !== entry.text) {
          entry.text = nextText;
          changed = true;
          changedFields.push('text');
        }
      }
      if (patch.rationale !== undefined) {
        const nextRationale = optionalText(patch.rationale, '理由/补充', LIMITS.rationale);
        if (nextRationale !== (entry.rationale || '')) {
          entry.rationale = nextRationale;
          changed = true;
          changedFields.push('rationale');
        }
      }
      if (patch.scope !== undefined) {
        const nextScope = normalizeScope(patch.scope, entry.text);
        if (nextScope !== entry.scope) {
          entry.scope = nextScope;
          changed = true;
          changedFields.push('scope');
        }
      }
      if (patch.decision !== undefined) {
        if (entry.kind !== 'decision') fail('INVALID_KIND', '只有「已定决策」可以填写背景、备选方案、代价与适用边界');
        const nextDecision = normalizeDecision(patch.decision);
        if (JSON.stringify(nextDecision) !== JSON.stringify(entry.decision || null)) {
          if (nextDecision) entry.decision = nextDecision;
          else delete entry.decision;
          changed = true;
          changedFields.push('decision');
        }
      }
      if (!changed) fail('NOTHING_TO_UPDATE', '请提供修改后的内容、理由/补充、作用域或决策字段（内容没有变化）');
      const at = iso(now);
      const revisions = Array.isArray(entry.revisions) ? entry.revisions : [];
      revisions.push({ at, by, previous, previousMeta, changedFields, text: entry.text, rationale: entry.rationale || '', scope: entry.scope, decision: entry.decision || null });
      entry.revisions = revisions;
      entry.editedAt = at;
      entry.editedBy = by;
      entry.editState = by.role === 'human' ? 'human_edited' : 'agent_edited';
      const trace = Array.isArray(entry.confirmationTrace) ? entry.confirmationTrace : [];
      if (by.role === 'human') {
        entry.protectedByHuman = true;
        entry.humanConfirmedAt = at;
        entry.humanConfirmedBy = by;
        entry.confirmation = { status: 'confirmed', at, by };
        trace.push({ action: 'edited', at, by, changed: changedFields, confirmation: 'confirmed' });
      } else {
        if (entry.confirmation?.status !== 'confirmed') entry.confirmation = { status: 'unconfirmed' };
        trace.push({ action: 'edited', at, by, changed: changedFields });
      }
      entry.confirmationTrace = trace;
      commit(workspace, state, 'entry_updated', `修订${KINDS[entry.kind].label} ${entry.id}：${entry.text}`, by);
      return { state, entry };
    },

    retireEntry(workspace, rawId, rawBy) {
      const by = normalizeBy(rawBy);
      const state = load(workspace);
      const entry = findEntry(state, typeof rawId === 'string' ? rawId : '');
      if (entry.status !== 'active') fail('RETIRED', `${entry.id} 已经移除过了`);
      if (by.role === 'agent' && isHumanOwned(entry)) {
        fail('HUMAN_PROTECTED', `${entry.id} 是用户手写或确认过的内容，agent 不能直接移除。请用 codrive_ask 向用户说明原因，由用户决定是否移除。`);
      }
      const at = iso(now);
      const priorConfirmation = entry.confirmation?.status || 'unconfirmed';
      entry.status = 'retired';
      entry.retiredAt = at;
      entry.retiredBy = by;
      const trace = Array.isArray(entry.confirmationTrace) ? entry.confirmationTrace : [];
      if (by.role === 'human' && priorConfirmation !== 'confirmed') {
        entry.confirmation = { status: 'ignored', at, by };
        trace.push({ action: 'ignored', at, by });
      } else {
        trace.push({ action: 'retired', at, by });
      }
      entry.confirmationTrace = trace;
      commit(workspace, state, 'entry_retired', `移除${KINDS[entry.kind].label} ${entry.id}：${entry.text}`, by);
      return { state, entry };
    },

    restoreEntry(workspace, rawId, rawBy) {
      const by = normalizeBy(rawBy);
      const state = load(workspace);
      const entry = findEntry(state, typeof rawId === 'string' ? rawId : '');
      if (entry.status !== 'retired') fail('ALREADY_ACTIVE', `${entry.id} 没有被移除，无需恢复`);
      if (by.role === 'agent' && isHumanOwned(entry)) {
        fail('HUMAN_PROTECTED', `${entry.id} 是用户的内容，agent 不能自行恢复。请交给用户处理。`);
      }
      if (state.entries.filter((e) => e.status === 'active').length >= MAX_ENTRIES) {
        fail('LIMIT_REACHED', '生效中的条目已达上限，请先移除其他不再有效的条目');
      }
      const at = iso(now);
      entry.status = 'active';
      delete entry.retiredAt;
      delete entry.retiredBy;
      delete entry.retireReason;
      entry.restoredAt = at;
      entry.restoredBy = by;
      const trace = Array.isArray(entry.confirmationTrace) ? entry.confirmationTrace : [];
      if (entry.confirmation?.status === 'ignored') entry.confirmation = { status: 'unconfirmed' };
      trace.push({ action: 'restored', at, by });
      entry.confirmationTrace = trace;
      commit(workspace, state, 'entry_restored', `恢复${KINDS[entry.kind].label} ${entry.id}：${entry.text}`, by);
      return { state, entry };
    },

    confirmEntry(workspace, rawId, rawBy) {
      const by = normalizeBy(rawBy);
      if (by.role !== 'human') fail('HUMAN_ONLY', '只有用户本人可以确认共驾台条目');
      const state = load(workspace);
      const entry = findEntry(state, typeof rawId === 'string' ? rawId : '');
      if (entry.status !== 'active') fail('RETIRED', `${entry.id} 已不在生效中，不能确认`);
      if (entry.confirmation?.status === 'confirmed' && isHumanOwned(entry)) return { state, entry, changed: false };
      const at = iso(now);
      const previous = entry.confirmation?.status || 'unconfirmed';
      entry.protectedByHuman = true;
      entry.humanConfirmedAt = at;
      entry.humanConfirmedBy = by;
      entry.confirmation = { status: 'confirmed', at, by };
      const trace = Array.isArray(entry.confirmationTrace) ? entry.confirmationTrace : [];
      trace.push({ action: 'confirmed', at, by, previous });
      entry.confirmationTrace = trace;
      commit(workspace, state, 'entry_confirmed', `确认${KINDS[entry.kind].label} ${entry.id}：${entry.text}`, by);
      return { state, entry, changed: true };
    },

    supersedeDecision(workspace, rawOldId, rawNewId, rawBy, rawReason = '') {
      const by = normalizeBy(rawBy);
      const state = load(workspace);
      const oldEntry = findEntry(state, typeof rawOldId === 'string' ? rawOldId : '');
      const replacement = findEntry(state, typeof rawNewId === 'string' ? rawNewId : '');
      if (oldEntry.id === replacement.id) fail('INVALID_FIELD', '一条决策不能取代自己');
      if (oldEntry.kind !== 'decision' || replacement.kind !== 'decision') fail('INVALID_KIND', '失效链两端都必须是「已定决策」');
      if (replacement.status !== 'active') fail('RETIRED', `取代项 ${replacement.id} 不在生效中`);
      if (oldEntry.status !== 'active') fail('RETIRED', `${oldEntry.id} 已经不是生效中的决策，不能再挂接失效链`);
      if (by.role === 'agent' && isHumanOwned(oldEntry)) {
        fail('HUMAN_PROTECTED', `${oldEntry.id} 是用户的决定，agent 不能直接宣告它失效。请向用户说明并用 codrive_ask 交给用户拍板。`);
      }
      const reason = optionalText(rawReason, '取代原因', LIMITS.supersedeReason);
      const at = iso(now);
      oldEntry.status = 'superseded';
      oldEntry.supersededBy = replacement.id;
      oldEntry.supersededAt = at;
      oldEntry.supersededByActor = by;
      if (reason) oldEntry.supersededReason = reason;
      replacement.decision = { ...(replacement.decision || {}) };
      const links = Array.isArray(replacement.decision.supersedes) ? replacement.decision.supersedes.slice() : [];
      if (!links.includes(oldEntry.id)) links.push(oldEntry.id);
      replacement.decision.supersedes = links;
      const oldTrace = Array.isArray(oldEntry.confirmationTrace) ? oldEntry.confirmationTrace : [];
      oldTrace.push({ action: 'superseded', at, by, byEntry: replacement.id, ...(reason ? { reason } : {}) });
      oldEntry.confirmationTrace = oldTrace;
      if (by.role === 'human' && replacement.confirmation?.status !== 'confirmed') {
        const priorStatus = replacement.confirmation?.status || 'unconfirmed';
        replacement.protectedByHuman = true;
        replacement.humanConfirmedAt = at;
        replacement.humanConfirmedBy = by;
        replacement.confirmation = { status: 'confirmed', at, by };
        const trace = Array.isArray(replacement.confirmationTrace) ? replacement.confirmationTrace : [];
        trace.push({ action: 'confirmed', at, by, previous: priorStatus, via: 'supersede' });
        replacement.confirmationTrace = trace;
      }
      commit(workspace, state, 'decision_superseded', `${oldEntry.id} 已被 ${replacement.id} 取代：${oldEntry.text}${reason ? `（${reason}）` : ''}`, by);
      return { state, entry: oldEntry, replacement };
    },

    // ── Explicit, persisted user preference. Never inferred from behaviour. ──
    setPolicy(workspace, rawMode, rawBy, options = {}) {
      const by = normalizeBy(rawBy);
      if (by.role !== 'human') fail('HUMAN_ONLY', '只有用户本人可以修改共驾台的放行方式');
      if (!Object.prototype.hasOwnProperty.call(POLICY_MODES, rawMode)) fail('INVALID_POLICY', '放行方式必须是 ask 或 auto');
      const state = load(workspace);
      const policy = normalizePolicy(state.policy);
      const at = iso(now);
      if (rawMode === 'auto' && !policy.confirmedAt && options.confirm !== true) {
        fail('CONFIRM_REQUIRED', '首次启用「按推荐自动放行」需要用户确认；之后会沿用这次授权');
      }
      const unchanged = policy.mode === rawMode && (rawMode !== 'auto' || Boolean(policy.confirmedAt));
      if (!unchanged) {
        policy.mode = rawMode;
        if (rawMode === 'auto' && !policy.confirmedAt) {
          policy.confirmedAt = at;
          policy.confirmedBy = by;
        }
        policy.updatedAt = at;
        policy.updatedBy = by;
        state.policy = policy;
        commit(workspace, state, 'policy_updated', rawMode === 'auto' ? '用户授权：需要拍板且有推荐的问题按推荐自动放行' : '用户修改：需要拍板的问题先问用户', by);
      }
      const autoResolved = [];
      if (rawMode === 'auto') {
        for (const question of state.questions) {
          if (question.status !== 'open' || !question.recommended) continue;
          const option = question.options.find((o) => o.id === question.recommended);
          if (!option) continue;
          const entry = answerState(workspace, state, question, option, '', normalizeBy({ role: 'agent', name: '自动放行' }), { auto: true });
          autoResolved.push({ question, entry });
        }
      }
      return { state, policy: normalizePolicy(state.policy), autoResolved, unchanged };
    },

    // ── Real work lanes. The host maps each lane to an official DSH child. ──
    addLane(workspace, input = {}, rawBy) {
      const by = normalizeBy(rawBy);
      const text = requireText(input.text, '想法正文', LIMITS.utterance);
      const title = requireText(input.title || clip(oneLine(text), 36), '任务标题', LIMITS.title);
      const brief = optionalText(input.brief, '执行说明', LIMITS.laneBrief);
      const acceptance = optionalText(input.acceptance, '验收条件', 1200);
      const requirementIds = [...new Set((Array.isArray(input.requirementIds) ? input.requirementIds : []).map((v) => String(v || '').trim()).filter(Boolean))].slice(0, 30);
      const acceptanceItems = laneAcceptanceItems(input.acceptanceItems, requirementIds);
      const specVersion = typeof input.specVersion === 'string' ? input.specVersion.trim().slice(0, 60) : '';
      const rootSessionId = typeof input.rootSessionId === 'string' ? input.rootSessionId.trim() : '';
      if (!rootSessionId || rootSessionId.length > 200) fail('INVALID_ROOT', '缺少启动该任务的原会话');
      if (typeof input.priority !== 'undefined' && (!Number.isInteger(input.priority) || input.priority < 1 || input.priority > 9)) {
        fail('INVALID_PRIORITY', '优先级必须是 1–9 的整数（1 最高）');
      }
      const priority = typeof input.priority === 'number' ? input.priority : 5;
      const rawDeps = Array.isArray(input.dependsOn) ? input.dependsOn : [];
      const dependsOn = [...new Set(rawDeps.map((v) => String(v ?? '').trim()).filter(Boolean))];
      const state = load(workspace);
      if (state.lanes.length >= MAX_LANES) fail('LIMIT_REACHED', '这个工作区的任务数量已达上限');
      for (const dep of dependsOn) {
        if (dep === '__new__') fail('INVALID_DEPENDENCY', '新任务不能依赖自己');
        if (!state.lanes.some((l) => l.id === dep)) fail('INVALID_DEPENDENCY', `依赖的任务不存在：${dep}`);
      }
      state.counters.l += 1;
      const id = `l-${state.counters.l}`;
      const pending = dependsOn.filter((dep) => state.lanes.find((l) => l.id === dep)?.status !== 'done');
      const at = iso(now);
      const lane = {
        id,
        kind: input.kind === 'integration' ? 'integration' : 'work',
        title,
        text,
        brief,
        priority,
        dependsOn,
        status: pending.length ? 'parked' : 'ready',
        parkReason: pending.length ? 'dependency' : null,
        rootSessionId,
        ownerSessionId: null,
        ownerName: null,
        originUtteranceId: typeof input.originUtteranceId === 'string' ? input.originUtteranceId : null,
        specVersion: specVersion || null,
        requirementIds,
        acceptance,
        acceptanceItems,
        verificationStatus: 'pending',
        verification: null,
        verificationHistory: [],
        resultStatus: null,
        by,
        createdAt: at,
        updatedAt: at,
        startedAt: null,
        endedAt: null,
        runCount: 0,
        role: typeof input.role === 'string' && input.role ? input.role : (input.kind === 'integration' ? 'integrator' : 'generalist'),
        // Explicit task-level model route; null means inherit the host default.
        route: input.route && typeof input.route === 'object' ? input.route : null,
        contextMode: ['auto', 'warm', 'fresh'].includes(input.contextMode) ? input.contextMode : 'auto',
        budgetStop: null,
        lastOutput: '',
        lastError: '',
        updates: [],
        checkpoint: null,
        checkpointHistory: [],
        assignmentHistory: [],
        reuseCount: 0,
        lastReuse: null,
        relayRequested: null,
      };
      state.lanes.push(lane);
      commit(workspace, state, 'lane_created', `${id} 开始推进「${title}」${pending.length ? `，等待 ${pending.join('、')} 完成` : ''}`, by);
      return { state, lane };
    },

    // ── Employee continuity: reuse a finished worker for a new slice. ──
    // Keep this as an explicit lane action. Existing update semantics stay
    // untouched for compatibility; claiming a new assignment must be atomic
    // (one synchronous commit) so two callers can never both wake the child.
    claimLaneReuse(workspace, rawId, input = {}, rawBy) {
      const by = normalizeBy(rawBy);
      const state = load(workspace);
      const lane = state.lanes.find((l) => l.id === rawId);
      if (!lane) fail('NOT_FOUND', `找不到任务 ${clip(oneLine(rawId), 40)}`);
      if (lane.kind !== 'work') fail('NOT_REUSABLE', `${lane.id} 是只读集成任务，不能作为员工续派`);
      if (!lane.rootSessionId || (input.rootSessionId && input.rootSessionId !== lane.rootSessionId)) {
        fail('WORKSPACE_MISMATCH', `${lane.id} 不属于当前工作区，不能跨工作区复用`);
      }
      if (lane.status !== 'done') {
        const hint = lane.status === 'running'
          ? '；若只是给正在推进的原任务补充或纠错，请直接改用 update（同一 targetLaneId），不要重复 reuse 或新建并行员工'
          : '；请先读取任务实际状态并按原恢复/续派流程处理';
        fail('NOT_IDLE', `${lane.id} 当前为「${LANE_STATUSES[lane.status] ?? lane.status}」，只有已完成且空闲的原员工可承接新切片；不抢占运行中、挂起、待启动或失败会话${hint}`);
      }
      if (!lane.ownerSessionId || !lane.ownerName) fail('NO_WORKER', `${lane.id} 没有可唤醒的原员工，只能新建员工`);
      const brief = requireText(input.brief || input.text, '复用任务的执行说明', LIMITS.laneBrief);
      const title = requireText(input.title || lane.title, '任务标题', LIMITS.title);
      const acceptance = optionalText(input.acceptance, '验收条件', 1200);
      const requirementIds = [...new Set((Array.isArray(input.requirementIds) ? input.requirementIds : []).map((v) => String(v || '').trim()).filter(Boolean))].slice(0, 30);
      if (!requirementIds.length) fail('INVALID_REQUIREMENTS', '复用员工承接新切片也需要绑定本次的有效需求，不能用旧验收替代');
      const acceptanceItems = laneAcceptanceItems(input.acceptanceItems, requirementIds);
      if (typeof input.priority !== 'undefined' && (!Number.isInteger(input.priority) || input.priority < 1 || input.priority > 9)) {
        fail('INVALID_PRIORITY', '优先级必须是 1–9 的整数（1 最高）');
      }
      const specVersion = typeof input.specVersion === 'string' ? input.specVersion.trim().slice(0, 60) : '';
      const at = iso(now);
      const history = Array.isArray(lane.assignmentHistory) ? lane.assignmentHistory : [];
      const previous = {
        round: (lane.runCount || 0) || 1,
        archivedAt: at,
        title: lane.title,
        text: lane.text,
        brief: lane.brief,
        priority: lane.priority,
        specVersion: lane.specVersion,
        requirementIds: JSON.parse(JSON.stringify(lane.requirementIds || [])),
        acceptance: lane.acceptance,
        acceptanceItems: JSON.parse(JSON.stringify(lane.acceptanceItems || [])),
        resultStatus: lane.resultStatus,
        lastOutput: lane.lastOutput,
        lastError: lane.lastError,
        verificationStatus: lane.verificationStatus,
        verification: JSON.parse(JSON.stringify(lane.verification ?? null)),
        verificationHistory: JSON.parse(JSON.stringify(lane.verificationHistory || [])),
        checkpoint: JSON.parse(JSON.stringify(lane.checkpoint ?? null)),
        checkpointHistory: JSON.parse(JSON.stringify(lane.checkpointHistory || [])),
        originUtteranceId: lane.originUtteranceId,
        updatesCount: (lane.updates || []).length,
        createdAt: lane.createdAt,
        startedAt: lane.startedAt,
        endedAt: lane.endedAt,
        runCount: lane.runCount || 0,
        role: lane.role || null,
        route: JSON.parse(JSON.stringify(lane.route || null)),
        contextMode: lane.contextMode || 'auto',
      };
      const reuseCount = (lane.reuseCount || 0) + 1;
      lane.assignmentHistory = [...history, previous].slice(-LIMITS.assignmentsPerLane);
      lane.reuseCount = reuseCount;
      lane.lastReuse = {
        mode: input.contextMode === 'fresh' ? 'fresh' : 'reuse', at, by, count: reuseCount, ownerSessionId: lane.ownerSessionId, ownerName: lane.ownerName,
        fromLaneId: lane.id, previousRound: previous.round, previousResultStatus: previous.resultStatus,
        previousVerificationStatus: previous.verificationStatus, originUtteranceId: typeof input.originUtteranceId === 'string' ? input.originUtteranceId : null,
      };
      lane.title = title;
      lane.text = brief;
      lane.brief = brief;
      if (typeof input.role === 'string' && input.role) lane.role = input.role;
      if (input.route !== undefined) lane.route = input.route && typeof input.route === 'object' ? JSON.parse(JSON.stringify(input.route)) : null;
      if (['auto', 'warm', 'fresh'].includes(input.contextMode)) lane.contextMode = input.contextMode;
      if (typeof input.priority === 'number') lane.priority = input.priority;
      lane.specVersion = specVersion || null;
      lane.requirementIds = requirementIds;
      lane.acceptance = acceptance;
      lane.acceptanceItems = acceptanceItems;
      lane.originUtteranceId = typeof input.originUtteranceId === 'string' ? input.originUtteranceId : null;
      lane.status = 'running';
      lane.parkReason = null;
      lane.startedAt = at;
      lane.endedAt = null;
      // A fresh context is a new child activation, which increments runCount
      // in startLane when the host accepts it. Warm reuse increments here.
      lane.runCount = input.contextMode === 'fresh' ? (lane.runCount || 0) : (lane.runCount || 0) + 1;
      lane.budgetStop = null;
      lane.lastOutput = '';
      lane.lastError = '';
      lane.resultStatus = null;
      lane.verificationStatus = 'pending';
      lane.verification = null;
      lane.checkpoint = null;
      lane.relayRequested = null;
      lane.updatedAt = at;
      commit(workspace, state, 'lane_reused', `${lane.id} 复用原员工 ${lane.ownerName}（${lane.ownerSessionId}）承接新任务切片「${title}」，不新建员工（第 ${reuseCount} 次复用）`, by);
      return { state, lane, previous, reuse: lane.lastReuse };
    },

    noteLaneReuse(workspace, rawId, info = {}) {
      const state = load(workspace);
      const lane = state.lanes.find((l) => l.id === rawId);
      if (!lane) fail('NOT_FOUND', `找不到任务 ${clip(oneLine(rawId), 40)}`);
      if (lane.kind !== 'work') fail('NOT_REUSABLE', `${lane.id} 是只读集成任务，不能按原员工续派归档`);
      if (lane.status !== 'done') fail('NOT_IDLE', `${lane.id} 当前不在已完成空闲状态，不能把新的续派记作复用`);
      if (!lane.ownerSessionId || !lane.ownerName) fail('NO_WORKER', `${lane.id} 没有可唤醒的原员工，不能按复用续派`);
      const at = iso(now);
      const reuseCount = (lane.reuseCount || 0) + 1;
      const previousRound = info.previousRound || Math.max(1, (lane.runCount || 1) - 1);
      // An update to a finished worker starts a new turn on that same child.
      // Preserve the old acceptance, result and handoff as history before the
      // current round becomes pending again; otherwise the next verification
      // would silently replace the only copy of the previous acceptance.
      const previous = {
        round: previousRound,
        archivedAt: at,
        title: lane.title,
        text: lane.text,
        brief: lane.brief,
        priority: lane.priority,
        specVersion: lane.specVersion,
        requirementIds: JSON.parse(JSON.stringify(lane.requirementIds || [])),
        acceptance: lane.acceptance,
        acceptanceItems: JSON.parse(JSON.stringify(lane.acceptanceItems || [])),
        resultStatus: lane.resultStatus,
        lastOutput: lane.lastOutput,
        lastError: lane.lastError,
        verificationStatus: lane.verificationStatus,
        verification: JSON.parse(JSON.stringify(lane.verification ?? null)),
        verificationHistory: JSON.parse(JSON.stringify(lane.verificationHistory || [])),
        checkpoint: JSON.parse(JSON.stringify(lane.checkpoint ?? null)),
        checkpointHistory: JSON.parse(JSON.stringify(lane.checkpointHistory || [])),
        originUtteranceId: lane.originUtteranceId,
        updatesCount: (lane.updates || []).length,
        createdAt: lane.createdAt,
        endedAt: lane.endedAt,
        runCount: previousRound,
      };
      const history = Array.isArray(lane.assignmentHistory) ? lane.assignmentHistory : [];
      lane.assignmentHistory = [...history, previous].slice(-LIMITS.assignmentsPerLane);
      lane.reuseCount = reuseCount;
      lane.lastReuse = {
        mode: info.mode === 'update' ? 'update' : 'reuse', at, by: info.by || { role: 'agent', name: '主会话' },
        count: reuseCount, ownerSessionId: lane.ownerSessionId, ownerName: lane.ownerName, fromLaneId: lane.id,
        previousRound, previousResultStatus: previous.resultStatus,
        previousVerificationStatus: previous.verificationStatus, updateId: info.updateId || null,
        utteranceId: info.utteranceId || null,
      };
      lane.resultStatus = null;
      lane.lastOutput = '';
      lane.lastError = '';
      lane.endedAt = null;
      lane.verificationStatus = 'pending';
      lane.verification = null;
      lane.checkpoint = null;
      lane.relayRequested = null;
      lane.updatedAt = at;
      const how = lane.lastReuse.mode === 'update' ? '按主会话的补充指示继续处理' : '承接新的任务切片';
      commit(workspace, state, 'lane_reused', `${lane.id} 复用原员工 ${lane.ownerName}（${lane.ownerSessionId}）${how}，不新建员工（第 ${reuseCount} 次复用）`, lane.lastReuse.by);
      return { state, lane, previous, reuse: lane.lastReuse };
    },

    patchLane(workspace, rawId, patch = {}, eventText) {
      const state = load(workspace);
      const lane = state.lanes.find((l) => l.id === rawId);
      if (!lane) fail('NOT_FOUND', `找不到任务 ${clip(oneLine(rawId), 40)}`);
      // Cancellation is a one-way terminal transition. Late results, retries
      // and even a startActivation promise that settles after the user's stop
      // must not turn a cancelling/cancelled lane back into live work.
      if (lane.status === 'cancelling' || lane.status === 'cancelled') return { state, lane };
      const allowed = ['status', 'parkReason', 'ownerSessionId', 'ownerName', 'startedAt', 'endedAt', 'lastOutput', 'lastError', 'runCount', 'cancelReason', 'acceptance', 'requirementIds', 'specVersion', 'verificationStatus', 'verification', 'verificationHistory', 'resultStatus', 'role', 'route', 'contextMode', 'budgetStop'];
      let changed = false;
      for (const key of allowed) {
        if (patch[key] === undefined) continue;
        if (lane[key] !== patch[key]) {
          if (key === 'verification' && lane.verification) lane.verificationHistory = archiveVerification(lane);
          lane[key] = patch[key];
          changed = true;
        }
      }
      if (!changed) return { state, lane };
      if (lane.status === 'running' && !patch.startedAt) lane.startedAt = iso(now);
      lane.updatedAt = iso(now);
      commit(workspace, state, 'lane_status', eventText || `${lane.id} ${LANE_STATUSES[lane.status] ?? lane.status}：${lane.title}`, null);
      return { state, lane };
    },

    /**
     * Reconcile item evidence against the current design. Only changed
     * requirement/criterion fingerprints invalidate checks; prior evidence is
     * retained in place. Legacy lanes still use their whole-task acceptance.
     */
    reconcileAcceptance(workspace, spec, { touched = [], why = '', by: rawBy } = {}) {
      const state = load(workspace);
      const at = iso(now);
      const by = normalizeBy(rawBy || { role: 'system', name: '共驾台' });
      const changedIds = touched instanceof Set ? touched : new Set(touched || []);
      const stale = [];
      const staleItems = [];
      let changed = false;
      for (const lane of state.lanes) {
        if (lane.status === 'cancelled' || lane.status === 'cancelling') continue;
        if (Array.isArray(lane.acceptanceItems) && lane.acceptanceItems.length) {
          const result = reconcileLane(lane, spec, { at, by });
          if (result.staleItems.length) {
            if (!stale.includes(lane.id)) stale.push(lane.id);
            for (const check of result.staleItems) staleItems.push({ laneId: lane.id, itemId: check.itemId, requirementId: check.requirementId || null, reason: check.invalidated.reason, fromSpec: check.basis?.specVersion || null, toSpec: spec.id });
          }
          if (lane.verificationStatus !== result.status) {
            lane.verificationStatus = result.status;
            changed = true;
          }
          if (result.status === 'stale' && lane.resultStatus === 'accepted') {
            lane.resultStatus = 'needs_regression';
            changed = true;
          }
          if (result.changed) changed = true;
          continue;
        }
        // Legacy lanes have no structured items: changing any bound requirement
        // invalidates their single prior verdict, but preserves its evidence.
        const prior = lane.verification;
        if (prior && !prior.invalidated && ['accepted', 'rejected'].includes(lane.verificationStatus)
          && (lane.requirementIds || []).some((id) => changedIds.has(id))) {
          lane.verification = {
            ...prior,
            invalidated: { at, by, reason: 'requirement_changed', bySpecVersion: spec.id },
          };
          lane.verificationStatus = 'stale';
          if (lane.resultStatus === 'accepted') lane.resultStatus = 'needs_regression';
          if (!stale.includes(lane.id)) stale.push(lane.id);
          changed = true;
        }
      }
      if (changed) commit(workspace, state, 'acceptance_reconciled', `${spec.id} 修订后核对验收依据：${staleItems.length ? `${staleItems.length} 项验收证据失效${why ? `（${why}）` : ''}` : '有效证据保持不变，旧证据未清空'}`, by);
      return { state, changed, stale, staleItems };
    },

    addLaneUpdate(workspace, rawId, rawText, rawBy) {
      const by = normalizeBy(rawBy);
      const text = requireText(rawText, '补充指示', LIMITS.utterance);
      const state = load(workspace);
      const lane = state.lanes.find((l) => l.id === rawId);
      if (!lane) fail('NOT_FOUND', `找不到任务 ${clip(oneLine(rawId), 40)}`);
      if (lane.status === 'cancelled' || lane.status === 'cancelling') {
        fail('LANE_CANCELLED', `${lane.id} ${lane.status === 'cancelling' ? '正在取消' : '已取消'}，不能再向它追加执行指示`);
      }
      const update = { id: `${lane.id}-u${lane.updates.length + 1}`, text, by, at: iso(now), delivered: false };
      lane.updates.push(update);
      lane.updatedAt = update.at;
      commit(workspace, state, 'lane_updated', `给 ${lane.id} 的新指示：${text}`, by);
      return { state, lane, update };
    },

    markLaneUpdateDelivered(workspace, laneId, updateId) {
      const state = load(workspace);
      const lane = state.lanes.find((l) => l.id === laneId);
      const update = lane?.updates?.find((u) => u.id === updateId);
      if (!update || update.delivered === true) return { state, lane, changed: false };
      update.delivered = true;
      update.deliveredAt = iso(now);
      lane.updatedAt = update.deliveredAt;
      commit(workspace, state, null, null, null);
      return { state, lane, changed: true };
    },

    // Structured working memory for long-running lanes. This is deliberately
    // small, factual, and owned by the executing child; old versions are kept
    // in checkpointHistory so a handoff never destroys the previous notes.
    addLaneCheckpoint(workspace, rawId, input = {}, rawBy) {
      const by = normalizeBy({ ...rawBy, role: 'agent' });
      const summary = requireText(input.summary, '阶段摘要', LIMITS.checkpointSummary);
      const verified = optionalText(input.verified, '已验证事实', LIMITS.checkpointVerified);
      const open = optionalText(input.open, '未决问题与风险', LIMITS.checkpointOpen);
      const next = optionalText(input.next, '下一步', LIMITS.checkpointNext);
      const state = load(workspace);
      const lane = state.lanes.find((l) => l.id === rawId);
      if (!lane) fail('NOT_FOUND', `找不到任务 ${clip(oneLine(rawId), 40)}`);
      if (!['running', 'parked', 'failed'].includes(lane.status)) {
        fail('NOT_RUNNING', `${lane.id} 当前不在执行中，不能记录阶段交接点`);
      }
      const history = Array.isArray(lane.checkpointHistory) ? lane.checkpointHistory : [];
      // Reused assignments keep the child but archive the old active
      // checkpoint. Revision numbers stay monotonic across those assignments.
      const revision = Math.max(lane.checkpoint?.revision || 0, ...history.map((c) => c.revision || 0)) + 1;
      const at = iso(now);
      const checkpoint = {
        revision,
        summary,
        verified,
        open,
        next,
        at,
        by,
        ownerSessionId: lane.ownerSessionId || by.sessionId || null,
        runCount: lane.runCount || 0,
        updatesSeen: (lane.updates || []).length,
      };
      lane.checkpointHistory = [...history, checkpoint].slice(-LIMITS.checkpointsPerLane);
      lane.checkpoint = checkpoint;
      lane.updatedAt = at;
      commit(workspace, state, 'lane_checkpoint', `${lane.id} 记录了第 ${revision} 版阶段交接点：${clip(oneLine(summary), 120)}`, by);
      return { state, lane, checkpoint };
    },

    requestLaneRelay(workspace, rawId, rawBy) {
      const by = normalizeBy({ ...rawBy, role: 'agent' });
      const state = load(workspace);
      const lane = state.lanes.find((l) => l.id === rawId);
      if (!lane) fail('NOT_FOUND', `找不到任务 ${clip(oneLine(rawId), 40)}`);
      if (!lane.checkpoint) fail('CHECKPOINT_REQUIRED', '交接前请先调用 codrive_lane action=checkpoint 保存阶段摘要、已验证事实、遗留问题与下一步');
      if (lane.relayRequested) return { state, lane, unchanged: true };
      const at = iso(now);
      lane.relayRequested = { at, by, fromSessionId: lane.ownerSessionId || null, fromRunCount: lane.runCount || 0 };
      lane.updatedAt = at;
      commit(workspace, state, 'lane_relay_requested', `${lane.id} 申请全新执行者接力（交接点 v${lane.checkpoint.revision}）`, by);
      return { state, lane, unchanged: false };
    },

    clearLaneRelay(workspace, rawId, eventText) {
      const state = load(workspace);
      const lane = state.lanes.find((l) => l.id === rawId);
      if (!lane) fail('NOT_FOUND', `找不到任务 ${clip(oneLine(rawId), 40)}`);
      if (!lane.relayRequested) return { state, lane, changed: false };
      lane.relayRequested = null;
      lane.updatedAt = iso(now);
      commit(workspace, state, 'lane_relayed', eventText || `${lane.id} 已由全新执行者接力，保留原任务与交接点`, null);
      return { state, lane, changed: true };
    },

    setLanePriority(workspace, rawId, rawPriority, rawBy) {
      if (!Number.isInteger(rawPriority) || rawPriority < 1 || rawPriority > 9) fail('INVALID_PRIORITY', '优先级必须是 1–9 的整数（1 最高）');
      const by = normalizeBy(rawBy);
      const state = load(workspace);
      const lane = state.lanes.find((l) => l.id === rawId);
      if (!lane) fail('NOT_FOUND', `找不到任务 ${clip(oneLine(rawId), 40)}`);
      if (lane.priority === rawPriority) return { state, lane };
      const previous = lane.priority;
      lane.priority = rawPriority;
      lane.updatedAt = iso(now);
      commit(workspace, state, 'lane_priority', `${lane.id} 优先级从 P${previous} 改为 P${rawPriority}`, by);
      return { state, lane };
    },

    // A parked dependency lane can only be woken by the scheduler; a manually
    // paused or vetoed lane waits for an explicit user/coordinator action.
    addLanePark(workspace, rawId, reason, rawText) {
      const state = load(workspace);
      const lane = state.lanes.find((l) => l.id === rawId);
      if (!lane) fail('NOT_FOUND', `找不到任务 ${clip(oneLine(rawId), 40)}`);
      lane.status = 'parked';
      lane.parkReason = reason || 'manual';
      lane.updatedAt = iso(now);
      if (rawText) lane.parkNote = requireText(rawText, '挂起原因', LIMITS.rationale);
      commit(workspace, state, 'lane_parked', `${lane.id} 已挂起：${lane.title}${rawText ? `（${clip(oneLine(rawText), 80)}）` : ''}`, null);
      return { state, lane };
    },

    // Cancellation is an acknowledged host operation, not a metadata toggle.
    // `cancelling` means the stop request was sent but settlement has not yet
    // confirmed that the employee stopped. Only `confirmLaneCancel` may enter
    // the terminal `cancelled` state, and it also records which employee was
    // stopped. Runtime/CAS failures stay visibly retryable in `cancelling`
    // with `cancellation.state === 'failed'`.
    requestLaneCancel(workspace, rawId, input = {}, rawBy) {
      const by = normalizeBy(rawBy || input.by || { role: 'human', name: '用户' });
      const reason = optionalText(input.reason, '取消原因', LIMITS.rationale) || '用户要求取消';
      const source = typeof input.source === 'string' && input.source.trim() ? input.source.trim().slice(0, 60) : 'manual';
      const state = load(workspace);
      const lane = state.lanes.find((l) => l.id === rawId);
      if (!lane) fail('NOT_FOUND', `找不到任务 ${clip(oneLine(rawId), 40)}`);
      if (lane.status === 'done') fail('ALREADY_COMPLETED', `${lane.id} 已完成，不能按取消处理`);
      if (lane.status === 'cancelled') return { state, lane, unchanged: true };
      if (lane.status === 'cancelling' && lane.cancellation?.state !== 'failed') return { state, lane, unchanged: true };
      const at = iso(now);
      const previous = lane.cancellation || {};
      lane.status = 'cancelling';
      lane.parkReason = null;
      lane.cancelReason = reason;
      lane.endedAt = null;
      lane.cancellation = {
        state: 'pending',
        source,
        reason,
        requestedBy: by,
        requestedAt: at,
        ownerSessionId: lane.ownerSessionId || null,
        ownerName: lane.ownerName || null,
        attempts: (previous.attempts || 0) + 1,
        error: '',
        confirmedAt: null,
        confirmedBy: null,
        stopReason: null,
      };
      lane.updatedAt = at;
      commit(workspace, state, 'lane_cancel_requested', `${lane.id} 正在取消：${lane.title}（${reason}）`, by);
      return { state, lane };
    },

    failLaneCancel(workspace, rawId, error, rawBy) {
      const state = load(workspace);
      const lane = state.lanes.find((l) => l.id === rawId);
      if (!lane) fail('NOT_FOUND', `找不到任务 ${clip(oneLine(rawId), 40)}`);
      if (lane.status !== 'cancelling' || lane.cancellation?.state === 'confirmed') return { state, lane, changed: false };
      const message = optionalText(String(error ?? ''), '取消错误', LIMITS.rationale) || '宿主未确认取消';
      const at = iso(now);
      lane.cancellation = { ...lane.cancellation, state: 'failed', error: message };
      lane.lastError = `取消失败：${message}`;
      lane.updatedAt = at;
      commit(workspace, state, 'lane_cancel_failed', `${lane.id} 取消失败（可重试）：${message}`, rawBy || lane.cancellation.requestedBy || null);
      return { state, lane, changed: true };
    },

    // startActivation may accept a child only after the user already pressed
    // Cancel. Bind that late-arriving, real host handle to the pending stop so
    // the runtime interrupt can target it. This changes no terminal state.
    bindLaneCancelOwner(workspace, rawId, rawInput = {}) {
      const state = load(workspace);
      const lane = state.lanes.find((l) => l.id === rawId);
      if (!lane) fail('NOT_FOUND', `找不到任务 ${clip(oneLine(rawId), 40)}`);
      if (lane.status !== 'cancelling') return { state, lane, changed: false };
      const ownerSessionId = typeof rawInput.ownerSessionId === 'string' ? rawInput.ownerSessionId.trim() : '';
      if (!ownerSessionId) return { state, lane, changed: false };
      const ownerName = typeof rawInput.ownerName === 'string' && rawInput.ownerName.trim() ? rawInput.ownerName.trim() : ownerSessionId;
      const at = iso(now);
      lane.ownerSessionId = ownerSessionId;
      lane.ownerName = ownerName;
      lane.cancellation = {
        ...(lane.cancellation || {}),
        ownerSessionId,
        ownerName,
        lateWorkerBoundAt: at,
      };
      lane.updatedAt = at;
      commit(workspace, state, 'lane_cancel_worker_bound', `${lane.id} 取消等待期间收到迟到的员工 ${ownerName}（${ownerSessionId}），立即向宿主发出停止请求`, { role: 'human', name: '用户' });
      return { state, lane, changed: true };
    },

    confirmLaneCancel(workspace, rawId, { stopReason = null, confirmedBy = 'host_settlement' } = {}, rawBy) {
      const state = load(workspace);
      const lane = state.lanes.find((l) => l.id === rawId);
      if (!lane) fail('NOT_FOUND', `找不到任务 ${clip(oneLine(rawId), 40)}`);
      if (lane.status === 'cancelled') return { state, lane, unchanged: true };
      if (lane.status !== 'cancelling') return { state, lane, unchanged: true };
      const at = iso(now);
      const cancellation = lane.cancellation || {};
      const ownerSessionId = cancellation.ownerSessionId || lane.ownerSessionId || null;
      const ownerName = cancellation.ownerName || lane.ownerName || null;
      lane.status = 'cancelled';
      lane.resultStatus = 'cancelled';
      lane.parkReason = null;
      lane.lastError = '';
      lane.endedAt = at;
      lane.updatedAt = at;
      lane.cancellation = {
        ...cancellation,
        state: 'confirmed',
        error: '',
        confirmedAt: at,
        confirmedBy: typeof confirmedBy === 'string' ? confirmedBy.slice(0, 60) : 'host_settlement',
        stopReason: typeof stopReason === 'string' ? stopReason.slice(0, 100) : null,
      };
      const stopped = ownerSessionId ? `；员工 ${ownerName || '执行者'}（${ownerSessionId}）已停止` : '；没有需要停止的员工';
      commit(workspace, state, 'lane_cancelled', `已取消 ${lane.id}：${lane.title}${lane.cancelReason ? `（${lane.cancelReason}）` : ''}${stopped}`, rawBy || cancellation.requestedBy || null);
      return { state, lane };
    },

    /** Persist why a recognized human stop request was deliberately not applied. */
    noteCancelNotice(workspace, type, text, rawBy = { role: 'human', name: '用户' }) {
      const state = load(workspace);
      const at = iso(now);
      state.updatedAt = at;
      commit(workspace, state, String(type || 'cancel_intent_not_acted'), clip(oneLine(text), LIMITS.rationale), rawBy);
      return state;
    },

    vetoLane(workspace, rawId, reason, rawBy) {
      // Compatibility helper for direct core callers. The plugin always uses
      // requestLaneCancel -> real host settlement -> confirmLaneCancel instead.
      const by = normalizeBy(rawBy);
      const requested = this.requestLaneCancel(workspace, rawId, { reason: reason || '用户要求取消', source: 'veto' }, by);
      if (requested.lane.status !== 'cancelling') return requested;
      return this.confirmLaneCancel(workspace, rawId, { confirmedBy: 'core_only' }, by);
    },

    resumeLane(workspace, rawId, rawBy) {
      const by = normalizeBy(rawBy);
      const state = load(workspace);
      const lane = state.lanes.find((l) => l.id === rawId);
      if (!lane) fail('NOT_FOUND', `找不到任务 ${clip(oneLine(rawId), 40)}`);
      if (lane.status === 'running' || lane.status === 'ready') return { state, lane, unchanged: true };
      if (lane.status === 'done' || lane.status === 'cancelling' || lane.status === 'cancelled') {
        fail('LANE_TERMINAL', `${lane.id} 当前为「${LANE_STATUSES[lane.status]}」，不能恢复执行`);
      }
      if (lane.status === 'parked' && lane.parkReason === 'dependency') {
        const pending = lane.dependsOn.filter((dep) => state.lanes.find((l) => l.id === dep)?.status !== 'done');
        if (pending.length) return { state, lane, blockedBy: pending };
      }
      // Budget exhaustion is not a successful pause and not a free retry. Only
      // an explicit budget grant overrides it via grantLaneBudget below.
      if (lane.status === 'parked' && lane.parkReason === 'budget') {
        fail('BUDGET_EXHAUSTED', `${lane.id} 因费用/循环硬边界挂起，必须由用户显式追加预算后才能恢复；暂停不等于成功，也不会自动重试`);
      }
      lane.status = 'ready';
      lane.parkReason = null;
      lane.cancelReason = '';
      lane.cancellation = null;
      lane.lastError = '';
      lane.updatedAt = iso(now);
      commit(workspace, state, 'lane_resumed', `${lane.id} 继续推进：${lane.title}`, by);
      return { state, lane };
    },

    advanceLanes(workspace) {
      const state = load(workspace);
      const ready = [];
      for (const lane of state.lanes) {
        if (lane.status !== 'parked' || lane.parkReason !== 'dependency') continue;
        const waiting = lane.dependsOn.filter((dep) => state.lanes.find((l) => l.id === dep)?.status !== 'done');
        if (waiting.length === 0) {
          lane.status = 'ready';
          lane.parkReason = null;
          lane.updatedAt = iso(now);
          ready.push(lane.id);
        }
      }
      if (ready.length) commit(workspace, state, 'lanes_unlocked', `依赖已满足，自动解锁：${ready.join('、')}`, null);
      return { state, ready };
    },

    // ── Natural-language interjections. Raw text is immutable evidence; ──
    // the router only chooses a target, it never edits what the human said.
    addUtterance(workspace, rawText, rawBy, options = {}) {
      const text = requireText(rawText, '想说的话', LIMITS.utterance);
      const by = normalizeBy({ ...rawBy, role: 'human' });
      const state = load(workspace);
      const messageId = typeof options.messageId === 'string' && options.messageId.trim() ? options.messageId.trim().slice(0, 200) : null;
      if (messageId) {
        const known = state.utterances.find((u) => u.messageId === messageId);
        if (known) return { state, utterance: known, duplicate: true };
      }
      let id = typeof options.id === 'string' && /^u-[1-9]\d*$/.test(options.id) ? options.id : null;
      if (!id) {
        let n = Math.max(Number(state.counters.u) || 0, ...state.utterances.map((u) => Number(/^u-(\d+)$/.exec(u.id)?.[1] || 0))) + 1;
        while (state.utterances.some((u) => u.id === `u-${n}`)) n += 1;
        id = `u-${n}`;
      }
      if (state.utterances.some((u) => u.id === id)) {
        const old = state.utterances.find((u) => u.id === id);
        if (old.text === text && (!messageId || old.messageId === messageId)) return { state, utterance: old, duplicate: true };
        fail('INVALID_ID', `原话编号 ${id} 已存在且内容不同，拒绝覆盖`);
      }
      const number = Number(/^u-(\d+)$/.exec(id)[1]);
      state.counters.u = Math.max(Number(state.counters.u) || 0, number);
      const utterance = {
        id,
        text,
        by,
        rootSessionId: typeof rawBy?.sessionId === 'string' ? rawBy.sessionId : null,
        at: typeof options.at === 'string' && !Number.isNaN(Date.parse(options.at)) ? new Date(options.at).toISOString() : iso(now),
        status: 'received',
        routerSessionId: null,
        dispatches: [],
        note: '',
        ...(messageId ? { messageId } : {}),
        ...(typeof options.origin === 'string' && options.origin ? { origin: options.origin } : {}),
        ...(Number.isInteger(options.hostSeq) ? { hostSeq: options.hostSeq } : {}),
      };
      state.utterances.push(utterance);
      while (state.utterances.length > MAX_UTTERANCES) state.utterances.shift();
      commit(workspace, state, 'utterance', `你提出：${text}`, by);
      return { state, utterance, duplicate: false };
    },

    // Mirror canonical journal raw rows into the board in one atomic write.
    // Existing board utterances keep routing/dispatch status; only host
    // provenance links are added. No raw text is overwritten.
    syncUtterances(workspace, rawRows = []) {
      const state = load(workspace);
      let added = 0; let linked = 0; let changed = false;
      for (const row of Array.isArray(rawRows) ? rawRows : []) {
        if (!row || typeof row.id !== 'string' || !/^u-[1-9]\d*$/.test(row.id) || typeof row.text !== 'string') continue;
        const existing = state.utterances.find((u) => u.id === row.id) || (row.messageId ? state.utterances.find((u) => u.messageId === row.messageId) : null);
        if (existing) {
          for (const key of ['messageId', 'origin', 'hostSeq']) {
            if (row[key] !== undefined && existing[key] !== row[key]) { existing[key] = row[key]; linked += 1; changed = true; }
          }
          continue;
        }
        const meta = {};
        for (const key of ['messageId', 'origin', 'hostSeq']) if (row[key] !== undefined) meta[key] = row[key];
        state.utterances.push({
          id: row.id, text: row.text, by: normalizeBy(row.by?.role === 'human' ? row.by : { ...(row.by || {}), role: 'human', name: row.by?.name || '用户' }),
          rootSessionId: typeof row.sessionId === 'string' && row.sessionId ? row.sessionId : (row.rootSessionId || null),
          at: row.at || iso(now), status: row.status || 'received', routerSessionId: null, dispatches: [], note: '', ...meta,
        });
        const number = Number(/^u-(\d+)$/.exec(row.id)[1]);
        state.counters.u = Math.max(Number(state.counters.u) || 0, number);
        added += 1; changed = true;
      }
      if (changed) {
        state.utterances.sort((a, b) => Number(/^u-(\d+)$/.exec(a.id)?.[1] || 0) - Number(/^u-(\d+)$/.exec(b.id)?.[1] || 0));
        while (state.utterances.length > MAX_UTTERANCES) state.utterances.shift();
        commit(workspace, state, 'utterance_sync', `原话账本同步：补充 ${added} 条可追溯原话，关联 ${linked} 项来源（原文与既有状态保留）`, null);
      }
      return { state, changed, added, linked };
    },

    setUtteranceRouting(workspace, rawId, patch = {}) {
      const state = load(workspace);
      const utterance = state.utterances.find((u) => u.id === rawId);
      if (!utterance) fail('NOT_FOUND', `找不到输入 ${clip(oneLine(rawId), 40)}`);
      if (patch.status !== undefined) utterance.status = patch.status;
      if (patch.routerSessionId !== undefined) utterance.routerSessionId = patch.routerSessionId;
      if (patch.note !== undefined) utterance.note = clip(oneLine(patch.note), 240);
      commit(workspace, state, null, null, null);
      return { state, utterance };
    },

    recordDispatch(workspace, rawId, action, laneId, detail = '') {
      const state = load(workspace);
      const utterance = state.utterances.find((u) => u.id === rawId);
      if (!utterance) fail('NOT_FOUND', `找不到输入 ${clip(oneLine(rawId), 40)}`);
      utterance.dispatches.push({ at: iso(now), action, laneId: laneId || null, detail: clip(oneLine(detail), 160) });
      commit(workspace, state, null, null, null);
      return { state, utterance };
    },

    finishUtterance(workspace, rawId, status, note = '') {
      const state = load(workspace);
      const utterance = state.utterances.find((u) => u.id === rawId);
      if (!utterance) fail('NOT_FOUND', `找不到输入 ${clip(oneLine(rawId), 40)}`);
      utterance.status = status;
      utterance.note = clip(oneLine(note), 240);
      utterance.finishedAt = iso(now);
      commit(workspace, state, 'utterance_routed', `${utterance.id} ${status === 'routed' ? '已分派' : status === 'fallback' ? '已按默认规则分派' : '分派失败'}：${note || utterance.text}`, null);
      return { state, utterance };
    },

    ask(workspace, input = {}, rawBy) {
      const by = normalizeBy(rawBy);
      const question = requireText(input.question, '问题', LIMITS.question);
      const context = optionalText(input.context, '背景', LIMITS.context);
      const rationale = optionalText(input.rationale, '推荐理由', LIMITS.rationale);
      const risk = input.risk === undefined || input.risk === null || input.risk === '' ? 'medium' : input.risk;
      if (!RISKS.includes(risk)) fail('INVALID_RISK', 'risk 必须是 low / medium / high');
      if (input.reversible !== undefined && typeof input.reversible !== 'boolean') {
        fail('INVALID_FIELD', 'reversible 必须是布尔值');
      }
      const reversible = input.reversible === true;
      const impact = input.impact === undefined || input.impact === null ? 0 : input.impact;
      if (!Number.isInteger(impact) || impact < 0 || impact > 50) {
        fail('INVALID_FIELD', 'impact 必须是 0–50 的整数，表示这个决定会阻塞多少个下游分支');
      }
      if (!Array.isArray(input.options) || input.options.length < 2) fail('INVALID_OPTIONS', '至少提供 2 个选项（2–8 个）');
      if (input.options.length > 8) fail('INVALID_OPTIONS', '最多提供 8 个选项');
      const options = [];
      input.options.forEach((raw, i) => {
        const obj = typeof raw === 'string' ? { label: raw } : raw;
        if (!obj || typeof obj !== 'object') fail('INVALID_OPTIONS', `第 ${i + 1} 个选项格式不正确`);
        const label = requireText(obj.label, `选项 ${i + 1} 的名称`, LIMITS.optionLabel);
        const description = optionalText(obj.description, `选项 ${i + 1} 的说明`, LIMITS.optionDescription);
        if (options.some((o) => o.label.toLowerCase() === label.toLowerCase())) {
          fail('INVALID_OPTIONS', `选项名称重复：${label}`);
        }
        options.push({ id: String.fromCharCode(97 + options.length), label, description });
      });
      let recommended = null;
      if (input.recommended !== undefined && input.recommended !== null && String(input.recommended).trim() !== '') {
        const wanted = String(input.recommended).trim().toLowerCase();
        const hit =
          options.find((o) => o.id === wanted) ??
          options.find((o) => o.label.toLowerCase() === wanted) ??
          options.find((o) => o.label.toLowerCase().startsWith(wanted));
        if (!hit) fail('INVALID_RECOMMENDATION', 'recommended 必须是某个选项的 id（a/b/c…）或名称');
        recommended = hit.id;
      }

      const state = load(workspace);
      const norm = question.toLowerCase().replace(/\s+/g, ' ');
      const signature = options.map((o) => o.label.toLowerCase()).join('\u0001');
      const duplicate = state.questions.find(
        (q) =>
          q.status === 'open' &&
          q.question.toLowerCase().replace(/\s+/g, ' ') === norm &&
          q.options.map((o) => o.label.toLowerCase()).join('\u0001') === signature,
      );
      if (duplicate) return { state, question: duplicate, deduped: true };
      if (state.questions.filter((q) => q.status === 'open').length >= MAX_QUESTIONS) {
        fail('LIMIT_REACHED', '待用户拍板的问题过多，请先处理或撤回部分请求');
      }
      state.counters.q += 1;
      const record = {
        id: `q-${state.counters.q}`,
        question,
        context,
        options,
        recommended,
        rationale,
        risk,
        reversible,
        impact,
        status: 'open',
        by,
        createdAt: iso(now),
      };
      state.questions.push(record);
      commit(workspace, state, 'question_asked', `${record.id} 待用户拍板：${question}`, by);
      // Only the user's persisted, explicit auto policy can bypass waiting.
      // Idle time, approval history and model confidence are never inputs.
      if (state.policy.mode === 'auto' && record.recommended) {
        const option = record.options.find((o) => o.id === record.recommended);
        const entry = answerState(workspace, state, record, option, '', normalizeBy({ role: 'agent', name: '自动放行' }), { auto: true });
        return { state, question: record, deduped: false, autoResolved: true, entry };
      }
      return { state, question: record, deduped: false, autoResolved: false };
    },

    cancelQuestion(workspace, rawId, rawBy) {
      const by = normalizeBy(rawBy);
      const state = load(workspace);
      const question = findQuestion(state, typeof rawId === 'string' ? rawId.trim() : '');
      if (question.status !== 'open') fail('NOT_OPEN', `${question.id} 已经${question.status === 'answered' ? '被用户答复' : '取消'}，不能撤回`);
      question.status = 'cancelled';
      question.cancelledAt = iso(now);
      question.cancelledBy = by;
      commit(workspace, state, 'question_cancelled', `${question.id} 已撤回：${question.question}`, by);
      return { state, question };
    },

    answerQuestion(workspace, rawId, rawOptionId, rawComment, rawBy = { role: 'human', name: '用户' }) {
      const by = normalizeBy({ ...rawBy, role: 'human' });
      const state = load(workspace);
      const question = findQuestion(state, typeof rawId === 'string' ? rawId.trim() : '');
      if (question.status !== 'open') fail('NOT_OPEN', `${question.id} 已经${question.status === 'answered' ? '答复' : '取消'}过了`);
      const option = question.options.find((o) => o.id === rawOptionId);
      if (!option) fail('INVALID_OPTION', '请选择一个有效的选项');
      if (rawComment !== undefined && rawComment !== null && typeof rawComment !== 'string') fail('INVALID_FIELD', '补充说明必须是文本');
      const comment = requireTextAllowEmpty(rawComment ?? '', '补充说明', LIMITS.comment);
      const entry = answerState(workspace, state, question, option, comment, by);
      return { state, question, entry };
    },

    markDelivered(workspace, questionId, delivered, deliveryError) {
      const state = load(workspace);
      const question = state.questions.find((q) => q.id === questionId);
      if (!question?.answer) return state;
      question.answer.delivered = delivered === true;
      question.answer.deliveryState = delivered === true ? 'queued' : 'failed';
      question.answer.deliveryUpdatedAt = iso(now);
      if (!delivered && deliveryError) question.answer.deliveryError = clip(oneLine(deliveryError), 160);
      else delete question.answer.deliveryError;
      commit(workspace, state, null, null, null);
      return state;
    },

    /** Agent-facing progress report. Completion claims stop at needs_review. */
    updateProgress(workspace, input, rawBy) {
      const by = normalizeBy(rawBy);
      if (by.role !== 'agent') fail('INVALID_FIELD', '助手进度工具只接受 agent 报告；人工核对请在右侧栏操作');
      const state = load(workspace);
      const at = iso(now);
      let result;
      try { result = applyProgressPlan(state.progress, input, { by, at }); }
      catch (error) { if (error instanceof ProgressError) fail(error.code, error.message); throw error; }
      if (!result.changed) return { state, progress: state.progress, changed: false, message: result.message };
      state.progress = result.progress;
      commit(workspace, state, 'progress', result.message, by);
      return { state, progress: state.progress, changed: true, message: result.message };
    },

    /** Human-only sidebar confirmation or reopen. Never reachable with an agent actor. */
    reviewProgress(workspace, input, rawBy) {
      const by = normalizeBy(rawBy);
      const state = load(workspace);
      const at = iso(now);
      let result;
      try { result = reviewProgressPlan(state.progress, input, { by, at }); }
      catch (error) { if (error instanceof ProgressError) fail(error.code, error.message); throw error; }
      if (!result.changed) return { state, progress: state.progress, changed: false, message: result.message };
      state.progress = result.progress;
      commit(workspace, state, 'progress_reviewed', result.message, by);
      return { state, progress: state.progress, changed: true, message: result.message };
    },
  };
  return store;
}

// ───────────────────────────── Rendering ─────────────────────────────

function entryLine(entry, limit = 170) {
  const rationale = entry.rationale ? `（${clip(oneLine(entry.rationale), 64)}）` : '';
  const draft = entry.confirmation?.status === 'unconfirmed' ? '〔草稿〕' : '';
  return `- [${entry.id}] ${draft}${clip(oneLine(entry.text), limit)}${rationale}`;
}

/** Compact digest retained for compatibility; the host prompt now carries only a tiny pointer and reads the brief on demand. */
export function renderDigest(state) {
  if (!state) return '';
  const entries = (state.entries ?? []).filter((e) => e.status === 'active' && e.confirmation?.status !== 'unconfirmed');
  const lanes = state.lanes ?? [];
  if (!state.goal && entries.length === 0 && lanes.length === 0 && !state.warning) return '';
  const of = (kind) => entries.filter((e) => e.kind === kind);
  const open = (state.questions ?? []).filter((q) => q.status === 'open' && !q.hiddenFromPrompt);
  const base = basename(state.workspace || '') || state.workspace || 'workspace';
  const lines = [`## 共驾台 · 共享简报（工作区：${base} · v${state.version}）`];
  if (state.warning) lines.push(`⚠ ${clip(oneLine(state.warning), 300)}`);
  lines.push(`目标：${state.goal ? clip(oneLine(state.goal.text), 260) : '（尚未设定）'}`);
  const policy = state.policy?.mode === 'auto'
    ? '按推荐自动放行（用户已明确授权，持续有效直到用户改回；带推荐的问题直接采用推荐并继续）'
    : '先询问用户（仅在方向必须由用户决定时提问；可自行验证的自主完成）';
  lines.push(`决策方式：${policy}`);

  const section = (title, kind, max, newestFirst) => {
    const all = of(kind);
    if (!all.length) return;
    const shown = (newestFirst ? [...all].reverse() : all).slice(0, max);
    lines.push(`${title}（${all.length}）：`);
    for (const entry of shown) lines.push(entryLine(entry));
    if (all.length > shown.length) lines.push(`- …另有 ${all.length - shown.length} 条，用 codrive_brief read 查看`);
  };
  section('硬约束', 'constraint', 6, false);
  section('已定决策（最新在前）', 'decision', 5, true);
  section('接口契约', 'contract', 3, false);
  section('产物索引', 'artifact', 5, false);

  if (lanes.length) {
    const activeLanes = lanes.filter((l) => l.status !== 'cancelled');
    const shownLanes = orderedLanes(state).filter((l) => l.status !== 'cancelled').slice(0, 10);
    lines.push(`任务协作（${activeLanes.length} 条，P1 最高，同优先级先创建先启动；用户原话可随时覆盖对应任务）：`);
    for (const lane of shownLanes) {
      const label = LANE_STATUSES[lane.status] ?? lane.status;
      const wait = lane.status === 'parked' && lane.parkReason === 'dependency' ? `，等 ${lane.dependsOn.join('、')}` : '';
      const hand = lane.lastOutput && lane.status === 'done' ? `；结果：${clip(oneLine(lane.lastOutput), 220)}` : '';
      const cp = lane.checkpoint?.next && !['done', 'cancelled'].includes(lane.status) ? `；接力下一步：${clip(oneLine(lane.checkpoint.next), 160)}` : '';
      const reuse = lane.status === 'done' && lane.kind === 'work' && lane.ownerSessionId
        ? `；原员工${lane.ownerName || ''}（${lane.ownerSessionId}）已完成空闲${lane.reuseCount ? `，已复用 ${lane.reuseCount} 次` : ''}，相关新切片优先续派`
        : lane.reuseCount ? `；原员工${lane.ownerName || ''}，已复用 ${lane.reuseCount} 次` : '';
      lines.push(`- [${lane.id}] P${lane.priority} ${label}${wait}｜${clip(oneLine(lane.title), 90)}${hand}${cp}${reuse}`);
    }
    if (activeLanes.length > shownLanes.length) lines.push(`- …另有 ${activeLanes.length - shownLanes.length} 条，见共驾台侧栏`);
  }

  if (open.length) {
    lines.push(`待用户拍板（${open.length}）：`);
    for (const { question: q } of rankQuestions(open).slice(0, 4)) {
      const rec = q.recommended ? q.options?.find((o) => o.id === q.recommended) : null;
      lines.push(`- [${q.id}] ${clip(oneLine(q.question), 100)}${rec ? `（推荐：${clip(oneLine(rec.label), 30)}）` : ''}`);
    }
    if (open.length > 4) lines.push(`- …另有 ${open.length - 4} 条，用 codrive_ask list 查看`);
  }
  lines.push('规则：硬约束不可绕过；已定决策不重复讨论；变化用 codrive_brief 记录；需用户拍板用 codrive_ask，勿代答。用户手写的目标与条目受保护，agent 不能直接改写或移除。');
  return lines.join('\n');
}

function stamp(value) {
  if (!value) return '';
  return String(value).replace('T', ' ').slice(0, 16) + ' UTC';
}
function who(by) {
  if (!by) return '';
  return by.role === 'human' ? '你' : by.name || 'agent';
}
function decisionLine(decision) {
  const parts = [];
  if (decision.background) parts.push(`背景：${decision.background}`);
  if (Array.isArray(decision.alternatives) && decision.alternatives.length) parts.push(`备选方案：${decision.alternatives.join(' / ')}`);
  if (decision.cost) parts.push(`代价 / 后果：${decision.cost}`);
  if (decision.boundary) parts.push(`适用边界：${decision.boundary}`);
  if (Array.isArray(decision.supersedes) && decision.supersedes.length) parts.push(`取代了：${decision.supersedes.join('、')}`);
  return parts.join('｜');
}
function evidenceLines(item) {
  if (!item) return [];
  const lines = [];
  const p = item.provenance || {};
  const origin = PROVENANCE_ORIGINS[p.origin] || '来源未记录';
  const parser = p.origin === 'parser' && p.parser ? `（${p.parser}${p.utteranceId ? ` · ${p.utteranceId}` : ''}）` : '';
  const scope = SCOPES[item.scope]?.label || SCOPES.shared.label;
  const confirmation = CONFIRMATION_STATES[item.confirmation?.status] || CONFIRMATION_STATES.unconfirmed;
  const edit = item.editState === 'human_edited' ? '用户已改写' : item.editState === 'agent_edited' ? 'Agent 改写' : '原文';
  lines.push(`来源：${origin}${parser}｜确认：${confirmation}｜作用域：${scope}｜编辑：${edit}`);
  const quote = item.provenance?.quote;
  if (quote) lines.push(`原话引文：${clip(oneLine(quote), 260)}`);
  if (item.kind === 'decision' && item.decision) lines.push(decisionLine(item.decision));
  if (item.supersededBy) lines.push(`失效：已被 ${item.supersededBy} 取代${item.supersededReason ? `；原因：${item.supersededReason}` : ''}`);
  return lines;
}
function fullQuestion(q) {
  const lines = [`[${q.id}] ${q.question}`];
  if (q.context) lines.push(`  背景：${q.context}`);
  for (const o of q.options) {
    const marks = [o.id === q.recommended ? '推荐' : '', o.id === q.answer?.optionId ? '用户已选' : ''].filter(Boolean);
    lines.push(`  ${o.id}. ${o.label}${marks.length ? `（${marks.join('，')}）` : ''}${o.description ? ` — ${o.description}` : ''}`);
  }
  const meta = [`风险：${q.risk}`, q.reversible ? '可逆' : '不可逆', `提出者：${who(q.by)}`, stamp(q.createdAt)];
  if (q.rationale) meta.push(`推荐理由：${q.rationale}`);
  lines.push(`  ${meta.join('｜')}`);
  if (q.status === 'answered') {
    if (q.answer.auto) lines.push(`  已按用户授权自动采用推荐：${q.answer.optionId}. ${q.answer.label}（${stamp(q.answer.at)}）`);
    else lines.push(`  用户已答：${q.answer.optionId}. ${q.answer.label}${q.answer.comment ? `；补充：${q.answer.comment}` : ''}（${stamp(q.answer.at)}）`);
  } else if (q.status === 'cancelled') {
    lines.push('  状态：已撤回');
  }
  return lines.join('\n');
}

/** Full human/agent-readable brief for the codrive_brief tool. */
export function renderBrief(state, { includeDrafts = false } = {}) {
  const base = basename(state.workspace || '') || state.workspace || 'workspace';
  if (!state.goal && state.entries.length === 0 && state.questions.length === 0 && (state.lanes?.length ?? 0) === 0) {
    const lines = [
      `共驾台 · 共享简报｜工作区：${base}`,
      '当前为空：还没有目标、硬约束、决策或待决问题。',
      '开始协作前建议先用 codrive_brief 的 set_goal 写清目标，用 add 记录约束/决策/契约/产物；需要用户拍板用 codrive_ask。',
    ];
    if (state.warning) lines.splice(1, 0, `⚠ ${state.warning}`);
    return lines.join('\n');
  }
  const active = state.entries.filter((e) => e.status === 'active' && e.confirmation?.status !== 'unconfirmed');
  const drafts = includeDrafts ? state.entries.filter((e) => e.status === 'active' && e.confirmation?.status === 'unconfirmed') : [];
  const retired = state.entries.filter((e) => e.status === 'retired');
  const lines = [`共驾台 · 共享简报｜工作区：${base}｜v${state.version}`];
  if (state.warning) lines.push(`⚠ ${state.warning}`);
  lines.push(`目标：${state.goal ? state.goal.text : '（尚未设定）'}${state.goal ? `（${who(state.goal.by)}，${stamp(state.goal.at)}）` : ''}`);
  if (state.goal) for (const line of evidenceLines(state.goal)) lines.push(`    ${line}`);
  const pol = POLICY_MODES[state.policy?.mode] ?? POLICY_MODES.ask;
  lines.push(`决策方式：${pol.label} — ${pol.hint}${state.policy?.mode === 'auto' && state.policy.confirmedAt ? `（用户于 ${stamp(state.policy.confirmedAt)} 明确授权）` : ''}`);
  for (const kind of KIND_KEYS) {
    const list = active.filter((e) => e.kind === kind);
    if (!list.length) continue;
    lines.push('', `【${KINDS[kind].label}】${list.length} 条`);
    for (const e of list) {
      lines.push(`- [${e.id}] ${e.text}`);
      const meta = [e.rationale ? `理由/补充：${e.rationale}` : '', `${who(e.by)}，${stamp(e.at)}`].filter(Boolean);
      if (meta.length) lines.push(`    ${meta.join('｜')}`);
      for (const line of evidenceLines(e)) lines.push(`    ${line}`);
    }
  }
  if (drafts.length) {
    lines.push('', `【未确认草稿】${drafts.length} 条（不是已生效的共识；仅在明确查看时显示，不要据此当作已授权指令）`);
    for (const e of drafts) lines.push(`- [${e.id}]（${KINDS[e.kind]?.label ?? e.kind}，${who(e.by)}，未经用户确认）${e.text}`);
  }
  const superseded = state.entries.filter((e) => e.status === 'superseded');
  if (superseded.length) {
    lines.push('', `【已失效的决策】${superseded.length} 条`);
    for (const e of superseded) {
      lines.push(`- [${e.id}] ${e.text} → 已被 ${e.supersededBy || '新决策'} 取代${e.supersededReason ? `（${e.supersededReason}）` : ''}`);
      for (const line of evidenceLines(e)) lines.push(`    ${line}`);
    }
  }
  if (retired.length || superseded.length) lines.push('', `已移除 ${retired.length} 条、已失效 ${superseded.length} 条（不再生效，可用 codrive_brief read include_retired=true 查看）`);
  const open = rankQuestions(state.questions).map((row) => row.question);
  lines.push('', `【待用户拍板】${open.length} 条`);
  if (!open.length) lines.push('（无）');
  if (open.length > 1) lines.push(`排序：${QUEUE_POLICY.questions.title}（${QUEUE_POLICY.questions.detail}）`);
  for (const q of open) lines.push(fullQuestion(q));
  const answered = state.questions.filter((q) => q.status === 'answered').slice(-5).reverse();
  if (answered.length) {
    lines.push('', '【最近已答复】');
    for (const q of answered) lines.push(fullQuestion(q));
  }
  const lanes = orderedLanes(state);
  if (lanes.length) {
    lines.push('', `【任务与分支】${lanes.length} 条（P1 最高，同优先级先创建先启动，不抢占运行中；依赖未完成的已真实挂起）`);
    for (const lane of lanes) {
      const wait = lane.status === 'parked' && lane.parkReason === 'dependency' ? `，等待 ${lane.dependsOn.join('、')}` : lane.parkReason ? `（${lane.parkReason}）` : '';
      lines.push(`- [${lane.id}] P${lane.priority} ${LANE_STATUSES[lane.status] ?? lane.status}${wait}｜${lane.title}｜原话：${clip(lane.text, 240)}`);
      const acceptance = summarizeAcceptance(lane);
      if (acceptance.legacy) {
        if (lane.acceptance) lines.push(`    验收条件：${clip(lane.acceptance, 500)}`);
        if (lane.verification?.invalidated) lines.push(`    旧验收证据已失效（${lane.verification.invalidated.bySpecVersion || '新版设计'}）：${clip(lane.verification.evidence || lane.verification.summary, 300)}`);
      } else {
        lines.push(`    逐条验收：${acceptanceStatusLabel(acceptance.status)} · ${acceptance.counts.accepted}/${acceptance.counts.total} 项有效通过${acceptance.counts.stale ? ` · ${acceptance.counts.stale} 项失效` : ''}${acceptance.counts.rejected ? ` · ${acceptance.counts.rejected} 项退回` : ''}${acceptance.counts.pending ? ` · ${acceptance.counts.pending} 项待验收` : ''}`);
        for (const row of acceptance.items) {
          lines.push(`      [${row.id}]${row.requirementId ? ` [${row.requirementId}]` : ' [任务级]'} ${clip(row.text, 320)}｜${acceptanceStatusLabel(row.status)}`);
          if (row.check?.evidence) lines.push(`        证据${row.status === 'stale' ? '（失效前）' : ''}：${clip(row.check.evidence, 260)}`);
          if (row.check?.invalidated) lines.push(`        失效原因：${row.check.invalidated.reason}（${row.check.invalidated.bySpecVersion || '新版设计'}）；旧证据仍可查，需重新验收`);
        }
      }
      if (lane.checkpoint) {
        const cp = lane.checkpoint;
        lines.push(`    交接点 v${cp.revision}（${who(cp.by)}，第 ${cp.runCount || 1} 轮，${stamp(cp.at)}）：${clip(cp.summary, 700)}`);
        if (cp.verified) lines.push(`    交接点自报已实测（尚未人工核验）：${clip(cp.verified, 500)}`);
        if (cp.open) lines.push(`    遗留/风险：${clip(cp.open, 500)}`);
        if (cp.next) lines.push(`    下一步：${clip(cp.next, 300)}`);
      }
      if (lane.lastOutput) lines.push(`    最新结果：${clip(lane.lastOutput, 700)}`);
      if (lane.lastError) lines.push(`    错误：${clip(lane.lastError, 300)}`);
      if (lane.ownerName || lane.ownerSessionId) lines.push(`    原员工：${lane.ownerName || '（未命名）'}（${lane.ownerSessionId || '无会话'}）${lane.reuseCount ? `｜已复用 ${lane.reuseCount} 次（未新建员工）` : ''}`);
      if (lane.lastReuse) lines.push(`    最近复用：${lane.lastReuse.mode === 'update' ? '补充/恢复原任务' : '承接新任务切片'} · ${lane.lastReuse.ownerName} · ${stamp(lane.lastReuse.at)}${lane.lastReuse.mode === 'reuse' ? ` · 此前第 ${lane.lastReuse.previousRound || 1} 轮结果与验收已归档，不替代本次验收` : ''}`);
      const archived = Array.isArray(lane.assignmentHistory) ? lane.assignmentHistory : [];
      if (archived.length) {
        lines.push(`    已归档此前任务 ${archived.length} 项（保留原验收、证据与交接点，仅作历史，不替代当前验收）：`);
        for (const old of archived.slice().reverse()) {
          lines.push(`      · 第 ${old.round} 轮「${clip(old.title, 80)}」｜${old.resultStatus || '未报告结果'}｜验收：${old.verificationStatus}${old.verifiedAt ? '' : ''}｜归档 ${stamp(old.archivedAt)}`);
          if (old.acceptance) lines.push(`        原验收说明：${clip(old.acceptance, 500)}`);
          if (old.verification?.summary) lines.push(`        原验收总结：${clip(old.verification.summary, 400)}`);
          if (old.verification?.evidence) lines.push(`        原验收证据：${clip(old.verification.evidence, 400)}`);
          const oldChecks = old.verification?.checks || [];
          for (const check of oldChecks) lines.push(`        原勾选 [${check.itemId}] ${check.verdict}：${clip(check.evidence, 260)}`);
          if (old.lastOutput) lines.push(`        原结果：${clip(old.lastOutput, 500)}`);
          if (old.lastError) lines.push(`        原错误：${clip(old.lastError, 300)}`);
          if (old.checkpoint) lines.push(`        原交接点 v${old.checkpoint.revision}：${clip(old.checkpoint.summary, 500)}${old.checkpoint.next ? ` → ${clip(old.checkpoint.next, 240)}` : ''}`);
        }
      }
      for (const update of lane.updates ?? []) lines.push(`    用户更新（${update.delivered ? '已送达' : '待送达'}）：${clip(update.text, 300)}`);
    }
  }
  const utterances = (state.utterances ?? []).slice(-5);
  if (utterances.length) {
    lines.push('', '【最近的人话与分派】');
    for (const u of utterances) {
      const target = u.dispatches?.map((d) => `${d.action}${d.laneId ? ` ${d.laneId}` : ''}`).join('、') || '尚无';
      lines.push(`- [${u.id}] ${u.status === 'routing' ? '分派中' : u.status}｜“${clip(u.text, 220)}” → ${target}${u.note ? `（${clip(u.note, 120)}）` : ''}`);
    }
  }
  lines.push('', '下一步：按以上共识推进；新增约束/决策/契约/产物用 codrive_brief add 记录（会立即同步给所有成员与用户）；不要替用户回答待决问题。');
  return lines.join('\n');
}

export function renderRetired(state) {
  const retired = state.entries.filter((e) => e.status === 'retired');
  const superseded = state.entries.filter((e) => e.status === 'superseded');
  if (!retired.length && !superseded.length) return '没有被移除或失效的条目。';
  const lines = [];
  if (retired.length) lines.push('【已移除的条目】');
  for (const e of retired) lines.push(`- [${e.id}]（${KINDS[e.kind]?.label ?? e.kind}）${e.text}${e.retiredAt ? `（${stamp(e.retiredAt)}）` : ''}`);
  if (superseded.length) {
    if (lines.length) lines.push('');
    lines.push('【已失效的决策】');
    for (const e of superseded) {
      lines.push(`- [${e.id}]（${KINDS[e.kind]?.label ?? e.kind}）${e.text} → 已被 ${e.supersededBy || '新决策'} 取代${e.supersededReason ? `（${e.supersededReason}）` : ''}`);
    }
  }
  return lines.join('\n');
}

/** Message sent back to the asking session when the human answers. */
export function renderAnswerMessage(question, entry) {
  if (entry?.auto === true || entry?.autoResolved === true) {
    return [
      `【共驾台 · 已按你授权的「按推荐自动放行」继续】问题 ${question.id} 已采用推荐并写入共享简报。`,
      `问题：${question.question}`,
      `采用：${question.answer.optionId}. ${question.answer.label}${question.rationale ? `（推荐理由：${question.rationale}）` : ''}`,
      `这是你在本工作区显式启用的持久策略；需要改为先问你时，在共驾台随时点击「决策方式」。该结论${entry ? `为决策 ${entry.id}，` : ''}同工作区成员可见。请按此继续推进，不必停下来等待。`,
    ].join('\n');
  }
  const lines = [
    `【共驾台 · 用户已答复】你在 ${question.id} 提交的决策请求已有结论。`,
    `问题：${question.question}`,
  ];
  if (question.context) lines.push(`背景：${question.context}`);
  lines.push(`用户选择：${question.answer.optionId}. ${question.answer.label}`);
  if (question.answer.comment) lines.push(`补充说明：${question.answer.comment}`);
  if (question.recommended && question.recommended !== question.answer.optionId) {
    const rec = question.options.find((o) => o.id === question.recommended);
    lines.push(`（你原推荐的是「${rec?.label ?? question.recommended}」；用户选择了另一项。）`);
  }
  lines.push(`该结论已写入共享简报${entry ? `（决策 ${entry.id}）` : ''}，同工作区所有成员下回合都能看到。请按用户的结论继续；若范围或约束因此变化，先用 codrive_brief 更新简报再执行。注意：历史目标、约束或决策中若属于用户手写，不能用工具直接覆盖或移除，应再次询问用户。`);
  return lines.join('\n');
}

/** Question list for codrive_ask list: open first, then the latest answered/cancelled. */
export function renderQuestionList(state) {
  const ranked = rankQuestions(state.questions);
  const open = ranked.map((row) => row.question);
  const closed = state.questions.filter((q) => q.status !== 'open').slice(-6).reverse();
  if (!open.length && !closed.length) {
    return '共驾台还没有决策请求。只有确实需要用户拍板时再用 codrive_ask ask 提交。';
  }
  const lines = [`共驾台决策请求｜待用户拍板 ${open.length} 条`];
  if (open.length > 1) lines.push(`展示顺序：${QUEUE_POLICY.questions.title}。排序只决定先看哪条，不会自动作答。`);
  for (const row of ranked) {
    lines.push('', `展示第 ${row.rank} 位｜${row.reasons.join(' → ')}`, fullQuestion(row.question));
  }
  if (closed.length) {
    lines.push('', '【最近已结束】');
    for (const q of closed) lines.push('', fullQuestion(q));
  }
  return lines.join('\n');
}

/**
 * Transparent attention queues for the runtime-facing tool. `laneQueue` is
 * observed by the host (real capacityOf); this renderer only formats facts.
 */
export function renderQueueReport(state, laneQueue = null) {
  const base = basename(state.workspace || '') || state.workspace || 'workspace';
  const lanes = orderedLanes(state);
  const items = laneQueue?.items ?? {};
  const lines = [`共驾台 · 可解释优先队列｜工作区：${base}`, `任务排序：${QUEUE_POLICY.lanes.title}。${QUEUE_POLICY.lanes.detail}`];
  const active = lanes.filter((l) => l.status !== 'cancelled');
  if (!active.length) lines.push('任务：暂无。');
  let waiting = 0;
  for (const lane of active) {
    const info = items[lane.id];
    const status = LANE_STATUSES[lane.status] ?? lane.status;
    const rank = ['next', 'capacity'].includes(info?.code) ? (info.code === 'next' ? `下一位候选（原会话队列第 ${info.position} 位）` : `排队中（原会话队列第 ${info.position} 位）`) : status;
    lines.push(`- [${lane.id}] P${lane.priority} ${rank}｜${clip(oneLine(lane.title), 90)}`);
    if (info?.reason) lines.push(`    ${clip(oneLine(info.reason), 260)}`);
    if (['next', 'capacity', 'queued', 'root-offline'].includes(info?.code)) waiting += 1;
  }
  if (laneQueue?.nextReadyId) lines.push(`当前第一优先启动候选：${laneQueue.nextReadyId}`);
  else if (waiting === 0 && active.some((l) => l.status === 'ready')) lines.push('当前没有可启动候选：请确认原会话在线且运行时报告了并发容量。');
  else if (waiting > 0) {
    const codes = new Set(active.map((l) => items[l.id]?.code).filter(Boolean));
    if (codes.has('capacity')) lines.push('当前没有空闲并发名额：队列中的任务会在有 Agent 完成或被取消后自动补位，无需重复提交。');
    else if (codes.has('root-offline')) lines.push('当前没有可启动候选：原主会话暂未在线；插件会通过宿主自动恢复并推进队列，无需用户回到旧会话。若自动恢复失败会显示诊断，任务保留可重试。');
    else lines.push('当前没有可启动候选：运行时并发容量未知，暂不盲目超发；容量可读取后会自动推进。');
  }
  lines.push('', `待决展示排序：${QUEUE_POLICY.questions.title}。${QUEUE_POLICY.questions.detail}`);
  const ranked = rankQuestions(state.questions);
  if (!ranked.length) lines.push('待决问题：暂无。');
  for (const row of ranked) {
    lines.push(`- 第 ${row.rank} 位 [${row.id}] ${clip(oneLine(row.question.question), 100)}｜${row.reasons.join(' → ')}`);
  }
  return lines.join('\n');
}
