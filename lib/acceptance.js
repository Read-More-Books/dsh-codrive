// Per-item acceptance, backed by stable requirement fingerprints.
//
// The lane's overall verdict is only a summary. Each acceptance item keeps its
// own evidence and the exact requirement/criterion version that evidence was
// checked against. When a bound requirement changes, only affected checks are
// marked stale; their old evidence stays readable.
import { createHash } from 'node:crypto';

export const ACCEPTANCE_LIMITS = Object.freeze({
  items: 30,
  text: 1200,
  evidence: 4000,
  note: 1000,
  history: 12,
});
export const ACCEPTANCE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

export class AcceptanceError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AcceptanceError';
    this.code = code;
  }
}
const fail = (code, message) => { throw new AcceptanceError(code, message); };
const chars = (value) => Array.from(String(value ?? ''));
const clip = (value, max) => {
  const a = chars(value);
  return a.length <= max ? a.join('') : `${a.slice(0, max - 1).join('')}…`;
};
const clean = (value) => String(value ?? '').replace(/\r\n?/g, '\n').trim();
function required(value, field, max) {
  if (typeof value !== 'string') fail('INVALID_FIELD', `${field}不能为空`);
  const out = clean(value);
  if (!out) fail('INVALID_FIELD', `${field}不能为空`);
  if (chars(out).length > max) fail('TOO_LONG', `${field}不能超过 ${max} 个字符`);
  return out;
}
function optional(value, field, max) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') fail('INVALID_FIELD', `${field}必须是文本`);
  const out = clean(value);
  if (chars(out).length > max) fail('TOO_LONG', `${field}不能超过 ${max} 个字符`);
  return out;
}
function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function normalizedActor(actor) {
  return {
    role: actor?.role === 'human' ? 'human' : actor?.role === 'system' ? 'system' : 'agent',
    name: clip(String(actor?.name || '共驾台').replace(/\s+/g, ' '), 80),
  };
}

/** Validate and normalize the immutable acceptance list when a lane is created. */
export function normalizeAcceptanceItems(raw, requirementIds = []) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) fail('INVALID_FIELD', 'acceptanceItems 必须是数组');
  if (raw.length > ACCEPTANCE_LIMITS.items) fail('TOO_MANY', `逐项验收最多 ${ACCEPTANCE_LIMITS.items} 项`);
  const allowed = new Set((requirementIds || []).map(String));
  const used = new Set();
  let next = 1;
  const items = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('INVALID_FIELD', '每个 acceptanceItems 条目都必须是对象');
    let id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (id) {
      if (!ACCEPTANCE_ID.test(id)) fail('INVALID_FIELD', `验收项 id「${clip(id, 40)}」只能含字母、数字、_、-，最长 32 字符`);
      if (used.has(id)) fail('INVALID_FIELD', `验收项 id「${id}」重复；每项需要唯一且稳定的 id`);
    } else {
      do { id = `ac-${next++}`; } while (used.has(id));
    }
    used.add(id);
    const requirementId = entry.requirementId === undefined || entry.requirementId === null ? null : String(entry.requirementId).trim() || null;
    if (requirementId && !allowed.has(requirementId)) fail('INVALID_FIELD', `验收项 ${id} 引用了本任务未绑定的需求 ${clip(requirementId, 40)}`);
    const text = required(entry.text, `验收项 ${id} 的验收口径`, ACCEPTANCE_LIMITS.text);
    items.push({ id, requirementId, text, criterionVersion: 1 });
  }
  return items;
}

/** The requirement snapshot a check was actually performed against. */
export function requirementBasis(spec, requirementId) {
  const req = spec?.requirements?.find((r) => r.id === requirementId);
  if (!req || req.status !== 'active') return null;
  return {
    digest: digest(['requirement', req.id, req.kind, req.text, req.acceptance || '']),
    textDigest: digest(['requirement-text', req.id, req.kind, req.text]),
    acceptanceDigest: digest(['requirement-acceptance', req.id, req.acceptance || '']),
  };
}

/** Basis for a task-level acceptance item not tied to a requirement id. */
export function itemBasis(item) {
  return {
    digest: digest(['acceptance-item', item.id, item.text, item.criterionVersion || 1]),
    textDigest: '',
    acceptanceDigest: '',
  };
}

export function basisFor(item, spec) {
  if (!item) return null;
  const b = item.requirementId ? requirementBasis(spec, item.requirementId) : itemBasis(item);
  return b ? { specVersion: spec?.id || null, requirementId: item.requirementId || null, ...b } : null;
}

