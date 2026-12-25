import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_COST_POLICY, normalizeUsage, normalizeCostPolicy, normalizeGrant, addBudgetGrant, effectiveBudget, estimateInputTokens, evaluateBudget, normalizeGrant as _grant, createCostControl, budgetLabel, budgetRunway, BUDGET_CONVERGE_RATIO } from '../lib/cost-control.js';
import { resolveRoute, validatePresetName, agentOptionsForRoute, sameRoute, chooseContextMode, describeRoute } from '../lib/task-routing.js';
import { ROLE_NAMES, rolePromptBlock, roleTemplate, normalizeRole, defaultRoleForLane } from '../lib/worker-roles.js';
import { workerPrompt } from '../lib/coordinator.js';
import { fingerprintSource, summarizeOutput, createVerifyGate, formatGateResult } from '../lib/verify-gate.js';
import { workspaceKey } from '../lib/core.js';
import { workerIdentityForSession, resolveRuntimeSession, reconcilePersistedOwnership } from '../lib/usage-ownership.js';

function temp(t, prefix = 'codrive-governance-') { const dir = mkdtempSync(join(tmpdir(), prefix)); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; }
function code(expected) { return (error) => { assert.equal(error.code, expected); return true; }; }

test('usage ownership survives reload: reuse/update/resume host events charge the real worker, never auxiliary', (t) => {
  const base = temp(t); const stateRoot = join(base, 'workspaces'); mkdirSync(stateRoot);
  const workspacePath = join(base, 'project'); const child = 'child-long-lived';
  writeFileSync(join(stateRoot, 'project.json'), JSON.stringify({ workspace: workspacePath, lanes: [{
    id: 'l-3', ownerSessionId: child, status: 'running', runCount: 4, reuseCount: 2, route: { provider: 'p', model: 'm', reasoningEffort: 'high' },
  }] }));
  const rt = { store: { root: stateRoot }, sessions: new Map() };
  const identity = workerIdentityForSession(stateRoot, child);
  assert.equal(identity.role, 'worker'); assert.equal(identity.laneId, 'l-3'); assert.equal(identity.runCount, 4);
  assert.equal(identity.workspace.key, workspaceKey(workspacePath)); assert.equal(identity.workspace.path, workspacePath);
  assert.deepEqual([identity.provider, identity.model, identity.effort], ['p', 'm', 'high']);
  for (const trigger of ['reuse', 'update-wake', 'resume']) {
    rt.sessions.clear(); // reload wipes only the in-memory registry; persisted lane owner remains
    const info = resolveRuntimeSession(rt, child, { trigger, laneId: 'l-3', runCount: 4 });
    assert.equal(info.role, 'worker'); assert.equal(info.trigger, trigger); assert.equal(info.workspace.key, workspaceKey(workspacePath));
  }
  assert.equal(resolveRuntimeSession(rt, 'router-child', { role: 'auxiliary', trigger: 'route' }).role, 'auxiliary');
  assert.equal(resolveRuntimeSession(rt, 'root', { role: 'main' }).role, 'main');
  const ws = identity.workspace; const c = createCostControl({ root: base }); c.setPolicy(ws, { runMaxTokens: 100 });
  c.recordUsage(ws, { ...identity, trigger: 'reuse', usage: { inputTokens: 70, outputTokens: 31 } });
  const summary = c.summary(ws, []);
  assert.equal(summary.byRole.worker.tokens, 101); assert.equal(summary.auxiliary.spent, 0);
  assert.equal(summary.auxiliary.calls, 0); assert.equal(c.load(ws).laneTotals['l-3'].tokens, 101);
  const stop = c.checkLane(ws, { id: 'l-3', status: 'running', runCount: 4, startedAt: new Date().toISOString() });
  assert.equal(stop.kind, 'runTokens'); assert.equal(stop.used, 101); assert.equal(stop.limit, 100);
  c.recordUsage(ws, { role: 'unexpected-future-role', usage: { totalTokens: 17 } });
  assert.equal(c.summary(ws, []).auxiliary.spent, 0, 'unknown roles do not consume or block auxiliary budget');
  assert.equal(c.summary(ws, []).byRole.unattributed.tokens, 17);
});

