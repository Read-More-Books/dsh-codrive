// Durable orchestration extras: post-send review, a cross-workspace directory,
// explicit artifact records, and a computed integration gate. These ledgers
// never rewrite the user's message or the core task state.
import { existsSync, mkdirSync, readFileSync, renameSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { defaultStateRoot, normalizeFsPath, workspaceFileName, workspaceKey } from './core.js';
import { createJournal } from './journal.js';

const nowIso = () => new Date().toISOString();
const str = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
const J = (v) => JSON.stringify(v, null, 2);
const REVIEW_FAILURE_STATUSES = new Set(['unavailable', 'interrupted', 'failed', 'error', 'timeout', 'aborted', 'cancelled']);
const REVIEW_UNFINISHED_SUMMARY = '该条后台复审未完成；原话已正常送达，无需重发或重新确认。';
const REVIEW_INTERRUPTED_REASON = '宿主进程已重启，上一个宿主代际遗留的后台复审未完成判定。';

/**
 * Convert a thrown model/stream/abort error into a terminal, non-conflict
 * review outcome. Cancellation/timeouts are "interrupted"; everything else is
 * "unavailable". Neither status asks the human to confirm or resend the raw
 * message, which was already delivered before this background review started.
 */
export function reviewFailure(error, { code: fallbackCode = 'REVIEW_FAILED', message: fallbackMessage = '' } = {}) {
  const source = error && typeof error === 'object' ? error : {};
  const name = typeof source.name === 'string' ? source.name : '';
  const rawCode = typeof source.code === 'string' && source.code ? source.code : '';
  const interrupted = rawCode === 'MODEL_ABORTED' || rawCode === 'MODEL_TIMEOUT'
    || name === 'AbortError' || name === 'TimeoutError' || source.interrupted === true;
  const errorCode = rawCode || (name === 'AbortError' ? 'MODEL_ABORTED' : name === 'TimeoutError' ? 'MODEL_TIMEOUT'
    : interrupted ? 'REVIEW_INTERRUPTED' : fallbackCode);
  const detail = str(source.message, 240) || str(typeof error === 'string' ? error : '', 240)
    || str(fallbackMessage, 240) || (interrupted ? '后台复审被中断，未完成判定。' : '后台复审暂时不可用，未完成判定。');
  return {
    needsChoice: false,
    status: interrupted ? 'interrupted' : 'unavailable',
    summary: REVIEW_UNFINISHED_SUMMARY,
    error: detail,
    errorCode,
  };
}

function atomic(file, value) {
  mkdirSync(join(file, '..'), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(tmp, J(value), 'utf8');
  renameSync(tmp, file);
}

function readJson(file, fallback) {
  try { return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback; }
  catch { return fallback; }
}

// A workspace label is one plain line, never the directory that locates it.
// The registered title/displayName wins; a path-like value is rejected rather
// than "repaired" into something that could still contain path fragments.
function cleanWorkspaceName(value) {
  if (typeof value !== 'string') return '';
  const name = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!name || name === '.' || name === '..' || /[\\/]/.test(name) || /^[A-Za-z]:/.test(name)) return '';
  return name.slice(0, 180);
}

function workspaceBaseName(path) {
  const parts = String(path || '').replace(/[\\/]+$/, '').split(/[\\/]/).filter((part) => part && part !== '.' && part !== '..');
  return cleanWorkspaceName(parts.at(-1)) || '工作区';
}

/** Pure basename/title label for a workspace row (never a full path). */
export function projectDisplayName(path, preferred = []) {
  for (const value of Array.isArray(preferred) ? preferred : [preferred]) {
    const name = cleanWorkspaceName(value);
    if (name) return name;
  }
  return workspaceBaseName(path);
}

function registryDescriptor(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.path !== 'string' || !raw.path.trim()) return null;
  try {
    const path = normalizeFsPath(raw.path);
    return {
      key: workspaceKey(path), path, title: raw.title, name: raw.name, displayName: raw.displayName,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    };
  } catch {
    return null;
  }
}

