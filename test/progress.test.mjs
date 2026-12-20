import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyProgress,
  normalizeProgress,
  progressCounts,
  renderProgress,
  reviewProgress,
  ProgressError,
} from '../lib/progress.js';
import { CoDriveError, createStore, resolveWorkspace } from '../lib/core.js';

const AGENT = { role: 'agent', name: '助手' };
const USER = { role: 'human', name: '用户' };
const AT = '2026-12-19T08:00:00.000Z';
const nextAt = () => '2026-12-19T08:00:01.000Z';
const changes = (fn) => assert.throws(fn, (error) => {
  assert.ok(error instanceof ProgressError || error instanceof CoDriveError);
  return true;
});
const code = (expected) => (error) => error.code === expected;

test('progress: completion is evidence-backed self-report; only a human can verify, edit or reopen', () => {
  const planned = applyProgress(null, {
    action: 'plan',
    title: '发布 v0.22',
    steps: [{ title: '实现进度面板' }, { id: 'tests', title: '补齐验收测试', detail: '包含无头浏览器验收' }],
  }, { by: AGENT, at: AT, planId: 'plan' });
  assert.equal(planned.progress.id, 'plan');
  assert.deepEqual(planned.progress.steps.map((step) => step.id), ['p1', 'tests']);
  assert.equal(planned.progress.steps[0].title, '实现进度面板');

  let result = applyProgress(planned.progress, { action: 'start', stepId: 'p1' }, { by: AGENT, at: AT, planId: 'plan' });
  assert.equal(result.progress.steps[0].status, 'in_progress');

  assert.throws(
    () => applyProgress(result.progress, { action: 'complete', stepId: 'p1' }, { by: AGENT, at: AT, planId: 'plan' }),
    code('EMPTY_FIELD'),
  );
  assert.throws(
    () => reviewProgress(result.progress, { stepId: 'p1', verdict: 'verified' }, { by: AGENT, at: AT }),
    code('HUMAN_ONLY'),
  );
  result = applyProgress(result.progress, { action: 'complete', stepId: 'p1', evidence: 'npm test 全部通过' }, { by: AGENT, at: AT, planId: 'plan' });
  assert.equal(result.progress.steps[0].status, 'needs_review');
  assert.equal(result.progress.steps[0].evidence, 'npm test 全部通过');
  assert.equal(result.progress.steps[0].evidenceBy.role, 'agent');
  assert.equal(result.progress.steps[0].evidenceBy.name, '助手');
  assert.equal(result.progress.steps[0].verifiedAt, undefined);

  const snapshot = JSON.stringify(result.progress);
  assert.throws(
    () => applyProgress(result.progress, { action: 'update', stepId: 'p1', status: 'verified' }, { by: AGENT, at: AT, planId: 'plan' }),
    code('HUMAN_ONLY'),
  );
  assert.equal(JSON.stringify(result.progress), snapshot, 'a refused agent edit must not mutate the plan');
  assert.equal(applyProgress(result.progress, { action: 'complete', stepId: 'p1', evidence: 'npm test 全部通过' }, { by: AGENT, at: AT, planId: 'plan' }).changed, false);

  const verified = reviewProgress(result.progress, { stepId: 'p1', verdict: 'verified', note: '已看实际输出' }, { by: USER, at: AT });
  assert.equal(verified.progress.steps[0].status, 'verified');
  assert.equal(verified.progress.steps[0].verifiedBy.role, 'human');
  assert.equal(verified.progress.steps[0].verifiedAt, AT);
  assert.equal(verified.progress.steps[0].verificationNote, '已看实际输出');
  assert.equal(verified.progress.steps[0].evidence, 'npm test 全部通过');
  assert.equal(verified.progress.history.at(-1).by.role, 'human');
  assert.throws(
    () => applyProgress(verified.progress, { action: 'update', stepId: 'p1', title: '助手替用户改写' }, { by: AGENT, at: AT, planId: 'plan' }),
    code('HUMAN_ONLY'),
  );

  const reopened = reviewProgress(verified.progress, { stepId: 'p1', verdict: 'reopen', note: '还需要补一项检查' }, { by: USER, at: nextAt() });
  const step = reopened.progress.steps[0];
  assert.equal(step.status, 'in_progress');
  assert.equal(step.verifiedAt, undefined);
  assert.equal(step.verifiedBy, undefined);
  assert.equal(step.verificationNote, undefined);
  assert.equal(step.evidence, undefined);
  assert.equal(reopened.progress.history.at(-1).by.role, 'human');
  assert.equal(reopened.progress.history.at(-1).to, 'in_progress');

  const again = applyProgress(reopened.progress, { action: 'complete', stepId: 'p1', evidence: '补跑检查后通过' }, { by: AGENT, at: nextAt(), planId: 'plan' });
  assert.equal(again.progress.steps[0].status, 'needs_review');
  assert.equal(again.progress.steps[0].evidence, '补跑检查后通过');
});

