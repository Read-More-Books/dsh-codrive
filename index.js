// Co-drive host plugin for DeepSeek Harness.
// Registers: shared brief + decision tools, a workspace-scoped lightweight
// context pointer, and a same-origin HTTP API for the browser's native page.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  CoDriveError,
  KINDS,
  LANE_STATUSES,
  LIMITS,
  REQUEST_PARSER,
  RISKS,
  SCOPES,
  createStore,
  defaultStateRoot,
  renderAnswerMessage,
  renderBrief,
  renderDigest,
  renderQuestionList,
  renderQueueReport,
  renderRetired,
  resolveWorkspace,
  workspaceFileName,
  workspaceKey,
} from './lib/core.js';
import {
  deriveTitle,
  heuristicRoute,
  mainRoutingPrompt,
  resumeMessage,
  reuseMessage,
  routerPrompt,
  updateMessage,
  workerPrompt,
} from './lib/coordinator.js';
import { explainLanes, orderedLanes } from './lib/queue.js';
import { analyzeRequest } from './lib/intake.js';
import { recoverHumanLedger } from './lib/human-ledger.js';
import { deriveAttention } from './lib/attention.js';
import { createInputReviews, requestInputReview, requestPlanReview } from './lib/input-review.js';
import { createContinuity, deliveryGate, postReviewContext, reviewFailure } from './lib/continuity.js';
import { createLiveActivity, attachLiveActivity } from './lib/live-activity.js';
import { attachPrimaryToolGuard } from './lib/primary-policy.js';
import { detectCancelIntent, matchCancelTarget } from './lib/cancel-intent.js';
import {
  createJournal, currentSpec, diffSpecs, renderDiff, renderSpec,
  searchHistory,
} from './lib/journal.js';
import { createPrefs, EVENT_LIMITS } from './lib/prefs.js';
import { renderProgress, progressLine } from './lib/progress.js';
import { AcceptanceError, buildChecks, normalizeAcceptanceItems, renderChecks, summarize as summarizeAcceptance } from './lib/acceptance.js';
import { translateText } from './lib/translate.js';
import {
  createUpdateChecker, createUpdateScheduler, UPDATE_CHECK_MINUTES, UPDATE_CHECK_OPTIONS,
} from './lib/update.js';
import {
  UpdateInstallError, createUpdateInstaller, defaultUpdateDownloadDir,
} from './lib/update-install.js';
import { createCostControl, estimateInputTokens, budgetLabel, budgetRunway, normalizeUsage, REVIEW_PROMPT_VERSION } from './lib/cost-control.js';
import { agentOptionsForRoute, chooseContextMode, describeRoute, resolveRoute, routeFingerprint, sameRoute, validatePresetName } from './lib/task-routing.js';
import { defaultRoleForLane, normalizeRole, ROLE_NAMES } from './lib/worker-roles.js';
import { createVerifyGate, formatGateResult } from './lib/verify-gate.js';
import { resolveRuntimeSession, reconcilePersistedOwnership } from './lib/usage-ownership.js';
import { createToolOutputArchive, normalizeToolOutputInlineChars } from './lib/tool-output.js';

export const name = 'dsh-codrive';
export const inject = ['tools', 'systemPrompt', 'webServer'];

const PROMPT_NAME = 'codrive:brief-digest';
const PROMPT_ORDER = 128;
const API_MARKER = '/codrive/api/';
const MAX_BODY = 256 * 1024;
const ROUTER_TIMEOUT_MS = 90_000;
// The model call has its own soft AbortSignal timeout. The watchdog also seals
// the review if a broken stream ignores that signal and never settles.
const POST_REVIEW_TIMEOUT_MS = 45_000;
const POST_REVIEW_WATCHDOG_MS = 60_000;
// `subagents.interrupt()` is fire-and-forget. Keep a bounded, observable
// cancelling phase until the host reports the child idle (or emits its end);
// never turn a request into a synthetic "cancelled" just because it was sent.
const CANCEL_SETTLE_TIMEOUT_MS = 8_000;
const CANCEL_SETTLE_POLL_MS = 120;
const PREFS = new WeakMap();
const COST_CONTROLS = new WeakMap();
const COST_RUNTIME = new WeakMap();
const COST_BUDGET_NOTICES = new WeakMap();
// What the host actually installed for this plugin instance. Reported to the
// UI/diagnostics so "prompt-only" and "host-enforced" are never conflated.
const PRIMARY_GUARDS = new WeakMap();
// Quick pause is deliberately ephemeral and scoped to one DSH session. It is
// not a lower permission level, and never rewrites the global settings file.
const PAUSED_SESSIONS = new WeakMap();
const DISABLED_TEXT = '共驾台已在「DSH 设置 → 共驾台」中停用。当前操作未执行；启用后再使用。';
const PAUSED_TEXT = '共驾台已在当前会话暂时关闭。原生输入与任务继续由 DSH 管理；点击输入框旁的「恢复共驾台」即可继续协作。';
const SETTINGS_READ_METHODS = new Set(['state', 'settings', 'set_settings', 'set_session_paused', 'set_workspace_override', 'cost_summary']);
const PAUSE_ALLOWED_METHODS = new Set(['state', 'settings', 'set_settings', 'set_session_paused', 'intake_analyze', 'cost_summary']);

// Read-only bridge to the installed dsh-cost-meter ledger. Costs are actual
// recorded amounts, never estimated from tokens. Missing ledger => unavailable.
function costSummary(sessionId) {
  try {
    const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
    const file = join(home, 'storages', 'cost-meter', 'ledger.json');
    if (!existsSync(file)) return { available: false, installHint: true, reason: '未检测到 dsh-cost-meter 费用插件' };
    const stat = statSync(file);
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    const now = new Date();
    const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const day = raw && raw.days ? raw.days[date] : null;
    if (!day) return { available: false, reason: `费用账本尚未记录 ${date} 的用量` };
    const id = String(sessionId || '');
    const row = Array.isArray(day.sessions) ? day.sessions.find((s) => s && (s.id === id || s.id === `session-${id}`)) : null;
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    return { available: true, currency: 'CNY', date, todayCost: num(day.costCny), todayApiCost: num(day.apiCostCny), todayCalls: num(day.calls), sessionCost: row ? num(row.costCny) : null, sessionApiCost: row ? num(row.apiCostCny) : null, sessionMatched: Boolean(row), source: 'dsh-cost-meter ledger.json', ledgerUpdatedAt: stat.mtime.toISOString() };
  } catch (error) {
    return { available: false, reason: `费用账本读取失败：${errText(error).slice(0, 100)}` };
  }
}

function pausedSet(ctx) {
  let set = PAUSED_SESSIONS.get(ctx);
  if (!set) {
    set = new Set();
    PAUSED_SESSIONS.set(ctx, set);
  }
  return set;
}
function isSessionPaused(ctx, sessionId) {
  return typeof sessionId === 'string' && pausedSet(ctx).has(sessionId);
}
function setSessionPaused(ctx, sessionId, paused) {
  if (typeof sessionId !== 'string' || !sessionId) return false;
  if (paused) pausedSet(ctx).add(sessionId);
  else pausedSet(ctx).delete(sessionId);
  return paused;
}
/** Whether this particular agent's collaboration tools/prompts are active. */
function agentUsable(ctx, agent) {
  const prefs = prefsOf(ctx);
  if (prefs && !prefs.enabled) return false;
  return !isSessionPaused(ctx, agent?.id);
}

function service(ctx, key) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(key) : ctx[key];
  } catch {
    return undefined;
  }
}
function logWarn(ctx, ...args) {
  try {
    ctx.logger?.warn?.(...args);
  } catch {
    /* logging must never break a tool turn */
  }
}
function actorOf(exec) {
  const agent = exec?.agent;
  const header = agent?.session?.header ?? {};
  const rawName = header.title || header.agentPreset || 'agent';
  return {
    role: 'agent',
    name: String(rawName).slice(0, LIMITS.name),
    sessionId: typeof agent?.id === 'string' ? agent.id : undefined,
  };
}

function prefsOf(ctx) {
  return PREFS.get(ctx) || null;
}

function detectedWorkspaceForAgent(agent) {
  const cwd = agent?.session?.header?.cwd;
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  try { return resolveWorkspace(cwd, []); } catch { return null; }
}

/**
 * A workspace is the folder chosen for this conversation, not a registry root
 * and not the harness process cwd. The only intentional exception is a manual
 * override saved from the settings page (which warns that reassignment is not
 * recommended). No path is shared across folders unless the user asks for it.
 */
function workspaceForAgent(ctx, agent) {
  const override = prefsOf(ctx)?.overrideFor(agent?.id);
  if (override) {
    try { return resolveWorkspace(override, []); } catch { /* fall through to the session folder */ }
  }
  return detectedWorkspaceForAgent(agent);
}

function workspaceForSession(ctx, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 200) {
    throw new CoDriveError('INVALID_SESSION', '缺少当前会话标识，请重新打开会话后再试');
  }
  const agents = service(ctx, 'agents');
  let agent;
  try {
    agent = agents?.get?.(sessionId);
  } catch {
    agent = undefined;
  }
  if (!agent) {
    throw new CoDriveError('SESSION_NOT_LIVE', '当前会话未激活或已结束，共驾台暂不可用。请重新打开会话后再试。');
  }
  const workspace = workspaceForAgent(ctx, agent);
  if (!workspace) throw new CoDriveError('NO_WORKSPACE', '当前会话没有工作目录，共驾台无法确定所属工作区');
  return workspace;
}

/** Who is speaking inside this workspace? Child ids come only from runtime facts. */
function identifyIn(ctx, store, journal, workspace, sessionId, { bind = false } = {}) {
  const collab = journal.load(workspace);
  const core = store.load(workspace);
  const worker = core.lanes.find((l) => l.ownerSessionId === sessionId) || null;
  if (worker) return { role: 'worker', lane: worker, primary: collab.primary.sessionId, collab, core };
  if (collab.primary.sessionId === sessionId) return { role: 'main', lane: null, primary: sessionId, collab, core };
  if (collab.primary.sessionId) return { role: 'readonly', lane: null, primary: collab.primary.sessionId, collab, core };
  if (!bind || typeof sessionId !== 'string' || !sessionId.trim()) return { role: 'unbound', lane: null, primary: null, collab, core };
  // The first top-level session opened by the user is the natural main. Once
  // bound, no other top-level session can quietly take over; the UI must ask
  // the human to explicitly claim it.
  const bound = journal.bindPrimary(workspace, sessionId, { role: 'human', name: '用户', sessionId });
  return { role: 'main', lane: null, primary: sessionId, collab: bound.state, core };
}

function scopedWorkerText(lane) {
  const acceptanceItems = Array.isArray(lane.acceptanceItems) ? lane.acceptanceItems : [];
  return [
    `【你的任务切片】${lane.id}「${lane.title}」`,
    lane.specVersion ? `对应设计基线：${lane.specVersion}；需求：${(lane.requirementIds || []).join('、') || '未绑定'}` : '',
    `任务说明：${lane.brief || lane.text}`,
    acceptanceItems.length ? `逐项验收条件（主会话会逐项对照实际证据验收，不会用整体结论代替）：\n${acceptanceItems.map((item) => `- [${item.id}]${item.requirementId ? ` 需求 ${item.requirementId}：` : ' '}${item.text}`).join('\n')}` : '',
    lane.acceptance ? `验收条件：${lane.acceptance}` : '验收条件：由主会话在验收时对照需求版本检查。',
    '你是执行子会话，只获得本任务切片；全局简报、其他任务、用户总需求与决策策略由主会话管理，不能读取或修改。',
  ].filter(Boolean).join('\n');
}

/** Status-only view for an already-running worker; its full slice is already
 * in the initial prompt. Avoid replaying that big block in every tool result. */
function scopedWorkerStatus(lane) {
  return `【你的任务切片状态】${lane.id}「${lane.title}」｜${LANE_STATUSES[lane.status] || lane.status}。原始任务与验收已在本会话上下文中；此处不重复回显，需要逐字重读时用 codrive_brief action:"read"，只读自己的切片。`;
}

/** Persistent worker context must stay byte-stable across lifecycle updates.
 * DSH appends the whole runtime-context again when this text changes. Lane id
 * and title locate the task; volatile status and checkpoints belong in tool
 * results (codrive_lane list/checkpoint), which the model already receives. */
function scopedWorkerAnchor(lane) {
  return `【共驾台 · 执行子会话常驻定位｜${lane.id}「${lane.title}」｜任务切片已在启动/复用消息中，不重复注入】\n此常驻提示不含进度或状态；实时状态、交接点与证据用 codrive_lane action:"list"，需要接续时用 action:"checkpoint"。`;
}

/** Reconcile evidence by its own requirement/criterion fingerprint, never by blanket lane reset. */
function reconcileSpecLanes(store, workspace, spec, diff, why = '', by = { role: 'system', name: '共驾台' }) {
  const touched = [...new Set([...diff.added, ...diff.modified, ...diff.removed, ...diff.restored].map((r) => r.id))];
  const result = store.reconcileAcceptance(workspace, spec, { touched, why, by });
  return { stale: result.stale, staleItems: result.staleItems, changed: result.changed };
}

/**
 * Cache-friendly pointer for the single main session. DSH appends another
 * runtime-context user message whenever this text changes, so it must stay
 * byte-stable while enabled. Never put state revisions, counters, timestamps
 * or task status here: every write would append a full runtime-context copy
 * to the hot history and replay it on every later model call. Exact state is
 * fetched on demand via codrive_brief / codrive_spec read. The UI reads
 * authoritative state through its own API, so real-time UI updates do not
 * depend on this prompt text. Stable text keeps the cached model prefix intact.
 */
function renderMainContext(workspace) {
  return [
    `【共驾台 · 唯一主会话｜工作区 ${workspace.path}】`,
    '你只是项目经理：先 codrive_brief action=read，按需 codrive_spec action=read。负责接收原话、保存设计、codrive_dispatch 分派、接收员工汇报、对照证据 codrive_verify 验收并反馈；不亲自实现、排查、改代码/文档、跑命令或长测试，不调用 wait_agent、subagent、workflow 等员工或阻塞等待。宿主能拦时拒直接执行/等待；PTC/run_code 仅作 codrive_* 桥，本体靠守则，禁借它执行；即使未被拒绝也必须分派给真实员工。',
    '每条原话先给用户一句可见状态；codrive_dispatch 返回后立即说明「已分派给谁/是复用原员工还是新建/下一步」并结束本轮，保持空闲，不等员工。员工负责执行并在开始、阻塞/需拍板、完成/失败时汇报；空闲的你被汇报唤醒后核对证据、分派复测或返工、记录验收并反馈。追加原话由宿主原样送入下一自然轮次：不抬升、不插话、不取消、不删除或重排，空闲即处理增量，不重派未受影响的员工。',
    '新分派先看可复用员工：同工作区已完成空闲且适配的原员工优先 codrive_dispatch action=reuse 承接新切片（原上下文与旧验收归档保留，新验收重新取证）；仅无合适、需并行、不适配/不可用、跨工作区或用户要新员工时 create；不并发唤醒同一员工。回执会写明复用了谁或新建。',
    '工具参数必须是合法 JSON；坏调用不是成功，核对后修正重试或重派，不伪造结果、不吞原话。核验以工具返回和最新状态为准。',
  ].join('\n');
}

const HUMAN = Object.freeze({ role: 'human', name: '用户' });
// Automatic extraction is a parser output, not a human-authored consensus item.
// It carries the parser's agent identity and stays editable/removable until the
// human explicitly edits or confirms it. The wording makes the provenance clear.
const autoParseRationale = (utteranceId) => `自动提取（未经用户确认）· 来自 ${utteranceId} 的本地解析`;

// One delivery attempt per workspace+question at a time. Repeated clicks can
// arrive from different panels/reloads; joining an in-flight attempt avoids
// queueing the same human decision twice. The entry is removed when the
// attempt settles, so a failed attempt can still be retried later.
const deliveryFlights = new WeakMap();
function flightKey(workspace, questionId) {
  return `${workspace.key}\u0000${questionId}`;
}
async function singleFlight(ctx, key, run) {
  let flights = deliveryFlights.get(ctx);
  if (!flights) {
    flights = new Map();
    deliveryFlights.set(ctx, flights);
  }
  const existing = flights.get(key);
  if (existing) return existing;
  const attempt = (async () => run())();
  flights.set(key, attempt);
  try {
    return await attempt;
  } finally {
    if (flights.get(key) === attempt) flights.delete(key);
  }
}

// Coordination messages are model-facing context, not words typed by the
// human. Use the live Agent's inbox directly so a running primary session
// receives the notice at its next step (steer) instead of showing a delayed
// fake user bubble from sessionController.prompt(queue). An idle primary
// session is woken with an ordinary follow-up turn carrying the same
// non-user source. Chat renders non-user sources as context notices.
function coordinationMessage(text, kind, summary) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind, form: 'notice', summary: String(summary || '共驾台协作上下文').slice(0, 120) }),
  });
}