export function deliveryGate(state, { integrationMode = 'always' } = {}) {
  const lanes = Array.isArray(state?.lanes) ? state.lanes : [];
  const work = lanes.filter((l) => l && l.kind !== 'integration' && l.status !== 'cancelled');
  const integration = lanes.filter((l) => l && l.kind === 'integration' && l.status !== 'cancelled').at(-1);
  const accepted = (l) => l.status === 'done' && l.verificationStatus === 'accepted';
  const pending = work.filter((l) => !accepted(l)).map((l) => l.id);
  let status = 'collecting';
  if (!work.length) status = 'idle';
  else if (!pending.length) {
    if (!integration) status = integrationMode === 'on_demand' ? 'verified' : 'needs_integration';
    else if (accepted(integration)) status = 'verified';
    else if (['failed', 'cancelled'].includes(integration.status)) status = 'blocked';
    else status = 'integrating';
  }
  return {
    schema: 1, status, workTotal: work.length, accepted: work.length - pending.length,
    pending, integrationId: integration?.id || null,
    integrationRequired: status === 'needs_integration',
    evidenceReused: status === 'verified' && !integration,
    canFinish: status === 'verified',
  };
}

/**
 * Deterministic plan-change candidate detector for the economical review
 * policy. It only decides whether the background model review is worth one
 * call: explicit cancel/stop/replace/modify direction words qualify; ordinary
 * progress notes, questions and additive details are reviewed only when the
 * user chooses the "always" policy.
 */
const PLAN_CHANGE_SIGNAL = /(取消|停止|停下|停掉|停用|别做|不要做|不做了|不要了|不需要|不用做|不做|撤销|撤回|否决|暂停|放弃|砍掉|删掉|去掉|不要改|别改|不要动|别动|不改了?|改为|改成|换成|换掉|替换|替代|改做|改回|重来|重新|推翻|不按|不是要|只做|只要|先做|只保留|回滚|恢复|调整方向|改变目标|改需求|变更|删去)/;
export function mightChangePlan(raw) {
  const text = String(raw ?? '').normalize('NFKC');
  if (!text.trim()) return false;
  return PLAN_CHANGE_SIGNAL.test(text);
}

/**
 * Detect overlapping accepted work coverage: two non-cancelled work lanes
 * bound to the same requirement, with at least one accepted, can indicate
 * conflicting or duplicated deliveries. Used as an on-demand integration hint.
 */
export function taskConflictReason(state) {
  const work = (state?.lanes || []).filter((l) => l && l.kind !== 'integration' && l.status !== 'cancelled');
  if (work.length < 2) return '';
  const byRequirement = new Map();
  for (const lane of work) {
    for (const rid of Array.isArray(lane.requirementIds) ? lane.requirementIds : []) {
      const key = String(rid || '').trim();
      if (!key) continue;
      const list = byRequirement.get(key) || [];
      list.push(lane);
      byRequirement.set(key, list);
    }
  }
  for (const [rid, lanes] of byRequirement) {
    const accepted = lanes.filter((l) => l.status === 'done' && l.verificationStatus === 'accepted');
    if (lanes.length >= 2 && accepted.length >= 1) {
      return `需求 ${rid} 同时由 ${lanes.map((l) => l.id).join('、')} 承接，且已有任务验收通过，需要核对重复、冲突或覆盖关系`;
    }
  }
  return '';
}

