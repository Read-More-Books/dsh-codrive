import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContinuity, deliveryGate, mightChangePlan, postReviewContext, postReviewSpecSummary, shouldSkipPlanReview, taskConflictReason } from '../lib/continuity.js';
import { normalizePlanReview, requestPlanReview } from '../lib/input-review.js';

test('trivial acknowledgements skip the background model call while plan-changing words still review', () => {
  for (const raw of ['好的', ' 好的！ ', 'OK', 'okay', '收到啦', '继续吧', '嗯嗯', '谢谢！', '']) {
    assert.equal(shouldSkipPlanReview(raw), true, JSON.stringify(raw));
  }
  for (const raw of ['取消旧计划', '停掉', '别做了', '改成 B', '好，但把按钮改成蓝色', '继续之前先回滚', 'thanks, now remove the export']) {
    assert.equal(shouldSkipPlanReview(raw), false, JSON.stringify(raw));
  }
});

test('post-review spec summary stays bounded and omits tombstones and redundant JSON noise', () => {
  const requirements = Array.from({ length: 25 }, (_, i) => ({
    id: `r-${i + 1}`,
    status: 'active',
    text: `有效需求 ${i + 1}：${'很长的说明'.repeat(40)}`,
    acceptance: '验收口径'.repeat(30),
    tombstoneText: '不应出现的旧记录',
  }));
  requirements.push({ id: 'r-old', status: 'removed', text: '已撤回', tombstoneText: '墓碑内容标记' });
  const spec = {
    id: 'spec-2', title: '测试设计', goals: ['目标 A'.repeat(80)], constraints: ['约束 B'.repeat(60)],
    requirements, assumptions: ['假设内容不应进入审校'], unknowns: ['未知内容不应进入审校'],
  };
  const summary = postReviewSpecSummary(spec);
  assert.ok(summary.length <= 2200, `summary should stay bounded, got ${summary.length}`);
  assert.match(summary, /有效需求/);
  assert.match(summary, /另有 1 项需求已撤回/);
  assert.doesNotMatch(summary, /墓碑内容标记|假设内容不应进入审校|未知内容不应进入审校|"status"/);
  assert.ok(summary.length < JSON.stringify(spec).length);
  assert.equal(postReviewSpecSummary(null), '（尚无活设计）');
});

test('post-send plan review only flags a concrete plan-changing conflict', async () => {
  const passed = normalizePlanReview('{"needsChoice":false,"summary":"补充细节，不改变计划"}');
  assert.equal(passed.needsChoice, false);
  assert.equal(passed.ambiguity, undefined);
  const unclear = normalizePlanReview('{"needsChoice":true,"summary":"可能冲突"}');
  assert.equal(unclear.needsChoice, false);
  const conflict = normalizePlanReview('```json\n{"needsChoice":true,"summary":"改变方向","question":"要停止旧计划吗？","detail":"用户要求取消。","planDifference":"从交付 A 改为 B"}\n```');
  assert.equal(conflict.needsChoice, true);
  assert.equal(conflict.ambiguity.planImpact, true);
  assert.equal(conflict.ambiguity.planDifference, '从交付 A 改为 B');
  const reply = await requestPlanReview({ context: '当前计划 A\n用户消息：改为 B', callModel: async () => '{"needsChoice":false,"summary":"一致"}' });
  assert.equal(reply.needsChoice, false);
  let attempts = 0;
  await assert.rejects(() => requestPlanReview({ callModel: async () => { attempts += 1; return 'not json'; } }), /没有返回 JSON|无法解析/);
  assert.equal(attempts, 2);
});

test('plan-change detector keeps ordinary messages out of the economical review path', () => {
  for (const raw of ['取消旧计划', '停止这个方向', '把按钮改为蓝色', '去掉登录页', '改成只做移动端', '撤回刚才需求']) {
    assert.equal(mightChangePlan(raw), true, raw);
  }
  for (const raw of ['请把登录页做得更好看', '顺便加一个测试', '现在进度怎么样？', '好的', '继续完善样式']) {
    assert.equal(mightChangePlan(raw), false, raw);
  }
});

test('on-demand integration gate and task conflict detection stay explicit', () => {
  const accepted = { id: 'l1', title: '工作', kind: 'work', status: 'done', verificationStatus: 'accepted' };
  assert.equal(deliveryGate({ lanes: [accepted] }).status, 'needs_integration');
  const relaxed = deliveryGate({ lanes: [accepted] }, { integrationMode: 'on_demand' });
  assert.equal(relaxed.status, 'verified');
  assert.equal(relaxed.evidenceReused, true);
  assert.equal(relaxed.integrationRequired, false);
  assert.equal(taskConflictReason({ lanes: [accepted] }), '');
  const conflict = taskConflictReason({ lanes: [
    { ...accepted, requirementIds: ['r-1'] },
    { id: 'l2', title: '另一任务', kind: 'work', status: 'running', verificationStatus: 'pending', requirementIds: ['r-1'] },
  ] });
  assert.match(conflict, /需求 r-1.*l1、l2/);
  assert.equal(taskConflictReason({ lanes: [
    { ...accepted, requirementIds: ['r-1'] },
    { ...accepted, id: 'l2', requirementIds: ['r-2'] },
  ] }), '');
});