async function deliverAnswer(ctx, sessionId, text, options = {}) {
  if (!sessionId) return { delivered: false, error: '原提问会话 id 不可用' };
  if (isSessionPaused(ctx, sessionId)) return { delivered: false, accepted: false, error: '共驾台当前会话已暂停' };
  const target = liveAgent(ctx, sessionId);
  if (target && typeof target.steer === 'function' && typeof target.followup === 'function') {
    try {
      const kind = options.kind || 'codrive-coordination';
      const message = coordinationMessage(text, kind, options.summary);
      if (target.status === 'running') {
        target.steer(message);
        return { delivered: true, accepted: true, mode: 'steer', internal: true };
      }
      target.followup(message);
      return { delivered: true, accepted: true, mode: 'followup', internal: true };
    } catch (error) {
      logWarn(ctx, '[codrive] 协作上下文未能送入原会话:', error instanceof Error ? error.message : String(error));
      return { delivered: false, accepted: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  // Compatibility for lightweight hosts without a live Agent inbox.
  const controller = service(ctx, 'sessionController');
  if (typeof controller?.prompt !== 'function') {
    return { delivered: false, error: '当前宿主不支持 sessionController.prompt' };
  }
  try {
    // sessionController.prompt expects an AbortSignal as its second argument.
    // The host uses it for cancellation before admission; without it the call
    // throws "Cannot read properties of undefined (reading 'throwIfAborted')".
    const receipt = await controller.prompt(
      {
        requestId: `codrive-answer-${randomUUID()}`,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      },
      AbortSignal.timeout(30_000),
    );
    if (receipt?.accepted !== true) {
      return { delivered: false, accepted: false, error: '原会话未接受答复投递' };
    }
    // accepted means the text entered the asker's queue, not that the model read it.
    return { delivered: true, accepted: true };
  } catch (error) {
    logWarn(ctx, '[codrive] 答复未能送回原会话:', error instanceof Error ? error.message : String(error));
    return { delivered: false, error: error instanceof Error ? error.message : String(error) };
  }
}

// ───────────────────── Persistent, runtime-backed work lanes ─────────────────────
function outputText(blocks) {
  if (!Array.isArray(blocks)) return '';
  return blocks
    .map((block) => (block && typeof block === 'object' && typeof block.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}
function errText(error) {
  return error instanceof Error ? error.message : String(error);
}
function liveAgent(ctx, sessionId) {
  try {
    return service(ctx, 'agents')?.get?.(sessionId);
  } catch {
    return undefined;
  }
}

// Runtime cost observation adds no model call and does not rewrite prompts.
// Only host-reported usage is recorded; missing usage is an estimated zero,
// never a fabricated vendor amount.
function costOf(ctx) { return COST_CONTROLS.get(ctx) || null; }

function noteRuntimeSession(ctx, sessionId, details) {
  const rt = COST_RUNTIME.get(ctx);
  if (!rt || typeof sessionId !== 'string' || !sessionId) return;
  rt.sessions.set(sessionId, resolveRuntimeSession(rt, sessionId, details));
  if (rt.sessions.size > 1000) rt.sessions.delete(rt.sessions.keys().next().value);
}

function stopLaneForBudget(ctx, store, workspace, laneId, stop) {
  const rt = COST_RUNTIME.get(ctx);
  if (!rt) return null;
  let lane = store.load(workspace).lanes.find((l) => l.id === laneId);
  if (!lane || lane.status !== 'running') return null;
  if (lane.budgetStop) return lane.budgetStop;
  const label = budgetLabel(stop);
  const note = `本地用量硬边界触发：${label} ${stop.used} > ${stop.limit}（第 ${stop.runCount} 轮）。已停止继续推进；这是预算熔断，不是任务成功。追加预算并显式恢复后才可继续。`;
  try {
    store.addLanePark(workspace, laneId, 'budget', note);
    store.patchLane(workspace, laneId, { budgetStop: stop }, `${laneId} 用量熔断：${label}`);
    lane = store.load(workspace).lanes.find((l) => l.id === laneId);
    if (lane) {
      // Every stop gets its own guard revision. Keeping only the first
      // checkpoint would replay an obsolete reason on a later loop stop;
      // carrying the prior bounded handoff forward never discards worker facts.
      const prior = lane.checkpoint;
      const stopFact = `本地观测${label}达到上限；任务未完成，不得当作成功。`;
      store.addLaneCheckpoint(workspace, laneId, {
        summary: (prior?.summary ? `此前交接：${prior.summary}；` : '') + `费用/循环保护自动记录：${label} 达到上限，本次没有新增已验证结论。`,
        verified: prior?.verified || '尚无本轮新增验证；此前验收事实以存档为准。',
        open: prior?.open ? `${prior.open}；${stopFact}` : stopFact,
        next: prior?.next || '需要用户显式追加预算后从当前任务切片恢复。',
      }, { role: 'agent', name: 'codrive-cost-guard', sessionId: lane.ownerSessionId });
    }
    interruptChild(ctx, lane.ownerSessionId);
  } catch (error) {
    logWarn(ctx, '[codrive] 费用熔断记录失败:', errText(error));
  }
  return stop;
}

function checkWorkerBudget(ctx, info, sessionId = info.sessionId) {
  const rt = COST_RUNTIME.get(ctx);
  if (!rt || info.role !== 'worker' || !info.workspace || !info.laneId) return null;
  const lane = rt.store.load(info.workspace).lanes.find((l) => l.id === info.laneId);
  if (!lane || lane.status !== 'running' || (lane.runCount || 1) !== info.runCount) return null;
  const stop = rt.control.checkLane(info.workspace, lane);
  if (stop) return stopLaneForBudget(ctx, rt.store, info.workspace, lane.id, stop);
  maybeNoticeWorkerBudget(ctx, rt, info, lane, sessionId);
  return null;
}

// The hard limit alone arrives after the expensive step has already happened.
// At 75% observed usage, steer one short quality-preserving convergence notice
// into the running worker's existing turn: verify what is essential, save the
// handoff, and finish if safe. No wake-up, extra model call, reduced budget,
// automatic 'done', or repeated reminder in the same round.
function maybeNoticeWorkerBudget(ctx, rt, info, lane, sessionId) {
  if (isSessionPaused(ctx, sessionId)) return null;
  const runway = budgetRunway({
    policy: rt.control.getPolicy(info.workspace), lane,
    grants: rt.control.load(info.workspace).grants?.[lane.id],
    run: rt.control.runStats(info.workspace, lane.id, info.runCount || 1), now: new Date(),
  });
  if (!runway) return null;
  let warned = COST_BUDGET_NOTICES.get(ctx);
  if (!warned) { warned = new Set(); COST_BUDGET_NOTICES.set(ctx, warned); }
  const key = `${lane.id}:${runway.runCount}`;
  if (warned.has(key)) return null;
  const target = liveAgent(ctx, sessionId);
  if (!target || target.status !== 'running' || typeof target.steer !== 'function') return null;
  const label = budgetLabel(runway);
  const percent = Math.floor(runway.used * 100 / runway.limit);
  const text = `【共驾台 · 本地用量收敛提醒】${label}已观测到 ${runway.used}/${runway.limit}（${percent}%），尚未到硬边界。这不是错误或任务完成：请停止新增探索和整段日志输出，优先完成最重要的必要验证，并用 codrive_lane action:"checkpoint" 保存已证实结论、未决项与下一步；能安全交付就收尾。完整资料留文件，只回短结论；仍须保证质量与证据。达到硬边界会自动停泊，未完成不算成功。`;
  try {
    target.steer(coordinationMessage(text, 'codrive-budget-notice', '本地用量收敛提醒（未到硬边界）'));
    warned.add(key);
    return runway;
  } catch (error) {
    logWarn(ctx, '[codrive] 收敛提醒未能送入运行中的员工:', errText(error));
    return null;
  }
}

function observeSessionEvent(ctx, session, event) {
  const rt = COST_RUNTIME.get(ctx);
  if (!rt || !event || !session) return;
  const type = event.type || event.kind;
  if (type !== 'assistant/message' && type !== 'tool/call') return;
  const data = event.data || {};
  const sessionId = session.id || data.sessionId;
  let info = rt.sessions.get(sessionId);
  if (!info) {
    const agent = liveAgent(ctx, sessionId) || session;
    const workspace = workspaceForAgent(ctx, agent);
    if (!workspace) return;
    info = { role: 'main', trigger: 'host-session', workspace };
  }
  // A reloaded plugin has an empty in-memory Map. The persisted lane owner
  // is authoritative for any update/reuse/resume of its existing employee.
  info = resolveRuntimeSession(rt, sessionId, info);
  if (!info.role || !info.workspace) {
    const agent = liveAgent(ctx, sessionId) || session;
    const workspace = workspaceForAgent(ctx, agent);
    if (!workspace) return;
    info = { ...info, role: 'main', trigger: 'host-session', workspace };
  }
  if (type === 'assistant/message') {
    const rawUsage = data.usage || data.message?.usage || event.usage || {};
    const usage = normalizeUsage(rawUsage);
    const message = data.message || {};
    rt.control.recordUsage(info.workspace, {
      role: info.role, trigger: info.trigger || info.role, sessionId, laneId: info.laneId, runCount: info.runCount,
      provider: info.provider || message.provider || data.provider, model: info.model || message.model || data.model, effort: info.effort,
      usage, estimated: false,
    });
    if (info.role === 'worker') checkWorkerBudget(ctx, info, sessionId);
  } else if (info.role === 'worker' && info.workspace && info.laneId) {
    const tool = rt.control.noteToolCall(info.workspace, { laneId: info.laneId, runCount: info.runCount, sessionId, name: data.name || '', args: data.arguments ?? data.input ?? '' });
    const lane = rt.store.load(info.workspace).lanes.find((l) => l.id === info.laneId);
    const limit = rt.control.getPolicy(info.workspace).maxIdenticalTools;
    if (lane?.status === 'running' && (lane.runCount || 1) === info.runCount && tool.identical > limit) {
      stopLaneForBudget(ctx, rt.store, info.workspace, info.laneId, { kind: 'identicalTools', used: tool.identical, limit, runCount: info.runCount, at: new Date().toISOString(), tool: tool.name, policy: 'local-observed-usage' });
    }
  }
}

/** Host-enforced, recoverable projection for one managed worker's large stdout. */
function attachWorkerToolOutputProjection(ctx, prefs, store, journal, archive) {
  if (typeof ctx.on !== 'function') return false;
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next();
    try {
      if (decision?.kind !== 'accept' || Object.hasOwn(decision, 'value')
        || !prefs.enabled || exec?.parent !== undefined || exec?.name !== 'run_code'
        || result?.isError === true) return decision;
      const agent = exec?.agent;
      const sessionId = typeof agent?.id === 'string' ? agent.id : agent?.session?.header?.id;
      if (typeof sessionId !== 'string' || !sessionId || isSessionPaused(ctx, sessionId)) return decision;
      const workspace = workspaceForAgent(ctx, agent);
      if (!workspace) return decision;
      const ident = identifyIn(ctx, store, journal, workspace, sessionId, { bind: false });
      if (ident.role !== 'worker' || ident.lane?.status !== 'running' || isSessionPaused(ctx, ident.lane.rootSessionId)) return decision;
      const content = decision.content ?? result?.content;
      if (!Array.isArray(content) || content.length === 0
        || !content.every((block) => block?.type === 'text' && typeof block.text === 'string')) return decision;
      const archived = archive.store(content.map((block) => block.text).join(''));
      if (!archived) return decision;
      return { ...decision, content: [{ type: 'text', text: archived.text }] };
    } catch (error) {
      logWarn(ctx, '[codrive] 大输出收存失败，保留原工具结果:', errText(error));
      return decision;
    }
  }, { prepend: true });
  return true;
}

/**
 * Observe (never reserve) the official per-root-Agent concurrency pool.
 * A missing observation stays unknown instead of being guessed as free.
 */
function capacityForRoot(ctx, rootSessionId) {
  const root = liveAgent(ctx, rootSessionId);
  if (!root) return { online: false, running: null, limit: null };
  try {
    const runtime = service(ctx, 'subagents');
    const observed = typeof runtime?.capacityOf === 'function' ? runtime.capacityOf(root) : null;
    if (observed && Number.isInteger(observed.running) && observed.running >= 0 && Number.isInteger(observed.limit) && observed.limit > 0) {
      return { online: true, running: observed.running, limit: observed.limit };
    }
  } catch (error) {
    logWarn(ctx, '[codrive] 读取并发容量失败:', errText(error));
  }
  return { online: true, running: null, limit: null };
}

function observeCapacities(ctx, state) {
  const capacities = {};
  for (const lane of state.lanes ?? []) {
    if (!lane.rootSessionId || capacities[lane.rootSessionId]) continue;
    capacities[lane.rootSessionId] = capacityForRoot(ctx, lane.rootSessionId);
  }
  return capacities;
}

function laneQueueFor(ctx, state) {
  const explained = explainLanes(state, observeCapacities(ctx, state));
  for (const lane of state.lanes || []) {
    const item = explained.items?.[lane.id];
    if (item?.code !== 'root-offline') continue;
    const wake = wakeInfo(ctx, lane.rootSessionId);
    if (wake.state === 'failed' || wake.state === 'unavailable') item.reason = `原主会话暂未在线；自动恢复尚未成功：${wake.error} 任务仍保留在队列，宿主可用或恢复后可安全重试。`;
    else if (wake.state === 'live') item.reason = '主会话已恢复在线，正在重新观察并发容量并自动启动，无需用户回到旧会话。';
    else item.reason = '原主会话暂未在线；插件正通过宿主自动恢复并启动队列，无需用户回到旧会话。';
  }
  return explained;
}


// Host-authenticated revival of a persisted main session. It creates/resumes
// only the ordinary host session; it never starts a model turn or fabricates
// a human message. The real inbox notice/turn proceeds under host control.
const rootWakeFlights = new WeakMap();
const rootWakeInfo = new WeakMap();
const rootRetryState = new WeakMap();
// Cancellation must see a worker that is still being accepted by the host.
// This tracks the async window from ready -> real child id, per plugin context.
const laneStartFlights = new WeakMap();
function laneStartFlight(ctx, workspace, laneId) {
  return laneStartFlights.get(ctx)?.get(`${workspace.key}:${laneId}`) || null;
}
// done→update and done→reuse deliver through subagents.sendMessage, which may
// stay pending for a while before the host accepts it. Acceptance itself can
// wake an idle child, so an idle Agent is NOT proof that cancellation won while
// such a delivery is in flight. Track that transport window explicitly.
const laneDeliveryFlights = new WeakMap();
function deliveryFlightsFor(ctx) {
  let map = laneDeliveryFlights.get(ctx);
  if (!map) { map = new Map(); laneDeliveryFlights.set(ctx, map); }
  return map;
}
function hasPendingLaneDelivery(ctx, workspace, laneId) {
  return Boolean(laneDeliveryFlights.get(ctx)?.get(`${workspace.key}:${laneId}`)?.size);
}
async function sendTrackedLaneMessage(ctx, workspace, laneId, root, ownerSessionId, content) {
  const runtime = service(ctx, 'subagents');
  if (!runtime || typeof runtime.sendMessage !== 'function') throw new Error('当前宿主没有可用的子 Agent 消息运行时');
  const flights = deliveryFlightsFor(ctx);
  const key = `${workspace.key}:${laneId}`;
  let pending = flights.get(key);
  if (!pending) { pending = new Set(); flights.set(key, pending); }
  const flight = { ownerSessionId };
  pending.add(flight);
  try {
    return await runtime.sendMessage(root, ownerSessionId, content, { signal: AbortSignal.timeout(45_000) });
  } finally {
    pending.delete(flight);
    if (!pending.size && flights.get(key) === pending) flights.delete(key);
  }
}
function wakeInfoFor(ctx) {
  let map = rootWakeInfo.get(ctx);
  if (!map) { map = new Map(); rootWakeInfo.set(ctx, map); }
  return map;
}
function wakeInfo(ctx, sessionId) {
  return wakeInfoFor(ctx).get(sessionId) || { state: 'cold', error: '', attempts: 0, at: null };
}
async function ensureRootAgent(ctx, sessionId, { timeoutMs = 20_000 } = {}) {
  if (!sessionId) return { agent: null, revived: false, error: '缺少发起任务的原会话标识' };
  const existing = liveAgent(ctx, sessionId);
  if (existing) {
    wakeInfoFor(ctx).set(sessionId, { state: 'live', error: '', at: new Date().toISOString(), attempts: wakeInfo(ctx, sessionId).attempts });
    return { agent: existing, revived: false };
  }
  let flights = rootWakeFlights.get(ctx);
  if (!flights) { flights = new Map(); rootWakeFlights.set(ctx, flights); }
  if (flights.has(sessionId)) return flights.get(sessionId);
  const run = (async () => {
    const before = wakeInfo(ctx, sessionId);
    let timer = null;
    try {
      let controller;
      try { controller = service(ctx, 'sessionController'); } catch { controller = null; }
      if (typeof controller?.resolveAgent !== 'function') {
        const error = '当前宿主未提供 sessionController.resolveAgent，无法自动恢复冷会话；任务保留在队列，不伪造启动。请升级宿主或先手工恢复原主会话后重试。';
        wakeInfoFor(ctx).set(sessionId, { state: 'unavailable', error, attempts: before.attempts + 1, at: new Date().toISOString() });
        return { agent: null, revived: false, error };
      }
      // Mirror the installed host's own auto-resume path: restoring a
      // persisted Session must not inherit whichever Agent happened to trigger
      // this async pump. withoutInitiator only clears attribution; resolveAgent
      // itself restores the ordinary Session and does not submit a turn.
      const agents = service(ctx, 'agents');
      const pending = Promise.resolve().then(() => {
        const resolve = () => controller.resolveAgent(sessionId);
        return typeof agents?.withoutInitiator === 'function' ? agents.withoutInitiator(resolve) : resolve();
      });
      const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve({ __codriveTimeout: true }), timeoutMs); timer.unref?.(); });
      const result = await Promise.race([pending, timeout]);
      if (result?.__codriveTimeout) {
        const error = `宿主恢复原主会话超时（${Math.round(timeoutMs / 1000)} 秒）；任务保留在队列，稍后可安全重试。`;
        wakeInfoFor(ctx).set(sessionId, { state: 'failed', error, attempts: before.attempts + 1, at: new Date().toISOString() });
        return { agent: null, revived: false, error };
      }
      if (result?.error) {
        const detail = result.error?.message || String(result.error);
        const error = `宿主未能恢复原主会话：${detail}`;
        wakeInfoFor(ctx).set(sessionId, { state: 'failed', error, attempts: before.attempts + 1, at: new Date().toISOString() });
        return { agent: null, revived: false, error };
      }
      const resolved = result?.agent || (result?.id === sessionId ? result : null) || liveAgent(ctx, sessionId);
      if (!resolved) {
        const error = '宿主恢复了会话但没有返回可用的主会话；任务保留在队列，稍后可安全重试。';
        wakeInfoFor(ctx).set(sessionId, { state: 'failed', error, attempts: before.attempts + 1, at: new Date().toISOString() });
        return { agent: null, revived: false, error };
      }
      wakeInfoFor(ctx).set(sessionId, { state: 'live', error: '', attempts: before.attempts + 1, at: new Date().toISOString() });
      return { agent: resolved, revived: true };
    } catch (error) {
      const message = errText(error);
      wakeInfoFor(ctx).set(sessionId, { state: 'failed', error: `宿主恢复原主会话失败：${message}`, attempts: before.attempts + 1, at: new Date().toISOString() });
      return { agent: null, revived: false, error: `宿主恢复原主会话失败：${message}` };
    } finally {
      if (timer) clearTimeout(timer);
    }
  })();
  flights.set(sessionId, run);
  try { return await run; } finally { if (flights.get(sessionId) === run) flights.delete(sessionId); }
}
function scheduleRootRetry(ctx, store, workspace, rootSessionId) {
  let maps = rootRetryState.get(ctx);
  if (!maps) { maps = new Map(); rootRetryState.set(ctx, maps); }
  const key = `${workspace.key}:${rootSessionId}`;
  if (maps.has(key)) return;
  const count = maps.get(`${key}:count`) || 0;
  maps.set(`${key}:count`, count + 1);
  // Keep retrying with a capped backoff while ready work still exists. The
  // timer is unref'ed and there is at most one per workspace/root; a later
  // successful activation clears it. This covers a host runtime that becomes
  // usable after more than the first few seconds without requiring a UI click.
  const delay = [400, 1200, 3000, 6000, 15000, 30000][Math.min(count, 5)];
  maps.set(key, true);
  const timer = setTimeout(() => {
    maps.delete(key);
    maps.delete(`${key}:timer`);
    schedulePump(ctx, store, workspace);
  }, delay);
  timer.unref?.();
  maps.set(`${key}:timer`, timer);
}
function clearRootRetry(ctx, workspace, rootSessionId) {
  const maps = rootRetryState.get(ctx);
  if (!maps) return;
  const base = `${workspace.key}:${rootSessionId}`;
  const timer = maps.get(`${base}:timer`);
  if (timer) clearTimeout(timer);
  maps.delete(base); maps.delete(`${base}:count`); maps.delete(`${base}:timer`);
}
/** Start one ready lane as a real continuable DSH child Agent. */
async function startLane(ctx, store, workspace, laneId) {
  let state = store.load(workspace);
  let lane = state.lanes.find((l) => l.id === laneId);
  if (!lane || lane.status !== 'ready') return null;
  // Quick pause stops admitting new work for this session. Already-running
  // child sessions are left to finish; resume admits queued lanes afterward.
  if (isSessionPaused(ctx, lane.rootSessionId)) return null;
  let startFlights = laneStartFlights.get(ctx);
  if (!startFlights) { startFlights = new Map(); laneStartFlights.set(ctx, startFlights); }
  const flightKey = `${workspace.key}:${laneId}`;
  if (startFlights.has(flightKey)) return null;
  const flight = { ownerSessionId: null };
  startFlights.set(flightKey, flight);
  const priorRuns = lane.runCount || 0;
  const previousStartedAt = lane.startedAt || null;
  const startedAt = lane.startedAt || new Date().toISOString();
  try {
    const runtime = service(ctx, 'subagents');
    if (!runtime || typeof runtime.startActivation !== 'function') throw new Error('当前 DSH 未提供 subagent 运行时');
    let root = liveAgent(ctx, lane.rootSessionId);
    let wake = null;
    if (!root) {
      wake = await ensureRootAgent(ctx, lane.rootSessionId);
      root = wake.agent;
    }
    if (!root) throw new Error(wake?.error || '发起该任务的原会话当前不在线，且宿主未能自动恢复它');
    const rootWorkspace = workspaceForAgent(ctx, root);
    if (!rootWorkspace || rootWorkspace.key !== workspace.key) throw new Error('原会话已不属于这个工作区');
    const provider = typeof runtime.getProvider === 'function' ? runtime.getProvider('spawn') : undefined;
    if (!provider) throw new Error('当前宿主没有可用的 spawn 子 Agent 后端');
    // Explicit task routing is capability-checked. Never omit an unsupported
    // option and silently run the user's task on a different model/effort.
    let routeOptions;
    if (lane.route) {
      if (!provider.capabilities?.agentOptions) {
        const routeError = new Error('当前 spawn 后端未声明 agentOptions 能力，不能保证任务路由 provider/model/effort 生效；已拒绝静默降档');
        routeError.code = 'ROUTE_UNSUPPORTED';
        throw routeError;
      }
      routeOptions = agentOptionsForRoute(lane.route);
    }
    // ensureRootAgent is asynchronous. If cancellation won while the primary
    // was being restored, do not even ask the host to start an employee.
    const beforeAccept = store.load(workspace).lanes.find((l) => l.id === laneId);
    if (beforeAccept?.status === 'cancelling') {
      const settled = finishLateCancel(ctx, store, null, workspace, laneId, beforeAccept.cancellation?.attempts, { confirmed: true, confirmedBy: 'cancelled_before_activation' });
      return { cancelled: true, lane: settled.lane };
    }
    if (beforeAccept?.status !== 'ready') return null;
    let promptText = workerPrompt(lane, workspace, state);
    const pending = (lane.updates || []).filter((u) => !u.delivered);
    if (pending.length) promptText += `\n\n【用户随后追加的指示（按时间顺序，仍然有效）】\n${pending.map((u) => `- ${u.text}`).join('\n')}`;
    const activation = await runtime.startActivation({
      provider: 'spawn',
      name: `cd-${lane.id}-${randomUUID().slice(0, 6)}`,
      label: `共驾台 · ${String(lane.title).slice(0, 64)}`,
      parent: root,
      prompt: [{ type: 'text', text: promptText }],
      signal: AbortSignal.timeout(120_000),
      ...(routeOptions ? { agentOptions: routeOptions } : {}),
      // Parent-delivered local children are cataloged by DSH: the host sends
      // the employee's final report/settlement back to this main session and
      // wakes it when idle. startActivation returns once accepted; it does not
      // wait for the employee to finish. The plugin does not inject a second
      // synthetic completion notice.
      delivery: 'parent',
    });
    // Cancellation can arrive while startActivation is pending. The returned
    // child is real and must be stopped, never hidden behind a cancelled/no-
    // worker label or overwritten as running by a late patchLane.
    flight.ownerSessionId = activation?.childId || null;
    if (activation?.childId) noteRuntimeSession(ctx, activation.childId, {
      role: 'worker', trigger: 'activation', workspace, laneId, runCount: priorRuns + 1,
      provider: lane.route?.provider, model: lane.route?.model, effort: lane.route?.reasoningEffort,
    });
    const accepted = store.load(workspace).lanes.find((l) => l.id === laneId);
    if (accepted?.status === 'cancelling') {
      if (!activation?.childId) {
        const settled = finishLateCancel(ctx, store, null, workspace, laneId, accepted.cancellation?.attempts, { confirmed: true, confirmedBy: 'activation_returned_no_worker' });
        return { cancelled: true, lane: settled.lane };
      }
      store.bindLaneCancelOwner(workspace, laneId, { ownerSessionId: activation.childId, ownerName: activation.name || activation.childId });
      const stopped = await stopLateAcceptedWorker(ctx, store, null, workspace, laneId, accepted.cancellation?.attempts);
      return { cancelled: true, ...stopped };
    }
    if (accepted?.status === 'cancelled') {
      // Defensive fallback for a pre-existing terminal cancellation: still
      // interrupt the newly revealed child, even though it cannot be relabeled.
      if (activation?.childId) {
        try { service(ctx, 'subagents')?.interrupt?.(activation.childId, { kind: 'user' }); } catch (error) { logWarn(ctx, '[codrive] 中断取消后迟到的员工失败:', errText(error)); }
      }
      return { cancelled: true, lane: accepted };
    }
    // Only a host-accepted activation becomes running. The employee id and
    // truthful running state are persisted together; a failed/timed-out call
    // never leaves a fake running lane behind.
    store.patchLane(workspace, laneId, { status: 'running', parkReason: null, runCount: priorRuns + 1, startedAt, endedAt: null, lastError: '', ownerSessionId: activation.childId, ownerName: activation.name || activation.childId }, `${laneId} 正在推进：${lane.title}`);
    for (const item of pending) store.markLaneUpdateDelivered(workspace, laneId, item.id);
    clearRootRetry(ctx, workspace, lane.rootSessionId);
    return activation;
  } catch (error) {
    const message = errText(error);
    logWarn(ctx, `[codrive] 无法启动任务 ${laneId}:`, message);
    try {
      const latest = store.load(workspace).lanes.find((l) => l.id === laneId);
      if (latest?.status === 'cancelling' && latest.cancellation?.state === 'pending') {
        // No activation handle came back. A rejected/timed-out accept is not a
        // running worker; settle the user's stop as cancelled without claiming
        // an employee was stopped. The outer scheduler will not retry it.
        const settled = finishLateCancel(ctx, store, null, workspace, laneId, latest.cancellation?.attempts, { confirmed: true, confirmedBy: 'activation_not_started', stopReason: message });
        return { cancelled: true, lane: settled.lane };
      }
      const code = error?.code ?? error?.cause?.code;
      if (code === 'ACTIVATION_LIMIT_REACHED') {
        // Capacity is a queue condition, not a task failure. The runtime's
        // reservation is authoritative; restore our optimistic running mark.
        store.patchLane(workspace, laneId, { status: 'ready', parkReason: null, runCount: priorRuns, startedAt: previousStartedAt, endedAt: null, lastError: '运行时并发名额已满，仍在队列等待补位', ownerSessionId: null }, `${laneId} 暂留队列：运行时并发名额已满，等待补位`);
        return { capacity: true };
      }
      store.patchLane(workspace, laneId, { status: 'failed', runCount: priorRuns, startedAt: previousStartedAt, lastError: message, endedAt: new Date().toISOString(), ownerSessionId: null }, `${laneId} 启动失败：${message}`);
    } catch (e) {
      logWarn(ctx, '[codrive] 记录任务启动失败时出错:', errText(e));
    }
    return null;
  } finally {
    if (startFlights.get(flightKey) === flight) startFlights.delete(flightKey);
  }
}

/** One serialized scheduler pass: priority/FIFO, observed per-root capacity. */
async function pumpOnce(ctx, store, workspace) {
  let state;
  try {
    state = store.advanceLanes(workspace).state;
  } catch (error) {
    logWarn(ctx, '[codrive] 解锁依赖失败:', errText(error));
    return;
  }
  // Reload after each launch: capacityOf includes routers and every child,
  // and completion/cancellation can change it while we await the runtime.
  for (let guard = 0; guard < 500; guard += 1) {
    state = store.load(workspace);
    const queue = orderedLanes(state).filter((l) => l.status === 'ready');
    if (!queue.length) return;
    let consumedAttempt = false;
    for (const item of queue) {
      const fresh = store.load(workspace).lanes.find((l) => l.id === item.id);
      if (fresh?.status !== 'ready') continue;
      if (isSessionPaused(ctx, item.rootSessionId)) continue;
      let cap = capacityForRoot(ctx, item.rootSessionId);
      if (!cap.online) {
        // A persisted main session is not a dead end: ask the host to restore
        // its ordinary Agent, then re-observe capacity before admitting work.
        const wake = await ensureRootAgent(ctx, item.rootSessionId);
        if (!wake.agent) {
          logWarn(ctx, `[codrive] 原主会话暂未恢复 ${item.rootSessionId}:`, wake.error || '宿主未返回 Agent');
          scheduleRootRetry(ctx, store, workspace, item.rootSessionId);
          continue; // still truthfully queued; no fake running/failed state
        }
        cap = capacityForRoot(ctx, item.rootSessionId);
        if (!cap.online) {
          scheduleRootRetry(ctx, store, workspace, item.rootSessionId);
          continue;
        }
      }
      if (cap.limit !== null && Number.isInteger(cap.running) && cap.running >= cap.limit) continue;
      const result = await startLane(ctx, store, workspace, item.id);
      if (result && result.capacity === true) continue; // lost a reservation race; leave it queued
      consumedAttempt = true;
      break; // launch or real failure changed capacity/status: observe again
    }
    if (!consumedAttempt) return;
  }
}

// Promises chain per original context and workspace, so simultaneous tool
// calls cannot both observe a free slot and over-launch the same tree.
const pumpFlights = new WeakMap();
async function pumpWorkspace(ctx, store, workspace) {
  if (prefsOf(ctx) && !prefsOf(ctx).enabled) return;
  let flights = pumpFlights.get(ctx);
  if (!flights) {
    flights = new Map();
    pumpFlights.set(ctx, flights);
  }
  const key = workspace.key;
  const previous = flights.get(key) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(() => pumpOnce(ctx, store, workspace));
  flights.set(key, current);
  try {
    return await current;
  } finally {
    if (flights.get(key) === current) flights.delete(key);
  }
}
function schedulePump(ctx, store, workspace) {
  void pumpWorkspace(ctx, store, workspace).catch((error) => logWarn(ctx, '[codrive] 推进队列出错:', errText(error)));
}

function interruptChild(ctx, ownerSessionId) {
  if (!ownerSessionId) return false;
  try {
    const runtime = service(ctx, 'subagents');
    if (typeof runtime?.interrupt !== 'function') return false;
    runtime.interrupt(ownerSessionId, { kind: 'user' });
    return true;
  } catch (error) {
    logWarn(ctx, '[codrive] 中断子 Agent 失败:', errText(error));
    return false;
  }
}

/**
 * Move a lane into cancelling, ask DSH's real subagent runtime to interrupt
 * its owner, and confirm only from a host fact (idle/unregistered/end event).
 * Returns queued:true while waiting; false + error when the host refused.
 */
async function cancelLaneNow(ctx, store, journal, continuity, workspace, laneId, { reason = '用户要求取消', source = 'manual' } = {}) {
  let requested;
  try {
    requested = store.requestLaneCancel(workspace, laneId, { reason, source }, HUMAN);
  } catch (error) {
    const lane = store.load(workspace).lanes.find((l) => l.id === laneId) || null;
    return { ok: false, queued: false, lane, error: errText(error) };
  }
  let lane = requested.lane;
  if (lane.status === 'cancelled') return { ok: true, queued: false, already: true, lane };
  if (requested.unchanged && lane.status === 'cancelling' && lane.cancellation?.state === 'pending') {
    // A second click while the host is already stopping this exact employee
    // is an idempotent read, not another interrupt request. Only an explicit
    // retry after `failed` creates a new attempt.
    return { ok: true, queued: true, already: true, lane };
  }
  const finish = (confirmed, detail) => {
    // A prior turn ending (or an idle poll) is not the end of a dispatch that
    // the host is still accepting: acceptance can wake the same child again.
    if (confirmed && hasPendingLaneDelivery(ctx, workspace, laneId)) {
      lane = store.load(workspace).lanes.find((l) => l.id === laneId) || lane;
      return { ok: true, queued: true, waitingForDelivery: true, lane };
    }
    let result;
    if (confirmed) result = store.confirmLaneCancel(workspace, lane.id, { confirmedBy: detail.confirmedBy, stopReason: detail.stopReason || null }, HUMAN);
    else result = store.failLaneCancel(workspace, lane.id, detail.error, HUMAN);
    lane = result.lane;
    if (continuity) {
      try { continuity.touchProject(workspace, store.load(workspace), journal.load(workspace), { latest: confirmed ? `已取消 ${lane.id}：${lane.title}；${lane.ownerName || '执行者'} 已停止` : `取消 ${lane.id} 未确认：${lane.lastError}` }); }
      catch { /* poll refresh heals the snapshot */ }
    }
    return confirmed
      ? { ok: true, queued: false, confirmed: true, lane }
      : { ok: false, queued: false, lane, error: detail.error };
  };
  const ownerId = lane.cancellation?.ownerSessionId || lane.ownerSessionId || '';
  if (!ownerId) {
    // The lane is ready and startActivation/ensureRootAgent is still in flight.
    // It has no child id yet, so neither "stopped" nor "nothing was started"
    // is known. Keep cancelling pending; startLane settles this the moment the
    // host either returns a real child or confirms that no child was accepted.
    if (laneStartFlight(ctx, workspace, lane.id)) {
      if (continuity) {
        try { continuity.touchProject(workspace, store.load(workspace), journal.load(workspace), { latest: `正在取消 ${lane.id}：宿主仍在启动员工，已请求在获得真实句柄后立即停止` }); }
        catch { /* poll refresh heals the snapshot */ }
      }
      return { ok: true, queued: true, waitingForStart: true, lane };
    }
    return finish(true, { confirmedBy: 'no_worker' });
  }
  if (hasPendingLaneDelivery(ctx, workspace, lane.id)) {
    // A done employee may still be idle while update/reuse is awaiting host
    // acceptance. An already-running employee, however, must receive the stop
    // request immediately; waiting for the send would leave it working during
    // cancellation. In BOTH cases remain cancelling while the send is pending:
    // acceptance can wake the child again after the old turn has ended.
    let interrupted = false;
    const live = liveAgent(ctx, ownerId);
    if (live && live.status !== 'idle') {
      const runtime = service(ctx, 'subagents');
      if (typeof runtime?.interrupt !== 'function') {
        return finish(false, { error: '派发请求仍等待宿主接受，且宿主子 Agent 运行时没有可用的 interrupt 原语，未发送停止请求；可重试取消' });
      }
      try {
        runtime.interrupt(ownerId, { kind: 'user' });
        interrupted = true;
      } catch (error) {
        return finish(false, { error: `派发请求仍在途中，宿主拒绝停止运行中的员工：${errText(error)}；可重试取消` });
      }
    }
    if (continuity) {
      try {
        continuity.touchProject(workspace, store.load(workspace), journal.load(workspace), {
          latest: interrupted
            ? `正在取消 ${lane.id}：已立即向运行中的员工发出停止请求，但派发仍等待宿主接受，继续等待最终确认`
            : `正在取消 ${lane.id}：派发请求仍等待宿主接受，尚未确认员工已停止`,
        });
      } catch { /* best effort */ }
    }
    return { ok: true, queued: true, waitingForDelivery: true, interrupted, lane: store.load(workspace).lanes.find((l) => l.id === laneId) || lane };
  }
  const agent = liveAgent(ctx, ownerId);
  if (!agent) return finish(true, { confirmedBy: 'no_live_worker' });
  if (agent.status === 'idle') return finish(true, { confirmedBy: 'host_idle' });
  const runtime = service(ctx, 'subagents');
  if (typeof runtime?.interrupt !== 'function') return finish(false, { error: '宿主子 Agent 运行时没有可用的 interrupt 原语，未发送停止请求' });
  try {
    runtime.interrupt(ownerId, { kind: 'user' });
  } catch (error) {
    return finish(false, { error: `宿主拒绝停止员工：${errText(error)}` });
  }
  const after = liveAgent(ctx, ownerId);
  if (!after) return finish(true, { confirmedBy: 'host_unregistered_after_interrupt' });
  if (after.status === 'idle') return finish(true, { confirmedBy: 'host_idle' });
  if (continuity) {
    try { continuity.touchProject(workspace, store.load(workspace), journal.load(workspace), { latest: `正在取消 ${lane.id}：已向员工 ${lane.ownerName || ownerId} 发出停止请求，等待宿主确认` }); }
    catch { /* best effort */ }
  }
  const deadline = Date.now() + CANCEL_SETTLE_TIMEOUT_MS;
  const attempt = lane.cancellation?.attempts;
  const watch = () => {
    const timer = setTimeout(() => {
      try {
        const current = store.load(workspace).lanes.find((l) => l.id === lane.id);
        if (!current || current.status !== 'cancelling' || current.cancellation?.attempts !== attempt) return;
        const live = liveAgent(ctx, ownerId);
        if (!live) { finish(true, { confirmedBy: 'host_unregistered' }); return; }
        if (live.status === 'idle') { finish(true, { confirmedBy: 'host_idle' }); return; }
        if (Date.now() >= deadline) { finish(false, { error: `宿主在 ${CANCEL_SETTLE_TIMEOUT_MS / 1000} 秒内未确认员工停止，可重试取消` }); return; }
        watch();
      } catch (error) {
        try { finish(false, { error: `确认取消时出错：${errText(error)}` }); } catch { /* state may already be terminal */ }
      }
    }, CANCEL_SETTLE_POLL_MS);
    timer.unref?.();
  };
  watch();
  return { ok: true, queued: true, lane };
}