export function createContinuity({ root = defaultStateRoot() } = {}) {
  const reviewDir = join(root, 'post-reviews');
  const artifactDir = join(root, 'artifacts');
  const projectFile = join(root, 'projects.json');
  // Each host boot gets a new generation. A review is allowed to stay
  // "reviewing" only under the generation that actually started its model
  // request; records from older code/hosts are treated as orphaned on boot.
  const hostGeneration = randomUUID();
  // Read-only collaborators: journal.load never creates or migrates another
  // workspace's files. Core state snapshots are read directly below for the
  // same reason (store.load may quarantine a corrupt board).
  const journalReader = createJournal({ root });
  const reviewFile = (ws) => join(reviewDir, workspaceFileName(ws.key || ws.path || ''));
  const artifactFile = (ws) => join(artifactDir, workspaceFileName(ws.key || ws.path || ''));

  function listReviews(ws) {
    const value = readJson(reviewFile(ws), { items: [] });
    return Array.isArray(value.items) ? value.items : [];
  }

  function interruptOrphan(item, at = nowIso()) {
    item.status = 'interrupted';
    item.reviewedAt = at;
    item.summary = REVIEW_UNFINISHED_SUMMARY;
    item.error = REVIEW_INTERRUPTED_REASON;
    item.errorCode = 'HOST_GENERATION_CHANGED';
    item.interruptedBy = 'startup-recovery';
    item.raw = item.raw || '';
    return item;
  }

  /**
   * Seal every "reviewing" record left by another host generation. This only
   * rewrites ledger files; it never calls a model and never replays the raw
   * message. A record created by this live generation is left untouched.
   * Missing directories are not created, so read-only callers stay read-only.
   */
  function recoverReviews() {
    let names;
    try { names = readdirSync(reviewDir); } catch { return []; }
    const recovered = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const file = join(reviewDir, name);
      const data = readJson(file, null);
      if (!data || !Array.isArray(data.items)) continue;
      const at = nowIso();
      const sealed = [];
      for (const item of data.items) {
        if (!item || item.status !== 'reviewing') continue;
        if (item.hostGeneration === hostGeneration) continue;
        interruptOrphan(item, at);
        sealed.push({ id: item.id, messageId: item.messageId, status: 'interrupted', reviewedAt: at });
      }
      if (!sealed.length) continue;
      try { atomic(file, data); } catch { continue; }
      recovered.push(...sealed);
    }
    return recovered;
  }

  function beginReview(ws, messageId, raw, meta = {}) {
    const data = readJson(reviewFile(ws), { items: [] });
    if (!Array.isArray(data.items)) data.items = [];
    const known = data.items.find((r) => r.messageId === messageId);
    if (known) {
      if (known.status === 'reviewing' && known.hostGeneration !== hostGeneration) {
        interruptOrphan(known);
        atomic(reviewFile(ws), data);
        return { item: known, duplicate: true, recovered: true };
      }
      return { item: known, duplicate: true };
    }
    const ownerSessionId = meta && typeof meta === 'object' ? str(meta.ownerSessionId, 80) : '';
    const item = {
      id: `r-${randomUUID().slice(0, 10)}`, messageId, raw: str(raw, 8000), status: 'reviewing', receivedAt: nowIso(),
      hostGeneration, ...(ownerSessionId ? { ownerSessionId } : {}),
    };
    data.items.push(item);
    data.items = data.items.slice(-80);
    atomic(reviewFile(ws), data);
    return { item, duplicate: false };
  }

  // A record that already reached any terminal state is returned as-is: late
  // stream results, duplicate callbacks and crash recovery can never rewrite
  // the first recorded outcome or its reviewedAt timestamp.
  function finishReview(ws, id, review) {
    const data = readJson(reviewFile(ws), { items: [] });
    const item = Array.isArray(data.items) ? data.items.find((r) => r.id === id) : null;
    if (!item) return null;
    if (item.status !== 'reviewing') return item;
    const failed = !review || typeof review !== 'object' || REVIEW_FAILURE_STATUSES.has(review.status);
    if (failed) {
      const failure = review && typeof review === 'object' ? review : reviewFailure(review);
      const status = failure.status === 'interrupted' ? 'interrupted' : 'unavailable';
      item.status = status;
      item.reviewedAt = nowIso();
      item.summary = str(failure.summary, 500) || REVIEW_UNFINISHED_SUMMARY;
      item.error = str(failure.error, 300) || (status === 'interrupted' ? '后台复审被中断，未完成判定。' : '后台复审暂时不可用，未完成判定。');
      item.errorCode = str(failure.errorCode, 60) || (status === 'interrupted' ? 'REVIEW_INTERRUPTED' : 'REVIEW_FAILED');
      item.raw = item.raw || '';
      atomic(reviewFile(ws), data);
      return item;
    }
    const conflict = Boolean(review.needsChoice === true
      && review.ambiguity && review.ambiguity.planImpact === true);
    item.status = conflict ? 'conflict' : 'passed';
    item.reviewedAt = nowIso();
    item.summary = str(review.summary, 500);
    if (conflict) {
      item.ambiguity = review.ambiguity;
      item.alert = `这条消息已发出，但插件判断它和当前计划有分歧：${str(review.ambiguity.question, 500)}`;
      item.detail = str(review.ambiguity.detail, 2000);
      item.planDifference = str(review.ambiguity.planDifference, 1000);
    } else {
      item.notes = Array.isArray(review.corrections) ? review.corrections.slice(0, 8) : [];
    }
    item.raw = item.raw || '';
    atomic(reviewFile(ws), data);
    return item;
  }
  function dismissReview(ws, id) {
    const data = readJson(reviewFile(ws), { items: [] });
    const item = Array.isArray(data.items) ? data.items.find((r) => r.id === id) : null;
    if (item) { item.acknowledgedAt = nowIso(); atomic(reviewFile(ws), data); }
    return item || null;
  }

  function listArtifacts(ws) {
    const value = readJson(artifactFile(ws), { items: [] });
    return Array.isArray(value.items) ? value.items : [];
  }
  function addArtifact(ws, raw = {}) {
    const data = readJson(artifactFile(ws), { items: [] });
    if (!Array.isArray(data.items)) data.items = [];
    const title = str(raw.title, 180);
    const ref = str(raw.ref, 1600);
    if (!title) throw new Error('产物标题不能为空');
    if (!ref) throw new Error('产物路径、链接或 commit 不能为空');
    const kind = ['file', 'link', 'commit', 'report', 'other'].includes(raw.kind) ? raw.kind : 'other';
    const item = { id: `a-${randomUUID().slice(0, 10)}`, title, kind, ref, evidence: str(raw.evidence, 4000), laneId: str(raw.laneId, 40) || null, createdAt: nowIso() };
    data.items.push(item);
    data.items = data.items.slice(-100);
    atomic(artifactFile(ws), data);
    return item;
  }

  function readProjects() {
    const p = readJson(projectFile, { items: [] });
    return Array.isArray(p.items) ? p.items : [];
  }

  function readStateSnapshot(ws) {
    const state = readJson(join(root, workspaceFileName(ws.key)), null);
    return state && typeof state === 'object' && Array.isArray(state.lanes) ? state : null;
  }

  function projectRow(ws, state, collab, extra = {}, previous = null) {
    const safeState = state && typeof state === 'object' ? state : {};
    const lanes = Array.isArray(safeState.lanes) ? safeState.lanes.filter((l) => l && typeof l === 'object') : [];
    const displayName = projectDisplayName(ws.path, [ws.displayName, ws.name, ws.title, previous?.displayName, previous?.name]);
    const row = {
      key: ws.key, path: ws.path, name: displayName, displayName,
      goal: str(safeState.goal?.text, 500),
      updatedAt: (typeof safeState.updatedAt === 'string' && safeState.updatedAt)
        || (typeof ws.updatedAt === 'string' && ws.updatedAt) || previous?.updatedAt || nowIso(),
      primarySessionId: collab?.primary ? (collab.primary.sessionId || null) : (previous?.primarySessionId || null),
      counts: { total: lanes.length, running: lanes.filter((l) => l.status === 'running').length, done: lanes.filter((l) => l.status === 'done').length, attention: lanes.filter((l) => l.status === 'done' && l.verificationStatus !== 'accepted').length },
      // Keep the complete task projection: the folded header carries the
      // counts, while the expanded body must not silently omit task 13.
      lanes: lanes.map((l) => ({ id: l.id, title: str(l.title, 120), status: l.status, verificationStatus: l.verificationStatus || 'pending', kind: l.kind || 'work' })),
      artifacts: listArtifacts(ws).slice(-8),
      latest: str(extra.latest, 160) || str(previous?.latest, 160),
    };
    return row;
  }

  function writeProjects(items) {
    const sorted = items.slice().sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    const next = { items: sorted };
    if (J(readJson(projectFile, { items: [] })) !== J(next)) atomic(projectFile, next);
    return sorted;
  }

  function upsertProject(row) {
    const items = readProjects();
    const i = items.findIndex((p) => p.key === row.key);
    if (i >= 0) {
      if (J(items[i]) === J(row)) return row;
      items[i] = row;
    } else items.push(row);
    writeProjects(items);
    return row;
  }

  function touchProject(ws, state, collab, extra = {}) {
    const previous = readProjects().find((p) => p.key === ws.key) || null;
    return upsertProject(projectRow(ws, state, collab, extra, previous));
  }

  /**
   * Rebuild the cross-workspace directory from the host's workspace registry
   * plus the active workspace. With a working registry it is authoritative:
   * removed/unregistered workspaces disappear. Without one, retain the old
   * projects.json rows and refresh only the current workspace for compatibility.
   * Other boards are read as plain snapshots and are never mutated here.
   */
  function syncProjects({ registry = null, current = null, currentState = null, currentCollab = null } = {}) {
    let listed = null;
    try {
      if (registry && typeof registry.list === 'function') {
        const rows = registry.list();
        if (Array.isArray(rows)) listed = rows;
      }
    } catch { /* fall back to the last persisted directory */ }
    const previous = readProjects();
    const currentDesc = registryDescriptor(current);
    if (!listed) {
      if (!currentDesc) return previous;
      const currentKey = typeof current?.key === 'string' && current.key ? current.key : currentDesc.key;
      const ws = { ...currentDesc, key: currentKey };
      const prior = previous.find((p) => p.key === currentKey) || null;
      const state = currentState || readStateSnapshot(ws);
      upsertProject(projectRow(ws, state, currentCollab, {}, prior));
      return readProjects();
    }

    const discovered = new Map();
    for (const raw of listed) {
      const ws = registryDescriptor(raw);
      if (ws && !discovered.has(ws.key)) discovered.set(ws.key, ws);
    }
    let currentKey = null;
    if (currentDesc) {
      currentKey = typeof current?.key === 'string' && current.key ? current.key : currentDesc.key;
      if (!discovered.has(currentDesc.key)) discovered.set(currentDesc.key, currentDesc);
    }
    const priorByKey = new Map(previous.filter((p) => p && typeof p === 'object').map((p) => [p.key, p]));
    const rows = [];
    for (const [key, registered] of discovered) {
      const active = key === currentKey;
      // The live session's canonical key is what its core file was written
      // under; registry keys are canonical paths for the other workspaces.
      const ws = active ? { ...registered, key: currentKey } : registered;
      let state = null;
      let collab = null;
      if (active) {
        state = currentState || readStateSnapshot(ws);
        collab = currentCollab;
      } else {
        state = readStateSnapshot(ws);
        try { collab = journalReader.load(ws); } catch { collab = null; }
      }
      rows.push(projectRow(ws, state, collab, {}, priorByKey.get(key) || priorByKey.get(ws.key) || null));
    }
    return writeProjects(rows);
  }

  const recoveredAtStartup = recoverReviews();
  return {
    hostGeneration, recoveredAtStartup, recoverReviews,
    listReviews, beginReview, finishReview, dismissReview, listArtifacts, addArtifact, readProjects, touchProject, syncProjects, projectFile,
  };
}