test('persisted misattributed usage is repaired in place: original tokens kept, auxiliary released, worker hard budget restored, backup exclusive and rerun idempotent', (t) => {
  const base = temp(t); const stateRoot = join(base, 'states'); mkdirSync(stateRoot);
  const workspacePath = join(base, 'project'); const ws = { key: workspaceKey(workspacePath), path: workspacePath }; const child = 'actual-worker-session';
  writeFileSync(join(stateRoot, 'project.json'), JSON.stringify({ workspace: workspacePath, lanes: [{ id: 'l-3', ownerSessionId: child, status: 'done', runCount: 2, reuseCount: 1, route: { provider: 'p', model: 'm', reasoningEffort: 'high' } }] }));
  const c = createCostControl({ root: stateRoot }); c.setPolicy(ws, { auxMaxTokensPerDay: 800, runMaxTokens: 500 });
  c.recordUsage(ws, { role: 'auxiliary', trigger: 'reuse', sessionId: child, runCount: 2, usage: { inputTokens: 100, cacheReadTokens: 400, outputTokens: 50, totalTokens: 550 } });
  c.recordUsage(ws, { role: 'auxiliary', trigger: 'update-wake', sessionId: child, runCount: 2, usage: { totalTokens: 550 } });
  c.recordUsage(ws, { role: 'auxiliary', trigger: 'plan_review', usage: { totalTokens: 90 } });
  c.recordUsage(ws, { role: 'auxiliary', trigger: 'reuse', sessionId: 'not-a-persisted-owner', usage: { totalTokens: 80 } });
  c.recordUsage(ws, { role: 'worker', laneId: 'l-3', trigger: 'activation', sessionId: child, runCount: 2, usage: { totalTokens: 20 } });
  assert.equal(c.summary(ws, []).auxiliary.spent, 1270); const before = readFileSync(c.fileOf(ws));
  const repaired = reconcilePersistedOwnership(c, stateRoot); assert.equal(repaired.rowsRepaired, 2); assert.equal(repaired.backups.length, 1);
  const after = c.load(ws); assert.equal(c.summary(ws, []).auxiliary.spent, 170, 'only the two confirmed worker rows leave auxiliary');
  assert.equal(after.aux.calls, 2); assert.equal(after.laneTotals['l-3'].tokens, 1120); assert.equal(after.laneTotals['l-3'].calls, 3);
  const claimed = after.rows.filter((r) => r.role === 'worker' && r.sessionId === child); assert.equal(claimed.length, 3);
  for (const r of claimed.slice(0, 2)) { assert.equal(r.laneId, 'l-3'); assert.equal(r.trigger === 'reuse' ? r.total : 550, 550); assert.deepEqual([r.provider, r.model, r.effort], ['p', 'm', 'high']); }
  assert.equal(claimed[0].usage.cacheReadTokens, 400); assert.equal(claimed[0].usage.outputTokens, 50);
  assert.equal(after.rows.filter((r) => r.trigger === 'plan_review' || r.sessionId === 'not-a-persisted-owner').every((r) => r.role === 'auxiliary'), true);
  const stop = c.checkLane(ws, { id: 'l-3', status: 'running', runCount: 2, startedAt: new Date().toISOString() }); assert.equal(stop.kind, 'runTokens'); assert.equal(stop.used, 1120);
  const first = readFileSync(c.fileOf(ws)); assert.deepEqual(Buffer.from(readFileSync(repaired.backups[0])), before);
  const again = reconcilePersistedOwnership(c, stateRoot); assert.equal(again.rowsRepaired, 0); assert.equal(again.workspaces, 0); assert.deepEqual(Buffer.from(readFileSync(c.fileOf(ws))), first); assert.deepEqual(Buffer.from(readFileSync(repaired.backups[0])), before);
});

test('legacy missing-workspace employee rows move out of unknown into the real workspace; unrelated auxiliary rows stay put', (t) => {
  const base = temp(t); const stateRoot = join(base, 'states'); mkdirSync(stateRoot); const workspacePath = join(base, 'suite');
  const child = 'owner-child'; writeFileSync(join(stateRoot, 'state.json'), JSON.stringify({ workspace: workspacePath, lanes: [{ id: 'l-3', ownerSessionId: child, runCount: 2, route: null }] }));
  const c = createCostControl({ root: stateRoot }); const ws = { key: workspaceKey(workspacePath), path: workspacePath }; const unknown = { key: 'unknown' };
  c.recordUsage(unknown, { role: 'auxiliary', trigger: 'reuse', sessionId: child, runCount: 2, usage: { inputTokens: 80, cacheReadTokens: 180, outputTokens: 40, totalTokens: 300 } });
  c.recordUsage(ws, { role: 'auxiliary', trigger: 'plan_review', usage: { totalTokens: 90 } });
  const repaired = reconcilePersistedOwnership(c, stateRoot); assert.equal(repaired.rowsRepaired, 1); assert.equal(repaired.movedAcrossLedgers, 1); assert.equal(repaired.workspaces, 2);
  const source = c.load(unknown); const dest = c.load(ws); assert.equal(source.rows.length, 0); assert.equal(source.aux.spent, 0); assert.equal(source.aux.calls, 0);
  assert.deepEqual(dest.laneTotals['l-3'], { tokens: 300, calls: 1 }); assert.equal(c.summary(ws, []).auxiliary.spent, 90);
  const moved = dest.rows.find((r) => r.sessionId === child); assert.equal(moved.role, 'worker'); assert.equal(moved.laneId, 'l-3'); assert.deepEqual(moved.usage, { inputTokens: 80, outputTokens: 40, cacheReadTokens: 180, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 300 });
  assert.equal(reconcilePersistedOwnership(c, stateRoot).rowsRepaired, 0); assert.equal(c.load(ws).rows.length, dest.rows.length);
});

