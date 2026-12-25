// Durable usage ownership. The host emits assistant/tool events without our
// in-memory registration, including after a process reload. Never guess an
// employee is auxiliary just because that Map was lost.
import { copyFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { workspaceKey } from './core.js';

function ownerIndex(root) {
  const owners = new Map(); let names;
  try { names = readdirSync(root); } catch { return owners; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let state; try { state = JSON.parse(readFileSync(join(root, name), 'utf8')); } catch { continue; }
    if (!state || !Array.isArray(state.lanes) || typeof state.workspace !== 'string') continue;
    for (const lane of state.lanes) {
      if (!lane || !lane.id || typeof lane.ownerSessionId !== 'string' || !lane.ownerSessionId) continue;
      owners.set(lane.ownerSessionId, { lane, workspace: { key: workspaceKey(state.workspace), path: state.workspace } });
    }
  }
  return owners;
}

/** Read-only reverse lookup: ownerSessionId is persisted on the lane. */
export function workerIdentityForSession(root, sessionId) {
  if (!root || typeof root !== 'string' || typeof sessionId !== 'string' || !sessionId) return null;
  const found = ownerIndex(root).get(sessionId); if (!found) return null;
  const { lane, workspace } = found; const route = lane.route || {};
  return { role: 'worker', laneId: lane.id, runCount: lane.runCount || 1, workspace,
    ...(route.provider ? { provider: route.provider } : {}),
    ...(route.model ? { model: route.model } : {}),
    ...(route.reasoningEffort ? { effort: route.reasoningEffort } : {}),
  };
}

/** Explicit router/auxiliary/main identity wins; otherwise recover lane facts. */
export function resolveRuntimeSession(rt, sessionId, details = {}) {
  const info = { ...(rt?.sessions?.get?.(sessionId) || {}), ...details };
  if (['main', 'router', 'auxiliary'].includes(info.role)) return info;
  const worker = workerIdentityForSession(rt?.store?.root, sessionId);
  return worker ? { ...info, ...worker, trigger: info.trigger || 'observed-worker' } : info;
}

const HOST_WORKER_TRIGGERS = new Set(['reuse', 'update-wake', 'resume']);
const isCount = (value) => Number.isFinite(Number(value)) && Number(value) > 0;

/**
 * Repair only legacy rows the host recorded from an employee's own session
 * with the wrong role. Raw usage, timestamps, model and trigger are untouched.
 * Pre-fix reuse events could also land in the synthetic `unknown` workspace
 * (missing workspace metadata); those rows are moved to the persisted owner's
 * actual workspace. Real route/plan_review rows have another session or trigger
 * and never match. Backup is exclusive and rerunning changes nothing.
 * Local, deterministic, no model calls.
 */
export function reconcilePersistedOwnership(control, root) {
  const result = { rowsRepaired: 0, workspaces: 0, movedAcrossLedgers: 0, lanes: [], backups: [] };
  if (!control || typeof control.load !== 'function' || typeof root !== 'string') return result;
  const owners = ownerIndex(root); const dir = join(root, 'cost-control');
  let names; try { names = readdirSync(dir); } catch { return result; }
  const states = new Map(); const touched = new Map(); const lanes = new Map();
  // control.fileOf hashes the workspace id; recover the id rather than hash
  // the existing filename a second time. Pre-fix missing metadata used `unknown`.
  const keysByFile = new Map([[control.fileOf({ key: 'unknown' }), 'unknown']]);
  for (const owner of owners.values()) keysByFile.set(control.fileOf(owner.workspace), owner.workspace.key);
  function stateAt(workspace) {
    const file = control.fileOf(workspace);
    if (!states.has(file)) states.set(file, { workspace, state: control.load(workspace) });
    return { file, ...states.get(file) };
  }
  function addTotal(state, laneId, total) {
    const prev = state.laneTotals[laneId] || { tokens: 0, calls: 0 };
    state.laneTotals[laneId] = { tokens: prev.tokens + total, calls: prev.calls + 1 };
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = keysByFile.get(join(dir, name)); if (!id) continue;
    const source = stateAt({ key: id }); let changed = false;
    for (const row of [...source.state.rows]) {
      if (!row || row.role !== 'auxiliary' || !HOST_WORKER_TRIGGERS.has(row.trigger) || typeof row.sessionId !== 'string') continue;
      const owner = owners.get(row.sessionId); if (!owner) continue;
      const { lane, workspace } = owner; const dest = stateAt(workspace);
      const total = isCount(row.total) ? Math.floor(Number(row.total)) : 0;
      const countedToday = control.dayKey(new Date(row.at)) === source.state.aux.day;
      row.role = 'worker'; row.laneId = lane.id;
      if (!Number.isInteger(row.runCount)) row.runCount = lane.runCount || 1;
      const route = lane.route || {};
      if (!row.provider && route.provider) row.provider = route.provider;
      if (!row.model && route.model) row.model = route.model;
      if (!row.effort && route.reasoningEffort) row.effort = route.reasoningEffort;
      addTotal(dest.state, lane.id, total);
      if (dest.file !== source.file) {
        source.state.rows.splice(source.state.rows.indexOf(row), 1); dest.state.rows.push(row);
        touched.set(dest.file, dest); result.movedAcrossLedgers += 1;
      }
      if (countedToday) {
        source.state.aux.spent = Math.max(0, Math.floor(Number(source.state.aux.spent) || 0) - total);
        source.state.aux.calls = Math.max(0, Math.floor(Number(source.state.aux.calls) || 0) - 1);
        if (row.estimated) source.state.aux.estimated = Math.max(0, Math.floor(Number(source.state.aux.estimated) || 0) - total);
      }
      changed = true; result.rowsRepaired += 1;
      const label = workspace.key + '/' + lane.id; lanes.set(label, (lanes.get(label) || 0) + 1);
    }
    if (changed) touched.set(source.file, source);
  }
  for (const [file, entry] of touched) {
    const backup = file + '.before-ownership-repair.bak';
    if (!existsSync(backup)) { copyFileSync(file, backup); result.backups.push(backup); }
    control.save(entry.workspace, entry.state);
  }
  result.workspaces = touched.size;
  for (const [label, count] of lanes) result.lanes.push({ workspaceLane: label, rows: count });
  return result;
}
