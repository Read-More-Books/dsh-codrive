// Append-only collaboration journal for one workspace.
//
// Three layers live here:
//   1. raw   — the user's exact words; never edited, compacted or deleted;
//   2. specs — immutable snapshots of the living design document;
//   3. trail — primary binding, delivery receipts and verification records.
//
// Only the host derives the workspace key. This module has no cross-workspace
// search API and never reads another workspace's file.
import {
  appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync,
  readFileSync, renameSync, statSync, writeSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  CoDriveError, LIMITS, defaultStateRoot, normalizeText, workspaceFileName,
} from './core.js';
import { renderChecks } from './acceptance.js';
import { budgetText } from './context-budget.js';

export const JOURNAL_SCHEMA = 1;
export const CHANGE_KINDS = Object.freeze({
  initial: '首次形成设计文档',
  clarify: '澄清细节',
  amend: '修订要求',
  correct: '纠正错误记录',
  retract: '撤回失效要求',
  rollback: '恢复旧版设计',
  restructure: '重组设计',
});
export const RECEIPT_ACTIONS = Object.freeze({
  create: '新建任务', reuse: '复用原员工', update: '修订任务', veto: '叫停任务', priority: '调整优先级',
  clarify: '需要用户澄清', answer: '采用用户决定', note: '记录说明', verify: '验收任务',
});
const ACTIVE = 'active';
const REMOVED = 'removed';

function iso(now) { return new Date(now()).toISOString(); }
function fail(code, message) { throw new CoDriveError(code, message); }
function oneLine(v) { return String(v ?? '').replace(/\s+/g, ' ').trim(); }
function clip(v, max) { const a = Array.from(String(v ?? '')); return a.length <= max ? a.join('') : `${a.slice(0, max - 1).join('')}…`; }
function text(v, field, max, required = true) {
  const out = normalizeText(v);
  if (required && !out) fail('INVALID_TEXT', `${field}不能为空`);
  if (Array.from(out).length > max) fail('INVALID_TEXT', `${field}不能超过 ${max} 个字符`);
  return out;
}
function actor(raw, fallback = 'agent') {
  const a = raw && typeof raw === 'object' ? raw : {};
  const role = ['human', 'agent', 'system'].includes(a.role) ? a.role : fallback;
  return {
    role,
    name: clip(oneLine(a.name) || (role === 'human' ? '用户' : '主会话'), 80),
    ...(typeof a.sessionId === 'string' && a.sessionId ? { sessionId: a.sessionId.slice(0, 200) } : {}),
  };
}
function list(raw, field, maxItems, maxLen) {
  const arr = raw === undefined || raw === null ? [] : Array.isArray(raw) ? raw : [raw];
  if (arr.length > maxItems) fail('INVALID_TEXT', `${field}最多 ${maxItems} 条`);
  return arr.map((v) => text(v, field, maxLen)).filter(Boolean);
}
function empty(workspace) {
  return {
    schema: JOURNAL_SCHEMA, workspace: workspace.path, version: 0, updatedAt: null,
    primary: { sessionId: null, boundAt: null, boundBy: null, history: [] },
    raw: [], specs: [], currentSpecId: null, receipts: [], verifications: [],
  };
}

