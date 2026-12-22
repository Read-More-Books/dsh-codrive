// Durable orchestration extras: post-send review, a cross-workspace directory,
// explicit artifact records, and a computed integration gate. These ledgers
// never rewrite the user's message or the core task state.
import { existsSync, mkdirSync, readFileSync, renameSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { defaultStateRoot, workspaceFileName } from './core.js';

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
  function touchProject(ws, state, collab, extra = {}) {
    const items = readProjects();
    const lanes = Array.isArray(state?.lanes) ? state.lanes : [];
    const row = {
      key: ws.key, path: ws.path, goal: str(state?.goal?.text, 500), updatedAt: state?.updatedAt || nowIso(),
      primarySessionId: collab?.primary?.sessionId || null,
      counts: { total: lanes.length, running: lanes.filter((l) => l.status === 'running').length, done: lanes.filter((l) => l.status === 'done').length, attention: lanes.filter((l) => l.status === 'done' && l.verificationStatus !== 'accepted').length },
      lanes: lanes.slice(-12).map((l) => ({ id: l.id, title: str(l.title, 120), status: l.status, verificationStatus: l.verificationStatus, kind: l.kind || 'work' })),
      artifacts: listArtifacts(ws).slice(-8),
      latest: str(extra.latest, 160),
    };
    const i = items.findIndex((p) => p.key === ws.key);
    if (i >= 0) {
      if (J(items[i]) === J(row)) return row;
      items[i] = row;
    } else items.push(row);
    const sorted = items.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    atomic(projectFile, { items: sorted.slice(0, 100) });
    return row;
  }

  return { listReviews, beginReview, finishReview, dismissReview, listArtifacts, addArtifact, readProjects, touchProject, projectFile };
}

export function postReviewContext(state, latestUserText) {
  const lanes = (state?.lanes || []).filter((l) => !['cancelled'].includes(l.status));
  const active = lanes.slice(-8).map((l) => `- ${l.id} ${l.title}：${l.status}/${l.verificationStatus || 'pending'}`).join('\n') || '- 尚未分派任务';
  return `当前目标：${state?.goal?.text || '（未设定）'}\n当前任务：\n${active}\n最近这条用户消息刚刚发出，请只判断它是否与上述当前计划发生实质冲突（例如改变目标、范围、顺序、取消或否定原计划、提出新交付）。普通补充和计划内的新要求视为一致；错别字、标点、措辞不构成分歧。\n用户消息：${latestUserText}`;
}
