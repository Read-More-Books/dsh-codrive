import test from 'node:test';
import assert from 'node:assert/strict';
import { QUEUE_POLICY, compareLaneOrder, orderedLanes, explainLanes, rankQuestions, publicQuestionQueue } from '../lib/queue.js';

const lane = (id, patch = {}) => ({ id, title: id, status: 'ready', priority: 5, createdAt: '2026-12-15T10:00:00.000Z', dependsOn: [], rootSessionId: 'root-a', ...patch });

test('lane order is explicit priority, then FIFO by time and numeric id, without mutating input', () => {
  const input = [
    lane('l-10', { priority: 3, createdAt: '2026-12-15T10:00:02.000Z' }),
    lane('l-2', { priority: 3, createdAt: '2026-12-15T10:00:01.000Z' }),
    lane('l-3', { priority: 1, createdAt: '2026-12-15T10:00:09.000Z' }),
    lane('l-4', { priority: 3, createdAt: '2026-12-15T10:00:02.000Z' }),
  ];
  const snapshot = input.map((item) => item.id);
  assert.deepEqual(orderedLanes({ lanes: input }).map((item) => item.id), ['l-3', 'l-2', 'l-4', 'l-10']);
  assert.deepEqual(input.map((item) => item.id), snapshot, 'view sorting never reorders persisted state');
  assert.ok(compareLaneOrder(input[1], input[0]) < 0, 'same priority: earlier creation first');
  assert.ok(compareLaneOrder(input[2], input[1]) < 0, 'explicit priority outweighs creation time');
  assert.ok(compareLaneOrder(input[3], input[0]) < 0, 'numeric suffix breaks same-time ties');
  assert.equal(QUEUE_POLICY.lanes.title, '任务队列：显式优先级 → 创建先后');
});

test('task queue explains allocated slots, next candidate, capacity wait, unknown capacity and parking', () => {
  const state = { lanes: [
    lane('l-1', { status: 'running', priority: 5, ownerSessionId: 'child-1' }),
    lane('l-2', { priority: 5, createdAt: '2026-12-15T10:00:01.000Z' }),
    lane('l-3', { priority: 1, createdAt: '2026-12-15T10:00:09.000Z' }),
    lane('l-4', { priority: 5, createdAt: '2026-12-15T10:00:02.000Z' }),
    lane('l-5', { status: 'parked', parkReason: 'dependency', dependsOn: ['l-2'], priority: 1 }),
    lane('l-6', { status: 'parked', parkReason: 'manual', priority: 1 }),
  ] };
  const oneFree = explainLanes(state, { 'root-a': { online: true, running: 1, limit: 2 } });
  assert.equal(oneFree.nextReadyId, 'l-3');
  assert.equal(oneFree.items['l-1'].code, 'running');
  assert.match(oneFree.items['l-1'].reason, /正在占用 1 个并发名额/);
  assert.equal(oneFree.items['l-3'].code, 'next');
  assert.equal(oneFree.items['l-3'].position, 1);
  assert.match(oneFree.items['l-3'].reason, /并发名额 1\/2/);
  assert.equal(oneFree.items['l-2'].code, 'capacity');
  assert.equal(oneFree.items['l-2'].position, 2);
  assert.match(oneFree.items['l-2'].reason, /并发名额已满（1\/2）.*第 2 位/);
  assert.equal(oneFree.items['l-4'].position, 3);
  assert.equal(oneFree.items['l-5'].code, 'dependency');
  assert.match(oneFree.items['l-5'].reason, /等 l-2 完成后自动解锁；不占并发名额/);
  assert.equal(oneFree.items['l-6'].code, 'manual');

  const full = explainLanes(state, { 'root-a': { online: true, running: 2, limit: 2 } });
  assert.equal(full.nextReadyId, null);
  assert.equal(full.items['l-3'].code, 'capacity');
  assert.match(full.items['l-3'].reason, /可启动候选中排第 1 位|同一原会话队列第 1 位/);

  const unknown = explainLanes(state, { 'root-a': { online: true, running: null, limit: null } });
  assert.equal(unknown.nextReadyId, null);
  assert.equal(unknown.items['l-3'].code, 'queued');
  assert.match(unknown.items['l-3'].reason, /等待队列第 1 位/);
  assert.doesNotMatch(unknown.items['l-3'].reason, /下一个可启动|名额已满/);

  const offline = explainLanes(state, { 'root-a': { online: false, running: null, limit: null } });
  assert.equal(offline.nextReadyId, null);
  assert.equal(offline.items['l-3'].code, 'root-offline');
  assert.match(offline.items['l-3'].reason, /回到原会话/);
  assert.equal(state.lanes[0].status, 'running', 'explanation is read-only');

  // Two roots both have a free slot. The global "next" candidate must match
  // pumpOnce's priority -> creation order, not each root's local position.
  const twoRoots = { lanes: [
    lane('l-1', { rootSessionId: 'root-a', priority: 2, createdAt: '2026-12-15T10:00:02.000Z' }),
    lane('l-2', { rootSessionId: 'root-a', priority: 2, createdAt: '2026-12-15T10:00:01.000Z' }),
    lane('l-3', { rootSessionId: 'root-b', priority: 2, createdAt: '2026-12-15T10:00:03.000Z' }),
    lane('l-4', { rootSessionId: 'root-b', priority: 1, createdAt: '2026-12-15T10:00:09.000Z' }),
  ] };
  const spread = explainLanes(twoRoots, {
    'root-a': { online: true, running: 0, limit: 1 },
    'root-b': { online: true, running: 0, limit: 1 },
  });
  const callable = orderedLanes(twoRoots).filter((item) => spread.items[item.id].code === 'next').map((item) => item.id);
  assert.deepEqual(callable, ['l-4', 'l-2']);
  assert.equal(spread.items['l-3'].code, 'capacity', 'second candidate on a busy root waits');
  assert.equal(spread.nextReadyId, 'l-4', 'global next follows explicit priority before creation time');
  assert.equal(twoRoots.lanes.find((item) => item.id === 'l-2').priority, 2, 'explanation never normalizes away explicit priority');
});