/**
 * Finish a cancellation that was requested while the host was still accepting
 * its child. `attempt` fences stale timers from an earlier retry.
 */
function finishLateCancel(ctx, store, continuity, workspace, laneId, attempt, { confirmed, confirmedBy, stopReason = null, error = '' }) {
  let current = store.load(workspace).lanes.find((l) => l.id === laneId) || null;
  if (!current || current.status !== 'cancelling' || current.cancellation?.attempts !== attempt) {
    return { ok: current?.status === 'cancelled', queued: current?.status === 'cancelling', lane: current, stale: true };
  }
  if (confirmed && hasPendingLaneDelivery(ctx, workspace, laneId)) {
    return { ok: true, queued: true, waitingForDelivery: true, lane: current };
  }
  let result;
  if (confirmed) result = store.confirmLaneCancel(workspace, laneId, { confirmedBy, stopReason }, HUMAN);
  else result = store.failLaneCancel(workspace, laneId, error, HUMAN);
  const lane = result.lane;
  if (continuity) {
    try {
      continuity.touchProject(workspace, store.load(workspace), journal?.load(workspace) || null, {
        latest: confirmed
          ? `已取消 ${lane.id}：${lane.title}；员工 ${lane.ownerName || lane.cancellation?.ownerSessionId || '执行者'} 已停止`
          : `取消 ${lane.id} 尚未确认：${lane.lastError}`,
      });
    } catch { /* the next persisted state poll refreshes projects */ }
  }
  return confirmed
    ? { ok: true, queued: false, confirmed: true, lane }
    : { ok: false, queued: false, lane, error: detailError(error) };
}
function detailError(error) { return String(error || '宿主未确认员工停止'); }

/**
 * The host returned a real child handle after the user already requested
 * cancellation. Never mark that child running: interrupt it through the host
 * runtime and confirm only from an observable idle/unregistered/end fact.
 */
async function stopLateAcceptedWorker(ctx, store, continuity, workspace, laneId, attempt) {
  let lane = store.load(workspace).lanes.find((l) => l.id === laneId) || null;
  // A pending earlier delivery can settle during a newer retry attempt. Help
  // the current stop request rather than dropping its real interrupt because
  // the original attempt number is stale.
  if (lane?.status === 'cancelling' && lane.cancellation?.attempts !== attempt) attempt = lane.cancellation?.attempts;
  if (!lane || lane.status !== 'cancelling' || lane.cancellation?.attempts !== attempt) {
    return { ok: lane?.status === 'cancelled', queued: lane?.status === 'cancelling', lane, stale: true };
  }
  const ownerId = lane.cancellation?.ownerSessionId || lane.ownerSessionId || '';
  if (!ownerId) return { ok: false, queued: false, lane, error: '取消请求未绑定真实员工句柄' };
  const runtime = service(ctx, 'subagents');
  if (typeof runtime?.interrupt !== 'function') {
    return finishLateCancel(ctx, store, continuity, workspace, laneId, attempt, { confirmed: false, error: '宿主子 Agent 运行时没有可用的 interrupt 原语，未发送停止请求；可重试取消' });
  }
  try {
    runtime.interrupt(ownerId, { kind: 'user' });
  } catch (error) {
    return finishLateCancel(ctx, store, continuity, workspace, laneId, attempt, { confirmed: false, error: `宿主拒绝停止迟到的员工：${errText(error)}；可重试取消` });
  }
  const after = liveAgent(ctx, ownerId);
  if (!after || after.status === 'idle') {
    return finishLateCancel(ctx, store, continuity, workspace, laneId, attempt, { confirmed: true, confirmedBy: after ? 'late_start_host_idle' : 'late_start_host_unregistered' });
  }
  if (continuity) {
    try { continuity.touchProject(workspace, store.load(workspace), journal?.load(workspace) || null, { latest: `正在取消 ${lane.id}：已立即停止迟到的员工 ${lane.ownerName || ownerId}，等待宿主确认` }); }
    catch { /* best effort */ }
  }
  const deadline = Date.now() + CANCEL_SETTLE_TIMEOUT_MS;
  const watch = () => {
    const timer = setTimeout(() => {
      try {
        const current = store.load(workspace).lanes.find((l) => l.id === laneId);
        if (!current || current.status !== 'cancelling' || current.cancellation?.attempts !== attempt) return;
        const live = liveAgent(ctx, ownerId);
        if (!live) { finishLateCancel(ctx, store, continuity, workspace, laneId, attempt, { confirmed: true, confirmedBy: 'late_start_host_unregistered' }); return; }
        if (live.status === 'idle') { finishLateCancel(ctx, store, continuity, workspace, laneId, attempt, { confirmed: true, confirmedBy: 'late_start_host_idle' }); return; }
        if (Date.now() >= deadline) { finishLateCancel(ctx, store, continuity, workspace, laneId, attempt, { confirmed: false, error: `已向迟到员工发出停止请求，但宿主在 ${CANCEL_SETTLE_TIMEOUT_MS / 1000} 秒内未确认停止，可重试取消` }); return; }
        watch();
      } catch (error) {
        try { finishLateCancel(ctx, store, continuity, workspace, laneId, attempt, { confirmed: false, error: `确认迟到员工停止时出错：${errText(error)}，可重试取消` }); } catch { /* terminal state may already be settled */ }
      }
    }, CANCEL_SETTLE_POLL_MS);
    timer.unref?.();
  };
  watch();
  return { ok: true, queued: true, lane };
}

/**
 * Defensive stop for a host acceptance that arrives after some other writer
 * already persisted the cancelled terminal. The lane must stay cancelled, but
 * we still await an observable host fact instead of firing an interrupt and
 * returning while the re-woken employee is running.
 */
async function stopAlreadyCancelledAcceptedWorker(ctx, ownerSessionId) {
  const runtime = service(ctx, 'subagents');
  if (typeof runtime?.interrupt !== 'function') {
    return { ok: false, error: '已取消任务收到迟到唤醒，但宿主没有可用的 interrupt 原语' };
  }
  try {
    runtime.interrupt(ownerSessionId, { kind: 'user' });
  } catch (error) {
    return { ok: false, error: `已取消任务收到迟到唤醒，但宿主拒绝停止员工：${errText(error)}；可重试取消` };
  }
  const stopped = () => {
    const live = liveAgent(ctx, ownerSessionId);
    return !live || live.status === 'idle';
  };
  if (stopped()) return { ok: true, confirmedBy: 'already_cancelled_host_stopped' };
  const deadline = Date.now() + CANCEL_SETTLE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, CANCEL_SETTLE_POLL_MS));
    if (stopped()) return { ok: true, confirmedBy: 'already_cancelled_host_stopped' };
  }
  return { ok: false, error: `已取消任务收到迟到唤醒，已再次中断员工，但宿主在 ${CANCEL_SETTLE_TIMEOUT_MS / 1000} 秒内未确认停止` };
}

/**
 * A tracked update/reuse send has just settled while its lane is cancelling.
 * If accepted, or if an already-running worker still needs stopping, invoke
 * the real runtime interrupt and confirm only from host-observable idle/end.
 * A rejected send with an idle owner proves this delivery cannot wake it.
 */
async function settleCancelledLaneDelivery(ctx, store, continuity, workspace, laneId, ownerSessionId, { accepted = false, error = '' } = {}) {
  let lane = store.load(workspace).lanes.find((l) => l.id === laneId) || null;
  if (!lane) return { ok: false, queued: false, lane: null, error: '找不到正在取消的任务' };
  if (lane.status === 'cancelled') {
    // Defensive only: a tracked cancellation cannot confirm early. If a host
    // accepted after some other terminal writer, still try to stop that work.
    if (accepted) {
      const live = liveAgent(ctx, ownerSessionId);
      if (live && live.status !== 'idle') {
        const stopped = await stopAlreadyCancelledAcceptedWorker(ctx, ownerSessionId);
        if (!stopped.ok) logWarn(ctx, `[codrive] 迟到接受后停止员工未确认 ${ownerSessionId}:`, stopped.error);
        return { ok: stopped.ok, queued: false, confirmed: stopped.ok, already: true, lane, ...(stopped.error ? { error: stopped.error } : {}) };
      }
    }
    return { ok: true, queued: false, confirmed: true, already: true, lane };
  }
  if (lane.status !== 'cancelling') return { ok: false, queued: false, lane, error: '任务不在取消态，无法按取消结算这次派发' };
  const attempt = lane.cancellation?.attempts;
  if (lane.cancellation?.ownerSessionId !== ownerSessionId) {
    try { lane = store.bindLaneCancelOwner(workspace, laneId, { ownerSessionId, ownerName: lane.ownerName || ownerSessionId }).lane; }
    catch (e) { logWarn(ctx, '[codrive] 绑定在途派发员工失败:', errText(e)); }
  }
  const live = liveAgent(ctx, ownerSessionId);
  if (accepted || (live && live.status !== 'idle')) {
    return stopLateAcceptedWorker(ctx, store, continuity, workspace, laneId, attempt);
  }
  return finishLateCancel(ctx, store, continuity, workspace, laneId, attempt, {
    confirmed: true,
    confirmedBy: 'delivery_not_accepted',
    stopReason: error ? `派发未被宿主接受：${error}`.slice(0, 100) : null,
  });
}

/**
 * Automatic path for explicit human endings such as “安装包已损坏的问题已解决”
 * or “这个不用做了”. Only a unique matching employee can be stopped. Primary
 * sessions, completed lanes, ambiguous references and unrelated workers are
 * never cancellation targets; ambiguous/recognized-but-unmatched requests
 * leave a visible event explaining why nothing was stopped.
 */
async function applyCancelIntent(ctx, store, journal, continuity, workspace, raw) {
  const intent = detectCancelIntent(raw);
  if (!intent) return null;
  const lanes = store.load(workspace).lanes || [];
  const match = matchCancelTarget(intent, lanes);
  if (intent.kind === 'uncertain') {
    if (matchCancelTarget({ ...intent, kind: 'cancel', generic: true }, lanes).action !== 'none') {
      store.noteCancelNotice(workspace, 'cancel_intent_uncertain', `未取消任何员工：“${intent.reason}”是否定案还不明确，请明确说“问题已解决，停止相关任务”或点任务卡取消`, HUMAN);
    }
    return { action: 'uncertain', reason: intent.reason };
  }
  if (match.action !== 'cancel') {
    store.noteCancelNotice(workspace, `cancel_intent_${match.action}`, `未取消任何员工：${match.reason}`, HUMAN);
    return match;
  }
  const result = await cancelLaneNow(ctx, store, journal, continuity, workspace, match.lane.id, {
    reason: String(intent.reason || raw).slice(0, 800),
    source: intent.explicit ? 'human-intent-stop' : 'human-intent-resolved',
  });
  logWarn(ctx, `[codrive] 已识别用户结束意图，目标 ${match.lane.id}：${result.ok ? (result.queued ? '已请求宿主停止，等待确认' : '已取消') : `取消失败：${result.error}`}`);
  return { ...match, result };
}

/** Send one raw human update to its owner, deferring it while that lane is intentionally parked. */
async function deliverLaneUpdate(ctx, store, workspace, laneId, updateId, continuity = null) {
  let state = store.load(workspace);
  let lane = state.lanes.find((l) => l.id === laneId);
  const update = lane?.updates?.find((u) => u.id === updateId);
  if (!lane || !update || update.delivered) return { delivered: Boolean(update?.delivered), deferred: false };
  if (['cancelled', 'cancelling'].includes(lane.status)) return { delivered: false, deferred: false, cancelled: true };
  if (lane.status === 'ready' || lane.status === 'parked') return { delivered: false, deferred: true };
  if (!lane.ownerSessionId) {
    // A previous start failed before an owner existed: a new instruction gives it a fresh attempt.
    store.patchLane(workspace, laneId, { status: 'ready', parkReason: null, endedAt: null }, `${laneId} 收到新指示，重新准备启动`);
    schedulePump(ctx, store, workspace);
    return { delivered: false, deferred: true };
  }
  const runtime = service(ctx, 'subagents');
  const wasDone = lane.status === 'done';
  if (wasDone) {
    // Continuing a finished worker is reuse even when the user's correction
    // arrived through update. Archive its old round BEFORE sending so a failed
    // wake-up cannot leave an old accepted verdict attached to the new turn.
    try {
      store.noteLaneReuse(workspace, laneId, { mode: 'update', by: update.by, previousRound: lane.runCount || 0, updateId: update.id });
    } catch (error) {
      const message = errText(error);
      logWarn(ctx, `[codrive] 复用标记记录失败 ${laneId}:`, message);
      // Fail closed: without a durable archive of the previous acceptance,
      // waking the old child would attach stale evidence to a new turn.
      return { delivered: false, deferred: false, error: `旧一轮归档失败，尚未向原员工发送：${message}` };
    }
  }
  let root = liveAgent(ctx, lane.rootSessionId);
  let wakeError = '';
  if (runtime && typeof runtime.sendMessage === 'function' && !root) {
    const wake = await ensureRootAgent(ctx, lane.rootSessionId);
    root = wake.agent;
    wakeError = wake.error || '';
  }
  if (!runtime || typeof runtime.sendMessage !== 'function' || !root) {
    const reason = wakeError || '原会话或子 Agent 运行时不在线，更新尚未送达';
    store.patchLane(workspace, laneId, { status: 'failed', lastError: reason, endedAt: new Date().toISOString() });
    return { delivered: false, deferred: false, error: reason };
  }
  // A cancellation may have won while the root was being restored. Never
  // deliver new work into a lane that the user has already asked to stop.
  lane = store.load(workspace).lanes.find((l) => l.id === laneId);
  if (!lane || ['cancelled', 'cancelling'].includes(lane.status)) return { delivered: false, deferred: false, cancelled: true };
  const wasIdle = lane.status !== 'running';
  if (wasIdle) {
    const woken = store.patchLane(workspace, laneId, { status: 'running', parkReason: null, endedAt: null, lastError: '', runCount: (lane.runCount || 0) + 1, startedAt: lane.startedAt || new Date().toISOString() }, `${laneId} 收到用户更新，继续推进`);
    if (woken.lane.status === 'running') noteRuntimeSession(ctx, lane.ownerSessionId, { runCount: woken.lane.runCount, trigger: 'update-wake', laneId });
  }
  try {
    await sendTrackedLaneMessage(ctx, workspace, laneId, root, lane.ownerSessionId, [{ type: 'text', text: updateMessage(lane, update.text) }]);
    const afterSend = store.load(workspace).lanes.find((l) => l.id === laneId);
    if (!afterSend || ['cancelled', 'cancelling'].includes(afterSend.status)) {
      const stop = await settleCancelledLaneDelivery(ctx, store, continuity, workspace, laneId, lane.ownerSessionId, { accepted: true });
      return { delivered: false, deferred: false, cancelled: true, accepted: true, stop, lane: stop.lane, ...(stop.ok ? {} : { error: stop.error }) };
    }
    store.markLaneUpdateDelivered(workspace, laneId, update.id);
    return { delivered: true, deferred: false };
  } catch (error) {
    const message = errText(error);
    logWarn(ctx, `[codrive] 更新未能送达 ${laneId}:`, message);
    const afterFailure = store.load(workspace).lanes.find((l) => l.id === laneId);
    if (!afterFailure || ['cancelled', 'cancelling'].includes(afterFailure.status)) {
      const stop = await settleCancelledLaneDelivery(ctx, store, continuity, workspace, laneId, lane.ownerSessionId, { accepted: false, error: message });
      return { delivered: false, deferred: false, cancelled: true, accepted: false, stop, lane: stop.lane, ...(stop.ok ? {} : { error: stop.error }) };
    }
    store.patchLane(workspace, laneId, { status: 'failed', lastError: `更新未送达：${message}`, endedAt: new Date().toISOString() });
    return { delivered: false, deferred: false, error: message };
  }
}

/** A worker may explicitly park its own lane; this really cancels the turn at the runtime. */
async function pauseLane(ctx, store, workspace, laneId, reason = 'manual') {
  const state = store.load(workspace);
  const lane = state.lanes.find((l) => l.id === laneId);
  if (!lane) throw new CoDriveError('NOT_FOUND', `找不到任务 ${laneId}`);
  if (['done', 'cancelled', 'cancelling', 'parked'].includes(lane.status)) return lane;
  store.addLanePark(workspace, laneId, reason, reason === 'manual' ? '用户要求暂停' : '');
  interruptChild(ctx, lane.ownerSessionId);
  return store.load(workspace).lanes.find((l) => l.id === laneId);
}

async function resumeLaneWork(ctx, store, workspace, laneId) {
  const result = store.resumeLane(workspace, laneId, HUMAN);
  if (result.blockedBy?.length) return { ...result, blockedBy: result.blockedBy };
  if (result.unchanged) return result;
  const lane = result.lane;
  if (!lane.ownerSessionId) {
    schedulePump(ctx, store, workspace);
    return { ...result, started: true };
  }
  const runtime = service(ctx, 'subagents');
  let root = liveAgent(ctx, lane.rootSessionId);
  const pending = lane.updates.filter((u) => !u.delivered);
  if (runtime && typeof runtime.sendMessage === 'function' && !root) {
    const wake = await ensureRootAgent(ctx, lane.rootSessionId);
    root = wake.agent;
  }
  // Cancellation may have won while the root was being restored. A stop is
  // never permission to wake or resume the old employee.
  let current = store.load(workspace).lanes.find((l) => l.id === laneId);
  if (!current || ['cancelled', 'cancelling'].includes(current.status)) {
    return { state: store.load(workspace), lane: current, started: false, cancelled: true };
  }
  if (!runtime || typeof runtime.sendMessage !== 'function' || !root) {
    store.patchLane(workspace, laneId, { status: 'failed', lastError: '原会话或子 Agent 运行时不在线，无法恢复', endedAt: new Date().toISOString() });
    return { state: store.load(workspace), lane: store.load(workspace).lanes.find((l) => l.id === laneId), started: false };
  }
  const resumed = store.patchLane(workspace, laneId, { status: 'running', parkReason: null, endedAt: null, lastError: '', runCount: (lane.runCount || 0) + 1 }, `${laneId} 继续推进：${lane.title}`);
  if (resumed.lane.status === 'running') noteRuntimeSession(ctx, lane.ownerSessionId, { runCount: resumed.lane.runCount, trigger: 'resume', laneId });
  try {
    await sendTrackedLaneMessage(ctx, workspace, laneId, root, lane.ownerSessionId, [{ type: 'text', text: resumeMessage(lane, pending) }]);
    current = store.load(workspace).lanes.find((l) => l.id === laneId);
    if (!current || ['cancelled', 'cancelling'].includes(current.status)) {
      const stop = await settleCancelledLaneDelivery(ctx, store, null, workspace, laneId, lane.ownerSessionId, { accepted: true });
      return { state: store.load(workspace), lane: store.load(workspace).lanes.find((l) => l.id === laneId) || current, started: false, cancelled: true, stop };
    }
    for (const item of pending) store.markLaneUpdateDelivered(workspace, laneId, item.id);
  } catch (error) {
    const message = errText(error);
    logWarn(ctx, `[codrive] 无法恢复 ${laneId}:`, message);
    current = store.load(workspace).lanes.find((l) => l.id === laneId);
    if (!current || ['cancelled', 'cancelling'].includes(current.status)) {
      const stop = await settleCancelledLaneDelivery(ctx, store, null, workspace, laneId, lane.ownerSessionId, { accepted: false, error: message });
      return { state: store.load(workspace), lane: store.load(workspace).lanes.find((l) => l.id === laneId) || current, started: false, cancelled: true, stop };
    }
    store.patchLane(workspace, laneId, { status: 'failed', lastError: `恢复失败：${message}`, endedAt: new Date().toISOString() });
  }
  return { state: store.load(workspace), lane: store.load(workspace).lanes.find((l) => l.id === laneId), started: true };
}

function newLaneInput(workspace, agent, utterance, extra = {}) {
  const source = utterance.text;
  const scoped = typeof extra.brief === 'string' && extra.brief.trim() ? extra.brief.trim() : '';
  const kind = extra.kind === 'integration' ? 'integration' : 'work';
  const role = extra.role === undefined ? (kind === 'integration' ? 'integrator' : 'generalist') : normalizeRole(extra.role);
  const contextMode = extra.contextMode === undefined ? 'auto' : extra.contextMode;
  if (!['auto', 'warm', 'fresh'].includes(contextMode)) { const error = new Error('contextMode 只能是 auto、warm 或 fresh'); error.code = 'ROUTE_INVALID'; throw error; }
  const route = extra.route === undefined ? null : resolveRoute(extra.route, {});
  return {
    // In the main-session protocol the raw words stay in the journal and the
    // worker receives only the scoped assignment written for its slice.
    text: scoped || source,
    title: typeof extra.title === 'string' && extra.title.trim() ? extra.title.trim().slice(0, 80) : deriveTitle(source),
    brief: scoped || source,
    priority: Number.isInteger(extra.priority) ? extra.priority : 5,
    dependsOn: Array.isArray(extra.dependsOn) ? extra.dependsOn : [],
    rootSessionId: utterance.rootSessionId || agent?.id,
    originUtteranceId: utterance.id,
    specVersion: extra.specVersion || '',
    requirementIds: Array.isArray(extra.requirementIds) ? extra.requirementIds : [],
    acceptance: extra.acceptance || '',
    acceptanceItems: Array.isArray(extra.acceptanceItems) ? extra.acceptanceItems : [],
    kind, role, route, contextMode,
  };
}

/** Deterministic fallback that still uses the real runtime and preserves raw words. */
async function fallbackRoute(ctx, store, workspace, utteranceId, why) {
  let state = store.load(workspace);
  let utterance = state.utterances.find((u) => u.id === utteranceId);
  if (!utterance || !['routing', 'received'].includes(utterance.status)) return;
  const root = liveAgent(ctx, utterance.rootSessionId);
  const choice = heuristicRoute(utterance.text, state.lanes);
  try {
    if (choice.action === 'create') {
      const { lane } = store.addLane(workspace, newLaneInput(workspace, root, utterance), { role: 'agent', name: '共驾台' });
      store.recordDispatch(workspace, utterance.id, 'create', lane.id, choice.reason);
      store.finishUtterance(workspace, utterance.id, 'fallback', `${why}；${choice.reason}`);
      schedulePump(ctx, store, workspace);
      return;
    }
    if (choice.action === 'veto') {
      const result = await cancelLaneNow(ctx, store, null, null, workspace, choice.targetLaneId, { reason: utterance.text, source: 'intent' });
      const detail = result.ok
        ? (result.queued ? `已请求取消并通知宿主停止员工：${choice.reason}` : `已确认取消：${choice.reason}`)
        : `取消失败：${result.error}`;
      store.recordDispatch(workspace, utterance.id, 'veto', choice.targetLaneId, detail);
      store.finishUtterance(workspace, utterance.id, 'fallback', `${why}；${choice.reason}`);
      return;
    }
    if (choice.action === 'update') {
      const { update } = store.addLaneUpdate(workspace, choice.targetLaneId, utterance.text, utterance.by);
      await deliverLaneUpdate(ctx, store, workspace, choice.targetLaneId, update.id);
      store.recordDispatch(workspace, utterance.id, 'update', choice.targetLaneId, choice.reason);
      store.finishUtterance(workspace, utterance.id, 'fallback', `${why}；${choice.reason}`);
    }
  } catch (error) {
    logWarn(ctx, '[codrive] 默认分派出错:', errText(error));
    store.finishUtterance(workspace, utterance.id, 'failed', `分派失败：${errText(error)}`);
  }
}

async function startRouter(ctx, store, workspace, utteranceId) {
  let state = store.load(workspace);
  const utterance = state.utterances.find((u) => u.id === utteranceId);
  if (!utterance) return;
  const runtime = service(ctx, 'subagents');
  const root = liveAgent(ctx, utterance.rootSessionId);
  if (!runtime || typeof runtime.startActivation !== 'function' || !root || typeof runtime.getProvider !== 'function' || !runtime.getProvider('spawn')) {
    await fallbackRoute(ctx, store, workspace, utteranceId, '子 Agent 运行时不可用');
    return;
  }
  store.setUtteranceRouting(workspace, utteranceId, { status: 'routing', note: '正在理解并分派给你的 Agent…' });
  let activation;
  let routerReservation = null;
  try {
    const routerText = routerPrompt(utterance, workspace, store.load(workspace));
    const cost = costOf(ctx);
    if (cost) routerReservation = cost.reserveAux(workspace, { kind: 'route', input: routerText, maxTokens: 0 });
    activation = await runtime.startActivation({
      provider: 'spawn',
      name: `cd-router-${utteranceId.replace(/[^a-z0-9-]/gi, '')}-${randomUUID().slice(0, 6)}`,
      label: `共驾台 · 分派 ${utteranceId}`,
      parent: root,
      prompt: [{ type: 'text', text: routerText }],
      signal: AbortSignal.timeout(120_000),
      delivery: 'caller',
    });
  } catch (error) {
    if (routerReservation) costOf(ctx)?.releaseAux(workspace, routerReservation);
    logWarn(ctx, '[codrive] 无法启动路由协调器:', errText(error));
    await fallbackRoute(ctx, store, workspace, utteranceId, '协调器启动失败');
    return;
  }
  if (activation?.childId) {
    COST_RUNTIME.get(ctx)?.routerReservations?.set(activation.childId, { reservationId: routerReservation, workspace });
    noteRuntimeSession(ctx, activation.childId, { role: 'auxiliary', trigger: 'route', workspace });
  }
  store.setUtteranceRouting(workspace, utteranceId, { status: 'routing', routerSessionId: activation.childId, note: '正在理解并分派给你的 Agent…' });
  const timer = setTimeout(() => {
    try {
      const current = store.load(workspace).utterances.find((u) => u.id === utteranceId);
      if (current?.status !== 'routing') return;
      interruptChild(ctx, current.routerSessionId);
      void fallbackRoute(ctx, store, workspace, utteranceId, '协调器超时').catch((error) => logWarn(ctx, '[codrive] 超时兜底失败:', errText(error)));
    } catch (error) {
      logWarn(ctx, '[codrive] 路由超时处理失败:', errText(error));
    }
  }, ROUTER_TIMEOUT_MS);
  timer.unref?.();
}

