// Task progress: a small, workspace-scoped plan that agents may report against
// but cannot mark as verified. Only a human review through the sidebar can do
// that. Pure data/transitions; persistence and RPC wiring stay in core/index.

export const PROGRESS_STATUSES = Object.freeze({
  pending: { label: '待处理', hint: '尚未开始。' },
  in_progress: { label: '进行中', hint: '助手正在推进。' },
  needs_review: { label: '待核对', hint: '助手自报完成，证据尚未经用户核对。' },
  verified: { label: '已验证', hint: '用户已在侧栏核对并确认。' },
  blocked: { label: '阻塞', hint: '遇到明确阻碍，需要处理或用户决定。' },
});

export const PROGRESS_LIMITS = Object.freeze({
  title: 160,
  stepTitle: 200,
  detail: 1200,
  evidence: 1600,
  note: 800,
  steps: 30,
  history: 80,
});

export class ProgressError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ProgressError';
    this.code = code;
  }
}
const fail = (code, message) => { throw new ProgressError(code, message); };
const oneLine = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const clip = (value, max) => {
  const chars = Array.from(String(value ?? ''));
  return chars.length <= max ? chars.join('') : `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
};
function required(value, field, max) {
  const text = typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '';
  if (!text) fail('EMPTY_FIELD', `${field}不能为空`);
  if (Array.from(text).length > max) fail('TOO_LONG', `${field}最多 ${max} 个字符`);
  return text;
}
function optional(value, field, max) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') fail('INVALID_FIELD', `${field}必须是文本`);
  const text = value.replace(/\r\n?/g, '\n').trim();
  if (Array.from(text).length > max) fail('TOO_LONG', `${field}最多 ${max} 个字符`);
  return text;
}
function actor(by) {
  const role = by?.role === 'human' ? 'human' : 'agent';
  return { role, name: clip(oneLine(by?.name) || (role === 'human' ? '用户' : 'agent'), 80) };
}
function addHistory(plan, entry) {
  plan.history.push(entry);
  if (plan.history.length > PROGRESS_LIMITS.history) plan.history.splice(0, plan.history.length - PROGRESS_LIMITS.history);
}
function pushHistory(plan, at, type, by, text, extra = {}) {
  addHistory(plan, { at, type, ...extra, text: clip(oneLine(text), 300), by: actor(by) });
}

/** Normalize persisted data. A claimed verified status is preserved only when a human review is recorded. */
export function normalizeProgress(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const title = clip(oneLine(raw.title), PROGRESS_LIMITS.title);
  if (!title) return null;
  const steps = [];
  const ids = new Set();
  for (const item of Array.isArray(raw.steps) ? raw.steps : []) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const stepTitle = clip(oneLine(item.title), PROGRESS_LIMITS.stepTitle);
    if (!id || !stepTitle || ids.has(id) || steps.length >= PROGRESS_LIMITS.steps) continue;
    ids.add(id);
    let status = Object.prototype.hasOwnProperty.call(PROGRESS_STATUSES, item.status) ? item.status : 'pending';
    const by = actor(item.verifiedBy || {});
    const verified = status === 'verified' && by.role === 'human' && typeof item.verifiedAt === 'string';
    if (status === 'verified' && !verified) status = item.evidence ? 'needs_review' : 'in_progress';
    const step = {
      id,
      title: stepTitle,
      detail: clip(optional(item.detail, '步骤说明', PROGRESS_LIMITS.detail), PROGRESS_LIMITS.detail),
      status,
      evidence: clip(optional(item.evidence, '完成证据', PROGRESS_LIMITS.evidence), PROGRESS_LIMITS.evidence),
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : null,
      updatedBy: actor(item.updatedBy || {}),
    };
    if (status === 'blocked') step.blockedReason = clip(optional(item.blockedReason, '阻塞原因', PROGRESS_LIMITS.note), PROGRESS_LIMITS.note);
    if (status === 'needs_review' || status === 'verified') {
      step.evidenceAt = typeof item.evidenceAt === 'string' ? item.evidenceAt : null;
      step.evidenceBy = actor(item.evidenceBy || {});
    }
    if (verified) {
      step.verifiedAt = item.verifiedAt;
      step.verifiedBy = by;
      step.verificationNote = clip(optional(item.verificationNote, '核对说明', PROGRESS_LIMITS.note), PROGRESS_LIMITS.note);
    }
    steps.push(step);
  }
  const history = [];
  for (const item of Array.isArray(raw.history) ? raw.history : []) {
    if (!item || typeof item !== 'object') continue;
    history.push({
      at: typeof item.at === 'string' ? item.at : '',
      type: clip(oneLine(item.type || 'updated'), 40),
      ...(typeof item.stepId === 'string' && item.stepId ? { stepId: item.stepId } : {}),
      ...(typeof item.from === 'string' && item.from ? { from: item.from } : {}),
      ...(typeof item.to === 'string' && item.to ? { to: item.to } : {}),
      text: clip(oneLine(item.text), 300),
      by: actor(item.by || {}),
    });
  }
  return {
    id: typeof raw.id === 'string' && raw.id ? clip(oneLine(raw.id), 80) : 'plan',
    title,
    note: clip(optional(raw.note, '计划说明', PROGRESS_LIMITS.note), PROGRESS_LIMITS.note),
    status: raw.status === 'cancelled' ? 'cancelled' : 'active',
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    createdBy: actor(raw.createdBy || {}),
    updatedBy: actor(raw.updatedBy || {}),
    nextStep: Number.isInteger(raw.nextStep) && raw.nextStep > 0 ? raw.nextStep : 1,
    steps,
    history: history.slice(-PROGRESS_LIMITS.history),
  };
}

export function progressCounts(progress) {
  const steps = progress?.steps || [];
  const counts = { total: steps.length, pending: 0, in_progress: 0, needs_review: 0, verified: 0, blocked: 0 };
  for (const step of steps) if (Object.prototype.hasOwnProperty.call(counts, step.status)) counts[step.status] += 1;
  counts.completed = counts.total > 0 && counts.verified === counts.total;
  return counts;
}

function statusLabel(status) { return PROGRESS_STATUSES[status]?.label || status; }

/** One-line status suitable for the assistant's reply after a progress tool call. */
export function progressLine(progress) {
  if (!progress) return '进度：尚未建立任务计划。';
  const c = progressCounts(progress);
  if (progress.status === 'cancelled') return `进度：已取消「${progress.title}」（${c.verified}/${c.total} 已验证）。`;
  const current = progress.steps.find((s) => s.status === 'needs_review') || progress.steps.find((s) => s.status === 'blocked') || progress.steps.find((s) => s.status === 'in_progress');
  const tail = c.total > 0 && c.verified === c.total ? '全部步骤已由用户核对通过。' : current ? `当前「${current.title}」${statusLabel(current.status)}。` : c.pending ? '尚未开始第一步。' : '等待推进。';
  return `进度：${c.verified}/${c.total} 已验证${c.needs_review ? `，${c.needs_review} 项待核对` : ''}｜${tail}`;
}

function findStep(plan, rawId) {
  const id = typeof rawId === 'string' ? rawId.trim() : '';
  if (!id) fail('INVALID_FIELD', '此操作需要 stepId（步骤 id）');
  const step = plan.steps.find((item) => item.id === id);
  if (!step) fail('NOT_FOUND', `找不到步骤 ${clip(oneLine(id), 40)}；请先看看进度里有哪些 id`);
  return step;
}

function ensureActive(plan) {
  if (!plan || plan.status !== 'active') fail('PLAN_INACTIVE', plan ? '这个进度计划已取消，不能再修改；需要新计划请用 action=plan' : '还没有进度计划，请先用 action=plan 建立');
}

function transition(plan, step, to, at, by, note, extra = {}) {
  const from = step.status;
  if (from === 'verified' && !extra.human) fail('HUMAN_ONLY', '已验证的步骤只有用户可以在右侧栏核对后退回；助手不能改写或伪造已验证');
  if (to === 'verified' && by.role !== 'human') fail('HUMAN_ONLY', '助手不能把步骤标为已验证；请先自报待核对（needs_review）并附证据，由用户在右侧栏确认');
  if (from === 'verified') {
    delete step.verifiedAt;
    delete step.verifiedBy;
    delete step.verificationNote;
  }
  if (to !== 'needs_review' && to !== 'verified') {
    delete step.evidenceAt;
    delete step.evidenceBy;
    if (to !== 'needs_review') delete step.evidence;
  }
  if (to !== 'blocked') delete step.blockedReason;
  step.status = to;
  step.updatedAt = at;
  step.updatedBy = actor(by);
  if (to === 'needs_review') {
    if (!step.evidence) fail('EMPTY_FIELD', '自报完成必须填写 evidence（做了什么检查、看到什么结果）；未核对的完成不会标为已验证');
    step.evidenceAt = at;
    step.evidenceBy = actor(by);
  }
  if (to === 'verified') {
    if (by.role !== 'human') fail('HUMAN_ONLY', '只有用户本人可以核对通过');
    step.verifiedAt = at;
    step.verifiedBy = actor(by);
    if (note) step.verificationNote = clip(oneLine(note), PROGRESS_LIMITS.note);
    else delete step.verificationNote;
  }
  pushHistory(plan, at, to === 'verified' ? 'step_verified' : to === 'needs_review' ? 'step_reported' : 'step_updated', by, note || extra.text || `${step.title}：${statusLabel(from)} → ${statusLabel(to)}`, { stepId: step.id, from, to });
}

/**
 * Apply one agent progress action to a (possibly null) plan.
 * Returns { progress, changed, message }. Never mutates the input plan.
 */
export function applyProgress(raw, input, { by: rawBy, at, planId = 'plan' }) {
  const by = actor(rawBy);
  const args = input && typeof input === 'object' ? input : {};
  const action = typeof args.action === 'string' ? args.action : '';
  const existing = normalizeProgress(raw);
  if (!['plan', 'start', 'update', 'complete', 'reopen', 'cancel'].includes(action)) {
    fail('INVALID_FIELD', 'action 必须是 plan / start / update / complete / reopen / cancel（人工核对通过走右侧栏按钮，不在此工具）');
  }
  if (by.role !== 'agent') fail('INVALID_FIELD', 'codrive_progress 工具只能由助手调用；人工核对走右侧栏');
  if (action === 'plan') {
    const title = clip(oneLine(required(args.title, '任务标题', PROGRESS_LIMITS.title)), PROGRESS_LIMITS.title);
    if (existing && existing.status === 'active' && !progressCounts(existing).completed && args.reset !== true) {
      fail('PLAN_ACTIVE', `当前已有进行中的进度「${existing.title}」；更新请用 start/update/complete/reopen，确实另起清单请传 reset=true`);
    }
    if (!Array.isArray(args.steps) || args.steps.length === 0) fail('EMPTY_FIELD', '请用 steps 给出至少一个步骤（每项含 title，可选 id/detail）');
    if (args.steps.length > PROGRESS_LIMITS.steps) fail('TOO_MANY', `步骤最多 ${PROGRESS_LIMITS.steps} 个`);
    const plan = { id: planId, title, note: optional(args.note, '计划说明', PROGRESS_LIMITS.note), status: 'active', createdAt: at, updatedAt: at, createdBy: by, updatedBy: by, nextStep: 1, steps: [], history: [] };
    const used = new Set();
    for (const rawStep of args.steps) {
      const item = rawStep && typeof rawStep === 'object' ? rawStep : {};
      const stepTitle = clip(oneLine(required(item.title, '步骤标题', PROGRESS_LIMITS.stepTitle)), PROGRESS_LIMITS.stepTitle);
      let id = typeof item.id === 'string' ? item.id.trim() : '';
      if (id) {
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(id)) fail('INVALID_FIELD', `步骤 id「${clip(id, 30)}」只能含字母、数字、_、-，最长 32 字符`);
      } else {
        do { id = `p${plan.nextStep++}`; } while (used.has(id));
      }
      if (used.has(id)) fail('INVALID_FIELD', `步骤 id「${id}」重复；每个步骤需要唯一且稳定的 id`);
      used.add(id);
      plan.steps.push({ id, title: stepTitle, detail: optional(item.detail, '步骤说明', PROGRESS_LIMITS.detail), status: 'pending', evidence: '', updatedAt: at, updatedBy: by });
    }
    if (plan.nextStep <= plan.steps.length) plan.nextStep = plan.steps.length + 1;
    pushHistory(plan, at, 'plan_created', by, `建立任务进度「${title}」，共 ${plan.steps.length} 步`);
    return { progress: plan, changed: true, message: `已建立任务进度「${title}」共 ${plan.steps.length} 步。自报完成只会标为「待核对」，只有你能在右侧栏核对后标为「已验证」。` };
  }
  ensureActive(existing);
  const plan = JSON.parse(JSON.stringify(existing));
  if (action === 'cancel') {
    const reason = optional(args.reason, '取消原因', PROGRESS_LIMITS.note) || '助手取消当前进度';
    plan.status = 'cancelled';
    plan.updatedAt = at;
    plan.updatedBy = by;
    pushHistory(plan, at, 'plan_cancelled', by, reason);
    return { progress: plan, changed: true, message: `已取消进度「${plan.title}」：${reason}。可用 plan 建立新清单。` };
  }
  const step = findStep(plan, args.stepId);
  if (step.status === 'verified') fail('HUMAN_ONLY', '这个步骤已由用户核对通过；助手不能改动，只有用户可以在右侧栏退回重开');
  if (action === 'start') {
    if (step.status === 'in_progress') return { progress: plan, changed: false, message: `步骤「${step.title}」已是进行中。` };
    if (!['pending', 'blocked'].includes(step.status)) fail('INVALID_TRANSITION', `步骤当前为「${statusLabel(step.status)}」，不能直接开始；待核对请让用户核对或退回`);
    transition(plan, step, 'in_progress', at, by, args.note || `开始：${step.title}`);
  } else if (action === 'complete') {
    const evidence = optional(args.evidence, '完成证据', PROGRESS_LIMITS.evidence);
    if (!evidence && !step.evidence) fail('EMPTY_FIELD', '自报完成必须填写 evidence（实际检查、命令输出摘要或产物依据）；不能空口报完成');
    if (step.status === 'needs_review' && evidence && evidence === step.evidence) return { progress: plan, changed: false, message: `步骤「${step.title}」已在待核对，证据未变。` };
    if (evidence) step.evidence = evidence;
    transition(plan, step, 'needs_review', at, by, args.note || `自报完成：${evidence || step.evidence}`, { text: args.note || `自报完成，等待用户核对：${evidence || step.evidence}` });
  } else if (action === 'reopen') {
    if (step.status !== 'needs_review' && step.status !== 'blocked') fail('INVALID_TRANSITION', `步骤当前为「${statusLabel(step.status)}」，只有待核对或阻塞的步骤可由助手重新打开；已验证只能由用户退回`);
    const why = optional(args.note || args.reason, '重开说明', PROGRESS_LIMITS.note) || `重新打开：${step.title}`;
    transition(plan, step, 'in_progress', at, by, why);
    delete step.evidence;
  } else if (action === 'update') {
    let changed = false;
    if (args.title !== undefined) {
      const nextTitle = clip(oneLine(required(args.title, '步骤标题', PROGRESS_LIMITS.stepTitle)), PROGRESS_LIMITS.stepTitle);
      if (nextTitle !== step.title) { step.title = nextTitle; changed = true; }
    }
    if (args.detail !== undefined) {
      const nextDetail = optional(args.detail, '步骤说明', PROGRESS_LIMITS.detail);
      if (nextDetail !== step.detail) { step.detail = nextDetail; changed = true; }
    }
    if (args.evidence !== undefined) {
      const nextEvidence = optional(args.evidence, '完成证据', PROGRESS_LIMITS.evidence);
      if (nextEvidence && !['in_progress', 'needs_review', 'blocked'].includes(step.status)) fail('INVALID_TRANSITION', '当前状态不能填写完成证据；请先 start 开始步骤');
      if (nextEvidence !== step.evidence) { step.evidence = nextEvidence; changed = true; }
    }
    let target = step.status;
    if (args.status !== undefined) {
      if (!Object.prototype.hasOwnProperty.call(PROGRESS_STATUSES, args.status)) fail('INVALID_FIELD', 'status 必须是 pending / in_progress / needs_review / blocked；verified 只能由用户在右侧栏确认');
      if (args.status === 'verified') fail('HUMAN_ONLY', '助手不能把步骤标为已验证；请用 complete 自报待核对并附证据，由用户在右侧栏确认');
      target = args.status;
    }
    if (target === 'needs_review') {
      const evidence = optional(args.evidence, '完成证据', PROGRESS_LIMITS.evidence) || step.evidence;
      if (!evidence) fail('EMPTY_FIELD', '待核对必须带有完成证据；请传 evidence');
      step.evidence = evidence;
    }
    if (target === 'blocked') {
      const reason = optional(args.blockedReason || args.note, '阻塞原因', PROGRESS_LIMITS.note) || step.blockedReason;
      if (!reason) fail('EMPTY_FIELD', '阻塞必须说明 blockedReason（卡在哪里、需要什么）');
      if (target !== step.status) { step.blockedReason = reason; step.evidence = step.evidence || ''; }
      else if (reason !== step.blockedReason) { step.blockedReason = reason; changed = true; }
    }
    if (target !== step.status) {
      const note = args.note || args.blockedReason || `更新：${step.title} → ${statusLabel(target)}`;
      transition(plan, step, target, at, by, note);
      if (target === 'blocked') step.blockedReason = optional(args.blockedReason || args.note, '阻塞原因', PROGRESS_LIMITS.note);
      if (target === 'needs_review' && !step.evidenceAt) step.evidenceAt = at;
      if (target === 'needs_review' && !step.evidenceBy) step.evidenceBy = actor(by);
      changed = true;
    } else if (args.note || args.blockedReason) {
      pushHistory(plan, at, 'step_updated', by, args.note || args.blockedReason, { stepId: step.id });
      changed = true;
    }
    if (!changed) return { progress: plan, changed: false, message: `步骤「${step.title}」没有变化。` };
    step.updatedAt = at;
    step.updatedBy = by;
    plan.updatedAt = at;
    plan.updatedBy = by;
    return { progress: plan, changed: true, message: `已更新步骤「${step.title}」→ ${statusLabel(step.status)}${step.status === 'needs_review' ? '（助手自报，等待你在右侧栏核对）' : ''}。` };
  }
  plan.updatedAt = at;
  plan.updatedBy = by;
  return { progress: plan, changed: true, message: action === 'complete' ? `已将「${step.title}」标为待核对，附上自报证据；只有用户在右侧栏确认后才会标记已验证。` : `步骤「${step.title}」现在是「${statusLabel(step.status)}」。` };
}

/** Human-only verification/reopen. `verdict` is 'verified' or 'reopen'. */
export function reviewProgress(raw, input, { by: rawBy, at }) {
  const by = actor(rawBy);
  if (by.role !== 'human') fail('HUMAN_ONLY', '只有用户本人可以在右侧栏核对通过或退回步骤；助手不能伪造');
  const existing = normalizeProgress(raw);
  ensureActive(existing);
  const plan = JSON.parse(JSON.stringify(existing));
  const step = findStep(plan, input?.stepId);
  const verdict = input?.verdict;
  if (!['verified', 'reopen'].includes(verdict)) fail('INVALID_FIELD', 'verdict 必须是 verified（确认通过）或 reopen（退回重开）');
  const note = optional(input?.note, '核对说明', PROGRESS_LIMITS.note);
  if (verdict === 'verified') {
    if (step.status === 'verified') return { progress: existing, changed: false, message: `步骤「${step.title}」已由你核对通过，无需重复确认。` };
    if (step.status !== 'needs_review') fail('INVALID_TRANSITION', `步骤当前为「${statusLabel(step.status)}」，只有助手自报待核对（needs_review）后才可以核对通过`);
    transition(plan, step, 'verified', at, by, note || `用户核对通过：${step.evidence || step.title}`, { human: true, text: note || step.evidence || '用户核对通过' });
  } else {
    if (!['needs_review', 'verified'].includes(step.status)) fail('INVALID_TRANSITION', `步骤当前为「${statusLabel(step.status)}」，只有待核对或已验证的步骤可以退回重开`);
    transition(plan, step, 'in_progress', at, by, note || '用户退回重开', { human: true, text: note || '用户退回重开' });
    delete step.evidence;
  }
  plan.updatedAt = at;
  plan.updatedBy = by;
  return { progress: plan, changed: true, message: verdict === 'verified' ? `已确认「${step.title}」通过，记为已验证（用户核对）。` : `已将「${step.title}」退回为进行中，需要重新提交证据。` };
}

export function renderProgress(progress) {
  if (!progress) return '【任务进度】还没有进度计划。助手可在关键任务用 codrive_progress action=plan 建立；后续以 start / update / complete 如实自报。';
  const c = progressCounts(progress);
  if (progress.status === 'cancelled') {
    const closed = [...(progress.history || [])].reverse().find((item) => item && item.type === 'plan_cancelled');
    return [`【任务进度｜${progress.title}】已取消`, `关闭原因：${closed?.text || '这份旧计划已关闭'}`, '旧步骤仅留作历史记录，不再是待处理事项，也不会再请求核对。'].join('\n');
  }
  const heading = progress.status === 'cancelled' ? '已取消' : c.completed ? '全部已验证' : '进行中';
  const lines = [`【任务进度｜${progress.title}】${heading} · ${c.verified}/${c.total} 已验证${c.needs_review ? ` · ${c.needs_review} 待用户核对` : ''}${c.blocked ? ` · ${c.blocked} 阻塞` : ''}`];
  if (progress.note) lines.push(`计划说明：${progress.note}`);
  for (const step of progress.steps) {
    const special = step.status === 'needs_review' ? '（助手自报待核对）' : step.status === 'verified' ? '（用户已核对）' : step.status === 'blocked' ? '（阻塞）' : '';
    lines.push(`- [${step.id}] ${step.title}｜${statusLabel(step.status)}${special}`);
    if (step.detail) lines.push(`  说明：${clip(step.detail, 260)}`);
    if (step.status === 'needs_review' && step.evidence) lines.push(`  自报证据：${clip(step.evidence, 400)}`);
    if (step.status === 'verified') lines.push(`  用户核对：${step.verifiedAt || ''}${step.verificationNote ? ` · ${clip(step.verificationNote, 160)}` : ''}`);
    if (step.status === 'blocked' && step.blockedReason) lines.push(`  阻塞原因：${clip(step.blockedReason, 260)}`);
  }
  lines.push(progressLine(progress));
  lines.push('规则：助手自报完成只到「待核对」；只有用户能在右侧栏点击「核对通过」变为「已验证」，助手不能伪造。');
  return lines.join('\n');
}