export function postReviewContext(state, latestUserText) {
  const lanes = (state?.lanes || []).filter((l) => !['cancelled'].includes(l.status));
  const active = lanes.slice(-8).map((l) => `- ${l.id} ${l.title}：${l.status}/${l.verificationStatus || 'pending'}`).join('\n') || '- 尚未分派任务';
  return `当前目标：${state?.goal?.text || '（未设定）'}\n当前任务：\n${active}\n最近这条用户消息刚刚发出，请只判断它是否与上述当前计划发生实质冲突（例如改变目标、范围、顺序、取消或否定原计划、提出新交付）。普通补充和计划内的新要求视为一致；错别字、标点、措辞不构成分歧。\n用户消息：${latestUserText}`;
}

// Exact normalized acknowledgements that can never change an existing plan.
// Kept deliberately conservative: only pure, content-free follow-ups skip the
// background model call; anything with new words (including 取消/停止/别做)
// still goes through review.
const TRIVIAL_FOLLOWUPS = new Set([
  '好', '好的', '好吧', '好滴', '好嘞', '行', '行的', '可以', '嗯', '嗯嗯', '哦', '噢',
  '收到', '收到啦', '明白', '明白了', '知道了', '了解', '懂了', '继续', '继续吧', '开始吧',
  '没问题', '谢谢', '多谢', '辛苦了', '好的继续', '好的继续吧',
  'ok', 'okay', 'okk', 'k', 'yes', 'yep', 'thanks', 'thankyou', 'thx',
]);