/** Receives official runtime facts; updates durable lanes and unlocks dependents. */
async function onSubagentFinished(ctx, store, info, continuity = null, journal = null) {
  const parent = liveAgent(ctx, info.parentSessionId);
  const workspace = parent ? workspaceForAgent(ctx, parent) : null;
  if (!workspace) return;
  const state = store.load(workspace);
  const heldRoute = COST_RUNTIME.get(ctx)?.routerReservations?.get(info.id);
  if (heldRoute) {
    COST_RUNTIME.get(ctx).routerReservations.delete(info.id);
    costOf(ctx)?.releaseAux(heldRoute.workspace, heldRoute.reservationId);
  }
  const routerUtterance = state.utterances.find((u) => u.routerSessionId === info.id);
  if (routerUtterance) {
    if (routerUtterance.status === 'routing') {
      if (routerUtterance.dispatches.length > 0) {
        const summary = routerUtterance.dispatches.map((d) => `${d.action}${d.laneId ? ` ${d.laneId}` : ''}`).join('、');
        store.finishUtterance(workspace, routerUtterance.id, 'routed', `已分派：${summary}`);
      } else {
        await fallbackRoute(ctx, store, workspace, routerUtterance.id, info.stopReason === 'completed' ? '协调器未调用分派工具' : `协调器${info.stopReason || '异常结束'}`);
      }
    }
    // A router occupies the same per-root pool as workers. Its teardown can
    // be exactly what makes room for the first queued worker.
    await pumpWorkspace(ctx, store, workspace);
    return;
  }
  const lane = state.lanes.find((l) => l.ownerSessionId === info.id);
  if (!lane) return;
  if (lane.status === 'cancelling') {
    if (hasPendingLaneDelivery(ctx, store, workspace, lane.id)) {
      // This is the OLD turn ending after an early interrupt. The tracked
      // update/reuse may still be accepted and wake the child into a NEW turn,
      // so neither this event nor an idle poll can settle the cancellation.
      await pumpWorkspace(ctx, store, workspace);
      return;
    }
    // The user's cancellation wins even when the stopping turn happened to
    // finish with `completed` before abort was observed. Keep it cancelled,
    // never convert a late result into a successful delivery.
    store.confirmLaneCancel(workspace, lane.id, { confirmedBy: 'subagent_end', stopReason: info.stopReason || null }, HUMAN);
    if (continuity && journal) {
      try {
        const fresh = store.load(workspace);
        continuity.touchProject(workspace, fresh, journal.load(workspace), { latest: `已取消 ${lane.id}：${lane.title}；员工 ${lane.ownerName || info.id} 已停止` });
      } catch { /* the next persisted state poll refreshes projects */ }
    }
    await pumpWorkspace(ctx, store, workspace);
    return;
  }
  if (lane.status !== 'running') {
    // A confirmed cancellation wins over the late event, but releasing its slot
    // must still admit the next queued sibling.
    await pumpWorkspace(ctx, store, workspace);
    return;
  }
  if (lane.relayRequested) {
    // The owner asked for a fresh context and was really interrupted. This is
    // a handoff, not completion/failure: keep the same lane, durable inputs and
    // checkpoint, release the old child, then admit one brand-new child.
    store.clearLaneRelay(workspace, lane.id);
    try {
      store.patchLane(workspace, lane.id, {
        status: 'ready', parkReason: null, ownerSessionId: null, ownerName: null,
        endedAt: null, lastError: '', lastOutput: `执行者 r${lane.runCount || 1} 已交接；新执行者将从交接点 v${lane.checkpoint?.revision || '?'} 继续。`,
      }, `${lane.id} 交接中：旧执行者已结束，正在启动全新执行者`);
      const admitted = await startLane(ctx, store, workspace, lane.id);
      if (admitted && admitted.capacity === true) schedulePump(ctx, store, workspace);
    } catch (error) {
      logWarn(ctx, `[codrive] 交接 ${lane.id} 失败:`, errText(error));
      try {
        store.patchLane(workspace, lane.id, { status: 'failed', lastError: `交接启动失败：${errText(error)}`, endedAt: new Date().toISOString() }, `${lane.id} 交接失败`);
      } catch { /* best effort */ }
    }
    await pumpWorkspace(ctx, store, workspace);
    return;
  }
  if (info.stopReason === 'completed') {
    const output = outputText(info.lastAssistantMessage).slice(0, LIMITS.laneOutput);
    store.patchLane(workspace, lane.id, { status: 'done', resultStatus: 'completed', verificationStatus: 'pending', verification: null, lastOutput: output || '（Agent 完成了本轮，没有文本摘要）', lastError: '', endedAt: new Date().toISOString() }, `${lane.id} 自报完成，待主会话验收：${lane.title}`);
    // Coordination is kept out of the human conversation transcript. The
    // outstanding verification stays visible in the live digest and UI; the
    // single main session checks it on its next turn or when the human asks.
    logWarn(ctx, `[codrive] ${lane.id} 已自报完成，等待主会话验收（不向用户对话注入协调消息）。`);
  } else if (info.stopReason === 'aborted') {
    store.patchLane(workspace, lane.id, { status: 'failed', resultStatus: 'aborted', verificationStatus: 'pending', lastError: '执行被中止（可继续以恢复）', endedAt: new Date().toISOString() }, `${lane.id} 被中止：${lane.title}`);
  } else {
    const tail = outputText(info.lastAssistantMessage).slice(0, 500);
    store.patchLane(workspace, lane.id, { status: 'failed', resultStatus: 'failed', verificationStatus: 'pending', lastError: `子 Agent 结束：${info.stopReason || 'unknown'}${tail ? ` · ${tail}` : ''}`, endedAt: new Date().toISOString() }, `${lane.id} 未完成：${info.stopReason || 'unknown'}`);
  }
  // Completed, failed, cancelled or partially aborted: any release of this
  // slot gives queued siblings (including other independent roots) a chance.
  await pumpWorkspace(ctx, store, workspace);
}

async function deliverAutoAnswers(ctx, store, workspace, items) {
  const results = [];
  for (const { question, entry } of items) {
    const text = renderAnswerMessage(question, entry);
    const attempt = await singleFlight(ctx, flightKey(workspace, question.id), async () => {
      const result = await deliverAnswer(ctx, question.by?.sessionId, text);
      store.markDelivered(workspace, question.id, result.delivered, result.error);
      return result;
    });
    results.push({ questionId: question.id, delivered: attempt.delivered, ...(attempt.error ? { error: attempt.error } : {}) });
  }
  return results;
}

function workspaceReport(ctx, prefs, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) return null;
  let agent;
  try { agent = service(ctx, 'agents')?.get?.(sessionId); } catch { agent = undefined; }
  if (!agent) return null;
  const detected = detectedWorkspaceForAgent(agent);
  if (!detected) return null;
  const override = prefs.overrideFor(sessionId);
  const effective = workspaceForAgent(ctx, agent) || detected;
  return { detected: detected.path, effective: effective.path, override, overridden: Boolean(override) };
}

function settingsPayload(ctx, prefs, store, sessionId) {
  const raw = prefs.read();
  const report = workspaceReport(ctx, prefs, sessionId);
  let policy = null;
  if (report) {
    try { policy = store.load(resolveWorkspace(report.effective, [])).policy || { mode: 'ask' }; } catch { policy = null; }
  }
  return {
    enabled: raw.enabled === true,
    eventLimit: raw.eventLimit,
    eventLimits: [...EVENT_LIMITS],
    updateCheckMinutes: raw.updateCheckMinutes,
    updateCheckOptions: UPDATE_CHECK_OPTIONS.map((option) => ({ ...option })),
    userDictionary: raw.userDictionary.slice(),
    userDictionaryMax: 100,
    userDictionaryTermMax: 40,
    paused: isSessionPaused(ctx, sessionId),
    updatedAt: raw.updatedAt || null,
    workspace: report,
    policy,
  };
}

function auxiliaryHooks(ctx, workspace) {
  const cost = costOf(ctx);
  if (!cost || !workspace) return {};
  return {
    beforeCall: async ({ kind, maxTokens, input }) => cost.reserveAux(workspace, { kind, maxTokens, input }),
    afterCall: async ({ reservationId, ok, usage, error }) => {
      try { cost.settleAux(workspace, { reservationId, ok, usage, error }); }
      catch (settleError) { logWarn(ctx, '[codrive] 辅助调用记账失败:', errText(settleError)); }
    },
  };
}

async function modelReviewFor(ctx, raw, sessionId, dictionary = [], workspace = null) {
  try {
    const review = await requestInputReview({
      llm: service(ctx, 'llm'),
      selection: service(ctx, 'agentDefaultModel')?.currentSelection?.(),
      raw,
      sessionId: sessionId || 'codrive-input-review',
      dictionary,
      ...auxiliaryHooks(ctx, workspace),
    });
    return { review };
  } catch (error) {
    const code = error && typeof error.code === 'string' ? error.code : 'MODEL_FAILED';
    const reason = error instanceof Error ? error.message : String(error);
    logWarn(ctx, '[codrive] 模型输入校订不可用，按原文继续:', reason);
    const readable = code === 'MODEL_UNAVAILABLE' ? '当前没有可用的对话模型或模型选择'
      : code === 'MODEL_TIMEOUT' ? '模型校订超时'
      : code === 'QUOTE_MUTATED' ? '模型试图修改引用内容，已拒绝'
      : `模型校订失败（${reason.slice(0, 120)}）`;
    return {
      review: {
        raw,
        corrected: raw,
        corrections: [],
        ambiguity: null,
        confidence: 'low',
        needsChoice: false,
        summary: '模型校订暂时不可用，已按原文继续。',
        status: 'unavailable',
        error: readable,
        errorCode: code,
        quotes: analyzeRequest(raw).quotes,
      },
    };
  }
}

function rawUserText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content.map((block) => block && block.type === 'text' && typeof block.text === 'string' ? block.text : '').join('\n').trim();
}

const ledgerConfig = new WeakMap();
const ledgerRecoveryCache = new WeakMap();
// A real user message is normally committed synchronously by the native inbox
// observer before the model can call a tool. If a different host path exposes
// the model turn a few ticks before its transcript/inbox write settles, give
// that real write a short bounded window instead of failing the first
// dispatch. This only re-reads host/journal data; it never fabricates or
// reorders an utterance.
const DISPATCH_LEDGER_GRACE_MS = 350;
const DISPATCH_LEDGER_POLL_MS = 20;
const VALID_MESSAGE_ID = /^[A-Za-z0-9._:-]{1,200}$/;
// Native inbox observer writes both durable ledgers synchronously. The
// journal append is the commit point; a store failure is repaired from it.
function captureNativeHuman(ctx, store, journal, workspace, agent, message, raw) {
  const messageId = typeof message.id === 'string' && VALID_MESSAGE_ID.test(message.id.trim()) ? message.id.trim() : undefined;
  const hostSeq = Number.isInteger(message.seq) && message.seq >= 0 ? message.seq : undefined;
  const options = { origin: 'native-inbox', claimRpc: true, ...(messageId ? { messageId } : {}), ...(hostSeq !== undefined ? { hostSeq } : {}) };
  const by = { role: 'human', name: '用户', sessionId: agent.id };
  const saved = journal.addUtterance(workspace, raw, by, options);
  try {
    if (saved.duplicate) store.syncUtterances(workspace, [saved.utterance]);
    else store.addUtterance(workspace, raw, by, { id: saved.utterance.id, at: saved.utterance.at, ...(messageId ? { messageId } : {}), origin: 'native-inbox', ...(hostSeq !== undefined ? { hostSeq } : {}) });
  } catch (error) {
    logWarn(ctx, '[codrive] 原话已写入持久账本，任务面板镜像失败:', errText(error));
  }
  return saved.utterance;
}
// Idempotent repair from the host's actual user/message rows. It never reads
// agent reports/tool outputs as human words and never edits old raw text.
function recoverLedger(ctx, store, journal, workspace, { force = false } = {}) {
  let cache = ledgerRecoveryCache.get(ctx);
  if (!cache) { cache = new Map(); ledgerRecoveryCache.set(ctx, cache); }
  const hit = cache.get(workspace.key);
  const now = Date.now();
  if (!force && hit && now - hit.at < 3000) return hit.result;
  try {
    const result = recoverHumanLedger({ workspace, store, journal, ...(ledgerConfig.get(ctx) || {}) });
    cache.set(workspace.key, { at: now, result });
    return result;
  } catch (error) {
    logWarn(ctx, '[codrive] 核对宿主真实用户原话失败（不会伪造或改动原话）:', errText(error));
    cache.set(workspace.key, { at: now, result: null });
    return null;
  }
}
function savedWorkspaces(store) {
  const list = [];
  let files;
  try { files = readdirSync(store.root).filter((name) => name.endsWith('.json')); } catch { return list; }
  for (const name of files) {
    try {
      const saved = JSON.parse(readFileSync(join(store.root, name), 'utf8'));
      const ws = saved?.workspace;
      // Store v4 persists `workspace` as the canonical path string; older
      // snapshots used {path,key}. Accept both and always derive the key from
      // the persisted path rather than trusting a filename or arbitrary key.
      const path = typeof ws === 'string' ? ws : ws && typeof ws.path === 'string' ? ws.path : null;
      if (!path) continue;
      const key = workspaceKey(path);
      if (ws && typeof ws === 'object' && ws.key && ws.key !== key) continue;
      if (name !== workspaceFileName(key)) continue;
      list.push({ path, key });
    } catch { /* unrelated or incomplete file: never modify it */ }
  }
  return list;
}
function recoverAllLedgers(ctx, store, journal) {
  const workspaces = savedWorkspaces(store);
  for (const workspace of workspaces) {
    try { recoverLedger(ctx, store, journal, workspace, { force: true }); } catch (error) { logWarn(ctx, '[codrive] 启动时恢复原话失败:', errText(error)); }
  }
  return workspaces;
}

// The browser's composer is no longer intercepted. Review is a read-only
// consequence of the host's real inbox insertion, so it cannot alter, hold or
// duplicate the words the user actually sent.
function onInboxInserted(ctx, prefs, store, journal, continuity, { agent, message } = {}) {
  if (!prefs.enabled || !continuity || !agent?.id || message?.source?.kind !== 'user') return;
  const raw = rawUserText(message);
  if (!raw) return;
  let workspace;
  try {
    workspace = workspaceForAgent(ctx, agent);
    if (!workspace) return;
    let c = journal.load(workspace);
    // A brand-new workspace may receive its first human message before the
    // browser has called state(). The first real top-level inbox sender is
    // the natural main session, exactly as identifyIn({bind:true}) decides.
    // Never steal an already-bound workspace from another main session.
    if (!c.primary?.sessionId) {
      journal.bindPrimary(workspace, agent.id, { role: 'human', name: '用户', sessionId: agent.id });
      c = journal.load(workspace);
    }
    if (c.primary?.sessionId !== agent.id) return;
    // Capture is a consequence of the host already accepting the human message.
    // It is independent of plan review, goal/spec existence and pause of model
    // turns: the words remain inspectable/dispatchable even while paused.
    try { captureNativeHuman(ctx, store, journal, workspace, agent, message, raw); }
    catch (error) { logWarn(ctx, '[codrive] 自动记录用户原话失败（宿主消息未被改动）:', errText(error)); }
    if (isSessionPaused(ctx, agent.id)) return;
    // Human ending instructions are interpreted only after the host accepted
    // the original message. The same observer also calls the host's real
    // subagent interrupt for a unique matching employee; no primary message
    // is removed, steered, cancelled or rewritten by this feature.
    try {
      const pendingIntent = applyCancelIntent(ctx, store, journal, continuity, workspace, raw);
      if (pendingIntent && typeof pendingIntent.catch === 'function') pendingIntent.catch((error) => logWarn(ctx, '[codrive] 识别结束意图失败（宿主消息未被改动）:', errText(error)));
    } catch (error) {
      logWarn(ctx, '[codrive] 识别结束意图失败（宿主消息未被改动）:', errText(error));
    }
    // v0.34.0: never remove, steer, followup, cancel, reorder or rewrite a
    // human message — whether the main session is running, awaiting a report
    // or idle. DSH owns normal delivery. This observer only schedules the
    // after-the-fact plan review against the original accepted message.
    const state = store.load(workspace);
    if (!state.goal?.text && !(state.lanes || []).length && !(c.specs || []).length) return;
    const messageId = typeof message.id === 'string' && message.id ? message.id : `anon-${Date.now()}`;
    const saved = continuity.beginReview(workspace, messageId, raw, { ownerSessionId: agent.id });
    if (saved.duplicate) return;
    void (async () => {
      let review = null;
      let watchdog = null;
      try {
        // Context assembly is inside the guarded background task too: after
        // beginReview persisted "reviewing", even a setup failure must reach
        // finally and seal the row instead of waiting for a later host boot.
        const context = `${postReviewContext(state, raw)}\n当前活设计：${JSON.stringify(currentSpec(c) || null).slice(0, 6000)}`;
        const controller = new AbortController();
        const limit = new Promise((_, reject) => {
          watchdog = setTimeout(() => {
            const timeoutError = new Error('后台计划审校超时，未完成判定。');
            timeoutError.name = 'TimeoutError';
            timeoutError.code = 'MODEL_TIMEOUT';
            controller.abort(timeoutError);
            reject(timeoutError);
          }, POST_REVIEW_WATCHDOG_MS);
          watchdog.unref?.();
        });
        // Promise.race also covers a stream that ignores its abort signal.
        const selection = service(ctx, 'agentDefaultModel')?.currentSelection?.();
        const cost = costOf(ctx);
        const runReview = () => Promise.race([
          requestPlanReview({
            llm: service(ctx, 'llm'), selection,
            context, sessionId: agent.id, signal: controller.signal, timeoutMs: POST_REVIEW_TIMEOUT_MS,
            ...auxiliaryHooks(ctx, workspace),
          }),
          limit,
        ]);
        if (cost) {
          // One review per identical human words + design context + model +
          // prompt version. Concurrent repeats share a single in-flight call;
          // a cached result wakes no model. Failures are never cached.
          const key = cost.auxKey({ kind: 'plan_review', raw, context, selection, promptVersion: REVIEW_PROMPT_VERSION, maxTokens: 1200 });
          review = (await cost.once(workspace, key, runReview)).value;
        } else {
          review = await runReview();
        }
      } catch (error) {
        review = reviewFailure(error, { code: 'REVIEW_FAILED', message: '后台计划审校失败' });
        logWarn(ctx, review.status === 'interrupted' ? '[codrive] 发送后计划审校被中断:' : '[codrive] 发送后计划审校不可用:', `${review.errorCode} · ${errText(error)}`);
      } finally {
        // Every exit path above — resolved, rejected/cancelled, timeout or an
        // unexpected throw — seals the durable "reviewing" row exactly once.
        // finishReview is idempotent and never overwrites an existing terminal.
        if (watchdog) clearTimeout(watchdog);
        try {
          const outcome = review && typeof review === 'object' && !Array.isArray(review)
            ? review : reviewFailure(null, { code: 'REVIEW_FAILED', message: '后台计划审校没有返回结果' });
          const item = continuity.finishReview(workspace, saved.item.id, outcome);
          if (item?.status === 'conflict') {
            logWarn(ctx, `[codrive] 发送后发现原话与当前计划冲突：${String(item.alert).slice(0, 300)}`);
          }
          if (item) {
            const latest = item.status === 'conflict' ? `需要确认方向：${String(item.ambiguity?.question || '').slice(0, 120)}`
              : item.status === 'passed' ? '已完成后台审核'
              : ['unavailable', 'interrupted'].includes(item.status) ? '该条后台复审未完成，原话已正常送达。' : '已保存后台复审结果';
            continuity.touchProject(workspace, store.load(workspace), journal.load(workspace), { latest });
          }
        } catch (error) { logWarn(ctx, '[codrive] 保存发送后审校结果失败:', errText(error)); }
      }
    })().catch((error) => { logWarn(ctx, '[codrive] 发送后审校后台任务异常:', errText(error)); });
  } catch (error) { logWarn(ctx, '[codrive] 安排发送后审校失败:', errText(error)); }
}

// Once every work lane has passed verification, schedule a real employee for
// independent final integration. The main session stays a project manager: it
// must not implement or run long checks itself. The integration lane uses the
// ordinary worker scheduler, evidence trail and parent-delivered report/wake.
function ensureIntegrationLane(ctx, store, journal, continuity, workspace) {
  if (!continuity) return null;
  const state = store.load(workspace);
  const gate = deliveryGate(state);
  if (gate.status !== 'needs_integration') return null;
  const primaryId = journal.load(workspace).primary?.sessionId;
  const agent = primaryId ? liveAgent(ctx, primaryId) : null;
  if (!agent) return null;
  const work = state.lanes.filter((lane) => lane.kind !== 'integration' && !['cancelled', 'cancelling'].includes(lane.status));
  const c = journal.load(workspace);
  const spec = currentSpec(c);
  const brief = `你是接受主会话委派的真实集成员工，负责最终集成与端到端验证，主会话不会亲自接手实现或跑长测试。所有工作子任务已通过各自验收，但自报不等于可交付：请读取并实际检查 ${work.map((lane) => `${lane.id} ${lane.title}`).join('、')} 的产物是否相互兼容、合并后是否覆盖原始目标与活设计，运行必要的端到端命令/测试并保存可核对证据。发现集成缺陷时由你修复、补回归并重新运行受影响检查；无法在本切片内修复或确实需要用户拍板的，如实向主会话汇报阻塞、事实与推荐，不伪造通过。完成后向主会话正式汇报：做了什么、逐项验收结果、实测数字/命令/流程证据、遗留风险与未验证项；先标记待验收，只有主会话能验收，你不能给自己通过。`;
  const extra = {
    kind: 'integration', title: '总控集成与最终验收', brief, priority: 1,
    specVersion: spec?.id || '', requirementIds: (spec?.requirements || []).filter((r) => r.status !== 'removed').map((r) => r.id),
    acceptance: '所有工作产物已实际整合，端到端结果符合原始目标；验收证据可核对，不能只汇总自报完成。',
    acceptanceItems: [{ id: 'integration-e2e', text: '所有工作产物已实际整合；按原目标完成端到端验证并记录真实证据。' }],
  };
  const { lane } = store.addLane(workspace, newLaneInput(workspace, agent, { text: brief, rootSessionId: agent.id }, extra), { role: 'agent', name: '共驾台' });
  continuity.touchProject(workspace, store.load(workspace), c, { latest: '所有子任务已验收，已交给集成员工做最终端到端验证' });
  // addLane only queues the lane; explicitly kick the serialized scheduler so
  // the integration employee really starts without waiting for an unrelated
  // dispatch or host event. The main session still gets this tool return
  // immediately and is woken again by the employee's report.
  schedulePump(ctx, store, workspace);
  return lane;
}