test('question attention order is explainable: impact, consequence, risk, waiting time; never auto-answers', () => {
  const now = Date.parse('2026-12-15T12:00:00.000Z');
  const q = (id, patch) => ({ id, status: 'open', question: id, createdAt: '2026-12-15T11:59:00.000Z', risk: 'low', reversible: true, impact: 0, options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], recommended: 'a', ...patch });
  const questions = [
    q('q-old-low', { createdAt: '2026-12-15T11:00:00.000Z' }),
    q('q-medium', { impact: 7, risk: 'medium', reversible: true }),
    q('q-high-blocker', { impact: 7, risk: 'high', reversible: false, createdAt: '2026-12-15T11:58:00.000Z' }),
    q('q-wider', { impact: 12, risk: 'low', reversible: true, createdAt: '2026-12-15T11:59:30.000Z' }),
    q('q-riskier', { risk: 'medium', reversible: true }),
    q('q-answered', { status: 'answered', impact: 50 }),
  ];
  const ranked = rankQuestions(questions, now);
  assert.deepEqual(ranked.map((row) => row.id), ['q-wider', 'q-high-blocker', 'q-medium', 'q-riskier', 'q-old-low']);
  assert.deepEqual(ranked.map((row) => row.rank), [1, 2, 3, 4, 5]);
  assert.deepEqual(ranked[1].reasons, ['阻塞 7 个下游分支', '不可逆', '高风险', '已等 2 分钟']);
  assert.equal(ranked[4].waitedMinutes, 60);
  const publicRows = publicQuestionQueue(questions, now);
  assert.equal(publicRows.length, 5);
  assert.equal('question' in publicRows[0], false);
  assert.equal(publicRows[0].question, undefined);
  assert.equal(questions.find((item) => item.id === 'q-answered').status, 'answered');
  assert.equal(questions.find((item) => item.id === 'q-wider').status, 'open', 'ranking never answers or mutates questions');
  assert.equal(questions.find((item) => item.id === 'q-wider').answer, undefined);
  assert.match(QUEUE_POLICY.questions.detail, /不会改变推荐，也不会替你作答/);
});

test('v0.35.0 queue explains a confirmed cancellation with its canonical reason', () => {
  const cancelled = lane('l-1', {
    status: 'cancelled', cancelReason: '安装包已损坏的问题已解决了',
    cancellation: { state: 'confirmed', reason: '安装包已损坏的问题已解决了，按钮颜色继续调整。' },
  });
  const legacy = lane('l-2', { status: 'cancelled', cancelReason: '用户手动停止' });
  const explained = explainLanes({ lanes: [cancelled, legacy] });
  assert.equal(explained.items['l-1'].code, 'cancelled');
  assert.match(explained.items['l-1'].reason, /^已取消并停止：/);
  assert.match(explained.items['l-1'].reason, /安装包已损坏的问题已解决了，按钮颜色继续调整。/);
  assert.doesNotMatch(explained.items['l-1'].reason, /undefined/);
  assert.match(explained.items['l-2'].reason, /已取消并停止：用户手动停止；/);
  assert.equal(explained.items['l-2'].code, 'cancelled');
});