test('cost usage: cache, uncached input and output are kept separate; reasoning is diagnostic only', () => {
  const u = normalizeUsage({ inputTokens: 100, outputTokens: 30, cacheReadTokens: 900, cacheWriteTokens: 70, reasoningTokens: 20, totalTokens: 5 });
  assert.deepEqual(u, { inputTokens: 100, outputTokens: 30, cacheReadTokens: 900, cacheWriteTokens: 70, reasoningTokens: 20, totalTokens: 1100 });
  assert.equal(normalizeUsage({ inputTokens: -4, outputTokens: NaN, totalTokens: 'bad' }).totalTokens, 0);
  assert.equal(normalizeUsage(null).totalTokens, 0);
  assert.ok(Object.isFrozen(DEFAULT_COST_POLICY));
  assert.throws(() => normalizeCostPolicy({ freeTokens: 1 }), code('COST_POLICY_INVALID'));
  assert.throws(() => normalizeCostPolicy({ runMaxTokens: 0 }), code('COST_POLICY_INVALID'));
  assert.throws(() => normalizeCostPolicy({ enabled: 'yes' }), code('COST_POLICY_INVALID'));
  assert.equal(normalizeCostPolicy({ runMaxTokens: 55 }).runMaxSteps, DEFAULT_COST_POLICY.runMaxSteps);
  assert.throws(() => normalizeGrant({ runTokens: -1 }), code('COST_GRANT_INVALID'));
  assert.ok(estimateInputTokens('一'.repeat(22)) > 0);
});

test('stable prefix: same-role workers share the full role and collaboration prefix without task-specific text', () => {
  const task = (id, title, brief, role = 'implementer') => ({ id, title, text: '原始目标 ' + brief, brief, role, runCount: 1, checkpoint: null,
    acceptance: '不同任务验收 ' + title, acceptanceItems: [], requirementIds: ['r-' + id], specVersion: 'spec-' + id, updates: [], contextMode: 'auto', assignmentHistory: [] });
  const a = workerPrompt(task('l-a', 'TITLE-ALPHA', 'BRIEF-ALPHA-UNIQUE'), { path: 'C:/ws/alpha' }, { policy: {} });
  const b = workerPrompt(task('l-b', 'TITLE-BETA', 'BRIEF-BETA-UNIQUE'), { path: 'C:/ws/beta' }, { policy: {} });
  const boundary = (text) => text.indexOf('你是共驾台为工作区');
  assert.ok(boundary(a) > 0 && boundary(b) > 0);
  const prefixA = a.slice(0, boundary(a));
  const prefixB = b.slice(0, boundary(b));
  assert.equal(prefixA, prefixB, 'task material, workspace, counters and acceptance stay outside the cacheable prefix');
  assert.equal(a.startsWith(rolePromptBlock('implementer')), true);
  assert.match(prefixA, /固定协作约定/);
  assert.equal(prefixA.includes('BRIEF-ALPHA-UNIQUE'), false);
  const tester = workerPrompt(task('l-c', 'TITLE-ALPHA', 'BRIEF-ALPHA-UNIQUE', 'tester'), { path: 'C:/ws/alpha' }, { policy: {} });
  assert.equal(tester.startsWith(rolePromptBlock('tester')), true);
  assert.notEqual(tester.slice(0, boundary(tester)), prefixA, 'role contracts do not silently share the wrong duties');
  assert.ok(tester.includes('BRIEF-ALPHA-UNIQUE'), 'task intent remains in the dynamic tail');
});