async function rpc(ctx, prefs, store, journal, method, body, onUpdateIntervalChange, reviews, continuity, live) {
  if (method === 'settings') return { settings: settingsPayload(ctx, prefs, store, body.sessionId) };
  if (method === 'set_settings') {
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw new CoDriveError('INVALID_FIELD', 'enabled 必须是布尔值');
    if (body.eventLimit !== undefined && !EVENT_LIMITS.includes(Number(body.eventLimit))) throw new CoDriveError('INVALID_FIELD', `最近动态条数只能从 ${EVENT_LIMITS.join(' / ')} 中选择`);
    if (body.updateCheckMinutes !== undefined && !UPDATE_CHECK_MINUTES.includes(Number(body.updateCheckMinutes))) throw new CoDriveError('INVALID_FIELD', `自动检查更新间隔只能从 ${UPDATE_CHECK_MINUTES.join(' / ')} 分钟中选择`);
    if (body.userDictionary !== undefined && !Array.isArray(body.userDictionary)) throw new CoDriveError('INVALID_FIELD', '用户词典必须是词语列表');
    if (body.enabled === undefined && body.eventLimit === undefined && body.updateCheckMinutes === undefined && body.userDictionary === undefined) throw new CoDriveError('INVALID_FIELD', 'enabled、eventLimit、updateCheckMinutes 或 userDictionary 至少提供一个');
    if (body.enabled !== undefined) prefs.setEnabled(body.enabled);
    if (body.eventLimit !== undefined) prefs.setEventLimit(Number(body.eventLimit));
    if (body.updateCheckMinutes !== undefined) {
      prefs.setUpdateCheckMinutes(Number(body.updateCheckMinutes));
      if (typeof onUpdateIntervalChange === 'function') onUpdateIntervalChange(Number(body.updateCheckMinutes));
    }
    if (body.userDictionary !== undefined) {
      try {
        prefs.setUserDictionary(body.userDictionary);
      } catch {
        throw new CoDriveError('INVALID_FIELD', '每个词典词语需为 1–40 个字符、最多 100 个，且不能重复');
      }
    }
    return { settings: settingsPayload(ctx, prefs, store, body.sessionId) };
  }
  const workspace = workspaceForSession(ctx, body.sessionId);
  let ident = identifyIn(ctx, store, journal, workspace, body.sessionId, {
    bind: prefs.enabled && !isSessionPaused(ctx, body.sessionId),
  });
  if (!prefs.enabled && !SETTINGS_READ_METHODS.has(method) && method !== 'set_policy') {
    throw new CoDriveError('PLUGIN_DISABLED', DISABLED_TEXT);
  }
  if (isSessionPaused(ctx, body.sessionId) && !PAUSE_ALLOWED_METHODS.has(method)) {
    throw new CoDriveError('SESSION_PAUSED', PAUSED_TEXT);
  }
  if (method === 'claim_primary') {
    if (ident.role === 'worker') throw new CoDriveError('WORKER_CANNOT_CLAIM', '执行子会话不能成为用户主会话');
    journal.bindPrimary(workspace, body.sessionId, { role: 'human', name: '用户', sessionId: body.sessionId }, { takeover: true });
    ident = identifyIn(ctx, store, journal, workspace, body.sessionId);
  } else if (!['state', 'settings', 'set_settings', 'set_session_paused', 'set_workspace_override', 'translate'].includes(method) && ident.role !== 'main') {
    throw new CoDriveError('NOT_PRIMARY', ident.role === 'worker' ? '执行子会话只处理自己的任务切片，不能修改协作状态或替用户拍板' : '这个工作区已有唯一主会话；本会话只读。请由用户在主会话显式接管。');
  }
  // Re-read the canonical state after mutations to return the exact persisted view.
  const persisted = () => {
    recoverLedger(ctx, store, journal, workspace);
    const state = store.view(workspace);
    const c = journal.load(workspace);
    const fresh = identifyIn(ctx, store, journal, workspace, body.sessionId);
    const inputReviews = reviews ? reviews.list(workspace) : [];
    const canAct = fresh.role === 'main' && prefs.enabled === true && !isSessionPaused(ctx, body.sessionId);
    const postReviews = continuity ? continuity.listReviews(workspace) : [];
    const artifacts = continuity ? continuity.listArtifacts(workspace) : [];
    // Every state poll rediscovers the host's registered workspaces and reads
    // their persisted boards, so no per-project "connect" action is required.
    const projects = continuity
      ? continuity.syncProjects({ registry: service(ctx, 'workspaceRegistry'), current: workspace, currentState: state, currentCollab: c })
      : [];
    return {
      state: {
        ...state,
        // Activity belongs to a running task only. A cancellation request
        // makes the lane `cancelling` immediately; never let a stale live
        // snapshot keep its spinner/progress alive in the client poll.
        lanes: (state.lanes || []).map((lane) => ({ ...lane, live: lane.status === 'running' && live ? live.snapshot(lane.ownerSessionId) : null })),
        laneQueue: laneQueueFor(ctx, state),
        eventLimit: prefs.eventLimit,
        userDictionary: prefs.userDictionary.slice(),
        inputReviews,
        postReviews,
        artifacts,
        projects,
        deliveryGate: deliveryGate(state),
        // Projection over the live records, never another stored to-do list.
        attention: deriveAttention({ state, reviews: inputReviews, canAct }),
        // The untruncated append-only journal is the sole source for what the
        // human actually said and for design versions shown to the user.
        utterances: c.raw,
        design: { current: currentSpec(c), versions: c.specs.map((v) => ({ id: v.id, parent: v.parent, title: v.title, at: v.createdAt, change: v.change })), currentId: c.currentSpecId },
        primary: { sessionId: c.primary.sessionId, boundAt: c.primary.boundAt, boundBy: c.primary.boundBy },
        pmGuard: { installed: PRIMARY_GUARDS.get(ctx) === true, mode: PRIMARY_GUARDS.get(ctx) === true ? 'host-enforced' : 'prompt-only' },
        identity: { role: fresh.role, isPrimary: fresh.role === 'main' },
        enabled: prefs.enabled === true,
        paused: isSessionPaused(ctx, body.sessionId),
        costGovernance: costOf(ctx)?.summary(workspace, state.lanes) || null,
        journal: { version: c.version, rawCount: c.raw.length, specVersions: c.specs.length, ...(c.warning ? { warning: c.warning } : {}) },
      },
    };
  };
  // Human-side edits carry the version the person was looking at. Never let
  // a late click in another tab silently overwrite newer work; ask for a
  // fresh view instead. Agent tools have their own domain guards below.
  if (Number.isInteger(body.expectedVersion) && UI_VERSIONED_METHODS.has(method)) {
    const currentVersion = store.load(workspace).version;
    if (body.expectedVersion !== currentVersion) {
      throw new CoDriveError('STALE_VIEW', '共驾台已更新为更新版本，刚才的操作基于旧内容，未执行。请根据最新内容再试。');
    }
  }
  switch (method) {
    case 'state':
      return persisted();
    case 'cost_summary':
      return { cost: costSummary(body.sessionId) };
    case 'cost_trace': {
      const governance = costOf(ctx);
      if (!governance) throw new CoDriveError('COST_UNAVAILABLE', '本地费用观测尚未初始化');
      // body.sessionId selects the authenticated main-session workspace. It is
      // NOT the employee session id: filter traces by optional agentSessionId.
      const rows = governance.load(workspace).rows.filter((row) => (!body.laneId || row.laneId === body.laneId) && (!body.role || row.role === body.role) && (!body.agentSessionId || row.sessionId === body.agentSessionId));
      return { trace: { source: 'local-observed-usage-not-vendor-invoice', rows: rows.slice(-500), total: rows.length, truncated: rows.length > 500 } };
    }
    case 'set_cost_policy': {
      const governance = costOf(ctx);
      if (!governance) throw new CoDriveError('COST_UNAVAILABLE', '本地费用策略尚未初始化');
      if (!body.patch || typeof body.patch !== 'object' || Array.isArray(body.patch) || !Object.keys(body.patch).length) throw new CoDriveError('INVALID_FIELD', 'patch 必须是非空对象');
      try { governance.setPolicy(workspace, body.patch); } catch (error) { throw new CoDriveError('COST_POLICY_INVALID', error.message); }
      return persisted();
    }
    case 'set_route_preset': {
      const governance = costOf(ctx);
      if (!governance) throw new CoDriveError('COST_UNAVAILABLE', '本地路由预设尚未初始化');
      try { governance.setPreset(workspace, body.name, body.route); } catch (error) { throw new CoDriveError(error.code || 'ROUTE_INVALID', error.message); }
      return persisted();
    }
    case 'delete_route_preset': {
      const governance = costOf(ctx);
      if (!governance) throw new CoDriveError('COST_UNAVAILABLE', '本地路由预设尚未初始化');
      try { governance.deletePreset(workspace, body.name); } catch (error) { throw new CoDriveError(error.code || 'ROUTE_INVALID', error.message); }
      return persisted();
    }
    case 'lane_budget': {
      const governance = costOf(ctx);
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      const lane = store.load(workspace).lanes.find((item) => item.id === id);
      if (!governance || !lane) throw new CoDriveError('NOT_FOUND', '找不到要追加预算的任务');
      if (lane.status !== 'parked' || lane.parkReason !== 'budget' || !lane.budgetStop) throw new CoDriveError('BUDGET_NOT_STOPPED', '该任务没有因本地预算熔断而停车，不能用追加预算绕过恢复逻辑');
      if (lane.budgetStop.kind === 'identicalTools') {
        // Explicit acknowledgement only raises this one guard to the next
        // bounded tier; observed call counts are never reset or hidden.
        governance.setPolicy(workspace, { maxIdenticalTools: Math.max((lane.budgetStop.limit || 4) + 1, Math.min(200, (lane.budgetStop.limit || 4) * 2)) });
      } else {
        const grant = body.grant === undefined
          ? lane.budgetStop.kind === 'toolCalls' ? { addToolCalls: Math.max(100, lane.budgetStop.limit) }
            : lane.budgetStop.kind === 'steps' ? { addSteps: Math.max(50, lane.budgetStop.limit) }
              : lane.budgetStop.kind.endsWith('WallMs') ? { addWallMs: Math.max(15 * 60_000, lane.budgetStop.limit) }
                : { addTokens: 2_000_000 }
          : body.grant;
        try { governance.grantBudget(workspace, id, grant); } catch (error) { throw new CoDriveError('COST_GRANT_INVALID', error.message); }
      }
      // Explicit human budget acknowledgement unlocks the stopped lane once.
      store.patchLane(workspace, id, { parkReason: 'manual', budgetStop: null }, `${id} 用户显式追加预算或提高上限，允许恢复`);
      const result = await resumeLaneWork(ctx, store, workspace, id);
      return { ...persisted(), ...(result.blockedBy?.length ? { blockedBy: result.blockedBy } : {}) };
    }
    case 'progress_review': {
      const result = store.reviewProgress(workspace, { stepId: body.stepId, verdict: body.verdict, note: body.note }, HUMAN);
      return { ...persisted(), progressResult: { changed: result.changed, message: result.message } };
    }
    case 'confirm_entry': {
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      const result = store.confirmEntry(workspace, id, HUMAN);
      return { ...persisted(), confirmed: result.changed, entryId: result.entry.id };
    }
    case 'confirm_goal': {
      const result = store.confirmGoal(workspace, HUMAN);
      return { ...persisted(), confirmed: result.changed };
    }
    case 'supersede_decision': {
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      const replacementId = typeof body.replacementId === 'string' ? body.replacementId.trim() : '';
      if (!replacementId) throw new CoDriveError('INVALID_FIELD', '请选择取代它的新决策');
      if (body.reason !== undefined && typeof body.reason !== 'string') throw new CoDriveError('INVALID_FIELD', '取代原因必须是文本');
      const result = store.supersedeDecision(workspace, id, replacementId, HUMAN, body.reason || '');
      return { ...persisted(), superseded: result.entry.id, replacementId: result.replacement.id };
    }
    case 'claim_primary':
      return { ...persisted(), claimed: true };
    case 'set_session_paused': {
      if (typeof body.paused !== 'boolean') throw new CoDriveError('INVALID_FIELD', 'paused 必须是布尔值');
      setSessionPaused(ctx, body.sessionId, body.paused);
      return persisted();
    }
    case 'translate': {
      if (typeof body.text !== 'string' || body.text.length > LIMITS.laneOutput) throw new CoDriveError('INVALID_FIELD', '只能翻译当前任务输出范围内的文本');
      try {
        return { translation: await translateText(body.text) };
      } catch (error) {
        logWarn(ctx, '[codrive] 翻译暂时不可用:', errText(error));
        throw new CoDriveError('TRANSLATE_FAILED', '机器翻译服务暂时不可用，请稍后重试；原文不受影响。');
      }
    }
    case 'set_workspace_override': {
      // A manual override can point at a folder coordinated by another session.
      // The user must still be able to restore the default (or correct it), while
      // executing child sessions never gain control of workspace routing.
      if (ident.role === 'worker') throw new CoDriveError('WORKER_CANNOT_CLAIM', '执行子会话不能修改工作区归属');
      let folder = null;
      if (body.folder !== null && body.folder !== undefined && body.folder !== '') {
        if (typeof body.folder !== 'string' || !body.folder.trim() || body.folder.length > 1000) throw new CoDriveError('INVALID_WORKSPACE', '工作区文件夹路径无效');
        try { folder = resolveWorkspace(body.folder, []).path; } catch { throw new CoDriveError('INVALID_WORKSPACE', '工作区文件夹路径无效'); }
        if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new CoDriveError('INVALID_WORKSPACE', '指定的工作区文件夹不存在或不是目录');
      }
      prefs.setOverride(body.sessionId, folder);
      return { settings: settingsPayload(ctx, prefs, store, body.sessionId), changed: true };
    }
    case 'restore_spec': {
      const restored = journal.restoreSpec(workspace, body.version, body.reason || '用户从界面恢复', HUMAN, Array.isArray(body.sourceUtteranceIds) ? body.sourceUtteranceIds : []);
      const reconciled = reconcileSpecLanes(store, workspace, restored.spec, restored.diff, '用户恢复版本', HUMAN);
      return { ...persisted(), restored: restored.spec.id, stale: reconciled.stale, staleItems: reconciled.staleItems };
    }
    case 'set_goal': {
      store.setGoal(workspace, body.text, HUMAN, body.scope === undefined ? {} : { scope: body.scope });
      return persisted();
    }
    case 'clear_goal': {
      store.clearGoal(workspace, HUMAN);
      return persisted();
    }
    case 'add_entry': {
      store.addEntry(workspace, body.kind, body.text, body.rationale, HUMAN, {
        ...(body.scope === undefined ? {} : { scope: body.scope }),
        ...(body.decision === undefined ? {} : { decision: body.decision }),
      });
      return persisted();
    }
    case 'update_entry': {
      const patch = {};
      if (body.text !== undefined) patch.text = body.text;
      if (body.rationale !== undefined) patch.rationale = body.rationale;
      if (body.scope !== undefined) patch.scope = body.scope;
      if (body.decision !== undefined) patch.decision = body.decision;
      store.updateEntry(workspace, body.id, patch, HUMAN);
      return persisted();
    }
    case 'retire_entry': {
      store.retireEntry(workspace, body.id, HUMAN);
      return persisted();
    }
    case 'restore_entry': {
      store.restoreEntry(workspace, body.id, HUMAN);
      return persisted();
    }
    case 'answer': {
      const { question, entry } = store.answerQuestion(workspace, body.questionId, body.optionId, body.comment, HUMAN);
      const text = renderAnswerMessage(question, entry);
      const result = await singleFlight(ctx, flightKey(workspace, question.id), async () => {
        const attempt = await deliverAnswer(ctx, question.by?.sessionId, text);
        store.markDelivered(workspace, question.id, attempt.delivered, attempt.error);
        return attempt;
      });
      return { ...persisted(), answered: question.id, delivered: result.delivered, accepted: result.accepted === true, ...(result.error ? { deliveryError: result.error } : {}) };
    }
    case 'retry_delivery': {
      const questionId = typeof body.questionId === 'string' ? body.questionId.trim() : '';
      const state = store.load(workspace);
      const question = state.questions.find((q) => q.id === questionId);
      if (!question) throw new CoDriveError('NOT_FOUND', `找不到问题 ${String(questionId).slice(0, 40)}`);
      if (question.status !== 'answered' || !question.answer) throw new CoDriveError('NOT_ANSWERED', '只有已经答复过的问题才能重试送回');
      if (question.answer.delivered === true) {
        return { ...persisted(), answered: question.id, delivered: true, accepted: true, alreadyQueued: true };
      }
      const entry = state.entries.find((e) => e.sourceQuestionId === question.id) ?? null;
      const text = renderAnswerMessage(question, entry);
      const result = await singleFlight(ctx, flightKey(workspace, question.id), async () => {
        const attempt = await deliverAnswer(ctx, question.by?.sessionId, text);
        store.markDelivered(workspace, question.id, attempt.delivered, attempt.error);
        return attempt;
      });
      return { ...persisted(), answered: question.id, delivered: result.delivered, accepted: result.accepted === true, retried: true, ...(result.error ? { deliveryError: result.error } : {}) };
    }
    case 'set_policy': {
      const result = store.setPolicy(workspace, body.mode, HUMAN, { confirm: body.confirm === true });
      const delivery = result.autoResolved.length
        ? await deliverAutoAnswers(ctx, store, workspace, result.autoResolved)
        : [];
      return {
        ...persisted(),
        policy: result.policy,
        autoResolved: result.autoResolved.map((item) => item.question.id),
        delivery,
      };
    }
    case 'intake_analyze': {
      if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > LIMITS.utterance) throw new CoDriveError('INVALID_FIELD', '原话不能为空且不能超过输入上限');
      if (body.useModel === true) {
        const original = body.text.trim();
        const { review } = await modelReviewFor(ctx, original, body.sessionId, prefs.userDictionary, workspace);
        const parsed = analyzeRequest(review.corrected);
        return {
          intake: {
            ...parsed,
            raw: original,
            corrected: review.corrected,
            corrections: review.corrections,
            ambiguity: review.ambiguity,
            planImpact: review.ambiguity?.planImpact === true,
            confidence: review.confidence,
            needsChoice: review.needsChoice,
            modelError: review.error || null,
            analysis: review.error
              ? '模型校订暂不可用，以下为本地规则预解析草案；原文未改动，确认前不会发送。'
              : '已用当前对话模型校订并做本地解析。这是可编辑草案；尚未发送给主会话，也尚未改动任务。请检查后再确认。',
          },
          review: { ...review, quotedOnly: Array.isArray(review.quotes) && review.quotes.length > 0 },
          routed: false,
          persisted: false,
        };
      }
      return { intake: analyzeRequest(body.text), routed: false, persisted: false };
    }
    case 'intake_prepare': {
      if (typeof body.raw !== 'string' || !body.raw.trim() || body.raw.length > LIMITS.utterance) throw new CoDriveError('INVALID_FIELD', '原话不能为空且不能超过输入上限');
      const original = body.raw.trim();
        const { review } = await modelReviewFor(ctx, original, body.sessionId, prefs.userDictionary, workspace);
      const parsed = analyzeRequest(review.corrected);
      const stored = reviews
        ? reviews.add(workspace, { ...review, sessionId: body.sessionId, quotes: parsed.quotes })
        : { ...review, id: 'ir-preview', createdAt: new Date().toISOString(), sessionId: body.sessionId, quotes: parsed.quotes };
      return {
        ...persisted(),
        review: stored,
        corrected: stored.corrected,
        needsChoice: stored.needsChoice === true && stored.ambiguity?.planImpact === true,
        planImpact: stored.ambiguity?.planImpact === true,
        intake: {
          ...parsed,
          raw: original,
          corrected: stored.corrected,
          corrections: stored.corrections,
          ambiguity: stored.ambiguity,
          planImpact: stored.ambiguity?.planImpact === true,
          confidence: stored.confidence,
          needsChoice: stored.needsChoice === true && stored.ambiguity?.planImpact === true,
          modelError: stored.error || null,
        },
      };
    }
    case 'intake_review_decide': {
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      const item = reviews && id ? reviews.get(workspace, id) : null;
      if (!item) throw new CoDriveError('NOT_FOUND', '找不到这条输入审核记录');
      if (!item.ambiguity || !Array.isArray(item.ambiguity.options)) throw new CoDriveError('INVALID_FIELD', '这条审核没有可选择的歧义');
      const index = Number(body.option);
      if (!Number.isInteger(index) || index < 0 || index >= item.ambiguity.options.length) throw new CoDriveError('INVALID_FIELD', '请选择审核里提供的选项');
      if (item.status === 'needs_choice') throw new CoDriveError('INVALID_FIELD', '这条审校还未发送：请直接选择发送修正稿或原文，或暂不发送');
      const option = item.ambiguity.options[index];
      const clarification = `【共驾台 · 输入歧义澄清】用户对刚才消息（审核 ${item.id}）里的歧义作出决定：${item.ambiguity.question}\n用户选择：${option.label}${option.description ? `（${option.description}）` : ''}\n请按这个解释继续；不要把它当成一条新的独立需求，也不要重做已完成且不受影响的工作。`;
      const delivery = await deliverAnswer(ctx, body.sessionId, clarification, { kind: 'codrive-input-clarify', summary: `共驾台输入歧义澄清 ${item.id}` });
      if (!delivery.delivered) throw new CoDriveError('DELIVERY_FAILED', `你的选择已记下，但暂未送达主会话${delivery.error ? `（${delivery.error}）` : ''}；请稍后重试。`);
      reviews.update(workspace, id, { status: 'resolved', decision: { option: index, label: option.label, at: new Date().toISOString() } });
      return { ...persisted(), delivered: true, decision: { option: index, label: option.label } };
    }
    case 'intake_review_correction': {
      if (!reviews) throw new CoDriveError('NOT_FOUND', '找不到这条输入审核记录');
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      const correctionId = typeof body.correctionId === 'string' ? body.correctionId.trim() : '';
      const decision = typeof body.decision === 'string' ? body.decision : '';
      if (!['accepted', 'ignored', 'pending'].includes(decision)) throw new CoDriveError('INVALID_FIELD', '逐条修订决定无效');
      const result = reviews.decideCorrection(workspace, id, correctionId, decision, HUMAN);
      return { ...persisted(), review: result.review, changed: result.changed };
    }
    case 'intake_review_signoff': {
      // A resolved review is an already-sent message whose interpretation the
      // human chose. Signing its final text acknowledges that history without
      // submitting the same message a second time. Held drafts (notice /
      // needs_choice) must still go through intake_record + native submit.
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      const item = reviews && id ? reviews.get(workspace, id) : null;
      if (!item) throw new CoDriveError('NOT_FOUND', '找不到这条输入审核记录');
      if (item.status !== 'resolved') throw new CoDriveError('INVALID_FIELD', '只有已发送并选择了歧义理解的记录才能仅签收；未发送的稿子请按最终稿发送并签收');
      const signed = reviews.sign(workspace, id, { text: item.corrected || item.raw, rawBy: HUMAN });
      return { ...persisted(), review: signed, resent: false };
    }
    case 'intake_review_dismiss': {
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      const item = reviews && id ? reviews.get(workspace, id) : null;
      if (!item) throw new CoDriveError('NOT_FOUND', '找不到这条输入审核记录');
      reviews.dismiss(workspace, id, HUMAN);
      return persisted();
    }
    case 'intake_review_withdraw': {
      // 输入框在校订期间继续变化／原生入口已发送时，客户端只撤回自己的
      // 未签收草稿；不能覆盖人工已签收、忽略或已推进的决定。
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      if (!reviews || !id) return { ...persisted(), changed: false };
      const result = reviews.withdraw(workspace, id, body.reason);
      return { ...persisted(), changed: result.changed, review: result.review };
    }
    case 'intake_record': {
      // Called after the native composer accepted the human's message (raw or
      // model-corrected). It records the preflight result and refreshes the
      // local draft without sending a second wrapped message to the model.
      if (typeof body.raw !== 'string' || !body.raw.trim() || body.raw.length > LIMITS.utterance) throw new CoDriveError('INVALID_FIELD', '原话不能为空且不能超过输入上限');
      const original = body.raw.trim();
      const requestedCorrection = typeof body.corrected === 'string' ? body.corrected.trim() : '';
      const corrected = requestedCorrection && requestedCorrection.length <= LIMITS.utterance ? requestedCorrection : original;
      const reviewId = typeof body.reviewId === 'string' ? body.reviewId.trim() : '';
      const existingReview = reviews && reviewId ? reviews.get(workspace, reviewId) : null;
      const autoApplied = body.autoApplied === true;
      if (existingReview && autoApplied && (existingReview.needsChoice === true || existingReview.ambiguity?.planImpact === true)) {
        throw new CoDriveError('REVIEW_NEEDS_CONFIRMATION', '这条消息存在会改变计划的歧义，不能按自动校订采用；请先确认理解');
      }
      const parsed = analyzeRequest(corrected);
      const goal = typeof body.goal === 'string' ? body.goal.trim() : parsed.goal;
      if (goal.length > LIMITS.goal) throw new CoDriveError('INVALID_FIELD', '目标过长');
      const edits = (value, fallback) => {
        if (value === undefined) return fallback;
        if (!Array.isArray(value)) throw new CoDriveError('INVALID_FIELD', '解析字段必须是列表');
        return value.map((s) => String(s).trim()).filter(Boolean).slice(0, 20).map((s) => {
          if (s.length > 2000) throw new CoDriveError('INVALID_FIELD', '条目过长');
          return s;
        });
      };
      const constraints = edits(body.constraints, parsed.constraints);
      const tasks = edits(body.tasks, parsed.tasks);
      // Native Enter records an unconfirmed parser draft. Only the explicit
      // review/draft-confirm action (confirmed: true) may attribute the goal
      // and entries to the human and thereby make them protected. Never let a
      // parser draft overwrite a goal the human already owns.
      const confirmed = body.confirmed === true;
      const { utterance } = journal.addUtterance(workspace, original, { role: 'human', name: '用户', sessionId: body.sessionId }, { origin: 'rpc-intake' });
      // Evidence follows the content, even when the human later adopts a
      // parser draft: origin stays parser, while confirmation becomes human.
      const provenance = {
        origin: 'parser',
        parser: REQUEST_PARSER.name,
        quote: original.slice(0, LIMITS.sourceQuote),
        utteranceId: utterance.id,
        ...(reviewId ? { reviewId } : {}),
      };
      const sourceMeta = { sourceUtteranceId: utterance.id, provenance };
      const autoMeta = { ...sourceMeta, autoParsed: true };
      // The shared goal is a long-lived workspace direction, not a summary of
      // this utterance. An unconfirmed parser guess is never allowed to set or
      // replace it; only an explicit human confirmation may write it here.
      if (goal && confirmed) store.setGoal(workspace, goal, HUMAN, sourceMeta);
      if (confirmed) {
        for (const text of constraints) store.addEntry(workspace, 'constraint', text, `来自 ${utterance.id} 用户确认的解析`, HUMAN, sourceMeta);
        for (const text of tasks) store.addEntry(workspace, 'note', `请求任务：${text}`, `来自 ${utterance.id} 用户确认的解析`, HUMAN, sourceMeta);
      } else {
        for (const text of constraints) store.addEntry(workspace, 'constraint', text, autoParseRationale(utterance.id), REQUEST_PARSER, autoMeta);
        // Ordinary input already keeps its raw utterance and returns its
        // parser suggestions for the optional preview. Do not persist one
        // automatic 「请求任务」 note per message as an unconfirmed draft: it
        // would pile up in the brief without ever being a decision to review.
      }
      try { store.addUtterance(workspace, original, { role: 'human', name: '用户', sessionId: body.sessionId }, { id: utterance.id, origin: 'rpc-intake' }); } catch (error) { logWarn(ctx, '[codrive] mirror utterance:', errText(error)); }
      if (existingReview) {
        if (autoApplied) reviews.adopt(workspace, reviewId, { text: corrected });
        else reviews.sign(workspace, reviewId, { text: corrected, rawBy: HUMAN });
      }
      return {
        ...persisted(),
        utteranceId: utterance.id,
        recorded: true,
        routed: false,
        intake: { ...parsed, raw: original, corrected, goal, constraints, tasks },
      };
    }
    case 'intake_confirm': {
      if (typeof body.raw !== 'string' || !body.raw.trim() || body.raw.length > LIMITS.utterance) throw new CoDriveError('INVALID_FIELD', '原话不能为空且不能超过输入上限');
      const goal = typeof body.goal === 'string' ? body.goal.trim() : '';
      if (goal.length > LIMITS.goal) throw new CoDriveError('INVALID_FIELD', '目标过长');
      const list = (v, max, lim) => {
        if (v === undefined) return [];
        if (!Array.isArray(v)) throw new CoDriveError('INVALID_FIELD', '解析字段必须是列表');
        return v.map((s) => String(s).trim()).filter(Boolean).slice(0, max).map((s) => { if (s.length > lim) throw new CoDriveError('INVALID_FIELD', '条目过长'); return s; });
      };
      const constraints = list(body.constraints, 20, 2000);
      const tasks = list(body.tasks, 20, 2000);
      const agent = liveAgent(ctx, body.sessionId);
      if (!agent) throw new CoDriveError('SESSION_NOT_LIVE', '当前会话不在线');
      const original = body.raw.trim();
      const { utterance, state: afterRaw } = journal.addUtterance(workspace, original, { role: 'human', name: '用户', sessionId: body.sessionId }, { origin: 'rpc-intake' });
      const confirmProvenance = {
        origin: 'parser', parser: REQUEST_PARSER.name, quote: original.slice(0, LIMITS.sourceQuote), utteranceId: utterance.id,
      };
      const confirmMeta = { sourceUtteranceId: utterance.id, provenance: confirmProvenance };
      if (goal) store.setGoal(workspace, goal, HUMAN, confirmMeta);
      for (const text of constraints) store.addEntry(workspace, 'constraint', text, `来自 ${utterance.id} 用户确认的解析`, HUMAN, confirmMeta);
      for (const text of tasks) store.addEntry(workspace, 'note', `请求任务：${text}`, `来自 ${utterance.id} 用户确认的解析`, HUMAN, confirmMeta);
      try { store.addUtterance(workspace, original, { role: 'human', name: '用户', sessionId: body.sessionId }, { id: utterance.id, origin: 'rpc-intake' }); } catch (error) { logWarn(ctx, '[codrive] mirror utterance:', errText(error)); }
      const core = store.load(workspace);
      const draft = [goal && `目标：${goal}`, constraints.length && `硬约束：\n${constraints.map((s) => `- ${s}`).join('\n')}`, tasks.length && `待办任务：\n${tasks.map((s) => `- ${s}`).join('\n')}`].filter(Boolean).join('\n');
      const prompt = mainRoutingPrompt(utterance, workspace, afterRaw, core) + `\n\n用户已在后台预审并确认的解析草案（仅供参考；若与原文冲突，以原文和用户意图为准）：\n${draft}`;
      const delivery = await deliverAnswer(ctx, body.sessionId, prompt, { kind: 'codrive-utterance-route', summary: `共驾台内部路由：${utterance.id}` });
      journal.markDelivery(workspace, utterance.id, delivery.delivered, delivery.error);
      return { ...persisted(), utteranceId: utterance.id, routed: 'main', delivered: delivery.delivered, intake: { goal, constraints, tasks }, ...(delivery.error ? { deliveryError: delivery.error } : {}) };
    }
    case 'utterance': {
      const agent = liveAgent(ctx, body.sessionId);
      if (!agent) throw new CoDriveError('SESSION_NOT_LIVE', '当前会话不在线');
      // 1. Preserve the words first; nothing model-generated can overwrite them.
      const { utterance, state: afterRaw } = journal.addUtterance(workspace, body.text, { role: 'human', name: '用户', sessionId: body.sessionId }, { origin: 'rpc-intake' });
      // Legacy scheduler mirrors routing metadata only; the journal above is
      // the untruncated user-facing history and is never derived from this copy.
      try { store.addUtterance(workspace, body.text, { role: 'human', name: '用户', sessionId: body.sessionId }, { id: utterance.id, origin: 'rpc-intake' }); } catch (error) { logWarn(ctx, '[codrive] mirror utterance:', errText(error)); }
      const core = store.load(workspace);
      // 2. ONLY the main session interprets it. No extra router model is spawned.
      const prompt = mainRoutingPrompt(utterance, workspace, afterRaw, core);
      const delivery = await deliverAnswer(ctx, body.sessionId, prompt, { kind: 'codrive-utterance-route', summary: `共驾台内部路由：${utterance.id}` });
      journal.markDelivery(workspace, utterance.id, delivery.delivered, delivery.error);
      return { ...persisted(), utteranceId: utterance.id, routed: 'main', delivered: delivery.delivered, ...(delivery.error ? { deliveryError: delivery.error } : {}) };
    }
    case 'lane_pause': {
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      await pauseLane(ctx, store, workspace, id, 'manual');
      return persisted();
    }
    case 'lane_resume': {
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      const result = await resumeLaneWork(ctx, store, workspace, id);
      return { ...persisted(), ...(result.blockedBy?.length ? { blockedBy: result.blockedBy } : {}) };
    }
    case 'lane_cancel':
    case 'lane_veto': {
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 800) : '用户要求取消';
      const result = await cancelLaneNow(ctx, store, journal, continuity, workspace, id, { reason, source: method === 'lane_veto' ? 'veto' : 'manual' });
      return {
        ...persisted(),
        cancel: {
          ok: result.ok, queued: Boolean(result.queued), already: Boolean(result.already), laneId: id,
          ...(result.waitingForDelivery ? { waitingForDelivery: true } : {}),
          ...(result.waitingForStart ? { waitingForStart: true } : {}),
          ...(result.error ? { error: result.error } : {}),
        },
      };
    }
    case 'post_review_dismiss': {
      if (!continuity) throw new CoDriveError('CONTINUITY_UNAVAILABLE', '审校记录暂不可用');
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      if (!id) throw new CoDriveError('INVALID_FIELD', '缺少审校记录 id');
      continuity.dismissReview(workspace, id);
      return persisted();
    }
    case 'artifact_add': {
      if (!continuity) throw new CoDriveError('CONTINUITY_UNAVAILABLE', '产物空间暂不可用');
      let artifact;
      try { artifact = continuity.addArtifact(workspace, body); }
      catch (error) { throw new CoDriveError('INVALID_FIELD', errText(error)); }
      const state = store.load(workspace);
      continuity.touchProject(workspace, state, journal.load(workspace), { latest: `登记产物：${artifact.title}` });
      return { ...persisted(), artifact };
    }
    default:
      throw new CoDriveError('UNKNOWN_METHOD', `未知操作：${String(method).slice(0, 60)}`);
  }
}