test('progress: planned transitions validate evidence, blockers and terminal states', () => {
  let { progress } = applyProgress(null, { action: 'plan', title: '验证边界', steps: [{ title: '检查' }] }, { by: AGENT, at: AT });
  assert.throws(() => applyProgress(progress, { action: 'plan', title: '另一个计划', steps: [{ title: 'x' }] }, { by: AGENT, at: AT }), code('PLAN_ACTIVE'));
  assert.throws(() => applyProgress(progress, { action: 'start', stepId: 'missing' }, { by: AGENT, at: AT }), code('NOT_FOUND'));
  assert.throws(() => applyProgress(progress, { action: 'finish', stepId: 'p1' }, { by: AGENT, at: AT }), code('INVALID_FIELD'));
  progress = applyProgress(progress, { action: 'start', stepId: 'p1' }, { by: AGENT, at: AT }).progress;
  assert.throws(() => applyProgress(progress, { action: 'update', stepId: 'p1', status: 'blocked' }, { by: AGENT, at: AT }), code('EMPTY_FIELD'));
  const blocked = applyProgress(progress, { action: 'update', stepId: 'p1', status: 'blocked', blockedReason: '等待真实设备' }, { by: AGENT, at: AT });
  assert.equal(blocked.progress.steps[0].status, 'blocked');
  assert.equal(blocked.progress.steps[0].blockedReason, '等待真实设备');
  assert.deepEqual(progressCounts(blocked.progress), { total: 1, pending: 0, in_progress: 0, needs_review: 0, verified: 0, blocked: 1, completed: false });
  assert.match(renderProgress(blocked.progress), /等待真实设备/);
  const cancelled = applyProgress(blocked.progress, { action: 'cancel', reason: '需求变更' }, { by: AGENT, at: AT });
  assert.equal(cancelled.progress.status, 'cancelled');
  assert.throws(() => applyProgress(cancelled.progress, { action: 'start', stepId: 'p1' }, { by: AGENT, at: AT }), code('PLAN_INACTIVE'));
  const redone = applyProgress(cancelled.progress, { action: 'plan', title: '新计划', steps: [{ title: '继续' }] }, { by: AGENT, at: AT });
  assert.equal(redone.progress.title, '新计划');
  assert.equal(redone.progress.steps[0].status, 'pending');
  assert.throws(
    () => applyProgress(null, { action: 'plan', title: '坏步骤', steps: [{ id: 'dup', title: 'a' }, { id: 'dup', title: 'b' }] }, { by: AGENT, at: AT }),
    code('INVALID_FIELD'),
  );
});