test('budget limits are hard at the boundary and grants add capacity without resetting usage', () => {
  const now = Date.parse('2026-12-25T12:00:00.000Z');
  const lane = { runCount: 2, startedAt: new Date(now - 1000).toISOString() };
  const verdict = (run, task = {}, grants = {}, policy = DEFAULT_COST_POLICY, at = now) => evaluateBudget({ policy, lane, run, task, grants, now: at });
  assert.equal(verdict({ tokens: 3_000_000, steps: 150, toolCalls: 400 }), null);
  assert.equal(verdict({ tokens: 3_000_001 }).kind, 'runTokens');
  assert.equal(verdict({ tokens: 10 }, { tokens: 20_000_001 }).kind, 'taskTokens');
  assert.equal(verdict({ steps: 151 }).kind, 'steps');
  assert.equal(verdict({ toolCalls: 401 }).kind, 'toolCalls');
  assert.equal(verdict({}, {}, {}, DEFAULT_COST_POLICY, now + 45 * 60_000).kind, 'wallMs');
  assert.equal(verdict({}, { wallMs: 8 * 60 * 60_000 + 1 }).kind, 'taskWallMs');
  assert.equal(verdict({ tokens: 9_000_000 }, {}, {}, { ...DEFAULT_COST_POLICY, enabled: false }), null);
  const g = addBudgetGrant(addBudgetGrant(undefined, { addTokens: 1_000_000, addToolCalls: 100, addSteps: 25, addWallMs: 60_000 }), { addTokens: 500_000 });
  assert.deepEqual(g, { runTokens: 1_500_000, taskTokens: 1_500_000, steps: 25, toolCalls: 100, runWallMs: 60_000, taskWallMs: 60_000 });
  const eff = effectiveBudget(DEFAULT_COST_POLICY, g);
  assert.equal(eff.runMaxTokens, 4_500_000);
  assert.equal(verdict({ tokens: 4_000_000 }, {}, g), null);
  assert.equal(verdict({ tokens: 4_500_001 }, {}, g).kind, 'runTokens');
  assert.equal(verdict({ toolCalls: 500 }, {}, g), null);
  assert.equal(verdict({ toolCalls: 501 }, {}, g).kind, 'toolCalls');
  assert.equal(verdict({ steps: 175 }, {}, g), null);
  assert.equal(verdict({ steps: 176 }, {}, g).kind, 'steps');
  assert.throws(() => addBudgetGrant(g, { runTokens: 1 }), code('COST_GRANT_INVALID'));
  assert.equal(budgetLabel({ kind: 'runTokens' }), '本轮 Token');
});

test('budget runway warns once a round is 75% used, favors the tightest limit, and never replaces the hard verdict', () => {
  const now = Date.parse('2026-12-25T20:00:00.000Z');
  const lane = { runCount: 3, startedAt: new Date(now - 60_000).toISOString() };
  const runway = (run, extras = {}) => budgetRunway({ policy: DEFAULT_COST_POLICY, lane, run, now, ...extras });
  assert.equal(BUDGET_CONVERGE_RATIO, 0.75);
  assert.equal(runway({ tokens: 2_249_999, steps: 112, toolCalls: 299, wallMs: 0 }), null, 'below the warning window stays silent');
  const first = runway({ tokens: 2_250_000 });
  assert.deepEqual({ kind: first.kind, used: first.used, limit: first.limit, runCount: first.runCount }, { kind: 'runTokens', used: 2_250_000, limit: 3_000_000, runCount: 3 });
  assert.equal(first.at, new Date(now).toISOString());
  assert.equal(first.ratio, 0.75);
  assert.equal(runway({ tokens: 3_000_000 }).kind, 'runTokens', 'the limit itself still has no overrun and can be warned');
  assert.equal(runway({ tokens: 3_000_001 }), null, 'over-limit belongs to the existing hard stop only');
  assert.equal(runway({ steps: 113 }).kind, 'steps');
  assert.equal(runway({ toolCalls: 300 }).kind, 'toolCalls');
  assert.equal(runway({}, { now: now + 33 * 60_000 }).kind, 'wallMs', '34 minutes of a 45-minute limit is in the window');
  assert.equal(runway({}, { now: now + 32 * 60_000 }), null);
  assert.equal(runway({ tokens: 2_700_000, steps: 150 }).kind, 'steps', 'the highest share is the useful signal');
  const raised = runway({ tokens: 3_100_000 }, { grants: { runTokens: 1_000_000 } });
  assert.deepEqual([raised.kind, raised.used, raised.limit], ['runTokens', 3_100_000, 4_000_000], 'grant changes the limit without hiding the warning');
  const granted = runway({ tokens: 3_000_000 }, { grants: { runTokens: 1_000_000 } });
  assert.deepEqual([granted.kind, granted.used, granted.limit], ['runTokens', 3_000_000, 4_000_000]);
  assert.equal(runway({ tokens: 2_990_000 }, { grants: { runTokens: 1_000_000 } }), null);
  assert.equal(runway({ tokens: 3_000_000 }, { policy: { ...DEFAULT_COST_POLICY, enabled: false } }), null);
  assert.deepEqual(DEFAULT_COST_POLICY.runMaxTokens, 3_000_000, 'warning ratio is not a budget change');
});