// Optimistic concurrency applies to explicit human edits of the displayed
// brief and progress only. Intake, delivery, pause and ownership are flow
// controls: rejecting those as a stale edit would drop messages/choices.
const UI_VERSIONED_METHODS = new Set(['add_entry', 'answer', 'clear_goal', 'confirm_entry', 'confirm_goal', 'progress_review', 'restore_entry', 'restore_spec', 'retire_entry', 'retry_delivery', 'set_goal', 'set_policy', 'supersede_decision', 'update_entry']);

function statusFor(error) {
  if (['SESSION_NOT_LIVE', 'NOT_FOUND', 'NOT_OPEN', 'RETIRED', 'HUMAN_PROTECTED', 'ALREADY_ACTIVE', 'NOT_ANSWERED', 'SESSION_PAUSED', 'STALE_VIEW'].includes(error.code)) return 409;
  return 400;
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY) throw new CoDriveError('BODY_TOO_LARGE', '请求内容过大');
    chunks.push(buf);
  }
  if (!size) return {};
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new CoDriveError('INVALID_JSON', '请求内容不是有效的 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new CoDriveError('INVALID_JSON', '请求内容格式不正确');
  return parsed;
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(payload));
}

function makeHandler(ctx, prefs, store, journal, updates, onUpdateIntervalChange, reviews, updateRuntime, continuity, live) {
  return async function handleCodrive(req, res) {
    try {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '仅支持 POST' });
        return;
      }
      const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname;
      const at = pathname.indexOf(API_MARKER);
      if (at < 0) {
        sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: '未知接口' });
        return;
      }
      const method = pathname.slice(at + API_MARKER.length).replace(/\/+$/, '');
      const body = await readJson(req);
      if (method === 'update_check') {
        const update = await updates.check({ force: body.force === true });
        sendJson(res, 200, { ok: true, update: updateRuntime.decorate(update) });
        return;
      }
      if (method === 'update_download') {
        const update = await updates.check({ force: false });
        if (update.status !== 'available' || !update.archiveUrl) {
          throw new CoDriveError('UPDATE_NOT_AVAILABLE', '当前没有可下载的新版本，请先重新检查更新。');
        }
        const previous = updateRuntime.lastDownload;
        if (previous && previous.ok && previous.installed && previous.version === update.latestVersion) {
          sendJson(res, 200, { ok: true, update: updateRuntime.decorate(update) });
          return;
        }
        let result;
        try {
          result = await updateRuntime.installer.install({
            version: update.latestVersion,
            archiveUrl: update.archiveUrl,
            sha256: update.sha256 || null,
          });
        } catch (error) {
          if (!(error instanceof UpdateInstallError)) {
            logWarn(ctx, '[codrive] 下载或安装更新失败:', error instanceof Error ? (error.stack ?? error.message) : String(error));
          }
          const saved = error && error.download ? error.download : null;
          result = {
            ok: false,
            version: update.latestVersion,
            error: error instanceof UpdateInstallError ? error.message : '下载或安装更新失败，请查看 DSH 日志后重试。',
            ...(saved ? {
              filename: saved.filename,
              archivePath: saved.archivePath,
              bytes: saved.bytes,
              sha256: saved.sha256,
              downloadedAt: saved.downloadedAt,
            } : {}),
          };
        }
        updateRuntime.lastDownload = result;
        sendJson(res, 200, { ok: true, update: updateRuntime.decorate(update) });
        return;
      }
      const result = await rpc(ctx, prefs, store, journal, method, body, onUpdateIntervalChange, reviews, continuity, live);
      sendJson(res, 200, { ok: true, ...result });
    } catch (error) {
      if (error instanceof CoDriveError) {
        sendJson(res, statusFor(error), { ok: false, code: error.code, error: error.message });
        return;
      }
      logWarn(ctx, '[codrive] API 内部错误:', error instanceof Error ? (error.stack ?? error.message) : String(error));
      sendJson(res, 500, { ok: false, code: 'INTERNAL', error: '共驾台内部错误，请查看 DSH 日志' });
    }
  };
}

const briefParameters = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['read', 'set_goal', 'add', 'update', 'retire', 'supersede'] },
    kind: { type: 'string', enum: Object.keys(KINDS) },
    id: { type: 'string' },
    text: { type: 'string' },
    rationale: { type: 'string' },
    scope: { type: 'string', enum: Object.keys(SCOPES) },
    decision: {
      type: 'object',
      properties: {
        background: { type: 'string' },
        cost: { type: 'string' },
        boundary: { type: 'string' },
        alternatives: { type: 'array', items: { type: 'string' }, maxItems: LIMITS.decisionAlternatives },
      },
      additionalProperties: false,
    },
    replacementId: { type: 'string' },
    reason: { type: 'string' },
    include_retired: { type: 'boolean' },
    include_drafts: { type: 'boolean' },
    full: { type: 'boolean' },
  },
  required: ['action'],
  additionalProperties: false,
};

const askParameters = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['ask', 'list', 'cancel'] },
    id: { type: 'string' },
    question: { type: 'string' },
    context: { type: 'string' },
    options: {
      type: 'array',
      minItems: 2,
      maxItems: 8,
      items: {
        type: 'object',
        properties: {
          label: { type: 'string' },
          description: { type: 'string' },
        },
        required: ['label'],
        additionalProperties: false,
      },
    },
    recommended: { type: 'string' },
    rationale: { type: 'string' },
    risk: { type: 'string', enum: RISKS },
    reversible: { type: 'boolean' },
    impact: { type: 'integer', minimum: 0, maximum: 50 },
  },
  required: ['action'],
  additionalProperties: false,
};

const textOutput = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value === undefined ? '' : String(value) }],
};

const BRIEF_DESCRIPTION =
  '共驾台共享简报：同工作区人机共读、自动隔离。read读目标、约束、决策、契约、产物、问题；大简报默认索引，full=true全文。include_retired含已移除；include_drafts含未确认草稿（非指令）。' +
  'set_goal仅用于用户明确要求的长期目标（text，scope:turn本次/session本会话/shared共享库；不自动提取或覆盖目标）。add（kind:constraint硬约束/decision已定决策/contract接口字段/artifact关键产物/note；text、rationale、scope）；update（id+text/rationale/scope/decision）；retire id可恢复；supersede（id+replacementId+reason）。decision可填background、alternatives、cost、boundary；来源、确认态系统留痕，agent新写只是未确认稿。' +
  '影响协作及时记入并同步界面；具体可核对，勿写密钥。不绕硬约束或代用户推翻决策，变动用codrive_ask；用户手写受保护，保留原文并提问。';

// Tool results become model input on every following step. Keep routine reads
// an index instead of shipping archived reports, old results and full checks
// back into the main session. Authoritative state, UI and explicit full read
// are unchanged. Small briefs keep their existing full response.
const BRIEF_AUTO_DIGEST_CHARS = 12000;
function briefToolText(state, { full = false, includeDrafts = false, includeRetired = false } = {}) {
  let out = renderBrief(state, { includeDrafts });
  if (includeRetired) out += `\n\n${renderRetired(state)}`;
  if (full || includeDrafts || includeRetired || out.length <= BRIEF_AUTO_DIGEST_CHARS) return out;
  const digest = renderDigest(state);
  return `${digest}\n\n【按需详情｜本次仅返回索引】完整简报 ${out.length} 字符，索引 ${digest.length} 字符。目标、关键共识、任务状态与下一步保留；逐字细则、验收证据、交接点、旧结果及归档历史未展开。核对时用 codrive_brief action:"read", full:true 读取全文；例行巡视不要取回全文。`;
}

const ASK_DESCRIPTION =
  '共驾台决策收件箱：确需用户拍板的事转结构化请求，异步不阻塞，限本工作区。' +
  'action=ask：question一句话说明决定；options 2–8个互斥{label,description}，后者写取舍/代价；recommended推荐label/id；rationale理由；risk low/medium/high默认medium；reversible可低成本回退；impact 0–50默认0，为阻塞下游数；context背景。list查看；cancel+id撤回未决。' +
  '偏好/价值取舍/授权或权限阻塞确需用户决定时问；代码、文档、测试可查证的不问。一次一问并说明代价。策略：auto带recommended立即采用继续(autoResolved=true，按用户授权放行)，无推荐等待；ask等待。不代改策略或把主观风险当授权。accepted仅入队非已读；答复回写简报并尝试送入本队列。不替用户回答、选择或轮询。';

const DISPATCH_DESCRIPTION =
  '主会话专属协调工具；执行子会话禁调。先用 codrive_spec 保存活设计再派受影响切片。' +
  'create：title、brief(忠于原话)、最新specVersion、requirementIds、可检查acceptance；多条用acceptanceItems(稳定id/text/requirementId；verify逐项checks)。可选dependsOn、priority(1–9，1最高)、role、route(provider/model/reasoningEffort/maxTokens或已存preset；省略继承，不静默降档)、contextMode(auto/warm/fresh)；独立交付分开。' +
  'reuse：优先复用同工作区已完成空闲work员工，targetLaneId+同create字段，不新建；须kind=work、status=done且有ownerSessionId。旧上下文、交接点、验收归档，重置pending重新取证。auto在长会话/换角色或路由时用fresh新上下文(不唤醒旧员工)；warm续原会话，不能改职责或路由。不适配/需并行/不可用/用户要新员工才create；不并发，失败不自动新建。' +
  'update：修订/追加(targetLaneId，text可省默认最新原话)；运行中只补充，保持running、不重启不计复用，不可reuse只可update；已完成才归档复用。veto取消目标(仅改方案用update)；priority调序；clarify记detail。省略utteranceId绑定最新原话。';
const dispatchParameters = {
  type: 'object',
  properties: {
    utteranceId: { type: 'string' },
    action: { type: 'string', enum: ['create', 'reuse', 'update', 'veto', 'priority', 'clarify'] },
    targetLaneId: { type: 'string' },
    title: { type: 'string' },
    brief: { type: 'string' },
    priority: { type: 'integer', minimum: 1, maximum: 9 },
    dependsOn: { type: 'array', items: { type: 'string' }, maxItems: 20 },
    specVersion: { type: 'string' },
    requirementIds: { type: 'array', items: { type: 'string' }, maxItems: 30 },
    acceptance: { type: 'string' },
    acceptanceItems: {
      type: 'array', maxItems: 30,
      items: {
        type: 'object',
        properties: { id: { type: 'string' }, requirementId: { type: 'string' }, text: { type: 'string' } },
        required: ['text'], additionalProperties: false,
      },
    },
    text: { type: 'string' },
    detail: { type: 'string' },
    // 路由对象由 task-routing 严格校验；不在热路径 schema 重复长枚举/字段表，省常驻 tokens。
    role: { type: 'string' },
    contextMode: { type: 'string' },
    route: { type: 'object', additionalProperties: false },
  },
  required: ['utteranceId', 'action'],
  additionalProperties: false,
};

const laneParameters = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['list', 'park', 'checkpoint', 'relay'] },
    reason: { type: 'string' },
    summary: { type: 'string' },
    verified: { type: 'string' },
    open: { type: 'string' },
    next: { type: 'string' },
  },
  required: ['action'],
  additionalProperties: false,
};

const specParameters = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['read', 'save', 'restore', 'versions'] },
    parentVersion: { type: 'string' },
    title: { type: 'string' },
    goals: { type: 'array', items: { type: 'string' }, maxItems: 20 },
    constraints: { type: 'array', items: { type: 'string' }, maxItems: 30 },
    requirements: {
      type: 'array', maxItems: 200,
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          text: { type: 'string' },
          kind: { type: 'string', enum: ['requirement', 'constraint', 'non_goal'] },
          status: { type: 'string', enum: ['active', 'removed'] },
          acceptance: { type: 'string' },
          sources: { type: 'array', items: { type: 'string' } },
        },
        additionalProperties: false,
      },
    },
    assumptions: { type: 'array', items: { type: 'string' }, maxItems: 30 },
    unknowns: { type: 'array', items: { type: 'string' }, maxItems: 30 },
    changeKind: { type: 'string', enum: ['initial', 'clarify', 'amend', 'correct', 'retract', 'rollback', 'restructure'] },
    changeSummary: { type: 'string' },
    sourceUtteranceIds: { type: 'array', items: { type: 'string' } },
    version: { type: 'string' },
    reason: { type: 'string' },
  },
  required: ['action'],
  additionalProperties: false,
};

const historyParameters = {
  type: 'object',
  properties: {
    query: { type: 'string' },
    type: { type: 'string', enum: ['all', 'raw', 'spec', 'receipt', 'verification'] },
    id: { type: 'string' },
    laneId: { type: 'string' },
    limit: { type: 'integer', minimum: 1, maximum: 100 },
  },
  required: [],
  additionalProperties: false,
};

const verifyParameters = {
  type: 'object',
  properties: {
    laneId: { type: 'string' },
    command: { type: 'string' }, cwd: { type: 'string' }, force: { type: 'boolean' },
    verdict: { type: 'string', enum: ['accepted', 'rejected'] },
    summary: { type: 'string' },
    evidence: { type: 'string' },
    checks: {
      type: 'array', maxItems: 30,
      items: {
        type: 'object',
        properties: {
          itemId: { type: 'string' },
          verdict: { type: 'string', enum: ['accepted', 'rejected'] },
          evidence: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['itemId', 'verdict', 'evidence'], additionalProperties: false,
      },
    },
  },
  required: ['laneId', 'verdict', 'summary'],
  additionalProperties: false,
};

const progressParameters = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['plan', 'status', 'start', 'update', 'complete', 'reopen', 'cancel'] },
    title: { type: 'string', description: 'action=plan 时的任务标题，或 action=update 时的新步骤标题' },
    note: { type: 'string', description: '计划说明、更新说明或取消原因；核对说明由用户侧栏输入' },
    reset: { type: 'boolean', description: '已有进行中的计划时，确实要另起清单传 true' },
    steps: {
      type: 'array', maxItems: 30,
      items: {
        type: 'object',
        properties: { id: { type: 'string' }, title: { type: 'string' }, detail: { type: 'string' } },
        required: ['title'], additionalProperties: false,
      },
    },
    stepId: { type: 'string' }, detail: { type: 'string' },
    evidence: { type: 'string', description: 'complete 必填：实际做过的检查、命令输出摘要或产物依据；不能空口报完成' },
    status: { type: 'string', enum: ['pending', 'in_progress', 'needs_review', 'blocked'], description: 'action=update 时的目标状态；verified 只能由用户在右侧栏核对' },
    blockedReason: { type: 'string' }, reason: { type: 'string' },
  },
  required: ['action'], additionalProperties: false,
};

