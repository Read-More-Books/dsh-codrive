// Explainable, deterministic attention queues for co-drive.
// Pure functions only: the host observes real runtime capacity and reports it
// here; this module never starts Agents or changes permissions/state.

export const QUEUE_POLICY = Object.freeze({
  lanes: Object.freeze({
    title: '任务队列：显式优先级 → 创建先后',
    detail: 'P 数字越小越优先；同优先级先创建的先启动。运行中的任务不会被新任务抢占，也不会因为调高优先级被强制中断。依赖未满足、手动挂起、失败或已结束的任务不占并发名额。名额已满时留在队列，有 Agent 完成或被取消后自动补位。',
  }),
  questions: Object.freeze({
    title: '待决排序：影响面 → 后果 → 等待时间',
    detail: '先看会阻塞多少下游分支（impact 越大越前）；同样影响面下优先呈现不可逆或高风险的后果；再同等则先提出、等得更久的在前。排序只决定你先看到什么，不会改变推荐，也不会替你作答。',
  }),
});

/** Numeric suffix for l-N/u-N, falling back to creation time + stable text. */
function sequenceOf(value) {
  const match = /-(\d+)$/.exec(String(value ?? ''));
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

/** Explicit priority first, then FIFO by creation time and numeric id. */
export function compareLaneOrder(a, b) {
  const pa = Number.isInteger(a?.priority) ? a.priority : 5;
  const pb = Number.isInteger(b?.priority) ? b.priority : 5;
  if (pa !== pb) return pa - pb;
  const ta = String(a?.createdAt ?? '');
  const tb = String(b?.createdAt ?? '');
  if (ta !== tb) return ta < tb ? -1 : 1;
  return sequenceOf(a?.id) - sequenceOf(b?.id) || String(a?.id ?? '').localeCompare(String(b?.id ?? ''));
}

/** Stable lane list for tools/prompts/clients. */
export function orderedLanes(state) {
  return [...(state?.lanes ?? [])].sort(compareLaneOrder);
}

/**
 * Explain every lane's position without mutating durable state.
 *
 * `capacities` maps an exact root session id to { running, limit, online }.
 * Missing runtime observations are represented as "unknown" and never
 * fabricated as available slots. Capacity is observed per original Agent
 * tree, so two sessions in one workspace do not share a concurrency budget.
 */
export function explainLanes(state, capacities = {}) {
  const lanes = state?.lanes ?? [];
  const items = {};
  const groups = new Map();
  for (const lane of lanes) {
    if (lane.status === 'ready') {
      const root = lane.rootSessionId || '(missing)';
      if (!groups.has(root)) groups.set(root, []);
      groups.get(root).push(lane);
    }
  }
  let nextReadyId = null;
  for (const [root, list] of groups) {
    list.sort(compareLaneOrder);
    const cap = capacities[root];
    const limit = Number.isInteger(cap?.limit) && cap.limit > 0 ? cap.limit : null;
    const running = Number.isInteger(cap?.running) && cap.running >= 0 ? cap.running : null;
    const online = cap ? cap.online !== false : null;
    const free = online !== false && limit !== null && running !== null ? Math.max(0, limit - running) : null;
    list.forEach((lane, index) => {
      const position = index + 1;
      let code = 'queued';
      let reason;
      if (online === false) {
        code = 'root-offline';
        reason = '发起它的原会话当前暂未在线；插件会通过宿主自动恢复并启动队列，用户无需回到原会话手动触发（恢复失败时保留诊断可重试）';
      } else if (free === null) {
        reason = `当前原会话等待队列第 ${position} 位：P${lane.priority}，同优先级先创建先启动`;
      } else if (index < free) {
        code = 'next';
        reason = `下一个可启动：当前排第 ${position} 位，并发名额 ${running}/${limit}，按 P${lane.priority} → 创建先后`;
      } else {
        code = 'capacity';
        reason = `并发名额已满（${running}/${limit}）；同一原会话队列第 ${position} 位，有任务完成或被取消后自动补位`;
      }
      items[lane.id] = { code, position, reason, priority: lane.priority, rootSessionId: root };
    });
  }
  // One global next candidate using the exact same priority -> creation
  // order as pumpOnce. Capacity is per root, so several roots can have a
  // "next" candidate; the first one the scheduler would actually try wins.
  const nextCandidate = orderedLanes(state).find((lane) => items[lane.id]?.code === 'next');
  if (nextCandidate) nextReadyId = nextCandidate.id;
  for (const lane of lanes) {
    if (lane.status === 'running') {
      items[lane.id] = { code: 'running', reason: `正在占用 1 个并发名额，不参与等待排序；新优先级不会抢占运行中的 Agent`, priority: lane.priority, rootSessionId: lane.rootSessionId };
    } else if (lane.status === 'parked' && lane.parkReason === 'dependency') {
      items[lane.id] = { code: 'dependency', reason: `等 ${(lane.dependsOn ?? []).join('、')} 完成后自动解锁；不占并发名额，其他分支可继续`, blockers: lane.dependsOn ?? [], priority: lane.priority, rootSessionId: lane.rootSessionId };
    } else if (lane.status === 'parked') {
      items[lane.id] = { code: 'manual', reason: lane.parkReason === 'agent' ? '执行 Agent 请求暂停；上下文保留，等你或原会话恢复' : '你已暂停；上下文保留，点继续可恢复原 Agent', priority: lane.priority, rootSessionId: lane.rootSessionId };
    } else if (lane.status === 'failed') {
      items[lane.id] = { code: 'failed', reason: '执行遇到错误，不占并发名额；可重试原 Agent（原主会话可由插件自动恢复）', priority: lane.priority, rootSessionId: lane.rootSessionId };
    } else if (lane.status === 'done') {
      items[lane.id] = { code: 'done', reason: '已完成，不占并发名额；结果可直接查看', priority: lane.priority, rootSessionId: lane.rootSessionId };
    } else if (lane.status === 'cancelled') {
      const cancelReason = lane.cancellation?.reason || lane.cancelReason;
      items[lane.id] = { code: 'cancelled', reason: cancelReason ? `已取消并停止：${cancelReason}；不再参与排队或占用名额` : '已取消并停止，不再参与排队或占用名额', priority: lane.priority, rootSessionId: lane.rootSessionId };
    }
  }
  return { policy: QUEUE_POLICY.lanes, nextReadyId, capacities, items };
}

const RISK_RANK = { high: 0, medium: 1, low: 2 };

function minutesBetween(from, to) {
  const start = Date.parse(from ?? '');
  if (!Number.isFinite(start)) return 0;
  return Math.max(0, Math.floor((to - start) / 60000));
}

/**
 * Human attention order for open questions. Lexicographic and observable:
 * explicitly declared downstream impact, irreversible/high risk consequence,
 * then older waiting time. It is presentation order, never an auto-answer.
 */
export function rankQuestions(questions, nowMs = Date.now()) {
  const open = (questions ?? []).filter((q) => q && q.status === 'open');
  const scored = open.map((q, index) => {
    const impact = Number.isInteger(q.impact) && q.impact > 0 ? q.impact : 0;
    const irreversible = q.reversible === false;
    const risk = RISK_RANK[q.risk] ?? 1;
    return { q, index, impact, irreversible, risk };
  });
  scored.sort((a, b) => b.impact - a.impact
    || Number(b.irreversible) - Number(a.irreversible)
    || a.risk - b.risk
    || String(a.q.createdAt ?? '').localeCompare(String(b.q.createdAt ?? ''))
    || a.index - b.index);
  return scored.map((row, position) => {
    const reasons = [];
    if (row.impact > 0) reasons.push(`阻塞 ${row.impact} 个下游分支`);
    if (row.irreversible) reasons.push('不可逆');
    if (row.q.risk === 'high') reasons.push('高风险');
    else if (row.q.risk === 'medium') reasons.push('中风险');
    else reasons.push('低风险');
    const waited = minutesBetween(row.q.createdAt, nowMs);
    reasons.push(waited >= 1 ? `已等 ${waited} 分钟` : '刚刚提出');
    return { id: row.q.id, rank: position + 1, impact: row.impact, irreversible: row.irreversible, risk: row.q.risk, waitedMinutes: waited, reasons, question: row.q };
  });
}

export function publicQuestionQueue(questions, nowMs = Date.now()) {
  return rankQuestions(questions, nowMs).map(({ question: _question, ...meta }) => meta);
}