/** Pure projection of ordered journal events. */
export function project(workspace, events, existingWarning = null) {
  const s = empty(workspace);
  let reqCounter = 0;
  for (const ev of events) {
    s.version = Math.max(s.version, ev.seq || 0);
    s.updatedAt = ev.at || s.updatedAt;
    const d = ev.data || {};
    if (ev.type === 'primary_bound') {
      const at = ev.at; const old = s.primary.sessionId;
      s.primary = { sessionId: d.sessionId, boundAt: at, boundBy: d.boundBy || 'human', history: [...s.primary.history, { at, from: old, to: d.sessionId, by: d.boundBy || 'human' }] };
    } else if (ev.type === 'utterance') {
      // Host capture and historical transcript recovery add provenance, never a
      // replacement text. Legacy events keep their original compact shape.
      s.raw.push({
        id: d.id, text: d.text, at: ev.at, by: d.by, sessionId: d.sessionId || null, status: 'received', dispatches: [], specVersion: null, clarifies: [],
        ...(d.messageId ? { messageId: d.messageId } : {}), ...(d.origin ? { origin: d.origin } : {}), ...(Number.isInteger(d.hostSeq) ? { hostSeq: d.hostSeq } : {}),
      });
    } else if (ev.type === 'utterance_link') {
      // Link an existing legacy utterance to its original host message or to
      // the original transcript row without editing its historical text.
      const u = s.raw.find((x) => x.id === d.id);
      if (u) {
        if (d.messageId) u.messageId = d.messageId;
        if (d.origin) u.origin = d.origin;
        if (Number.isInteger(d.hostSeq)) u.hostSeq = d.hostSeq;
        u.linkedAt = ev.at;
      }
    } else if (ev.type === 'utterance_delivery') {
      const u = s.raw.find((x) => x.id === d.id);
      if (u) { u.delivery = { accepted: d.accepted === true, at: ev.at, ...(d.error ? { error: d.error } : {}) }; if (u.status === 'received') u.status = d.accepted ? 'awaiting_main' : 'delivery_failed'; }
    } else if (ev.type === 'spec_saved') {
      const spec = { ...d.spec }; s.specs.push(spec); s.currentSpecId = spec.id;
      for (const r of spec.requirements || []) {
        const m = /^r-(\d+)$/.exec(r.id);
        if (m) reqCounter = Math.max(reqCounter, Number(m[1]));
      }
    } else if (ev.type === 'route_receipt') {
      const receipt = { ...d, at: ev.at, by: ev.by };
      s.receipts.push(receipt);
      const u = s.raw.find((x) => x.id === receipt.utteranceId);
      if (u) {
        u.dispatches.push({ at: receipt.at, action: receipt.action, laneId: receipt.laneId || null, detail: receipt.detail || '' });
        u.status = receipt.action === 'clarify' ? 'needs_user' : receipt.action === 'note' ? 'noted' : 'routed';
        u.specVersion = receipt.specVersion || u.specVersion;
        if (receipt.action === 'clarify') u.clarifies.push({ at: receipt.at, text: receipt.detail || '' });
      }
    } else if (ev.type === 'verification') {
      s.verifications.push({ ...d, at: ev.at, by: ev.by });
    }
  }
  s.counters = { u: s.raw.length, spec: s.specs.length, r: reqCounter, receipt: s.receipts.length, verify: s.verifications.length };
  if (existingWarning) Object.defineProperty(s, 'warning', { value: existingWarning, enumerable: false, configurable: true });
  return s;
}

export function currentSpec(state) {
  return state.specs.find((v) => v.id === state.currentSpecId) || null;
}

function reqIdFrom(value) {
  const m = /^r-(\d+)$/.exec(String(value || ''));
  return m ? Number(m[1]) : 0;
}