test('local accounting persists per role, lane and round; tool duplicates do not reset on interleaving', async (t) => {
  const root = temp(t);
  const now = new Date(2026, 11, 25, 23, 30, 0);
  const ws = { key: 'workspace-A', path: join(root, 'A') };
  const c = createCostControl({ root, now: () => now });
  c.recordUsage(ws, { role: 'main', trigger: 'user', sessionId: 'main', usage: { inputTokens: 100, outputTokens: 30, cacheReadTokens: 20 } });
  c.recordUsage(ws, { role: 'worker', trigger: 'activation', laneId: 'l-7', runCount: 1, sessionId: 'child-old', provider: 'p', model: 'm', effort: 'high', usage: { inputTokens: 200, outputTokens: 40, cacheReadTokens: 900 } });
  c.recordUsage(ws, { role: 'worker', trigger: 'activation', laneId: 'l-7', runCount: 2, sessionId: 'child-new', usage: { inputTokens: 70, outputTokens: 10, cacheWriteTokens: 30 } });
  c.recordUsage(ws, { role: 'auxiliary', trigger: 'plan_review', usage: { inputTokens: 50, outputTokens: 7 } });
  c.recordUsage(ws, { role: 'worker', trigger: 'old', laneId: 'l-7', runCount: 1, at: new Date(now.getTime() - 24 * 60 * 60_000).toISOString(), usage: { totalTokens: 9999 } });
  const same = c.noteToolCall(ws, { laneId: 'l-7', runCount: 2, name: 'read', args: { path: 'a' } });
  c.noteToolCall(ws, { laneId: 'l-7', runCount: 2, name: 'read', args: { path: 'b' } });
  const dup = c.noteToolCall(ws, { laneId: 'l-7', runCount: 2, name: 'read', args: { path: 'a' } });
  assert.equal(same.identical, 1); assert.equal(dup.identical, 2); assert.equal(dup.calls, 3);
  assert.equal(c.noteToolCall(ws, { laneId: 'l-7', runCount: 1, name: 'read', args: { path: 'a' } }).identical, 1);
  assert.equal(c.runStats(ws, 'l-7', 1).tokens, 9999 + 1140);
  assert.equal(c.runStats(ws, 'l-7', 2).tokens, 110);
  assert.equal(c.runStats(ws, 'l-7', 2).toolCalls, 3);
  assert.equal(c.taskStats(ws, 'l-7').tokens, 11249);
  c.grantBudget(ws, 'l-7', { addTokens: 5 });
  assert.equal(c.taskStats(ws, 'l-7').tokens, 11249, 'grant must not reset observed usage');
  c.setPolicy(ws, { runMaxTokens: 123456 });
  const reloaded = createCostControl({ root, now: () => now });
  assert.equal(reloaded.getPolicy(ws).runMaxTokens, 123456);
  assert.equal(reloaded.getPolicy(ws).taskMaxTokens, DEFAULT_COST_POLICY.taskMaxTokens);
  assert.equal(reloaded.runStats(ws, 'l-7', 2).toolCalls, 3);
  assert.deepEqual(reloaded.load(ws).grants['l-7'].runTokens, 5);
  const state = reloaded.load(ws);
  const lanes = [{ id: 'l-7', title: 'sample', status: 'running', role: 'tester', route: null, runCount: 2, startedAt: new Date(now.getTime() - 1000).toISOString() }];
  const sum = reloaded.summary(ws, lanes);
  assert.equal(sum.source, 'local-observed-usage-not-vendor-invoice');
  assert.equal(sum.totals.tokens, 150 + 1140 + 110 + 57);
  assert.equal(sum.totals.cacheReadTokens, 920);
  assert.equal(sum.totals.outputTokens, 87);
  assert.equal(sum.byRole.main.tokens, 150); assert.equal(sum.byRole.worker.tokens, 1250);
  assert.equal(sum.byLane[0].roundTokens, 110); assert.equal(sum.byLane[0].roundSteps, 1);
  assert.equal(sum.byLane[0].budget.runMaxTokens, 123456 + 5);
  assert.equal(sum.auxiliary.spent, 57);
  assert.equal(state.rows.length, 5);
  assert.equal(reloaded.checkLane(ws, lanes[0]), null);
  reloaded.setPolicy(ws, { runMaxTokens: 100 });
  const stopped = reloaded.checkLane(ws, lanes[0]);
  assert.equal(stopped.kind, 'runTokens'); assert.equal(stopped.used, 110); assert.equal(stopped.limit, 105); assert.equal(stopped.runCount, 2);
});