export function apply(ctx, config = {}) {
  const configRoot = typeof config?.stateDir === 'string' && config.stateDir.trim() ? config.stateDir : undefined;
  const store = createStore({
    ...(configRoot ? { root: configRoot } : {}),
  });
  const journal = createJournal({
    ...(configRoot ? { root: configRoot } : {}),
  });
  const prefs = createPrefs(configRoot ? { root: configRoot } : {});
  const reviews = createInputReviews(configRoot ? { root: configRoot } : {});
  const continuity = createContinuity(configRoot ? { root: configRoot } : {});
  const live = createLiveActivity();
  PREFS.set(ctx, prefs);
  const costStateRoot = configRoot || defaultStateRoot();
  const cost = createCostControl({ root: costStateRoot });
  COST_CONTROLS.set(ctx, cost);
  const costRuntime = { control: cost, store, sessions: new Map(), routerReservations: new Map(), verify: createVerifyGate({ cacheRoot: join(configRoot || defaultStateRoot(), 'cost-control', 'verify') }) };
  COST_RUNTIME.set(ctx, costRuntime);
  try {
    // Existing ledgers may contain employee usage booked as auxiliary by the
    // pre-fix runtime. Repair once before any worker/aux budget is evaluated.
    const repaired = reconcilePersistedOwnership(cost, store.root);
    if (repaired.rowsRepaired) logWarn(ctx, `[codrive] 费用归属修复：${repaired.rowsRepaired} 行，备份 ${repaired.backups.length} 份`, JSON.stringify(repaired.lanes));
  } catch (error) { logWarn(ctx, '[codrive] 费用归属迁移失败，保留原账本:', errText(error)); }
  ledgerConfig.set(ctx, { ...(typeof config.transcriptFile === 'string' ? { transcriptFile: config.transcriptFile } : {}), ...(typeof config.sessionsRoot === 'string' ? { sessionsRoot: config.sessionsRoot } : {}) });
  // Enforced by the host before dispatch for the bound main session only.
  // The model-direct outer PTC run_code bridge is the deliberate prompt-only
  // exception needed to reach inner codrive_* bindings; every nested tool is
  // guarded again. Hosts without ctx.tools.guard keep the prompt-only policy;
  // never claim the guard was installed there.
  const primaryGuardAttached = attachPrimaryToolGuard(ctx, {
    prefs,
    protectPromptCache: config.protectPromptCache !== false,
    paused: (sessionId) => isSessionPaused(ctx, sessionId),
    locate: (agent) => {
      const workspace = workspaceForAgent(ctx, agent);
      if (!workspace) return null;
      return identifyIn(ctx, store, journal, workspace, agent.id, { bind: false });
    },
  });
  PRIMARY_GUARDS.set(ctx, primaryGuardAttached === true);
  // A positive config interval is kept as the initial test/embedding override.
  // Otherwise the persisted user choice (six hours by default) owns the timer.
  const configuredIntervalMs = Number.isFinite(config.updateAutoCheckIntervalMs) && config.updateAutoCheckIntervalMs > 0 ? config.updateAutoCheckIntervalMs : null;
  let autoCheckIntervalMs = configuredIntervalMs ?? prefs.updateCheckMinutes * 60 * 1000;
  const updates = createUpdateChecker({ fetchImpl: config.updateFetch, intervalMs: autoCheckIntervalMs });
  const configuredDownloadDir = typeof config.updateDownloadDir === 'string' && config.updateDownloadDir.trim() ? config.updateDownloadDir : null;
  const updateDownloadDir = configuredDownloadDir
    || (configRoot ? join(dirname(configRoot), 'downloads', 'dsh-codrive') : defaultUpdateDownloadDir());
  const updateInstaller = createUpdateInstaller({
    fetchImpl: config.updateFetch,
    downloadsDir: updateDownloadDir,
    installRoot: typeof config.updateInstallRoot === 'string' && config.updateInstallRoot.trim()
      ? config.updateInstallRoot : undefined,
    ...(Number.isFinite(config.updateDownloadTimeoutMs) && config.updateDownloadTimeoutMs > 0 ? { timeoutMs: config.updateDownloadTimeoutMs } : {}),
    ...(typeof config.updateInspectRoot === 'function' ? { inspectRoot: config.updateInspectRoot } : {}),
  });
  const updateRuntime = {
    installer: updateInstaller,
    lastDownload: null,
    decorate(update) {
      if (!update) return update;
      const download = this.lastDownload && this.lastDownload.version === update.latestVersion && update.status === 'available'
        ? this.lastDownload : null;
      return { ...update, download };
    },
  };
  let updateScheduler = null;
  const applyUpdateInterval = (minutes) => {
    const nextMs = Number(minutes) * 60 * 1000;
    autoCheckIntervalMs = updates.setIntervalMs(nextMs);
    if (updateScheduler) updateScheduler.reschedule(nextMs);
  };
  if (config.updateAutoCheck !== false) {
    const delay = Number.isFinite(config.updateAutoCheckDelayMs) && config.updateAutoCheckDelayMs >= 0 ? config.updateAutoCheckDelayMs : 2500;
    updateScheduler = createUpdateScheduler({
      check: () => updates.check(),
      intervalMs: autoCheckIntervalMs,
      delayMs: delay,
      onError: (error) => logWarn(ctx, '[codrive] 自动检查更新失败:', errText(error)),
    });
    const startUpdateCheck = () => {
      updateScheduler.start();
      return () => updateScheduler.stop();
    };
    if (typeof ctx.effect === 'function') ctx.effect(startUpdateCheck);
    else startUpdateCheck();
  }

  ctx.tools.register({
    name: 'codrive_spec',
    description: '共驾台活设计（仅唯一主会话）。read 看当前版本及绑定任务；save 保存你理解后的完整设计快照，每次 save/restore 都是不可变新版（旧版永久可查），提交 title/goals/constraints/requirements/assumptions/unknowns/changeKind/changeSummary/sourceUtteranceIds，带 parentVersion 防并发覆盖；旧需求沿用稳定 id 只改对应条目，撤回写 status:"removed" 或省略（自动留墓碑），新条目可省 id；restore 将旧 version 恢复成带 reason 的新 rollback；versions 列谱系。' +
      '不要把推测写成事实：暂定放 assumptions，未知放 unknowns。save 返回 diff，受影响旧任务验收会失效；只用 codrive_dispatch 通知需要调整的子 Agent。',
    parameters: specParameters,
    output: textOutput,
    async execute(rawArgs, exec) {
      if (!prefs.enabled) return DISABLED_TEXT;
      if (!agentUsable(ctx, exec?.agent)) return PAUSED_TEXT;
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      try {
        const workspace = workspaceForAgent(ctx, exec?.agent);
        if (!workspace) return 'codrive_spec 失败：无法确定当前工作区。';
        const ident = identifyIn(ctx, store, journal, workspace, exec?.agent?.id, { bind: true });
        if (ident.role !== 'main') return 'codrive_spec 失败：活设计文档只由掌握用户总需求的唯一主会话读取和修订；执行子会话只依据自己的任务切片与验收条件。';
        recoverLedger(ctx, store, journal, workspace);
        const by = actorOf(exec);
        if (args.action === 'read') {
          const c = journal.load(workspace);
          const spec = currentSpec(c);
          const core = store.load(workspace);
          const tasks = core.lanes.filter((l) => l.specVersion === c.currentSpecId).map((l) => `- ${l.id}「${l.title}」${(l.requirementIds || []).join('、')}｜${l.status}｜验收 ${l.verificationStatus}`);
          return `${renderSpec(spec)}${tasks.length ? `\n\n绑定当前版本的任务：\n${tasks.join('\n')}` : ''}`;
        }
        if (args.action === 'versions') {
          const c = journal.load(workspace);
          return c.specs.length ? c.specs.map((v) => `${v.id}${v.id === c.currentSpecId ? '（当前）' : ''} ← ${v.parent || '起点'}｜${v.createdAt}｜${v.change.kind}：${v.change.summary}`).join('\n') : '还没有活设计版本。';
        }
        if (args.action === 'save') {
          const saved = journal.saveSpec(workspace, args, by);
          const { diff, spec } = saved;
          const reconciled = reconcileSpecLanes(store, workspace, spec, diff, '活设计修订', by);
          const active = spec.requirements.filter((r) => r.status === 'active');
          const staleDetail = reconciled.staleItems.map((row) => `${row.laneId}/${row.itemId}（${row.requirementId || '任务级'}·${row.reason}）`).join('、');
          return [
            `已保存活设计 ${spec.id}（${spec.change.kind}：${spec.change.summary}）。原话没有被改写；旧版本永久保留。`,
            renderDiff(diff),
            `当前有效需求：${active.length ? active.map((r) => r.id).join('、') : '（无）'}`,
            reconciled.stale.length ? `以下任务有旧验收证据精准失效，只需复验失效项，原证据仍保留：${reconciled.stale.join('、')}${staleDetail ? `（${staleDetail}）` : ''}` : '没有旧任务的验收证据因本次变化失效。',
            '请据此判断哪些现有任务需要 update、哪些新任务要 create，并绑定最新基线；不必打扰未受影响的子 Agent。',
          ].join('\n');
        }
        if (args.action === 'restore') {
          const restored = journal.restoreSpec(workspace, args.version, args.reason, by, Array.isArray(args.sourceUtteranceIds) ? args.sourceUtteranceIds : []);
          const { diff, spec } = restored;
          const reconciled = reconcileSpecLanes(store, workspace, spec, diff, '恢复旧版设计', by);
          return `已恢复为新的活设计 ${spec.id}（恢复自 ${args.version}）。\n${renderDiff(diff)}\n${reconciled.stale.length ? `以下任务有旧验收证据精准失效，只需复验失效项，原证据仍保留：${reconciled.stale.join('、')}` : '没有旧任务的验收证据因恢复而失效。'}\n请检查受影响任务并下发新的切片。`;
        }
        return 'codrive_spec 失败：action 必须是 read / save / restore / versions。';
      } catch (error) {
        if (error instanceof CoDriveError) return `codrive_spec 失败：${error.message}`;
        logWarn(ctx, '[codrive] codrive_spec 内部错误:', errText(error));
        return 'codrive_spec 失败：共驾台内部错误。';
      }
    },
  });

  ctx.tools.register({
    name: 'codrive_history',
    description: '共驾台按工作区隔离的长期检索：永久原话、活设计版本、分派回执、验收记录。主会话可查本区全部；执行子会话只查本任务 laneId 相关回执。用于核对用户原话、旧版规定与修订原因，不跨区、不读凭据。query 空则按时间；type 筛选记录类型；limit 默认 20。',
    parameters: historyParameters,
    output: textOutput,
    async execute(rawArgs, exec) {
      if (!prefs.enabled) return DISABLED_TEXT;
      if (!agentUsable(ctx, exec?.agent)) return PAUSED_TEXT;
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      try {
        const workspace = workspaceForAgent(ctx, exec?.agent);
        if (!workspace) return 'codrive_history 失败：无法确定当前工作区。';
        const ident = identifyIn(ctx, store, journal, workspace, exec?.agent?.id, { bind: false });
        if (!['main', 'worker'].includes(ident.role)) return 'codrive_history 失败：只有这个工作区的主会话或本任务执行者可以检索历史。';
        recoverLedger(ctx, store, journal, workspace, { force: true });
        const c = journal.load(workspace);
        const options = { ...args };
        if (ident.role === 'worker') {
          if (!ident.lane) return 'codrive_history 失败：没有可关联的任务。';
          options.type = args.type && args.type !== 'raw' && args.type !== 'spec' && args.type !== 'all' ? args.type : 'receipt';
          options.laneId = ident.lane.id;
        }
        const rows = searchHistory(c, options);
        if (!rows.length) return '这个工作区没有符合条件的记录。';
        return rows.map((r) => `[${r.type} ${r.id}${r.at ? ` @ ${r.at}` : ''}${r.status ? ` · ${r.status}` : ''}]\n${r.text}`).join('\n\n');
      } catch (error) {
        return `codrive_history 失败：${error instanceof CoDriveError ? error.message : '内部错误'}`;
      }
    },
  });

  ctx.tools.register({
    name: 'codrive_verify',
    description: '共驾台验收（仅唯一主会话）。子 Agent 完成只是自报待验收，lastOutput 不是已证实事实；须对照任务绑定基线的有效需求与验收条件实际运行检查或读产物，再记 accepted（证据入库）或 rejected（退回可返工）。summary 写哪些满足/未满足，evidence 写实际依据并注明未验证项。若任务创建时带 acceptanceItems，必须额外传 checks：每个仍需验证的验收项一条 {itemId,verdict,evidence,note?}，首次需覆盖全部项，之后可只提交未通过或已失效项并逐项给实际证据；未变化且已通过的项保留原证据，整体 accepted 仅当所有项通过。新版设计只让指纹确实变化的旧验收项失效，保留历史与未受影响结论。',
    parameters: verifyParameters,
    output: textOutput,
    async execute(rawArgs, exec) {
      if (!prefs.enabled) return DISABLED_TEXT;
      if (!agentUsable(ctx, exec?.agent)) return PAUSED_TEXT;
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      try {
        const workspace = workspaceForAgent(ctx, exec?.agent);
        if (!workspace) return 'codrive_verify 失败：无法确定当前工作区。';
        const ident = identifyIn(ctx, store, journal, workspace, exec?.agent?.id, { bind: true });
        if (ident.role !== 'main') return 'codrive_verify 失败：只有主会话可以验收交付；执行者不能给自己的结果通过。';
        const state = store.load(workspace);
        const lane = state.lanes.find((l) => l.id === args.laneId);
        if (!lane) return `codrive_verify 失败：找不到任务 ${String(args.laneId || '').slice(0, 40)}。`;
        if (lane.ownerSessionId && lane.ownerSessionId === exec?.agent?.id) return 'codrive_verify 失败：验收者不能是结果的作者。';
        const structured = Array.isArray(lane.acceptanceItems) && lane.acceptanceItems.length > 0;
        if (!structured && args.verdict === 'accepted') {
          if (lane.status !== 'done') return `codrive_verify：${lane.id} 当前${LANE_STATUSES[lane.status] || lane.status}，只能验收已完成自报的任务。`;
          if (lane.verificationStatus === 'stale') return `codrive_verify：${lane.id} 的需求基线已被新版设计修改，旧结果不能直接通过；请通知其按新验收条件重新验证/返工。`;
          if (lane.verificationStatus === 'accepted') return `codrive_verify：${lane.id} 已经验收通过，没有重复记账。`;
        }
        if (structured && args.verdict === 'accepted') {
          if (lane.status !== 'done') return `codrive_verify：${lane.id} 当前${LANE_STATUSES[lane.status] || lane.status}，只能验收已完成自报的任务。`;
          if (lane.verificationStatus === 'accepted' && summarizeAcceptance(lane).status === 'accepted') return `codrive_verify：${lane.id} 已经验收通过，没有重复记账。`;
        }
        if (args.verdict === 'rejected' && ['cancelled', 'cancelling'].includes(lane.status)) return `codrive_verify：${lane.id} ${LANE_STATUSES[lane.status]}，无需验收。`;
        let gate = null;
        if (args.command !== undefined && typeof args.command !== 'string') return 'codrive_verify 失败：command 必须是字符串。';
        if (args.cwd !== undefined && (typeof args.cwd !== 'string' || isAbsolute(args.cwd))) return 'codrive_verify 失败：cwd 必须是工作区内的相对路径。';
        const gateCommand = args.command === undefined ? '' : args.command.trim();
        if (gateCommand) {
          const gateCwd = resolve(workspace.path, args.cwd || '.');
          const rel = relative(workspace.path, gateCwd);
          if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return 'codrive_verify 失败：cwd 不能离开当前工作区。';
          try {
            gate = costRuntime.verify.run({ workspacePath: workspace.path, cwd: gateCwd, command: gateCommand, force: args.force === true });
          } catch (error) { return `codrive_verify 失败：确定性检查无法运行（${errText(error)}）。未写入验收。`; }
          if (!gate.ok) return `确定性检查门未通过，未写入验收、未记为成功。不要把自报或失败输出当作通过证据。\n${formatGateResult(gate)}`;
        }
        const c = journal.load(workspace);
        const spec = currentSpec(c);
        const by = actorOf(exec);
        const at = new Date().toISOString();
        let checks = [];
        if (structured) {
          try { checks = buildChecks(lane, spec, args.checks, by, at); }
          catch (error) { if (error instanceof AcceptanceError) return `codrive_verify 失败：${error.message}`; throw error; }
          const tally = summarizeAcceptance({ ...lane, verification: { checks } });
          if (args.verdict === 'accepted' && tally.status !== 'accepted') {
            return `codrive_verify 未记录：不能把整单标为通过；逐项校验结果仍为${tally.status === 'rejected' ? '有退回项' : '有失效/待复验项'}（通过 ${tally.counts.accepted}/${tally.counts.total}，退回 ${tally.counts.rejected}，失效 ${tally.counts.stale}，未覆盖 ${tally.counts.pending}）。`;
          }
          if (args.verdict === 'rejected' && tally.status === 'accepted') return 'codrive_verify 未记录：所有逐项验收都已通过，不能用 rejected 整体退回；如确需重验请指出具体未满足项的证据。';
        }
        const evidence = [args.evidence || '', gate ? '[确定性检查门]\n' + formatGateResult(gate) : ''].filter(Boolean).join('\n\n');
        const verification = { laneId: lane.id, verdict: args.verdict, specVersion: spec?.id || lane.specVersion || c.currentSpecId || null, summary: args.summary, evidence, by, ...(structured ? { checks } : {}) };
        journal.addVerification(workspace, verification, actorOf(exec));
        if (args.verdict === 'accepted') {
          store.patchLane(workspace, lane.id, {
            verificationStatus: 'accepted', resultStatus: 'accepted', verification: { ...verification, at },
          }, `${lane.id} 已验收通过：${String(args.summary).slice(0, 120)}`);
          let integration = null;
          try { integration = ensureIntegrationLane(ctx, store, journal, continuity, workspace); }
          catch (error) { logWarn(ctx, '[codrive] 自动创建集成任务失败:', errText(error)); }
          return `已记录 ${lane.id} 验收通过，并保存实际检查依据。${structured ? `${renderChecks(verification, { detailed: false })}\n` : ''}${gate ? formatGateResult(gate) + '\n' : ''}只有当结果确实满足对应基线的需求与验收条件时才算有效；若之后某项需求或验收口径改变，只有相关验收项会失效，未变化项的证据保留。${integration ? `\n所有工作子任务已通过验收，已自动创建 ${integration.id}「${integration.title}」交给独立的集成员工排队执行；主会话不要接手实现或等待，收到其汇报后再验收。` : ''}`;
        }
        store.patchLane(workspace, lane.id, { status: 'failed', verificationStatus: 'rejected', resultStatus: 'rejected', verification: { ...verification, at }, lastError: `验收退回：${String(args.summary).slice(0, 500)}`, endedAt: at }, `${lane.id} 验收退回：${String(args.summary).slice(0, 120)}`);
        return `已记录 ${lane.id} 验收退回。${structured ? `${renderChecks(verification, { detailed: false })}\n` : ''}${gate ? formatGateResult(gate) + '\n' : ''}可用 codrive_dispatch update 将具体缺陷发给原执行者返工，或在修正后通过原名话要求主会话重新分派；被退回的交付不能算完成。`;
      } catch (error) {
        return `codrive_verify 失败：${error instanceof CoDriveError ? error.message : '内部错误'}`;
      }
    },
  });

  ctx.tools.register({
    name: 'codrive_progress',
    description: '共驾台任务进度（仅唯一主会话）：在关键任务中用简洁可核对的步骤如实报告进度。action=plan 建立清单（title+steps），status 查看，start 开始，update 修改说明/证据/状态，complete 自报完成（必须带 evidence，只会进入「待核对」），reopen 重开，cancel 取消。你不能把步骤标为 verified；只有用户在右侧栏核对通过后才能标为已验证。不要伪造完成或已验证，不要省略实际阻塞。返回包含对话内的一句话进度与进度卡。',
    parameters: progressParameters,
    output: textOutput,
    async execute(rawArgs, exec) {
      if (!prefs.enabled) return DISABLED_TEXT;
      if (!agentUsable(ctx, exec?.agent)) return PAUSED_TEXT;
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      try {
        const workspace = workspaceForAgent(ctx, exec?.agent);
        if (!workspace) return 'codrive_progress 失败：无法确定当前工作区。';
        const ident = identifyIn(ctx, store, journal, workspace, exec?.agent?.id, { bind: true });
        if (ident.role !== 'main') return 'codrive_progress：只有唯一主会话可以报告工作区级进度；执行子会话请在自己的任务结果中报告。';
        if (args.action === 'status') return renderProgress(store.load(workspace).progress);
        const result = store.updateProgress(workspace, args, actorOf(exec));
        return `${result.message}\n\n${renderProgress(result.progress)}`;
      } catch (error) {
        if (error instanceof CoDriveError) return `codrive_progress 失败：${error.message}`;
        logWarn(ctx, '[codrive] codrive_progress 内部错误:', errText(error));
        return 'codrive_progress 失败：共驾台内部错误。';
      }
    },
  });

  ctx.tools.register({
    name: 'codrive_brief',
    description: BRIEF_DESCRIPTION,
    parameters: briefParameters,
    output: textOutput,
    async execute(rawArgs, exec) {
      if (!prefs.enabled) return DISABLED_TEXT;
      if (!agentUsable(ctx, exec?.agent)) return PAUSED_TEXT;
      try {
        const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
        const workspace = workspaceForAgent(ctx, exec?.agent);
        if (!workspace) return 'codrive_brief 失败：无法确定当前会话的工作目录，共驾台不可用。';
        const by = actorOf(exec);
        const ident = identifyIn(ctx, store, journal, workspace, exec?.agent?.id, { bind: true });
        if (ident.role === 'worker') {
          if (args.action === 'read') return ident.lane ? scopedWorkerText(ident.lane) : 'codrive_brief：执行子会话只处理自己的任务切片。';
          return 'codrive_brief 失败：执行子会话不能修改全局简报；请把发现写进 codrive_lane checkpoint 或结果汇报，由主会话统一协调。';
        }
        if (ident.role !== 'main') return 'codrive_brief：这个工作区已有唯一主会话，本会话只读；共享简报不对其他顶层会话开放。';
        switch (args.action) {
          case 'read': {
            const state = store.load(workspace);
            return briefToolText(state, { full: args.full === true, includeDrafts: args.include_drafts === true, includeRetired: args.include_retired === true });
          }
          case 'set_goal': {
            const state = store.setGoal(workspace, args.text, by, args.scope ? { scope: args.scope } : {});
            return `已设定工作区目标（v${state.version}）：${state.goal.text}\n同一工作区所有成员可见；这是跨会话的长期方向，不是当前提问的摘要。目标由用户手写后，agent 不能直接覆盖，只能提出建议。`;
          }
          case 'add': {
            const extra = {};
            if (args.scope !== undefined) extra.scope = args.scope;
            if (args.decision !== undefined) extra.decision = args.decision;
            const { state, entry } = store.addEntry(workspace, args.kind, args.text, args.rationale, by, extra);
            return `已记录${KINDS[entry.kind].label} [${entry.id}]（共驾台 v${state.version}）。同一工作区的所有成员与用户已可见；后续用 id ${entry.id} 引用、修订或移除。`;
          }
          case 'update': {
            const patch = {};
            if (args.text !== undefined) patch.text = args.text;
            if (args.rationale !== undefined) patch.rationale = args.rationale;
            if (args.scope !== undefined) patch.scope = args.scope;
            if (args.decision !== undefined) patch.decision = args.decision;
            const { state, entry } = store.updateEntry(workspace, args.id, patch, by);
            return `已修订 [${entry.id}]（共驾台 v${state.version}）：${entry.text}`;
          }
          case 'retire': {
            const { state, entry } = store.retireEntry(workspace, args.id, by);
            return `已移除 [${entry.id}]（共驾台 v${state.version}）。它不再生效，也不会再进入简报；历史仍保留。`;
          }
          case 'supersede': {
            if (typeof args.replacementId !== 'string' || !args.replacementId.trim()) return 'codrive_brief 失败：supersede 需要 replacementId（取代旧决策的新决策 id）';
            const { state, entry, replacement } = store.supersedeDecision(workspace, args.id, args.replacementId, by, args.reason || '');
            return `已记录失效链 [${entry.id}] → [${replacement.id}]（共驾台 v${state.version}）。旧决策不再生效；新决策与失效痕迹已实时同步。`;
          }
          default:
            return `codrive_brief 失败：action 必须是 read / set_goal / add / update / retire / supersede`;
        }
      } catch (error) {
        if (error instanceof CoDriveError) return `codrive_brief 失败：${error.message}`;
        logWarn(ctx, '[codrive] codrive_brief 内部错误:', error instanceof Error ? error.message : String(error));
        return 'codrive_brief 失败：共驾台内部错误，请稍后重试。';
      }
    },
  });

  ctx.tools.register({
    name: 'codrive_ask',
    description: ASK_DESCRIPTION,
    parameters: askParameters,
    output: textOutput,
    async execute(rawArgs, exec) {
      if (!prefs.enabled) return DISABLED_TEXT;
      if (!agentUsable(ctx, exec?.agent)) return PAUSED_TEXT;
      try {
        const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
        const workspace = workspaceForAgent(ctx, exec?.agent);
        if (!workspace) return 'codrive_ask 失败：无法确定当前会话的工作目录，共驾台不可用。';
        const by = actorOf(exec);
        const ident = identifyIn(ctx, store, journal, workspace, exec?.agent?.id, { bind: true });
        if (ident.role === 'worker') return 'codrive_ask 失败：执行子会话不直接联系用户。请把需要澄清的点写进 codrive_lane action=checkpoint 的 open（必要时保存交接点并结束本轮），由唯一主会话统一决定是否询问用户。';
        if (ident.role !== 'main') return 'codrive_ask 失败：只有工作区唯一主会话可以向用户提出决策请求。';
        switch (args.action) {
          case 'ask': {
            const { state, question, deduped, autoResolved, entry } = store.ask(workspace, args, by);
            if (deduped) {
              return `已存在相同的待用户拍板问题 [${question.id}]（${question.question}），没有重复创建或打扰用户。用户答复后结论会自动送回本会话，也可稍后用 codrive_ask list 查看。`;
            }
            const rec = question.options.find((o) => o.id === question.recommended);
            if (autoResolved === true && entry) {
              const text = renderAnswerMessage(question, entry);
              const result = await singleFlight(ctx, flightKey(workspace, question.id), async () => {
                const attempt = await deliverAnswer(ctx, question.by?.sessionId, text);
                store.markDelivered(workspace, question.id, attempt.delivered, attempt.error);
                return attempt;
              });
              return [
                `已按用户在本工作区启用的「按推荐自动放行」授权处理 [${question.id}]（共驾台 v${store.load(workspace).version}）。`,
                `问题：${question.question}`,
                `采用推荐：${rec?.id}. ${rec?.label}。结论已写回共享简报为 [${entry.id}]；这是用户预先授权的策略，不需要等待用户确认。`,
                result.delivered ? '结论已进入本会话的处理队列，请直接按该结论推进；无需停下等待。' : '结论已持久保存，同工作区成员下回合可见；原会话队列本次未能确认，但继续推进不受影响。',
              ].join('\n');
            }
            return [
              `已提交决策请求 [${question.id}] 到共驾台「决策收件箱」，等待用户作答（共驾台 v${state.version}）。`,
              `问题：${question.question}`,
              rec ? `你的推荐：${rec.id}. ${rec.label}` : '未给推荐选项。',
              '用户答复后会写回共享简报并尝试送入本会话的队列（入队不等于已被读取）。现在可以继续不依赖该决定的工作或先结束回合；不要轮询等待，也不要替用户作答。',
            ].join('\n');
          }
          case 'list':
            return renderQuestionList(store.load(workspace));
          case 'cancel': {
            const { state, question } = store.cancelQuestion(workspace, args.id, by);
            return `已撤回 [${question.id}]（共驾台 v${state.version}）：${question.question}。用户收件箱中不再显示它。`;
          }
          default:
            return 'codrive_ask 失败：action 必须是 ask / list / cancel';
        }
      } catch (error) {
        if (error instanceof CoDriveError) return `codrive_ask 失败：${error.message}`;
        logWarn(ctx, '[codrive] codrive_ask 内部错误:', error instanceof Error ? error.message : String(error));
        return 'codrive_ask 失败：共驾台内部错误，请稍后重试。';
      }
    },
  });

  ctx.tools.register({
    name: 'codrive_dispatch',
    description: DISPATCH_DESCRIPTION,
    parameters: dispatchParameters,
    output: textOutput,
    async execute(rawArgs, exec) {
      if (!prefs.enabled) return DISABLED_TEXT;
      if (!agentUsable(ctx, exec?.agent)) return PAUSED_TEXT;
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      try {
        const workspace = workspaceForAgent(ctx, exec?.agent);
        if (!workspace) return 'codrive_dispatch 失败：无法确定当前会话的工作目录。';
        const ident = identifyIn(ctx, store, journal, workspace, exec?.agent?.id, { bind: true });
        if (ident.role !== 'main') return 'codrive_dispatch 失败：只有掌握用户总需求的唯一主会话可以解释原话、修订设计并分派任务；执行子会话只处理自己的任务切片，不能调度其他 Agent。';
        // Repair/refresh from real host user messages before resolving the
        // utterance. This closes both the live-append race and older missed rows.
        recoverLedger(ctx, store, journal, workspace, { force: true });
        const readCandidates = () => {
          const snapshot = store.load(workspace);
          const pending = snapshot.utterances
            .filter((u) => ['routing', 'received'].includes(u.status))
            .sort((a, b) => Number(b.id.replace(/^u-/, '')) - Number(a.id.replace(/^u-/, '')));
          return { snapshot, pending };
        };
        const requestedId = typeof args.utteranceId === 'string' ? args.utteranceId.trim() : '';
        let { snapshot: state, pending: pendingUtterances } = readCandidates();
        let utterance = requestedId ? state.utterances.find((u) => u.id === requestedId) : pendingUtterances[0];
        if (!utterance) {
          // Receipt/resolve race: the human turn may already be live while
          // its background ledger/transcript append is still finishing. Poll
          // the two real sources only, at most DISPATCH_LEDGER_GRACE_MS.
          const deadline = Date.now() + DISPATCH_LEDGER_GRACE_MS;
          while (!utterance && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, DISPATCH_LEDGER_POLL_MS));
            recoverLedger(ctx, store, journal, workspace, { force: true });
            ({ snapshot: state, pending: pendingUtterances } = readCandidates());
            utterance = requestedId ? state.utterances.find((u) => u.id === requestedId) : pendingUtterances[0];
          }
        }
        if (!utterance && pendingUtterances.length) {
          const latest = pendingUtterances[0];
          return `codrive_dispatch 失败：找不到过时或未知的用户输入编号 ${requestedId.slice(0, 40)}；当前最新待分派原话是 ${latest.id}（${String(latest.text).replace(/\s+/g, ' ').slice(0, 36)}…）。请省略 utteranceId 重试（自动绑定最新待分派原话），不要退回旧编号。`;
        }
        // A new create must not accidentally bind an older still-pending
        // sentence while a newer request is waiting. Reuse/update/veto/
        // priority intentionally name their source utterance (for example a
        // newer staff asks to reuse the employee from an earlier request), so
        // those actions preserve their existing explicit-id semantics.
        if (args.action === 'create' && utterance && requestedId && ['routing', 'received'].includes(utterance.status) && pendingUtterances[0] && pendingUtterances[0].id !== requestedId) {
          const latest = pendingUtterances[0];
          return `codrive_dispatch 失败：指定原话 ${utterance.id} 不是最新待分派消息，不能把旧要求当作本轮指令；当前最新待分派原话是 ${latest.id}（${String(latest.text).replace(/\s+/g, ' ').slice(0, 36)}…）。请省略 utteranceId 重试（自动绑定最新待分派原话）。`;
        }
        if (!utterance) {
          return requestedId ? `codrive_dispatch 失败：没有找到待分派用户输入 ${requestedId.slice(0, 40)}；原话账本已核对宿主真实用户消息，目前没有未处理的新原话。请核对新消息后重试，不会自动复用旧编号。` : 'codrive_dispatch 失败：当前没有待分派的用户原话；请等用户发出新消息后再分派。';
        }
        // Once a dispatch has been accepted the utterance is consumed for
        // create/reuse (no accidental second worker). Control actions on the
        // lanes it created (update / veto / priority) may still refer to that
        // same original sentence, as they do not dispatch a new assignment.
        const managementFollowUp = utterance.status === 'routed' && ['update', 'veto', 'priority'].includes(args.action);
        if (!['routing', 'received'].includes(utterance.status) && !managementFollowUp) {
          const newer = pendingUtterances.filter((u) => u.id !== utterance.id);
          return `codrive_dispatch：${utterance.id} 已经处理完毕，没有重复执行。${!requestedId || !newer.length ? '' : `当前另有最新待分派 ${newer[0].id}，请省略 utteranceId 或使用新编号，不要重派旧原话。`}`;
        }
        if (utterance.routerSessionId && utterance.routerSessionId !== exec?.agent?.id) return 'codrive_dispatch 失败：只有本轮被指派的路由协调器可以分派这条输入。';
        if (!utterance.routerSessionId) store.setUtteranceRouting(workspace, utterance.id, { routerSessionId: exec?.agent?.id ?? null });
        const actor = actorOf(exec);
        const human = utterance.by;
        const receipt = (action, laneId, detail) => {
          try { journal.addReceipt(workspace, { utteranceId: utterance.id, action, laneId: laneId || null, specVersion: args.specVersion || journal.load(workspace).currentSpecId, detail }, actor); } catch (error) { logWarn(ctx, '[codrive] 回执记录失败:', errText(error)); }
        };
        // A successful dispatch consumes this utterance even when the worker is
        // still queued (dependencies/capacity) or is resumed later. Without this
        // the next call sees the same received/routing row and creates a second
        // lane. Failed reuse/update attempts deliberately stay pending so the
        // caller can safely retry the same utterance after the host recovers.
        const markRouted = (laneId, note = '') => {
          try { store.finishUtterance(workspace, utterance.id, 'routed', note ? `${laneId}（${note}）` : laneId); }
          catch (error) { logWarn(ctx, '[codrive] 原话分派状态更新失败:', errText(error)); }
        };
        if (args.action === 'clarify') {
          const detail = typeof args.detail === 'string' && args.detail.trim() ? args.detail.trim() : '主会话需要向用户澄清后再分派';
          receipt('clarify', null, detail);
          try { store.finishUtterance(workspace, utterance.id, 'clarify', detail); } catch { /* journal is canonical */ }
          return `已将 ${utterance.id} 标为待用户澄清并保留原话及回执：${detail}`;
        }
        if (args.action === 'create') {
          const collab = journal.load(workspace);
          const spec = currentSpec(collab);
          if (!spec) return 'codrive_dispatch 失败：还没有活设计文档。请先由主会话理解用户原话并调用 codrive_spec action=save，再分派任务切片。';
          const specVersion = args.specVersion || spec.id;
          if (specVersion !== spec.id) return `codrive_dispatch 失败：设计文档当前为 ${spec.id}，不能把新任务绑到旧基线 ${String(specVersion).slice(0, 40)}；请先读取并基于最新版分派。`;
          const requirementIds = Array.isArray(args.requirementIds) ? [...new Set(args.requirementIds.map((v) => String(v || '').trim()).filter(Boolean))] : [];
          for (const rid of requirementIds) {
            const req = spec.requirements.find((r) => r.id === rid);
            if (!req) return `codrive_dispatch 失败：${spec.id} 中找不到需求 ${String(rid).slice(0, 40)}。`;
            if (req.status !== 'active') return `codrive_dispatch 失败：需求 ${rid} 已在 ${spec.id} 撤回，不能继续下发；请核对墓碑与当前设计。`;
          }
          if (!Array.isArray(args.requirementIds) || !requirementIds.length) return 'codrive_dispatch 失败：create 必须声明本任务覆盖的 requirementIds（可结合基线中的需求编号）；若只是准备性工作，也请明确关联需求。';
          let acceptanceItems;
          try { acceptanceItems = normalizeAcceptanceItems(args.acceptanceItems, requirementIds); }
          catch (error) { if (error instanceof AcceptanceError) return `codrive_dispatch 失败：${error.message}`; throw error; }
          // Validate explicit route/role before creating state. No guessed
          // provider, effort or downgrade: undefined keeps host inheritance.
          const chosenRoute = resolveRoute(args.route, costOf(ctx)?.getPresets(workspace) || {});
          const laneInput = newLaneInput(workspace, liveAgent(ctx, utterance.rootSessionId), utterance, { title: args.title, brief: args.brief, priority: args.priority, dependsOn: args.dependsOn, acceptance: args.acceptance, acceptanceItems, requirementIds, specVersion, role: args.role, route: chosenRoute, contextMode: args.contextMode });
          const { lane } = store.addLane(workspace, laneInput, actor);
          const detail = `P${lane.priority}${lane.dependsOn.length ? `，依赖 ${lane.dependsOn.join('、')}` : ''}`;
          store.recordDispatch(workspace, utterance.id, 'create', lane.id, detail);
          markRouted(lane.id, detail);
          receipt('create', lane.id, `${detail}；${specVersion} ${requirementIds.join('、')}；切片：${String(args.brief).slice(0, 200)}`);
          schedulePump(ctx, store, workspace);
          return `已创建 ${lane.id}「${lane.title}」（优先级 ${detail}；原话 ${utterance.id}）。${lane.dependsOn.length ? '当前 queued：依赖未完成前不启动，上游完成后插件自动补位。' : '当前 queued（已入待启动队列，尚未确认 running）；插件已请求自动恢复原主会话（若冷）并启动独立员工，由宿主接受激活后状态才变为 running，无需用户回到原会话手动触发。'}这只是一次分派回执，不代表员工完成，也不把 queued 当作已运行；若宿主暂不可用，队列会保留诊断与重试能力。下一步：立即用一句话告诉用户已分派给谁、下一步做什么，然后结束本轮把控制权让回用户，保持空闲；不要在本轮等待员工、亲自实现或跑测试。员工开始、阻塞/需拍板、完成/失败会汇报并唤醒你。`;
        }
        const target = typeof args.targetLaneId === 'string' ? args.targetLaneId.trim() : '';
        if (args.action === 'reuse') {
          if (!target) return 'codrive_dispatch 失败：action=reuse 需要 targetLaneId，指向同工作区中要复用的已完成原员工。';
          // Classify the target before checking the new-slice payload. A live
          // main that mistakenly sends a follow-up as reuse must hear the real
          // state conflict and the supported update action, not a secondary
          // "missing requirementIds" complaint that hides the routing error.
          // Read-only preflight: a rejected attempt cannot claim, archive,
          // create, send, consume the utterance or schedule an activation.
          const existing = store.load(workspace).lanes.find((l) => l.id === target);
          if (existing && existing.status !== 'done') {
            const statusLabel = LANE_STATUSES[existing.status] || existing.status;
            const guidance = existing.status === 'running'
              ? `若这是同一任务的补充、纠错或追加，请直接改用 action:"update"、targetLaneId:"${existing.id}"；无需重复提交 reuse 的 requirementIds，也不要 create 新员工重复启动。`
              : '请先读取该任务的实际状态并按原恢复/续派流程处理，不要抢占、重复启动或新建并行员工。';
            return `codrive_dispatch 失败：不能 reuse ${existing.id}「${existing.title}」：当前为「${statusLabel}」（${existing.status}），reuse 只供已完成且空闲的原员工承接新切片，不抢占非空闲会话。${guidance}`;
          }
          const collab = journal.load(workspace);
          const spec = currentSpec(collab);
          if (!spec) return 'codrive_dispatch 失败：还没有活设计文档。请先保存当前设计，再复用原员工承接新切片。';
          const specVersion = args.specVersion || spec.id;
          if (specVersion !== spec.id) return `codrive_dispatch 失败：设计文档当前为 ${spec.id}，不能把复用的新切片绑到旧基线 ${String(specVersion).slice(0, 40)}；请先读取并基于最新版分派。`;
          const requirementIds = Array.isArray(args.requirementIds) ? [...new Set(args.requirementIds.map((v) => String(v || '').trim()).filter(Boolean))] : [];
          for (const rid of requirementIds) {
            const req = spec.requirements.find((r) => r.id === rid);
            if (!req) return `codrive_dispatch 失败：${spec.id} 中找不到需求 ${String(rid).slice(0, 40)}。`;
            if (req.status !== 'active') return `codrive_dispatch 失败：需求 ${rid} 已在 ${spec.id} 撤回，不能继续下发；请核对墓碑与当前设计。`;
          }
          if (!requirementIds.length) return 'codrive_dispatch 失败：reuse 是新任务切片，必须声明本次覆盖的有效 requirementIds；旧验收已归档，不能沿用。若只是给原任务补充，请用 update。';
          let acceptanceItems;
          try { acceptanceItems = normalizeAcceptanceItems(args.acceptanceItems, requirementIds); }
          catch (error) { if (error instanceof AcceptanceError) return `codrive_dispatch 失败：${error.message}`; throw error; }
          const brief = typeof args.brief === 'string' && args.brief.trim() ? args.brief.trim() : typeof args.text === 'string' && args.text.trim() ? args.text.trim() : '';
          if (!brief) return 'codrive_dispatch 失败：reuse 需要本次新切片的 brief（写清要原员工继续做什么、交付边界与验收；不要只写“继续”让旧验收冒充新任务）。';
          const governance = costOf(ctx);
          const routedRole = args.role === undefined ? defaultRoleForLane(existing) : normalizeRole(args.role);
          // An omitted route keeps the lane's configured route, including an
          // earlier explicit one. inherit resets only when explicitly asked.
          const routedModel = args.route === undefined ? (existing.route || null) : resolveRoute(args.route, governance?.getPresets(workspace) || {});
          const mode = chooseContextMode({ mode: args.contextMode ?? 'auto', lane: existing, runTokens: governance?.runStats(workspace, target, existing.runCount || 1).tokens || 0, policy: governance?.getPolicy(workspace), requestedRole: routedRole, requestedRoute: routedModel });
          const claimed = store.claimLaneReuse(workspace, target, {
            title: args.title, brief, priority: args.priority, acceptance: args.acceptance,
            acceptanceItems, requirementIds, specVersion, rootSessionId: utterance.rootSessionId, originUtteranceId: utterance.id,
            role: routedRole, route: routedModel, contextMode: mode,
          }, actor);
          const lane = claimed.lane;
          const previous = claimed.previous;
          if (mode === 'fresh') {
            // Archive and reset the logical task, but do not wake its old long
            // child. The normal ready→startLane path creates a new child with
            // the selected role/route; runCount increments only on acceptance.
            const relaunched = store.patchLane(workspace, lane.id, { status: 'ready', ownerSessionId: null, ownerName: null, startedAt: null, endedAt: null, lastError: '' }, `${lane.id} 归档旧上下文，下一轮使用新员工上下文`);
            if (relaunched.lane.status !== 'ready') return `codrive_dispatch：${lane.id} 状态已变为 ${relaunched.lane.status}，未启动新上下文；请先核对真实状态。`;
            const detail = `新上下文承接（不唤醒旧长会话）：${routedRole}，${describeRoute(routedModel)}，第 ${lane.reuseCount} 次复用，${specVersion} ${requirementIds.join('、')}；切片：${brief.slice(0, 180)}`;
            store.recordDispatch(workspace, utterance.id, 'reuse', lane.id, detail);
            markRouted(lane.id, '新上下文');
            receipt('reuse', lane.id, detail);
            schedulePump(ctx, store, workspace);
            return `已为 ${lane.id}「${lane.title}」创建新的执行上下文（角色 ${routedRole}，路由 ${describeRoute(routedModel)}）：原任务 ${previous.title} 的交接归档保留，旧长会话不会收到本次派发，新上下文已入队等待宿主启动。本次验收重新 pending，不沿用旧成功；尚未确认 running，更不代表完成。原话 ${utterance.id}。下一步：告诉用户已续派同一任务、为何换新上下文，然后结束本轮保持空闲。`;
          }
          // claimLaneReuse already advanced the persisted warm round while the
          // same child stays alive. Attribute its following usage to this new
          // round; leaving the old number would re-trip an exhausted budget.
          noteRuntimeSession(ctx, lane.ownerSessionId, { runCount: lane.runCount, trigger: 'reuse', laneId: lane.id });
          const runtime = service(ctx, 'subagents');
          let failure = '';
          let accepted = false;
          let root = liveAgent(ctx, lane.rootSessionId);
          if (runtime && typeof runtime.sendMessage === 'function' && !root) {
            const wake = await ensureRootAgent(ctx, lane.rootSessionId);
            root = wake.agent;
            if (!root) failure = wake.error || '原主会话自动恢复失败，未能唤醒原员工';
          }
          if (!runtime || typeof runtime.sendMessage !== 'function') failure = '当前宿主没有可用的子 Agent 消息运行时';
          else if (root) {
            try {
              await sendTrackedLaneMessage(ctx, workspace, lane.id, root, lane.ownerSessionId, [{ type: 'text', text: reuseMessage(lane, previous, workspace.path) }]);
              accepted = true;
            } catch (error) { failure = errText(error); }
          }
          if (failure) {
            logWarn(ctx, `[codrive] 复用原员工未送达 ${lane.id}:`, failure);
            const afterReject = store.load(workspace).lanes.find((l) => l.id === lane.id);
            if (afterReject && ['cancelling', 'cancelled'].includes(afterReject.status)) {
              const stop = await settleCancelledLaneDelivery(ctx, store, continuity, workspace, lane.id, lane.ownerSessionId, { accepted: false, error: failure });
              const finalLane = store.load(workspace).lanes.find((l) => l.id === lane.id) || afterReject;
              const detail = finalLane.status === 'cancelled'
                ? `取消优先：宿主未接受本次复用续派（${failure}），员工保持空闲；任务已取消，没有新建员工`
                : finalLane.status === 'cancelling'
                  ? `取消中：宿主未接受本次复用续派（${failure}），仍在确认员工停止；不再声称本次切片已开工`
                  : `取消失败待重试：派发未被接受（${failure}）；${stop.error || finalLane.lastError || '尚未确认员工停止'}`;
              store.recordDispatch(workspace, utterance.id, 'reuse', lane.id, detail);
              markRouted(lane.id, '取消优先');
              receipt('reuse', lane.id, detail);
              if (finalLane.status === 'cancelled') {
                return `已取消 ${lane.id}「${lane.title}」：取消早于本次复用派发，宿主未接受续派且没有新建员工，因此本次切片没有驱动员工，不算已开工或已完成。${stop.stopReason ? `原因：${stop.stopReason}。` : ''}下一步：用一句话告诉用户任务已按取消处理并说明原因，然后结束本轮保持空闲。`;
              }
              if (finalLane.status === 'cancelling') {
                return `正在取消 ${lane.id}「${lane.title}」：取消早于本次复用派发，宿主未接受续派；但仍在等待确认员工停止，不能对用户说已经停止。${stop.error ? `当前情况：${stop.error}。` : ''}下一步：如实告诉用户仍在取消中，可稍后重试取消；不要声称本次切片已开工或已完成。`;
              }
              return `codrive_dispatch：取消 ${lane.id} 尚未确认且本次复用未送达（${failure}）：${stop.error || finalLane.lastError || '宿主尚未确认停止'}。没有新建员工，也没有假报已开工或已停止；请如实告诉用户，任务仍为取消中/取消失败，可重试取消。`;
            }
            store.patchLane(workspace, lane.id, { status: 'failed', lastError: `复用续派未送达：${failure}`, endedAt: new Date().toISOString() }, `${lane.id} 复用原员工续派失败，未新建员工`);
            const detail = `复用原员工 ${lane.ownerName}（${lane.ownerSessionId}）未送达：${failure}`;
            store.recordDispatch(workspace, utterance.id, 'reuse', lane.id, detail);
            receipt('reuse', lane.id, detail);
            return `codrive_dispatch 失败：${lane.id} 未能唤醒原员工 ${lane.ownerName}（${lane.ownerSessionId}）承接新切片：${failure}。没有新建员工，也没有并发重派；本次切片标为失败，旧任务验收仍归档保留。不要当作已开工或已完成；请先向用户如实说明受阻，随后由你明确用 update 恢复同一员工或 create 新建员工重派。`;
          }
          const afterAccept = store.load(workspace).lanes.find((l) => l.id === lane.id);
          if (afterAccept && ['cancelling', 'cancelled'].includes(afterAccept.status)) {
            const stop = await settleCancelledLaneDelivery(ctx, store, continuity, workspace, lane.id, lane.ownerSessionId, { accepted: true });
            const finalLane = store.load(workspace).lanes.find((l) => l.id === lane.id) || afterAccept;
            const detail = finalLane.status === 'cancelled'
              ? `取消优先：宿主接受了本次复用续派，但任务已在派发途中取消；已${stop.confirmedBy === 'late_start_host_idle' ? '调用宿主 interrupt 并经确认' : '按宿主确认'}停止员工，没有运行残留，不当作新切片开工或完成`
              : finalLane.status === 'cancelling'
                ? `取消中：宿主接受了本次复用续派且已尝试停止员工，但仍在等待宿主确认；${stop.error || '尚未确认停止'}`
                : `取消失败待重试：宿主接受了本次复用续派，但取消未获确认；${stop.error || finalLane.lastError || '员工可能仍在运行'}`;
            store.recordDispatch(workspace, utterance.id, 'reuse', lane.id, detail);
            markRouted(lane.id, '取消优先');
            receipt('reuse', lane.id, detail);
            if (finalLane.status === 'cancelled') {
              return `已取消 ${lane.id}「${lane.title}」：取消与本次复用派发重叠，宿主虽已接受续派，但插件已正式中断刚被唤醒的员工 ${finalLane.ownerName}（${finalLane.ownerSessionId}）并等到宿主确认停止。任务不会继续执行本次新切片，不当作已开工或已完成；没有新建员工。下一步：用一句话告诉用户任务已取消、员工已停止及原因，然后结束本轮保持空闲。`;
            }
            if (finalLane.status === 'cancelling') {
              return `正在取消 ${lane.id}「${lane.title}」：取消与本次复用派发重叠，宿主已接受续派且插件已尝试中断员工 ${finalLane.ownerName}（${finalLane.ownerSessionId}），但尚未得到宿主停止确认。${stop.error ? `当前情况：${stop.error}。` : ''}不要声称员工已停止或新切片已完成；请如实告诉用户取消中，并稍后重试取消。`;
            }
            return `codrive_dispatch：${lane.id} 的取消尚未获宿主确认（${stop.error || finalLane.lastError || '员工可能仍在运行'}）；本次复用派发不当作正常开工或完成。请如实向用户说明仍处于取消中/取消失败，可重试取消。`;
          }
          const detail = `复用原员工 ${lane.ownerName}（${lane.ownerSessionId}），第 ${lane.runCount} 轮 / 第 ${lane.reuseCount} 次复用，不新建员工；${specVersion} ${requirementIds.join('、')}；切片：${brief.slice(0, 180)}`;
          store.recordDispatch(workspace, utterance.id, 'reuse', lane.id, detail);
          markRouted(lane.id, '复用原员工');
          receipt('reuse', lane.id, detail);
          return `已复用原员工 ${lane.ownerName}（会话 ${lane.ownerSessionId}）在 ${lane.id} 的原会话承接新任务切片「${lane.title}」，没有新建员工；这是第 ${lane.runCount} 轮执行 / 第 ${lane.reuseCount} 次复用，旧任务「${previous.title}」的结果、验收证据与交接点已归档保留，本次验收重新为 pending。宿主消息运行时已接受向同一员工投递新切片并驱动其进入 running（原话 ${utterance.id}）；这只确认续派送达/启动，不代表员工完成。下一步：立即用一句话告诉用户已复用哪位原员工、下一步做什么，然后结束本轮把控制权让回用户，保持空闲；不要在本轮等待员工、亲自实现、重派新员工或跑测试。员工汇报会唤醒你。`;
        }
        if (!target) return `codrive_dispatch 失败：action=${args.action} 需要 targetLaneId。`;
        if (args.action === 'update') {
          const directive = typeof args.text === 'string' && args.text.trim() ? args.text.trim() : utterance.text;
          const wasRunning = store.load(workspace).lanes.find((l) => l.id === target)?.status === 'running';
          const { lane, update } = store.addLaneUpdate(workspace, target, directive, human);
          const delivery = await deliverLaneUpdate(ctx, store, workspace, lane.id, update.id, continuity);
          const fresh = store.load(workspace).lanes.find((l) => l.id === lane.id);
          if (delivery.cancelled) {
            const stop = delivery.stop || {};
            const detail = fresh.status === 'cancelled'
              ? `取消优先：更新已保存但未送达，任务已取消；${delivery.accepted ? '宿主虽已接受本次投递，插件已正式中断刚被唤醒的员工并等到宿主确认停止' : '宿主未接受本次投递，员工保持空闲'}；没有运行残留，不当作继续推进或完成`
              : fresh.status === 'cancelling'
                ? `取消中：更新已保存但任务正在取消；${delivery.accepted ? '宿主已接受本次投递，插件已尝试中断员工，但仍在等待宿主确认停止' : '宿主未接受本次投递，仍在等待宿主确认员工停止'}；${stop.error || '尚未确认停止'}`
                : `取消失败待重试：更新未正常送达且取消未获确认；${stop.error || delivery.error || fresh.lastError || '员工可能仍在运行'}`;
            store.recordDispatch(workspace, utterance.id, 'update', lane.id, detail);
            markRouted(lane.id, '取消优先');
            receipt('update', lane.id, `${detail}${directive !== utterance.text ? `；主会话下发切片：${directive.slice(0, 240)}` : ''}`);
            if (fresh.status === 'cancelled') {
              return `已取消 ${lane.id}「${lane.title}」：取消与本次 update 投递重叠。${delivery.accepted ? `宿主虽已接受更新，但插件已正式中断刚被唤醒的员工 ${fresh.ownerName}（${fresh.ownerSessionId}）并等到宿主确认停止。` : '宿主未接受本次更新投递，原员工保持空闲，没有运行残留。'}原话已保留，不代表继续推进或完成；不会让员工再唤醒你验收本次已取消的更新。下一步：用一句话告诉用户哪个任务已取消、员工已停止及原因，然后结束本轮保持空闲。`;
            }
            if (fresh.status === 'cancelling') {
              return `正在取消 ${lane.id}「${lane.title}」：取消与本次 update 投递重叠。${delivery.accepted ? '宿主已接受更新，但插件已尝试中断员工，尚未得到停止确认。' : '宿主未接受本次更新，插件仍在等待员工停止确认。'}${stop.error ? `当前情况：${stop.error}。` : ''}原话已保留；不要声称更新已生效、任务继续或员工已停止。请如实告诉用户仍在取消中，可稍后重试取消。`;
            }
            return `codrive_dispatch：${lane.id} 的 update 未正常送达且取消尚未确认（${stop.error || delivery.error || fresh.lastError || '员工可能仍在运行'}）。请不要把本次更新当作已生效或已取消，如实告诉用户可按原话重试 update，同时重试取消直到宿主确认。`;
          }
          let detail = '已保存，等待任务启动后送达';
          if (delivery.delivered && wasRunning) detail = '宿主消息运行时已接受更新，任务保持 running（推进中，尚未完成）';
          else if (delivery.delivered) detail = '用户原话已由宿主消息运行时接受投递，原员工进入 running（尚未完成）';
          else if (delivery.error) detail = `已保存但暂未送达：${delivery.error}`;
          else if (lane.status === 'parked') detail = '任务被挂起，原话已保存，恢复时送达';
          store.recordDispatch(workspace, utterance.id, 'update', lane.id, detail);
          if (!delivery.error) markRouted(lane.id, '更新已送达');
          receipt('update', lane.id, `${detail}${directive !== utterance.text ? `；主会话下发切片：${directive.slice(0, 240)}` : ''}`);
          const continued = delivery.delivered && wasRunning
            ? `已送达正在推进的原员工 ${fresh.ownerName || '（未记录姓名）'}（${fresh.ownerSessionId || '无会话标识'}）；没有新建员工、没有再次启动，任务保持 running（推进中），不代表已完成。`
            : '';
          const reused = delivery.delivered && !wasRunning && ['update', 'reuse'].includes(fresh.lastReuse?.mode) ? `本次复用原员工 ${fresh.ownerName}（${fresh.ownerSessionId}）在原会话继续，没有新建员工（累计复用 ${fresh.reuseCount} 次）。` : '';
          const wakeFailed = delivery.error && fresh.lastReuse?.mode === 'update' ? `本次尝试复用原员工 ${fresh.ownerName}（${fresh.ownerSessionId}）未送达，不当作已开工；旧一轮验收已归档保留，当前不沿用为已通过。` : '';
          const retryHint = delivery.error ? '请如实向用户说明原员工暂未收到更新及原因，不要声称它已开始或完成；可按原话重新尝试 update 唤醒同一员工，或确认确实无法恢复后再由你决定是否 create 新员工重派。' : '立即用一句话向用户说明已更新给谁、下一步做什么，然后结束本轮保持空闲，不等员工或亲自执行；员工汇报会唤醒你验收。';
          return `已把用户原话完整记到 ${lane.id}（${LANE_STATUSES[fresh.status] ?? fresh.status}）：${detail}。${continued}${reused}${wakeFailed}没有改写原话。下一步：${retryHint}`;
        }
        if (args.action === 'veto') {
          const result = await cancelLaneNow(ctx, store, journal, continuity, workspace, target, { reason: utterance.text, source: 'veto' });
          if (!result.ok) {
            return `codrive_dispatch 失败：${result.error}。任务保持「${result.lane?.status === 'done' ? '已完成' : '正在取消／取消失败'}」等真实状态，没有假报取消；请如实告诉用户原因。若员工仍在运行，可重试 veto 或让用户在任务卡点「取消任务」。`;
          }
          const lane = result.lane;
          const detail = result.queued
            ? `已请求取消并调用宿主停止员工 ${lane.ownerName || '执行者'}（${lane.ownerSessionId || '无会话'}），等待宿主确认`
            : `已取消；员工 ${lane.ownerName || '执行者'}${lane.ownerSessionId ? `（${lane.ownerSessionId}）` : ''}已停止`;
          store.recordDispatch(workspace, utterance.id, 'veto', lane.id, detail);
          markRouted(lane.id, '已取消');
          receipt('veto', lane.id, detail);
          return result.queued
            ? `已请求取消 ${lane.id}「${lane.title}」：${lane.cancelReason}。宿主消息运行时已接受停止 ${lane.ownerName || '原员工'}（${lane.ownerSessionId || '无会话'}）的请求；任务当前为「正在取消」，要等宿主确认员工结束后才会显示「已取消」。下一步：用一句话告诉用户正在取消哪个任务及原因，然后结束本轮保持空闲，不要追等员工或假称已停止。`
            : `已取消并停止 ${lane.id}「${lane.title}」：${lane.cancelReason}。${lane.cancellation?.confirmedBy === 'no_live_worker' || lane.cancellation?.confirmedBy === 'no_worker' ? '该任务没有在线运行中的员工，不会再被启动。' : `员工 ${lane.ownerName || '执行者'}（${lane.ownerSessionId || '无会话'}）已停止。`}这是取消，不是完成。下一步：用一句话告诉用户哪个任务已取消及原因，然后结束本轮保持空闲。`;
        }
        if (args.action === 'priority') {
          const { lane } = store.setLanePriority(workspace, target, args.priority, human);
          store.recordDispatch(workspace, utterance.id, 'priority', lane.id, `优先级 P${lane.priority}`);
          markRouted(lane.id, `优先级 P${lane.priority}`);
          receipt('priority', lane.id, `优先级 P${lane.priority}`);
          return `已将 ${lane.id}「${lane.title}」优先级设为 P${lane.priority}（1 最高）。下一步：用一句话告知用户并结束本轮保持空闲，不等员工或亲自执行。`;
        }
        return 'codrive_dispatch 失败：action 必须是 create / reuse / update / veto / priority / clarify。';
      } catch (error) {
        if (error instanceof CoDriveError) return `codrive_dispatch 失败：${error.message}`;
        if (error?.code && /^(ROUTE_|ROLE_|COST_GUARD_|BUDGET_)/.test(error.code)) return `codrive_dispatch 失败：${error.message}`;
        logWarn(ctx, '[codrive] codrive_dispatch 内部错误:', errText(error));
        return 'codrive_dispatch 失败：共驾台内部错误。';
      }
    },
  });

  ctx.tools.register({
    name: 'codrive_lane',
    description: '共驾台任务车道：list查任务/结果/交接点；park 仅执行中的子 Agent，说明必须等用户或外部条件的原因后真正挂起；checkpoint 仅执行中，保存有界交接点（summary≤1600 已做/现状、verified≤1200 实测证据、open≤1200 风险未决、next≤600 下一步；勿把推断写成事实）；relay 仅执行中，在已存 checkpoint 后请求真正中断并由全新上下文 Agent 接力同一任务，保留原话/更新/历史，不得冒充完成。',
    parameters: laneParameters,
    output: textOutput,
    async execute(rawArgs, exec) {
      if (!prefs.enabled) return DISABLED_TEXT;
      if (!agentUsable(ctx, exec?.agent)) return PAUSED_TEXT;
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      try {
        const workspace = workspaceForAgent(ctx, exec?.agent);
        if (!workspace) return 'codrive_lane 失败：无法确定当前会话的工作目录。';
      const state = store.load(workspace);
        if (args.action === 'list') {
          const ident = identifyIn(ctx, store, journal, workspace, exec?.agent?.id, { bind: false });
          if (ident.role === 'worker') {
            const own = ident.lane;
            if (!own) return 'codrive_lane：没有关联到执行任务。';
            const cp = own.checkpoint ? `\n当前交接点 v${own.checkpoint.revision}：${own.checkpoint.summary}\n已验证：${own.checkpoint.verified || '（未报告）'}\n未决：${own.checkpoint.open || '（无）'}\n下一步：${own.checkpoint.next || '（无）'}` : '';
            return `${scopedWorkerStatus(own)}${cp}\n你只看到自己的任务与本轮交接点。`;
          }
          if (ident.role !== 'main') return 'codrive_lane：这个工作区已有唯一主会话，本会话只读，不能查看全局任务队列。';
          return `${briefToolText(state)}\n\n${renderQueueReport(state, laneQueueFor(ctx, state))}`;
        }
        if (args.action === 'park') {
          const lane = state.lanes.find((l) => l.ownerSessionId === exec?.agent?.id);
          if (!lane) return 'codrive_lane 失败：只有由共驾台启动且正在负责某个任务的 Agent 才能挂起自己的任务。';
          if (['done', 'cancelled', 'cancelling', 'parked'].includes(lane.status)) return `codrive_lane：${lane.id} 已经${LANE_STATUSES[lane.status] ?? lane.status}，无需重复挂起。`;
          const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim().slice(0, 1000) : 'Agent 请求用户处理后继续';
          store.addLanePark(workspace, lane.id, 'agent', reason);
          interruptChild(ctx, lane.ownerSessionId);
          return `已挂起 ${lane.id}。本轮会被运行时中止；用户会在共驾台看到挂起原因并选择恢复。`;
        }
        if (args.action === 'checkpoint' || args.action === 'relay') {
          const lane = state.lanes.find((l) => l.ownerSessionId === exec?.agent?.id);
          if (!lane) return 'codrive_lane 失败：只有当前负责该任务的执行 Agent 才能记录交接点或申请接力。';
          if (lane.status !== 'running') return `codrive_lane：${lane.id} 当前${LANE_STATUSES[lane.status] ?? lane.status}，不能${args.action === 'relay' ? '接力' : '记录执行交接点'}。`;
          const actor = { role: 'agent', name: lane.ownerName || '执行 Agent', sessionId: exec.agent.id };
          if (args.action === 'checkpoint') {
            const { checkpoint } = store.addLaneCheckpoint(workspace, lane.id, { summary: args.summary, verified: args.verified, open: args.open, next: args.next }, actor);
            return `已保存 ${lane.id} 的阶段交接点 v${checkpoint.revision}。原始任务、历史交接点和用户原话都保留；如果还要换到全新上下文，下一步调用 codrive_lane action=relay；若已真正完成则直接汇报并结束本轮。`;
          }
          const requested = store.requestLaneRelay(workspace, lane.id, actor);
          if (!requested.unchanged && !interruptChild(ctx, lane.ownerSessionId)) {
            store.clearLaneRelay(workspace, lane.id, `${lane.id} 无法联系运行时，取消本次接力请求`);
            return 'codrive_lane 失败：当前运行时无法中断执行者，接力未开始；任务与交接点仍保留。';
          }
          return `已为 ${lane.id} 请求全新执行者接力（交接点 v${lane.checkpoint.revision}）。插件正在结束你的当前轮；结束前不要再调用工具或继续修改文件。新 Agent 会从原始任务、交接点和之后追加的用户指示继续。`;
        }
        return 'codrive_lane 失败：action 必须是 list / park / checkpoint / relay。';
      } catch (error) {
        if (error instanceof CoDriveError) return `codrive_lane 失败：${error.message}`;
        logWarn(ctx, '[codrive] codrive_lane 内部错误:', errText(error));
        return 'codrive_lane 失败：共驾台内部错误。';
      }
    },
  });

  ctx.systemPrompt.context({
    name: PROMPT_NAME,
    order: PROMPT_ORDER,
    interpolate: false,
    text: ({ agent }) => {
      if (!prefs.enabled) return '';
      if (isSessionPaused(ctx, agent?.id)) return '';
      try {
        const workspace = workspaceForAgent(ctx, agent);
        if (!workspace) return '';
        const ident = identifyIn(ctx, store, journal, workspace, agent?.id, { bind: true });
        if (ident.role === 'worker') return ident.lane ? scopedWorkerAnchor(ident.lane) : '';
        if (ident.role !== 'main') return '【共驾台】本工作区的协调由唯一主会话负责。这个会话不是主会话，只读查看任务；不要修改协作状态、代替用户拍板或分派其他 Agent。';
        return renderMainContext(workspace);
      } catch (error) {
        logWarn(ctx, '[codrive] 简报注入失败:', error instanceof Error ? error.message : String(error));
        return '';
      }
    },
  });

  if (typeof ctx.on === 'function') {
    const detachLive = attachLiveActivity(ctx, live, { enabled: () => prefs.enabled });
    if (config.toolOutputProjection !== false) {
      try {
        const archive = createToolOutputArchive({
          root: join(costStateRoot, 'cost-control', 'tool-outputs'),
          maxInlineChars: normalizeToolOutputInlineChars(config.toolOutputInlineChars),
        });
        attachWorkerToolOutputProjection(ctx, prefs, store, journal, archive);
      } catch (error) { logWarn(ctx, '[codrive] 大输出投影未安装，保留原工具结果:', errText(error)); }
    }
    ctx.on('session/event', (session, event) => {
      try { observeSessionEvent(ctx, session, event); }
      catch (error) { logWarn(ctx, '[codrive] 观测用量失败（不中断宿主）:', errText(error)); }
    });
    ctx.on('agent/inbox/inserted', (payload) => onInboxInserted(ctx, prefs, store, journal, continuity, payload));
    ctx.on('subagent/end', (info) => {
      live.finish(info);
      if (!prefs.enabled) return;
      void onSubagentFinished(ctx, store, info, continuity, journal).catch((error) => logWarn(ctx, '[codrive] 处理 subagent/end 失败:', errText(error)));
    });
    if (typeof detachLive === 'function' && typeof ctx.effect === 'function') ctx.effect(() => detachLive);
  }

  if (ctx.webServer?.register) {
    const handler = makeHandler(ctx, prefs, store, journal, updates, applyUpdateInterval, reviews, updateRuntime, continuity, live);
    ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: '/codrive/api', handler }));
  } else {
    logWarn(ctx, '[codrive] webServer 不可用：只看简报工具时无妨，但界面面板不可用');
  }

  // Self-heal existing workspaces on load: repair missed human utterances from
  // the host transcript and admit persisted ready lanes. This never starts a
  // model turn directly; the host's resolveAgent/startActivation own lifecycle.
  const bootTimer = setTimeout(() => {
    try {
      if (!prefs.enabled) return;
      for (const workspace of recoverAllLedgers(ctx, store, journal)) schedulePump(ctx, store, workspace);
    } catch (error) { logWarn(ctx, '[codrive] 启动自动恢复出错:', errText(error)); }
  }, 30);
  bootTimer.unref?.();
  if (typeof ctx.effect === 'function') ctx.effect(() => () => clearTimeout(bootTimer));
}