/** Parse/normalize a complete living-spec snapshot. Stable requirement ids are kept. */
function normalizeSpec(input, previous, rawIds, nextId, nextReqId, at, by) {
  if (!input || typeof input !== 'object') fail('INVALID_SPEC', '设计文档内容格式不正确');
  const title = text(input.title ?? previous?.title, '设计标题', 160);
  if (!title) fail('INVALID_SPEC', '设计文档需要标题');
  const rawReqs = input.requirements === undefined ? [] : input.requirements;
  if (!Array.isArray(rawReqs)) fail('INVALID_SPEC', 'requirements 必须是数组');
  if (rawReqs.length > 200) fail('LIMIT_REACHED', '需求条目最多 200 条');
  const prevById = new Map((previous?.requirements || []).map((r) => [r.id, r]));
  const seen = new Set(); const requirements = []; let alloc = nextReqId;
  const rawSources = (value) => {
    const arr = value === undefined ? [] : Array.isArray(value) ? value : [value];
    return [...new Set(arr.map((v) => String(v || '').trim()).filter(Boolean))].map((id) => {
      if (!rawIds.has(id)) fail('INVALID_SOURCE', `需求来源 ${clip(id, 40)} 不是本工作区的原话编号`);
      return id;
    });
  };
  for (const item of rawReqs) {
    const obj = typeof item === 'string' ? { text: item } : item;
    if (!obj || typeof obj !== 'object') fail('INVALID_SPEC', '需求条目格式不正确');
    let id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : '';
    if (id) {
      if (!/^[a-z][a-z0-9-]{0,39}$/i.test(id)) fail('INVALID_ID', `需求编号不合法：${clip(id, 40)}`);
      if (seen.has(id)) fail('INVALID_SPEC', `需求编号重复：${id}`);
      alloc = Math.max(alloc, reqIdFrom(id));
    } else { do { alloc += 1; id = `r-${alloc}`; } while (seen.has(id)); }
    seen.add(id);
    const prev = prevById.get(id);
    const status = obj.status === REMOVED ? REMOVED : ACTIVE;
    const body = obj.text === undefined ? prev?.text : text(obj.text, `${id} 的需求正文`, 2000, status === ACTIVE);
    if (status === ACTIVE && !body) fail('INVALID_TEXT', `${id} 的需求正文不能为空`);
    const kind = ['requirement', 'constraint', 'non_goal'].includes(obj.kind) ? obj.kind : prev?.kind || 'requirement';
    const acceptance = obj.acceptance === undefined ? prev?.acceptance || '' : text(obj.acceptance, `${id} 的验收条件`, 1200, false);
    const sources = obj.sources === undefined ? prev?.sources || [] : rawSources(obj.sources);
    const normalized = { id, text: body || '', kind, status, acceptance, sources, originVersion: prev?.originVersion || nextId, updatedIn: nextId };
    if (status === REMOVED) { normalized.removedIn = nextId; normalized.tombstoneText = prev?.text || body || ''; }
    requirements.push(normalized);
  }
  // Requirements omitted from the new complete snapshot stay visible as tombstones.
  for (const old of previous?.requirements || []) {
    if (old.status === ACTIVE && !seen.has(old.id)) {
      requirements.push({ ...old, status: REMOVED, removedIn: nextId, tombstoneText: old.text, updatedIn: nextId });
    }
  }
  const origins = rawSources(input.sourceUtteranceIds);
  return {
    id: nextId, parent: previous ? previous.id : null,
    title, goals: list(input.goals, '目标', 20, 1000), constraints: Array.isArray(input.constraints) ? input.constraints : previous?.constraints || [],
    requirements, assumptions: list(input.assumptions, '暂定假设', 30, 1000),
    unknowns: list(input.unknowns, '待确认问题', 30, 1000), sources: origins,
    change: { kind: CHANGE_KINDS[input.changeKind] ? input.changeKind : 'clarify', summary: text(input.changeSummary ?? '修订设计文档', '变更摘要', 1200) },
    createdAt: at, createdBy: by,
  };
}

/** Compare two immutable snapshots. Returns stable ids and explicit tombstones. */
export function diffSpecs(prev, next) {
  const before = new Map((prev?.requirements || []).map((r) => [r.id, r]));
  const after = new Map((next?.requirements || []).map((r) => [r.id, r]));
  const added = []; const modified = []; const removed = []; const restored = [];
  for (const r of after.values()) {
    const old = before.get(r.id);
    if (!old) { added.push({ id: r.id, text: r.text, kind: r.kind, acceptance: r.acceptance, sources: r.sources }); continue; }
    if (old.status !== ACTIVE && r.status === ACTIVE) restored.push({ id: r.id, text: r.text, before: old.text });
    else if (r.status === ACTIVE && (old.status !== ACTIVE || old.text !== r.text || old.kind !== r.kind || (old.acceptance || '') !== (r.acceptance || ''))) {
      modified.push({ id: r.id, from: old.text, to: r.text, acceptanceFrom: old.acceptance || '', acceptanceTo: r.acceptance || '' });
    }
  }
  for (const old of before.values()) if (old.status === ACTIVE && after.get(old.id)?.status !== ACTIVE) removed.push({ id: old.id, text: old.text, reason: after.get(old.id)?.removedIn || next.id });
  return { from: prev?.id || null, to: next.id, added, modified, removed, restored };
}