test('auxiliary reservations are atomic; actuals and conservative failures are accounted separately', (t) => {
  const root = temp(t);
  const now = new Date(2026, 11, 25, 12, 0, 0);
  const ws = { key: 'ws-aux', path: join(root, 'aux') };
  const c = createCostControl({ root, now: () => now });
  const input = '需要校订的原话与上下文';
  const reserve = estimateInputTokens(input) + 1200;
  c.setPolicy(ws, { auxMaxTokensPerDay: reserve * 2 });
  const r1 = c.reserveAux(ws, { kind: 'plan_review', input, maxTokens: 1200 });
  const r2 = c.reserveAux(ws, { kind: 'plan_review', input, maxTokens: 1200 });
  assert.throws(() => c.reserveAux(ws, { kind: 'plan_review', input, maxTokens: 1200 }), code('COST_GUARD_AUX_BUDGET'));
  assert.equal(c.auxStatus(ws).reserved, reserve * 2);
  const s1 = c.settleAux(ws, { reservationId: r1, ok: true, usage: { inputTokens: 80, outputTokens: 20 } });
  assert.deepEqual(s1, { amount: 100, estimated: false });
  assert.equal(c.settleAux(ws, { reservationId: r1, ok: true }), null, 'double settlement never charges again');
  const s2 = c.settleAux(ws, { reservationId: r2, ok: false, error: new Error('timeout without usage') });
  assert.deepEqual(s2, { amount: reserve, estimated: true });
  const a = c.auxStatus(ws);
  assert.equal(a.reserved, 0); assert.equal(a.spent, 100 + reserve); assert.equal(a.calls, 2); assert.equal(a.estimated, reserve);
  assert.equal(a.remaining, reserve - 100);
  c.setPolicy(ws, { auxMaxTokensPerDay: 1_000_000 });
  const rr = c.reserveAux(ws, { kind: 'route', input, maxTokens: 0 });
  c.releaseAux(ws, rr);
  assert.equal(c.auxStatus(ws).spent, 100 + reserve, 'router release only frees reservation');
  c.recordUsage(ws, { role: 'router', trigger: 'route', usage: { inputTokens: 40, outputTokens: 10 } });
  assert.equal(c.auxStatus(ws).spent, 150 + reserve);
});

test('idempotent auxiliary calls share in-flight work, cache only success, and count saved calls', async (t) => {
  const root = temp(t); const ws = { key: 'ws-once', path: join(root, 'ws') };
  const c = createCostControl({ root, now: () => new Date(2026, 11, 25, 12, 0, 0) });
  let calls = 0; let release; const gate = new Promise((r) => { release = r; });
  const run = async () => { calls += 1; await gate; return { corrections: ['x'] }; };
  const key = c.auxKey({ kind: 'plan_review', raw: 'r', context: 'ctx', selection: { provider: 'p', model: 'm', reasoningEffort: 'high' }, maxTokens: 1200 });
  assert.notEqual(key, c.auxKey({ kind: 'plan_review', raw: 'r2', context: 'ctx', selection: { provider: 'p', model: 'm', reasoningEffort: 'high' }, maxTokens: 1200 }));
  const p1 = c.once(ws, key, run); const p2 = c.once(ws, key, run); release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(calls, 1); assert.deepEqual(r1.value, { corrections: ['x'] }); assert.deepEqual(r2.value, r1.value);
  assert.equal(r1.cached, false); assert.equal(r2.cached, false); assert.equal(r2.shared, true);
  const r3 = await c.once(ws, key, run); assert.equal(r3.cached, true); assert.equal(calls, 1);
  assert.equal(c.auxStatus(ws).saved, 1);
  let failed = 0; await assert.rejects(c.once(ws, 'bad-key', async () => { failed += 1; throw new Error('provider down'); }));
  const retry = await c.once(ws, 'bad-key', async () => { failed += 1; return 'ok'; });
  assert.equal(retry.cached, false); assert.equal(retry.value, 'ok'); assert.equal(failed, 2, 'failure is never cached');
  const forced = await c.once(ws, key, async () => ({ corrections: ['fresh'] }), { cache: false });
  assert.equal(forced.cached, false); assert.deepEqual(forced.value, { corrections: ['fresh'] }); assert.equal(calls, 1);
  const old = await c.once(ws, key, async () => { throw new Error('must not execute'); });
  assert.equal(old.cached, true); assert.deepEqual(old.value, { corrections: ['x'] }, 'cache:false does not overwrite successful cache');
});