test('progress: persisted forged verification is downgraded unless a human review is recorded', () => {
  const forged = normalizeProgress({
    title: '伪造测试',
    steps: [{ id: 'a', title: '自授通过', status: 'verified', evidence: '自报', verifiedAt: AT, verifiedBy: { role: 'agent', name: '助手' } }],
  });
  assert.equal(forged.steps[0].status, 'needs_review');
  assert.equal(forged.steps[0].verifiedBy, undefined);
  assert.equal(forged.steps[0].verifiedAt, undefined);

  const unsigned = normalizeProgress({ title: '无签名', steps: [{ id: 'a', title: '自授通过', status: 'verified', evidence: '自报' }] });
  assert.equal(unsigned.steps[0].status, 'needs_review');
  const empty = normalizeProgress({ title: '无证据', steps: [{ id: 'a', title: '自授通过', status: 'verified' }] });
  assert.equal(empty.steps[0].status, 'in_progress');
  const genuine = normalizeProgress({
    title: '人工签名',
    steps: [{ id: 'a', title: '用户已核对', status: 'verified', evidence: '实测', verifiedAt: AT, verifiedBy: { role: 'human', name: '用户' } }],
  });
  assert.equal(genuine.steps[0].status, 'verified');
  assert.equal(genuine.steps[0].verifiedBy.role, 'human');
});

test('progress: cancelling a plan archives its steps instead of leaving stale pending work', () => {
  let { progress } = applyProgress(null, { action: 'plan', title: '旧施工清单', steps: [{ title: '实现' }, { title: '测试' }] }, { by: AGENT, at: AT });
  progress = applyProgress(progress, { action: 'complete', stepId: 'p1', evidence: '已运行测试' }, { by: AGENT, at: AT }).progress;
  const cancelled = applyProgress(progress, { action: 'cancel', reason: '已经发布，关闭旧清单' }, { by: AGENT, at: AT }).progress;
  const rendered = renderProgress(cancelled);
  assert.match(rendered, /旧施工清单.*已取消/);
  assert.match(rendered, /关闭原因：已经发布，关闭旧清单/);
  assert.match(rendered, /旧步骤仅留作历史记录，不再是待处理事项/);
  assert.doesNotMatch(rendered, /\[(?:pending|needs_review|in_progress|blocked)\]|已验证 \d+\/\d+|实现|测试/);
  assert.equal(cancelled.steps.length, 2, 'closing a plan archives its steps without deleting the audit history');
});

test('progress: store persists per workspace and enforces the same human-only boundary', () => {
  const base = mkdtempSync(join(tmpdir(), 'codrive-progress-'));
  const dirA = join(base, '甲');
  const dirB = join(base, '乙');
  mkdirSync(dirA);
  mkdirSync(dirB);
  const wsA = resolveWorkspace(dirA, []);
  const wsB = resolveWorkspace(dirB, []);
  const root = join(base, 'state');
  const store = createStore({ root });
  const planned = store.updateProgress(wsA, { action: 'plan', title: '持久化验证', steps: [{ title: '跑测试' }] }, AGENT);
  assert.equal(planned.changed, true);
  assert.equal(planned.progress.title, '持久化验证');
  assert.equal(store.load(wsB).progress, null);
  const reloaded = createStore({ root }).load(wsA);
  assert.equal(reloaded.progress.steps[0].id, 'p1');

  assert.throws(
    () => store.updateProgress(wsA, { action: 'update', stepId: 'p1', status: 'verified' }, AGENT),
    (error) => error instanceof CoDriveError && error.code === 'HUMAN_ONLY',
  );
  assert.throws(
    () => store.reviewProgress(wsA, { stepId: 'p1', verdict: 'verified' }, AGENT),
    (error) => error instanceof CoDriveError && error.code === 'HUMAN_ONLY',
  );
  store.updateProgress(wsA, { action: 'complete', stepId: 'p1', evidence: 'npm test：90 pass / 0 fail' }, AGENT);
  const changed = store.reviewProgress(wsA, { stepId: 'p1', verdict: 'verified', note: '已核对输出' }, USER);
  assert.equal(changed.changed, true);
  assert.equal(store.load(wsA).progress.steps[0].status, 'verified');
  assert.equal(store.load(wsA).progress.steps[0].verifiedBy.role, 'human');
  assert.equal(store.load(wsA).progress.history.at(-1).by.role, 'human');
  assert.equal(changes(() => store.reviewProgress(wsB, { stepId: 'p1', verdict: 'verified' }, USER)), undefined);
});