function checkLabel(check) {
  return check.invalidated
    ? `失效（${invalidReason(check.invalidated.reason)}）`
    : check.verdict === 'accepted' ? '通过' : '退回';
}
function invalidReason(reason) {
  return reason === 'requirement_removed' ? '需求已撤回'
    : reason === 'criterion_changed' ? '验收口径已变化'
      : reason === 'requirement_changed' ? '需求内容已变化'
        : reason === 'item_changed' ? '任务验收口径已变化' : '验收依据已变化';
}
export function acceptanceStatusLabel(status) { return status === 'accepted' ? '通过' : status === 'rejected' ? '退回' : status === 'stale' ? '失效待复验' : '待验收'; }
export { checkLabel, invalidReason };

/** Normalize verifier-supplied item checks and fill basis facts server-side. */
export function buildChecks(lane, spec, rawChecks, by, at) {
  const items = Array.isArray(lane.acceptanceItems) ? lane.acceptanceItems : [];
  if (!items.length) {
    if (Array.isArray(rawChecks) && rawChecks.length) fail('INVALID_FIELD', '这个任务没有逐项验收清单，请用整单 evidence 记录验收依据');
    return [];
  }
  if (!Array.isArray(rawChecks)) fail('EMPTY_FIELD', `这个任务有 ${items.length} 个逐项验收项；验收时必须用 checks 逐项提交 itemId、verdict 和 evidence`);
  const byId = new Map(items.map((item) => [item.id, item]));
  const supplied = new Map();
  for (const row of rawChecks) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) fail('INVALID_FIELD', 'checks 的每一项都必须是对象');
    const itemId = typeof row.itemId === 'string' ? row.itemId.trim() : '';
    const item = byId.get(itemId);
    if (!item) fail('INVALID_FIELD', `未知的验收项 ${clip(itemId || '(空)', 40)}；当前清单为 ${items.map((x) => x.id).join('、')}`);
    if (supplied.has(itemId)) fail('INVALID_FIELD', `验收项 ${itemId} 重复提交；每项只能有一个结论`);
    if (!['accepted', 'rejected'].includes(row.verdict)) fail('INVALID_FIELD', `验收项 ${itemId} 的 verdict 必须是 accepted 或 rejected`);
    const evidence = required(row.evidence, `验收项 ${itemId} 的证据`, ACCEPTANCE_LIMITS.evidence);
    const note = optional(row.note, `验收项 ${itemId} 的说明`, ACCEPTANCE_LIMITS.note);
    const basis = basisFor(item, spec);
    if (!basis) fail('INVALID_FIELD', `验收项 ${itemId} 关联的需求 ${item.requirementId} 已不在当前设计中`);
    supplied.set(itemId, { itemId, requirementId: item.requirementId || null, itemText: item.text, verdict: row.verdict, evidence, note, checkedAt: at, checkedBy: normalizedActor(by), basis, invalidated: null });
  }
  // Previously accepted evidence for an unchanged fingerprint stays valid and
  // is carried forward. A verifier only needs to submit new/changed evidence;
  // explicitly resubmitting any item replaces its older check.
  const preserved = new Map((Array.isArray(lane.verification?.checks) ? lane.verification.checks : [])
    .filter((check) => check && !check.invalidated && check.verdict === 'accepted' && byId.has(check.itemId))
    .map((check) => [check.itemId, check]));
  const missing = [];
  const merged = [];
  for (const item of items) {
    if (supplied.has(item.id)) { merged.push(supplied.get(item.id)); continue; }
    const old = preserved.get(item.id);
    const current = basisFor(item, spec);
    if (old && current && old.basis?.digest === current.digest) { merged.push(old); continue; }
    missing.push(item.id);
  }
  if (missing.length) fail('EMPTY_FIELD', `逐条验收必须覆盖全部未通过、未验证或已失效的验收项；缺少：${missing.join('、')}`);
  // Stable display order follows the acceptance list, not caller order.
  return merged;
}

/**
 * Mark only evidence whose requirement/criterion fingerprint changed. Existing
 * invalidations are sticky: restoring old text later does not revive evidence.
 */