test('task routing is strict: explicit options only, presets per workspace, no silent truncation or downgrade', (t) => {
  const root = temp(t); const ws = { key: 'ws-route', path: join(root, 'ws') };
  const c = createCostControl({ root });
  assert.equal(resolveRoute(undefined), null); assert.equal(resolveRoute({}), null); assert.equal(resolveRoute({ preset: 'inherit' }), null);
  const raw = { provider: '  vendor-a  ', model: ' model-b ', reasoningEffort: 'high', maxTokens: 4096 };
  assert.equal(resolveRoute(raw).provider, 'vendor-a');
  assert.deepEqual(agentOptionsForRoute({ provider: 'p', model: 'm' }), { provider: 'p', model: 'm' });
  assert.equal(agentOptionsForRoute(null), undefined);
  for (const bad of [null, [], 'p/m', { provider: 'p' }, { model: 'm' }, { provider: 'p', model: 'm', temperature: 0 }, { provider: 'p', model: 'm', reasoningEffort: '' }, { provider: 'p', model: 'm', maxTokens: 0 }, { provider: 'p', model: 'm', maxTokens: 1.5 }, { provider: 'p', model: 'm', maxTokens: 1_000_001 }, { provider: 'p', model: 'm', preset: 'standard' }, { provider: 'p'.repeat(121), model: 'm' }, { provider: '  ', model: 'm' }]) {
    if (bad === null) continue; assert.throws(() => resolveRoute(bad), code('ROUTE_INVALID'));
  }
  assert.throws(() => resolveRoute(123), code('ROUTE_INVALID'));
  assert.throws(() => resolveRoute({ preset: 'standard' }), code('ROUTE_PRESET_MISSING'));
  assert.equal(validatePresetName('standard'), 'standard');
  assert.throws(() => validatePresetName('inherit'), code('ROUTE_PRESET_INVALID'));
  assert.throws(() => validatePresetName('Bad Name'), code('ROUTE_PRESET_INVALID'));
  c.setPreset(ws, 'standard', { provider: 'p', model: 'm', reasoningEffort: 'medium', maxTokens: 8192 });
  assert.deepEqual(resolveRoute({ preset: 'standard' }, c.getPresets(ws)), { provider: 'p', model: 'm', reasoningEffort: 'medium', maxTokens: 8192 });
  assert.deepEqual(resolveRoute({ preset: 'standard' }, createCostControl({ root }).getPresets(ws)), resolveRoute({ provider: 'p', model: 'm', reasoningEffort: 'medium', maxTokens: 8192 }));
  assert.throws(() => c.setPreset(ws, 'inherit', { provider: 'p', model: 'm' }), code('ROUTE_PRESET_INVALID'));
  assert.throws(() => c.setPreset(ws, 'empty', { preset: 'standard' }), code('ROUTE_INVALID'));
  c.deletePreset(ws, 'standard'); assert.throws(() => resolveRoute({ preset: 'standard' }, c.getPresets(ws)), code('ROUTE_PRESET_MISSING'));
  const p = { provider: 'p', model: 'm', reasoningEffort: 'high' }; const q = { model: 'm', provider: 'p', reasoningEffort: 'high' };
  assert.equal(sameRoute(p, q), true); assert.equal(sameRoute(p, { ...p, reasoningEffort: 'low' }), false);
  assert.equal(describeRoute(p).includes('effort=high'), true);
});

test('context mode defaults to a fresh slice for any completed run; explicit warm and changed role/route policies stay intact', () => {
  const lane = { role: 'generalist', route: null, runCount: 1, reuseCount: 0 };
  assert.equal(chooseContextMode({ lane }), 'fresh', 'auto never resends a finished task just because prior usage rows are missing');
  assert.equal(chooseContextMode({ lane, runTokens: 0 }), 'fresh');
  assert.equal(chooseContextMode({ lane, policy: { runMaxTokens: 100 }, runTokens: 79 }), 'fresh');
  assert.equal(chooseContextMode({ lane, policy: { runMaxTokens: 100 }, runTokens: 80 }), 'fresh');
  assert.equal(chooseContextMode({ lane: { ...lane, runCount: 2 } }), 'fresh');
  assert.equal(chooseContextMode({ lane: { ...lane, reuseCount: 2 } }), 'fresh');
  assert.equal(chooseContextMode({ lane, requestedRole: 'tester' }), 'fresh');
  assert.throws(() => chooseContextMode({ lane, requestedRole: 'tester', mode: 'warm' }), code('ROUTE_WARM_CONFLICT'));
  assert.equal(chooseContextMode({ lane, requestedRole: 'generalist', mode: 'warm' }), 'warm');
  assert.equal(chooseContextMode({ lane: { role: 'generalist', route: null, runCount: 0 }, mode: 'auto' }), 'warm', 'the first run has no prior chat to repeat');
  const route = { provider: 'p', model: 'm' };
  assert.equal(chooseContextMode({ lane, requestedRoute: route }), 'fresh');
  assert.throws(() => chooseContextMode({ lane, requestedRoute: route, mode: 'warm' }), code('ROUTE_WARM_CONFLICT'));
  assert.equal(chooseContextMode({ lane: { ...lane, route }, requestedRoute: { model: 'm', provider: 'p' }, mode: 'warm' }), 'warm');
  assert.equal(chooseContextMode({ lane, mode: 'fresh' }), 'fresh');
  assert.throws(() => chooseContextMode({ lane, mode: 'cheap' }), code('ROUTE_INVALID'));
});