export function createJournal({ root = defaultStateRoot(), now = () => new Date() } = {}) {
  const dir = join(root, 'collab-journal');
  const fileOf = (workspace) => join(dir, workspaceFileName(workspace.key).replace(/\.json$/, '.jsonl'));
  const warnings = new Map();
  const firstLine = (file) => {
    if (!existsSync(file)) return [];
    const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim());
    const events = [];
    for (let i = 0; i < lines.length; i += 1) {
      try {
        const ev = JSON.parse(lines[i]);
        if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string' || !Number.isInteger(ev.seq)) throw new Error('bad event');
        events.push(ev);
      } catch {
        warnings.set(file, `本地共驾历史第 ${i + 1} 条记录损坏；已保留原文件，仅恢复之前的完整记录。请先备份再继续写入。`);
        break;
      }
    }
    return events;
  };
  // Cache parsed journal events by file mtime/size so UI polling and repeated
  // loads stop re-reading and re-parsing the whole append-only ledger.
  const eventCache = new Map();
  function cachedEvents(file) {
    let stat;
    try { stat = statSync(file); } catch { return firstLine(file); }
    const hit = eventCache.get(file);
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.events;
    const events = firstLine(file);
    eventCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, events });
    while (eventCache.size > 64) eventCache.delete(eventCache.keys().next().value);
    return events;
  }
  function load(workspace) {
    const file = fileOf(workspace);
    return project(workspace, cachedEvents(file), warnings.get(file) || null);
  }
  function append(workspace, type, data, by, fixedAt) {
    const file = fileOf(workspace);
    if (warnings.has(file)) fail('STATE_CORRUPT', warnings.get(file));
    const prev = load(workspace);
    const ev = { seq: prev.version + 1, at: fixedAt || iso(now), type, by: actor(by), data };
    mkdirSync(dir, { recursive: true });
    const fd = openSync(file, 'a');
    try {
      writeSync(fd, `${JSON.stringify(ev)}\n`, null, 'utf8');
      fsyncSync(fd);
    } catch (e) { try { closeSync(fd); } catch {} throw e; }
    closeSync(fd);
    eventCache.delete(file);
    return project(workspace, cachedEvents(file));
  }

  function bindPrimary(workspace, sessionId, by, { takeover = false } = {}) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid || sid.length > 200) fail('INVALID_SESSION', '缺少有效的会话标识');
    const prev = load(workspace);
    if (prev.primary.sessionId === sid) return { state: prev, changed: false };
    if (prev.primary.sessionId && !takeover) fail('PRIMARY_EXISTS', `本工作区已有主会话 ${clip(prev.primary.sessionId, 24)}；只有用户可以从界面显式接管`);
    return { state: append(workspace, 'primary_bound', { sessionId: sid, boundBy: takeover ? 'human-takeover' : 'first-session', from: prev.primary.sessionId || null }, actor(by, 'human')), changed: true };
  }

  function cleanMessageId(value) {
    if (value === undefined || value === null || value === '') return null;
    const id = typeof value === 'string' ? value.trim() : '';
    if (!id || id.length > 200 || !/^[A-Za-z0-9._:-]+$/.test(id)) fail('INVALID_SESSION', '原话的来源消息标识不合法');
    return id;
  }
  function nextUtteranceNumber(prev) {
    return prev.raw.reduce((max, u) => Math.max(max, Number(/^u-(\d+)$/.exec(u.id)?.[1] || 0)), prev.raw.length) + 1;
  }
  // Canonical append for both the native inbox observer and historical
  // recovery. A host message id is idempotent; `messageId` is provenance only.
  function addUtterance(workspace, raw, by, options = {}) {
    const body = text(raw, '想说的话', LIMITS.utterance);
    const prev = load(workspace);
    const a = actor({ ...by, role: 'human' }, 'human');
    const messageId = cleanMessageId(options.messageId);
    if (messageId) {
      const existing = prev.raw.find((u) => u.messageId === messageId);
      if (existing) {
        if (existing.text !== body) fail('MESSAGE_ID_CONFLICT', `来源消息 ${clip(messageId, 80)} 的原话与已入账内容不一致；保留原记录，拒绝覆盖`);
        return { state: prev, utterance: existing, duplicate: true, changed: false };
      }
    }
    if (options.claimRpc === true && options.id === undefined) {
      const pending = [...prev.raw].reverse().find((u) => u.origin === 'rpc-intake' && !u.messageId && u.sessionId === (a.sessionId || null) && u.text === body);
      if (pending) {
        if (!messageId) return { state: prev, utterance: pending, duplicate: true, changed: false };
        const linked = linkUtterance(workspace, pending.id, { messageId, origin: 'native-inbox', ...(Number.isInteger(options.hostSeq) ? { hostSeq: options.hostSeq } : {}) }, a);
        return { state: linked.state, utterance: linked.utterance, duplicate: true, changed: linked.changed, claimed: true };
      }
    }
    let id = options.id;
    if (id !== undefined) {
      if (!/^u-[1-9]\d*$/.test(String(id)) || prev.raw.some((u) => u.id === id)) fail('INVALID_ID', '恢复原话的编号不合法或已存在');
    } else id = `u-${nextUtteranceNumber(prev)}`;
    const at = typeof options.at === 'string' && !Number.isNaN(Date.parse(options.at)) ? new Date(options.at).toISOString() : iso(now);
    const origin = typeof options.origin === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(options.origin) ? options.origin : null;
    const hostSeq = Number.isInteger(options.hostSeq) && options.hostSeq >= 0 ? options.hostSeq : null;
    const state = append(workspace, 'utterance', {
      id, text: body, by: a, sessionId: a.sessionId || null,
      ...(messageId ? { messageId } : {}), ...(origin ? { origin } : {}), ...(hostSeq !== null ? { hostSeq } : {}),
    }, a, at);
    return { state, utterance: state.raw.find((u) => u.id === id), duplicate: false, changed: true };
  }
  function linkUtterance(workspace, id, provenance, by) {
    const prev = load(workspace);
    const u = prev.raw.find((x) => x.id === id);
    if (!u) fail('NOT_FOUND', `找不到原话 ${clip(id, 40)}`);
    const messageId = cleanMessageId(provenance?.messageId);
    const origin = typeof provenance?.origin === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(provenance.origin) ? provenance.origin : null;
    const hostSeq = Number.isInteger(provenance?.hostSeq) && provenance.hostSeq >= 0 ? provenance.hostSeq : null;
    if (messageId) {
      const other = prev.raw.find((x) => x.messageId === messageId && x.id !== id);
      if (other) fail('MESSAGE_ID_CONFLICT', `来源消息 ${clip(messageId, 80)} 已属于原话 ${other.id}`);
    }
    const fields = { ...(messageId ? { messageId } : {}), ...(origin ? { origin } : {}), ...(hostSeq !== null ? { hostSeq } : {}) };
    const changed = Object.entries(fields).some(([k, v]) => u[k] !== v);
    if (!changed) return { state: prev, utterance: u, changed: false };
    const state = append(workspace, 'utterance_link', { id, ...fields }, actor(by || { role: 'system', name: '共驾台' }), iso(now));
    return { state, utterance: state.raw.find((x) => x.id === id), changed: true };
  }
  function markDelivery(workspace, id, accepted, error) {
    const prev = load(workspace); if (!prev.raw.some((u) => u.id === id)) fail('NOT_FOUND', `找不到原话 ${clip(id, 40)}`);
    return { state: append(workspace, 'utterance_delivery', { id, accepted: accepted === true, ...(error ? { error: clip(oneLine(error), 300) } : {}) }, { role: 'system', name: '共驾台' }) };
  }
  function saveSpec(workspace, input, by) {
    const prev = load(workspace); const old = currentSpec(prev);
    if (old && input?.parentVersion !== old.id) fail('STALE_BASE', `设计文档基线已变化：当前是 ${old.id}；保存新版本必须带上正确的 parentVersion 并重新读取，避免覆盖别人的修订`);
    const id = `spec-v${prev.counters.spec + 1}`;
    const at = iso(now);
    const spec = normalizeSpec(input, old, new Set(prev.raw.map((u) => u.id)), id, prev.counters.r, at, actor(by));
    const state = append(workspace, 'spec_saved', { spec }, actor(by), at);
    return { state, spec, diff: diffSpecs(old, spec) };
  }
  function restoreSpec(workspace, versionId, reason, by, sourceUtteranceIds = []) {
    const prev = load(workspace); const old = currentSpec(prev);
    const source = prev.specs.find((v) => v.id === versionId);
    if (!source) fail('NOT_FOUND', `找不到设计版本 ${clip(versionId, 40)}`);
    // Keep the chosen snapshot's own active/tombstone states. Later edits are
    // not "un-removed" merely because an earlier version still had them.
    return saveSpec(workspace, { ...source, parentVersion: old?.id, changeKind: 'rollback', changeSummary: text(reason || `恢复自 ${source.id}`, '恢复原因', 1200), sourceUtteranceIds, title: source.title, goals: source.goals, constraints: source.constraints, assumptions: source.assumptions, unknowns: source.unknowns, requirements: source.requirements }, by);
  }
  function addReceipt(workspace, input, by) {
    const prev = load(workspace);
    const utteranceId = typeof input.utteranceId === 'string' ? input.utteranceId.trim() : '';
    if (utteranceId && !prev.raw.some((u) => u.id === utteranceId)) fail('NOT_FOUND', `找不到原话 ${clip(utteranceId, 40)}`);
    const action = typeof input.action === 'string' && RECEIPT_ACTIONS[input.action] ? input.action : null;
    if (!action) fail('INVALID_RECEIPT', '分派回执动作不合法');
    const specVersion = input.specVersion || prev.currentSpecId || null;
    if (specVersion && !prev.specs.some((v) => v.id === specVersion)) fail('NOT_FOUND', `找不到设计版本 ${clip(specVersion, 40)}`);
    const receipt = { seq: prev.version + 1, utteranceId: utteranceId || null, action, laneId: typeof input.laneId === 'string' ? input.laneId.trim() || null : null, specVersion, detail: clip(oneLine(input.detail || ''), 1000) };
    return { state: append(workspace, 'route_receipt', receipt, actor(by)), receipt: { ...receipt, at: iso(now), by: actor(by) } };
  }
  function addVerification(workspace, input, by) {
    const verdict = input.verdict === 'accepted' ? 'accepted' : input.verdict === 'rejected' ? 'rejected' : null;
    if (!verdict) fail('INVALID_VERDICT', 'verdict 必须是 accepted 或 rejected');
    const record = {
      id: `v-${load(workspace).counters.verify + 1}`, laneId: input.laneId, specVersion: input.specVersion || null, verdict,
      summary: text(input.summary, '验收结论', 3000), evidence: text(input.evidence || '', '验收依据', 4000, false),
      ...(Array.isArray(input.checks) && input.checks.length ? { checks: input.checks } : {}),
    };
    return { state: append(workspace, 'verification', record, actor(by)), record };
  }
  return { dir, fileOf, load, bindPrimary, addUtterance, linkUtterance, markDelivery, saveSpec, restoreSpec, addReceipt, addVerification };
}