export function reconcileLane(lane, spec, { at, by } = {}) {
  const items = Array.isArray(lane.acceptanceItems) ? lane.acceptanceItems : [];
  if (!items.length || !lane.verification || !Array.isArray(lane.verification.checks)) return { changed: false, staleItems: [], status: lane.verificationStatus || 'pending' };
  const itemById = new Map(items.map((item) => [item.id, item]));
  const next = JSON.parse(JSON.stringify(lane.verification));
  const newly = [];
  for (const check of next.checks) {
    if (!check || check.invalidated) continue;
    const item = itemById.get(check.itemId);
    const current = item ? basisFor(item, spec) : null;
    if (!item) {
      check.invalidated = { at, by: normalizedActor(by), reason: 'item_changed', bySpecVersion: spec?.id || null, fromDigest: check.basis?.digest || '', toDigest: null };
      newly.push(check); continue;
    }
    if (current && current.digest === check.basis?.digest) continue;
    const reason = !item.requirementId ? 'item_changed'
      : !current || !spec.requirements.some((r) => r.id === item.requirementId && r.status === 'active') ? 'requirement_removed'
        : current.textDigest === check.basis?.textDigest ? 'criterion_changed' : 'requirement_changed';
    check.invalidated = { at, by: normalizedActor(by), reason, bySpecVersion: spec?.id || null, fromDigest: check.basis?.digest || '', toDigest: current?.digest || null };
    newly.push(check);
  }
  const changed = JSON.stringify(next) !== JSON.stringify(lane.verification);
  if (changed) lane.verification = next;
  const status = summarize(lane).status;
  return { changed: changed || status !== lane.verificationStatus, staleItems: newly, status };
}

/** Purely derived overall status for a lane with item checks (or legacy lane). */
export function summarize(lane) {
  const items = Array.isArray(lane?.acceptanceItems) ? lane.acceptanceItems : [];
  const legacy = !items.length;
  if (legacy) return { status: lane?.verificationStatus || 'pending', legacy: true, items: [], missing: [] };
  const checks = Array.isArray(lane?.verification?.checks) ? lane.verification.checks : [];
  const byId = new Map(checks.map((c) => [c.itemId, c]));
  const rows = items.map((item) => {
    const check = byId.get(item.id);
    const status = !check ? 'pending' : check.invalidated ? 'stale' : check.verdict;
    return { ...item, status, check: check || null };
  });
  const missing = rows.filter((row) => row.status === 'pending').map((row) => row.id);
  const stale = rows.filter((row) => row.status === 'stale');
  const rejected = rows.filter((row) => row.status === 'rejected');
  const accepted = rows.filter((row) => row.status === 'accepted');
  const status = stale.length ? 'stale' : rejected.length ? 'rejected' : rows.length > 0 && accepted.length === rows.length ? 'accepted' : 'pending';
  const counts = { total: rows.length, accepted: accepted.length, rejected: rejected.length, stale: stale.length, pending: missing.length };
  return { status, legacy: false, items: rows, missing, counts };
}

/**
 * Human-readable verification audit, also used by codrive_history text.
 * Keep the existing overall evidence on legacy records.
 */
export function renderChecks(verification, { detailed = true } = {}) {
  const checks = verification?.checks;
  if (!Array.isArray(checks) || !checks.length) return '';
  const lines = ['逐项验收：'];
  for (const check of checks) {
    const basis = check.basis?.specVersion ? `；对照 ${check.basis.specVersion}` : '';
    lines.push(`- [${check.itemId}]${check.requirementId ? ` [${check.requirementId}]` : ' [任务级]'}${check.itemText ? ` ${clip(check.itemText, 180)}：` : ' '}${checkLabel(check)}${basis}`);
    if (detailed) {
      if (check.evidence) lines.push(`  证据：${clip(check.evidence, 700)}`);
      if (check.note) lines.push(`  说明：${clip(check.note, 300)}`);
      if (check.invalidated) lines.push(`  失效：${invalidReason(check.invalidated.reason)}（${clip(check.invalidated.at, 40)}，随 ${check.invalidated.bySpecVersion || '新版设计'}）`);
    } else {
      if (check.evidence) lines.push(`  证据：${clip(check.evidence, 180)}`);
      if (check.invalidated) lines.push(`  失效：${invalidReason(check.invalidated.reason)}`);
    }
  }
  return lines.join('\n');
}

export function archiveVerification(lane) {
  if (!lane?.verification) return Array.isArray(lane?.verificationHistory) ? lane.verificationHistory : [];
  const history = Array.isArray(lane.verificationHistory) ? [...lane.verificationHistory] : [];
  history.push(JSON.parse(JSON.stringify(lane.verification)));
  return history.slice(-ACCEPTANCE_LIMITS.history);
}