test('worker role templates are versioned, stable and fall back without changing the assigned role', () => {
  assert.deepEqual([...ROLE_NAMES], ['generalist', 'implementer', 'tester', 'reviewer', 'researcher', 'integrator']);
  assert.equal(rolePromptBlock('tester'), roleTemplate('tester'));
  assert.match(roleTemplate('tester'), /稳定职责模板 tester · v1/);
  assert.equal(rolePromptBlock('tester'), rolePromptBlock('tester'));
  assert.equal(normalizeRole(undefined), 'generalist'); assert.equal(normalizeRole('', 'tester'), 'tester');
  assert.equal(normalizeRole('reviewer'), 'reviewer'); assert.throws(() => normalizeRole('superadmin'), code('ROLE_INVALID'));
  assert.equal(defaultRoleForLane({ kind: 'integration' }), 'integrator'); assert.equal(defaultRoleForLane({ kind: 'work', role: 'implementer' }), 'implementer');
});

test('deterministic verify gate: success cached, failure stays failure, source edit invalidates, force reruns, full logs available', (t) => {
  const base = temp(t, 'codrive-gate-'); const ws = join(base, 'work space'); const cacheRoot = join(base, 'cache');
  mkdirSync(ws); writeFileSync(join(ws, 'src.txt'), 'version-1', 'utf8');
  const counter = join(base, 'counter.txt').replace(/\\/g, '/');
  const script = "const fs=require('fs');const p='" + counter + "';let n=0;try{n=+fs.readFileSync(p,'utf8')}catch{};fs.writeFileSync(p,String(n+1));console.log('RUN-' + n);";
  const command = 'node -e "' + script + '"';
  const gate = createVerifyGate({ cacheRoot });
  const count = () => existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;
  const a = gate.run({ workspacePath: ws, command });
  assert.equal(a.ok, true); assert.equal(a.cached, false); assert.equal(a.exitCode, 0); assert.match(a.summary, /RUN-0/); assert.equal(count(), 1);
  assert.ok(existsSync(a.logPath)); assert.match(readFileSync(a.logPath, 'utf8'), /RUN-0/);
  const b = gate.run({ workspacePath: ws, command });
  assert.equal(b.cached, true); assert.equal(b.ok, true); assert.equal(b.at, a.at); assert.equal(count(), 1, 'unchanged successful input must not execute again');
  writeFileSync(join(ws, 'src.txt'), 'version-2', 'utf8');
  const c = gate.run({ workspacePath: ws, command }); assert.equal(c.cached, false); assert.match(c.summary, /RUN-1/); assert.equal(count(), 2); assert.notEqual(c.key, a.key);
  const d = gate.run({ workspacePath: ws, command, force: true }); assert.equal(d.cached, false); assert.match(d.summary, /RUN-2/); assert.equal(count(), 3); assert.equal(d.key, c.key);
  const before = fingerprintSource(ws); writeFileSync(join(ws, 'src.txt'), 'version-3', 'utf8'); assert.notEqual(fingerprintSource(ws).digest, before.digest);
  const bad = gate.run({ workspacePath: ws, command: "node -e " + '"' + "process.stderr.write('EXPECTED-FAIL');process.exit(7)" + '"' });
  assert.equal(bad.ok, false); assert.equal(bad.exitCode, 7); assert.equal(bad.cached, false); assert.match(bad.summary, /EXPECTED-FAIL/); assert.match(formatGateResult(bad), /^FAIL/);
  assert.match(readFileSync(bad.logPath, 'utf8'), /EXPECTED-FAIL/);
  const badAgain = gate.run({ workspacePath: ws, command: bad.command }); assert.equal(badAgain.ok, false); assert.equal(badAgain.cached, true); assert.equal(badAgain.at, bad.at);
  assert.match(formatGateResult(badAgain), /同输入上次失败/);
  const bounded = summarizeOutput('A'.repeat(5000) + '\nTAIL', '', 100); assert.ok(bounded.length < 180); assert.match(bounded, /TAIL/); assert.match(bounded, /完整输出见日志/);
});