export function renderSpec(spec, { compact = false, maxChars = 0 } = {}) {
  if (!spec) return '还没有活设计文档。请主会话根据用户原话形成第一版完整设计。';
  const active = spec.requirements.filter((r) => r.status === ACTIVE);
  const removed = spec.requirements.length - active.length;
  const shown = compact ? active : spec.requirements;
  const rows = shown.map((r) => {
    const status = r.status === ACTIVE ? '' : '（已撤回，仅留墓碑）';
    const kind = r.kind === 'constraint' ? '约束' : r.kind === 'non_goal' ? '非目标' : '需求';
    return `- [${r.id}] ${kind}${status}：${r.status === ACTIVE ? r.text : r.tombstoneText || r.text}${r.acceptance ? `\n  验收：${r.acceptance}` : ''}${compact ? '' : r.sources?.length ? `\n  来源：${r.sources.join('、')}` : ''}`;
  });
  const out = [
    `【活设计文档 ${spec.id}】${spec.title}`,
    `版本基线：${spec.parent || '（首版）'}｜形成方式：${CHANGE_KINDS[spec.change.kind] || spec.change.kind}｜时间：${spec.createdAt}`,
    `本次修订：${spec.change.summary}`,
    `目标：\n${spec.goals.length ? spec.goals.map((g) => `- ${g}`).join('\n') : '- （未指定）'}`,
    spec.constraints.length ? `全局约束：\n${spec.constraints.map((c) => `- ${typeof c === 'string' ? c : JSON.stringify(c)}`).join('\n')}` : '',
    compact && removed ? `已撤回 ${removed} 条需求（墓碑保留在历史中，不在精简设计里展开）。` : '',
    `需求：\n${rows.length ? rows.join('\n') : (compact ? '- （没有有效需求）' : '- （尚无条目）')}`,
    spec.assumptions.length ? `暂定假设（不是用户确认事实）：\n${spec.assumptions.map((x) => `- ${x}`).join('\n')}` : '',
    spec.unknowns.length ? `待确认：\n${spec.unknowns.map((x) => `- ${x}`).join('\n')}` : '',
  ].filter(Boolean).join('\n');
  return maxChars > 0 ? budgetText(out, maxChars, `codrive_history type=spec id=${spec.id}`) : out;
}
export function renderDiff(diff) {
  if (!diff) return '';
  const lines = [];
  if (!diff.from) lines.push('这是首版；对比基线为空。');
  for (const r of diff.added) lines.push(`+ 新增 ${r.id}：${r.text}`);
  for (const r of diff.modified) lines.push(`~ 修改 ${r.id}：${clip(r.from, 360)} → ${clip(r.to, 360)}`);
  for (const r of diff.removed) lines.push(`- 撤回 ${r.id}：${clip(r.text, 360)}`);
  for (const r of diff.restored) lines.push(`↺ 恢复 ${r.id}：${clip(r.text, 360)}`);
  return lines.length ? lines.join('\n') : '没有需求条目变化。';
}