test('plan review route override reaches llm.stream without touching the conversation selection', async () => {
  let seen = null;
  const llm = {
    stream(options) {
      seen = options;
      return (async function* () {
        yield { type: 'text-delta', text: '{"needsChoice":false,"summary":"一致"}' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const reply = await requestPlanReview({
    llm, selection: { provider: 'main-provider', model: 'main-model' },
    route: { provider: 'cheap', model: 'mini', maxTokens: 333, effort: 'off' },
    context: '当前计划 A',
  });
  assert.equal(reply.needsChoice, false);
  assert.deepEqual(
    { provider: seen.provider, model: seen.model, maxTokens: seen.maxTokens, reasoningEffort: seen.reasoningEffort },
    { provider: 'cheap', model: 'mini', maxTokens: 333, reasoningEffort: 'off' },
  );
});

test('post-send review ledger deduplicates messages, persists only real conflicts, and acknowledges without deleting', () => {
  const root = mkdtempSync(join(tmpdir(), 'codrive-continuity-'));
  try {
    const c = createContinuity({ root });
    const ws = { key: 'C:/demo', path: 'C:/demo' };
    const first = c.beginReview(ws, 'msg-1', '先取消旧计划');
    assert.equal(first.duplicate, false);
    assert.equal(c.beginReview(ws, 'msg-1', '重复投递').duplicate, true);
    const conflict = c.finishReview(ws, first.item.id, {
      status: 'needs_choice', needsChoice: true,
      ambiguity: { planImpact: true, question: '要取消旧计划吗？', detail: '新方向与原来不同', planDifference: '从 A 改为 B' },
    });
    assert.equal(conflict.status, 'conflict');
    assert.match(conflict.alert, /已发出/);
    assert.equal(c.dismissReview(ws, conflict.id).acknowledgedAt.length > 0, true);
    assert.equal(c.listReviews(ws).length, 1);
    const pass = c.beginReview(ws, 'msg-2', '加一个测试');
    assert.equal(c.finishReview(ws, pass.item.id, { status: 'notice', needsChoice: false }).status, 'passed');
    assert.equal(c.listReviews(ws).filter((r) => r.status === 'conflict' && !r.acknowledgedAt).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('artifacts and the cross-project directory persist, and integration gate requires accepted work then accepted integration', () => {
  const root = mkdtempSync(join(tmpdir(), 'codrive-continuity-'));
  try {
    const c = createContinuity({ root });
    const ws = { key: 'C:/demo', path: 'C:/demo' };
    const a = c.addArtifact(ws, { title: '测试报告', ref: 'test-report.txt', kind: 'report', evidence: '12/12 pass' });
    assert.equal(c.listArtifacts(ws)[0].id, a.id);
    const state = { goal: { text: '交付' }, lanes: [
      { id: 'l1', title: '工作', kind: 'work', status: 'done', verificationStatus: 'accepted' },
    ] };
    assert.equal(deliveryGate(state).status, 'needs_integration');
    assert.equal(deliveryGate({ lanes: [...state.lanes, { id: 'l2', kind: 'work', status: 'done', verificationStatus: 'pending' }] }).status, 'collecting');
    const integrating = { ...state, lanes: [...state.lanes, { id: 'l3', kind: 'integration', title: '最终验证', status: 'running', verificationStatus: 'pending' }] };
    assert.equal(deliveryGate(integrating).status, 'integrating');
    assert.equal(deliveryGate({ ...integrating, lanes: integrating.lanes.map((l) => l.kind === 'integration' ? { ...l, status: 'done', verificationStatus: 'accepted', verification: { summary: '端到端通过', evidence: 'E2E-PASS' } } : l) }).status, 'verified');
    const p = c.touchProject(ws, state, { primary: { sessionId: 's1' } }, { latest: '正在运行' });
    assert.equal(c.readProjects()[0].counts.total, 1);
    assert.equal(c.readProjects()[0].artifacts.length, 1);
    c.touchProject({ key: 'C:/other', path: 'C:/other' }, { lanes: [] }, {}, { latest: '另一个' });
    assert.equal(c.readProjects().length, 2);
    assert.equal(p.latest, '正在运行');
    assert.match(postReviewContext(state, '改为 B'), /最近这条用户消息刚刚发出/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