/** True only for content-free acknowledgements after stripping whitespace/punctuation. */
export function shouldSkipPlanReview(raw) {
  const text = String(raw ?? '').normalize('NFKC').toLocaleLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  return !text || TRIVIAL_FOLLOWUPS.has(text);
}

/**
 * Bounded plain-text design summary for the background review prompt. The
 * review only needs goals, constraints and active requirements; sending the
 * full JSON spec (previously up to 6000 chars) every user message was pure
 * token overhead. Tombstones are excluded except for a count.
 */
export function postReviewSpecSummary(spec) {
  if (!spec || typeof spec !== 'object') return '（尚无活设计）';
  const lines = [];
  const title = str(spec.title, 120);
  if (title) lines.push(`标题：${title}`);
  const goals = Array.isArray(spec.goals) ? spec.goals.filter((g) => typeof g === 'string' && g.trim()).slice(0, 4) : [];
  if (goals.length) lines.push(`目标：${goals.map((g) => str(g, 180)).join('；')}`);
  const constraints = Array.isArray(spec.constraints)
    ? spec.constraints.filter((c) => (typeof c === 'string' && c.trim()) || (c && typeof c === 'object')).slice(0, 6)
    : [];
  if (constraints.length) {
    lines.push(`约束：${constraints.map((c) => str(typeof c === 'string' ? c : JSON.stringify(c), 140)).join('；')}`);
  }
  const all = Array.isArray(spec.requirements) ? spec.requirements.filter((r) => r && typeof r === 'object') : [];
  const active = all.filter((r) => r.status !== 'removed');
  const removed = all.length - active.length;
  if (removed > 0) lines.push(`另有 ${removed} 项需求已撤回（仅留墓碑，不参与新冲突判断）。`);
  if (active.length) {
    lines.push('有效需求：');
    for (const r of active.slice(0, 12)) {
      const id = str(r.id, 40);
      const text = str(r.text, 180);
      const acceptance = r.acceptance ? `（验收：${str(r.acceptance, 120)}）` : '';
      lines.push(`- [${id}] ${text}${acceptance}`);
    }
    if (active.length > 12) lines.push(`…另有 ${active.length - 12} 项有效需求未展开`);
  } else {
    lines.push('有效需求：（无）');
  }
  const out = lines.join('\n');
  return out.length > 2200 ? `${out.slice(0, 2199)}…` : out;
}