/** Per-workspace full-text retrieval across untruncated raw words, versions and receipts. */
export function searchHistory(state, { query = '', type = 'all', id = '', laneId = '', limit = 20 } = {}) {
  const q = String(query || '').toLowerCase().trim();
  const max = Math.min(100, Math.max(1, Number(limit) || 20));
  const items = [];
  if (type === 'all' || type === 'raw') for (const u of state.raw) items.push({ type: 'raw', id: u.id, at: u.at, text: u.text, status: u.status, specVersion: u.specVersion, dispatches: u.dispatches });
  if (type === 'all' || type === 'spec') for (const v of state.specs) items.push({ type: 'spec', id: v.id, at: v.createdAt, text: renderSpec(v), parent: v.parent, raw: v });
  if (type === 'all' || type === 'receipt') for (const r of state.receipts) items.push({ type: 'receipt', id: `p-${r.seq}`, at: r.at, text: `${r.action}${r.laneId ? ` → ${r.laneId}` : ''}：${r.detail}`, raw: r });
  if (type === 'all' || type === 'verification') for (const v of state.verifications) {
    const checks = renderChecks(v);
    items.push({ type: 'verification', id: v.id, at: v.at, text: `${v.verdict} ${v.laneId}：${v.summary}${v.evidence ? `\n依据：${v.evidence}` : ''}${checks ? `\n${checks}` : ''}`, raw: v });
  }
  return items
    .filter((x) => (!id || x.id === id) && (!laneId || x.raw?.laneId === laneId))
    .filter((x) => !q || `${x.id}\n${x.text}`.toLowerCase().includes(q))
    .sort((a, b) => String(b.at).localeCompare(String(a.at)) || String(b.id).localeCompare(String(a.id)))
    .slice(0, max);
}
