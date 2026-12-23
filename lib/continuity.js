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

export function deliveryGate(state) {
  const lanes = Array.isArray(state?.lanes) ? state.lanes : [];
  const work = lanes.filter((l) => l && l.kind !== 'integration' && l.status !== 'cancelled');
  const integration = lanes.filter((l) => l && l.kind === 'integration' && l.status !== 'cancelled').at(-1);
  const accepted = (l) => l.status === 'done' && l.verificationStatus === 'accepted';
  const pending = work.filter((l) => !accepted(l)).map((l) => l.id);
  let status = 'collecting';
  if (!work.length) status = 'idle';
  else if (!pending.length) {
    if (!integration) status = 'needs_integration';
    else if (accepted(integration)) status = 'verified';
    else if (['failed', 'cancelled'].includes(integration.status)) status = 'blocked';
    else status = 'integrating';
  }
  return {
    schema: 1, status, workTotal: work.length, accepted: work.length - pending.length,
    pending, integrationId: integration?.id || null,
    canFinish: status === 'verified',
  };
}

export function createContinuity({ root = defaultStateRoot() } = {}) {
  const reviewDir = join(root, 'post-reviews');
  const artifactDir = join(root, 'artifacts');
  const projectFile = join(root, 'projects.json');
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
  function beginReview(ws, messageId, raw) {
    const data = readJson(reviewFile(ws), { items: [] });
    if (!Array.isArray(data.items)) data.items = [];
    const known = data.items.find((r) => r.messageId === messageId);
    if (known) return { item: known, duplicate: true };
    const item = { id: `r-${randomUUID().slice(0, 10)}`, messageId, raw: str(raw, 8000), status: 'reviewing', receivedAt: nowIso() };
    data.items.push(item);
    data.items = data.items.slice(-80);
    atomic(reviewFile(ws), data);
    return { item, duplicate: false };
  }
  function finishReview(ws, id, review) {
    const data = readJson(reviewFile(ws), { items: [] });
    const item = Array.isArray(data.items) ? data.items.find((r) => r.id === id) : null;
    if (!item) return null;
    const conflict = Boolean(review && review.status !== 'unavailable' && review.needsChoice === true
      && review.ambiguity && review.ambiguity.planImpact === true);
    item.status = review && review.status === 'unavailable' ? 'unavailable' : conflict ? 'conflict' : 'passed';
    item.reviewedAt = nowIso();
    item.summary = str(review?.summary, 500);
    if (conflict) {
      item.ambiguity = review.ambiguity;
      item.alert = `这条消息已发出，但插件判断它和当前计划有分歧：${str(review.ambiguity.question, 500)}`;
      item.detail = str(review.ambiguity.detail, 2000);
      item.planDifference = str(review.ambiguity.planDifference, 1000);
    } else if (review?.status === 'unavailable') {
      item.error = str(review.error, 300);
    } else {
      item.notes = Array.isArray(review?.corrections) ? review.corrections.slice(0, 8) : [];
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

  return { listReviews, beginReview, finishReview, dismissReview, listArtifacts, addArtifact, readProjects, touchProject, syncProjects, projectFile };
}

export function postReviewContext(state, latestUserText) {
  const lanes = (state?.lanes || []).filter((l) => !['cancelled'].includes(l.status));
  const active = lanes.slice(-8).map((l) => `- ${l.id} ${l.title}：${l.status}/${l.verificationStatus || 'pending'}`).join('\n') || '- 尚未分派任务';
  return `当前目标：${state?.goal?.text || '（未设定）'}\n当前任务：\n${active}\n最近这条用户消息刚刚发出，请只判断它是否与上述当前计划发生实质冲突（例如改变目标、范围、顺序、取消或否定原计划、提出新交付）。普通补充和计划内的新要求视为一致；错别字、标点、措辞不构成分歧。\n用户消息：${latestUserText}`;
}
