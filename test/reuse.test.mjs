import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoDriveError, createStore, resolveWorkspace } from '../lib/core.js';

const MAIN = { role: 'agent', name: '主会话', sessionId: 'sess-a' };

function setup() {
  const base = mkdtempSync(join(tmpdir(), 'codrive-reuse-'));
  const dirA = join(base, 'alpha');
  const dirB = join(base, 'beta');
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  const roots = [{ id: 'a', title: 'Alpha', path: dirA }, { id: 'b', title: 'Beta', path: dirB }];
  const wsA = resolveWorkspace(dirA, roots);
  const wsB = resolveWorkspace(dirB, roots);
  const store = createStore({ root: join(base, 'state') });
  return { wsA, wsB, store };
}

const throwsCode = (fn, code) => assert.throws(fn, (error) => error instanceof CoDriveError && error.code === code);
const snapshot = (store, ws) => JSON.parse(JSON.stringify(store.load(ws)));
const oldRound = {
  title: '旧切片', brief: '交付旧功能并保留证据', acceptance: '旧检查实际通过',
  specVersion: 'spec-v1', priority: 3,
  requirementIds: ['r-1', 'r-2'],
  acceptanceItems: [
    { id: 'old-unit', text: '旧单测通过', requirementId: 'r-1' },
    { id: 'old-ui', text: '旧界面截图检查', requirementId: 'r-2' },
  ],
};
const newRound = {
  title: '相关的新切片', brief: '沿用原员工上下文，只修改旧功能的边界并重新取证', acceptance: '新检查实际通过',
  specVersion: 'spec-v2', priority: 2, rootSessionId: 'sess-a', originUtteranceId: 'u-2',
  requirementIds: ['r-3'],
  acceptanceItems: [{ id: 'new-check', text: '新验收项实际通过', requirementId: 'r-3' }],
};

function addFinished(store, ws, input = oldRound, kind = 'work') {
  const lane = store.addLane(ws, {
    text: input.brief, title: input.title, brief: input.brief, acceptance: input.acceptance,
    requirementIds: input.requirementIds, acceptanceItems: input.acceptanceItems,
    specVersion: input.specVersion, priority: input.priority,
    rootSessionId: 'sess-a', originUtteranceId: 'u-1', kind,
  }, MAIN).lane;
  return lane;
}

function finishAccepted(store, ws, lane, { evidence = '旧验收：真实截图与单测日志', output = '旧任务完成汇报' } = {}) {
  store.patchLane(ws, lane.id, {
    status: 'running', ownerSessionId: lane.id === 'l-1' ? 'child-original' : `child-${lane.id}`,
    ownerName: `原员工-${lane.id}`, runCount: 1, startedAt: '2026-12-24T10:00:00.000Z', lastError: '',
  }, '员工开始执行');
  store.addLaneUpdate(ws, lane.id, '上一轮的用户补充原话', { role: 'human', name: '用户' });
  store.addLaneCheckpoint(ws, lane.id, {
    summary: '旧任务已完成，交付旧产物', verified: '旧检查实测通过', open: '无', next: '等待主会话验收',
  }, { role: 'agent', name: `原员工-${lane.id}`, sessionId: `child-${lane.id}` });
  store.patchLane(ws, lane.id, {
    status: 'done', endedAt: '2026-12-24T10:05:00.000Z', lastOutput: output,
    usage: { inputTokens: 1200, outputTokens: 300 },
    resultStatus: 'accepted', verificationStatus: 'accepted',
    verification: {
      verdict: 'accepted', summary: '旧验收结论', evidence,
      checks: (lane.acceptanceItems || []).map((item) => ({ itemId: item.id, verdict: 'accepted', evidence: `证据：${item.text}` })),
      acceptedAt: '2026-12-24T10:06:00.000Z',
    },
  }, '旧员工完成并验收');
}

test('reuse keeps the original lane and worker, archives the accepted round, and starts a fresh pending round', () => {
  const { wsA, store } = setup();
  const lane = addFinished(store, wsA, oldRound);
  finishAccepted(store, wsA, lane);
  const before = snapshot(store, wsA).lanes[0];
  assert.equal(before.id, 'l-1');
  assert.equal(before.status, 'done');
  assert.equal(before.verification.checks.length, 2);

  const claimed = store.claimLaneReuse(wsA, 'l-1', newRound, MAIN);
  assert.equal(claimed.lane.id, 'l-1', 'same lane id, no replacement lane');
  assert.equal(claimed.lane.ownerSessionId, 'child-original', 'same original child session is addressed');
  assert.equal(claimed.lane.ownerName, '原员工-l-1');
  assert.equal(claimed.lane.reuseCount, 1);
  assert.equal(claimed.lane.runCount, 2);
  assert.equal(claimed.lane.status, 'running');
  assert.equal(claimed.lane.title, newRound.title);
  assert.equal(claimed.lane.brief, newRound.brief);
  assert.equal(claimed.lane.text, newRound.brief);
  assert.equal(claimed.lane.priority, 2);
  assert.equal(claimed.lane.specVersion, 'spec-v2');
  assert.deepEqual(claimed.lane.requirementIds, ['r-3']);
  assert.deepEqual(claimed.lane.acceptanceItems.map((item) => item.id), ['new-check']);
  assert.equal(claimed.lane.originUtteranceId, 'u-2');
  for (const field of ['verification', 'checkpoint', 'lastReuse']) assert.ok(field === 'lastReuse' || claimed.lane[field] === null, `${field} reset`);
  assert.equal(claimed.lane.verificationStatus, 'pending');
  assert.equal(claimed.lane.resultStatus, null);
  assert.equal(claimed.lane.usage, null, 'previous round token usage is cleared from the live lane');
  assert.equal(claimed.lane.lastOutput, '');
  assert.equal(claimed.lane.lastError, '');
  assert.equal(claimed.lane.endedAt, null);
  assert.equal(claimed.lane.parkReason, null);
  assert.equal(claimed.lane.relayRequested, null);
  assert.equal(claimed.lane.lastReuse.mode, 'reuse');
  assert.equal(claimed.lane.lastReuse.ownerSessionId, 'child-original');
  assert.equal(claimed.lane.lastReuse.previousVerificationStatus, 'accepted');
  assert.equal(claimed.lane.lastReuse.previousResultStatus, 'accepted');

  const st = snapshot(store, wsA);
  assert.equal(st.lanes.length, 1, 'no second employee lane was created');
  const [archived] = st.lanes[0].assignmentHistory;
  assert.equal(claimed.lane.assignmentHistory.length, 1);
  assert.equal(archived.title, oldRound.title);
  assert.equal(archived.brief, oldRound.brief);
  assert.equal(archived.specVersion, 'spec-v1');
  assert.deepEqual(archived.requirementIds, ['r-1', 'r-2']);
  assert.deepEqual(archived.acceptanceItems, before.acceptanceItems);
  assert.equal(archived.verificationStatus, 'accepted');
  assert.equal(archived.resultStatus, 'accepted');
  assert.equal(archived.lastOutput, '旧任务完成汇报');
  assert.deepEqual(archived.usage, { inputTokens: 1200, outputTokens: 300 });
  assert.equal(archived.verification.summary, '旧验收结论');
  assert.equal(archived.verification.evidence, '旧验收：真实截图与单测日志');
  assert.deepEqual(archived.verification.checks, before.verification.checks);
  assert.equal(archived.checkpoint.summary, '旧任务已完成，交付旧产物');
  assert.equal(archived.checkpoint.verified, '旧检查实测通过');
  assert.equal(archived.updatesCount, 1);
  assert.equal(archived.runCount, 1);
  assert.equal(archived.endedAt, '2026-12-24T10:05:00.000Z');
  assert.equal(st.lanes[0].checkpointHistory.length, 1, 'old handoff remains recorded while current handoff is empty');
  assert.deepEqual(st.lanes[0].updates.map((update) => update.text), ['上一轮的用户补充原话'], 'raw user update history is not destroyed');

  // A fresh round gets a fresh checkpoint revision; the old accepted evidence
  // remains available only in its archived round after the new verdict lands.
  store.addLaneCheckpoint(wsA, 'l-1', { summary: '新切片完成', verified: '新检查实测通过', open: '', next: '等待重新验收' }, { role: 'agent', name: '原员工-l-1', sessionId: 'child-original' });
  assert.equal(store.load(wsA).lanes[0].checkpoint.revision, 2);
  store.patchLane(wsA, 'l-1', { status: 'done', lastOutput: '新切片完成汇报', resultStatus: 'accepted', verificationStatus: 'accepted', verification: { verdict: 'accepted', summary: '新验收', evidence: '新证据', checks: [{ itemId: 'new-check', verdict: 'accepted', evidence: '新检查输出' }] } }, '新轮验收');
  const final = snapshot(store, wsA).lanes[0];
  assert.equal(final.verification.evidence, '新证据');
  assert.equal(final.assignmentHistory.length, 1);
  assert.equal(final.assignmentHistory[0].verification.evidence, '旧验收：真实截图与单测日志');
  assert.equal(final.assignmentHistory[0].acceptanceItems[0].id, 'old-unit');
  assert.equal(final.assignmentHistory[0].checkpoint.revision, 1);
});

test('reuse rejects busy, parked, failed, cancelled, integration, ownerless, mismatched and concurrent attempts without mutating either workspace', () => {
  const { wsA, wsB, store } = setup();
  const lane = addFinished(store, wsA);
  finishAccepted(store, wsA, lane);
  const accepted = snapshot(store, wsA);
  const emptyB = snapshot(store, wsB);
  const attempts = [
    ['NOT_IDLE', () => store.claimLaneReuse(wsA, 'l-1', { ...newRound, rootSessionId: 'sess-b' }, MAIN), 'WORKSPACE_MISMATCH'],
    ['INVALID_REQUIREMENTS', () => store.claimLaneReuse(wsA, 'l-1', { ...newRound, requirementIds: [] }, MAIN)],
    ['INVALID_REQUIREMENTS', () => store.claimLaneReuse(wsA, 'l-1', { ...newRound, requirementIds: [' ', null] }, MAIN)],
    ['EMPTY_FIELD', () => store.claimLaneReuse(wsA, 'l-1', { ...newRound, brief: '   ', title: 'x' }, MAIN)],
    ['INVALID_PRIORITY', () => store.claimLaneReuse(wsA, 'l-1', { ...newRound, priority: 99 }, MAIN)],
    ['NOT_FOUND', () => store.claimLaneReuse(wsB, 'l-1', newRound, MAIN)],
  ];
  for (const [expected, fn, verifiedCode] of attempts) {
    if (verifiedCode === 'WORKSPACE_MISMATCH') {
      throwsCode(fn, verifiedCode);
    } else {
      throwsCode(fn, expected);
    }
    assert.deepEqual(snapshot(store, wsA), accepted, `${expected} must not partially mutate the accepted lane`);
    assert.deepEqual(snapshot(store, wsB), emptyB, 'other workspace is never created or modified');
  }
  // The first claim is the only winner; an immediate retry sees running and
  // cannot wake the same child twice in parallel.
  store.claimLaneReuse(wsA, 'l-1', newRound, MAIN);
  const claimed = snapshot(store, wsA);
  throwsCode(() => store.claimLaneReuse(wsA, 'l-1', newRound, MAIN), 'NOT_IDLE');
  assert.deepEqual(snapshot(store, wsA), claimed, 'second concurrent claim cannot overwrite first round');
  assert.equal(claimed.lanes[0].reuseCount, 1);
  assert.equal(claimed.lanes[0].runCount, 2);
  assert.equal(claimed.lanes[0].assignmentHistory.length, 1);

  // A worker that is still running, parked, failed or cancelled is never
  // taken over; integration lanes are read-only even after completion.
  for (const status of ['ready', 'running', 'parked', 'failed', 'cancelled']) {
    const current = snapshot(store, wsA);
    store.patchLane(wsA, 'l-1', { status }, `模拟状态 ${status}`);
    const before = snapshot(store, wsA);
    throwsCode(() => store.claimLaneReuse(wsA, 'l-1', newRound, MAIN), 'NOT_IDLE');
    assert.deepEqual(snapshot(store, wsA), before, `${status} is not reusable`);
    assert.equal(before.lanes[0].verificationStatus, current.lanes[0].verificationStatus);
    store.patchLane(wsA, 'l-1', { status: 'done' }, '恢复完成状态供下一夹具');
  }
  const integration = addFinished(store, wsA, oldRound, 'integration');
  finishAccepted(store, wsA, integration);
  const beforeIntegration = snapshot(store, wsA);
  throwsCode(() => store.claimLaneReuse(wsA, integration.id, newRound, MAIN), 'NOT_REUSABLE');
  assert.deepEqual(snapshot(store, wsA), beforeIntegration);

  const noOwner = store.addLane(wsA, { title: '从未启动的任务', text: '无原员工', rootSessionId: 'sess-a' }, MAIN).lane;
  store.patchLane(wsA, noOwner.id, { status: 'done' }, '模拟无员工完成');
  throwsCode(() => store.claimLaneReuse(wsA, noOwner.id, newRound, MAIN), 'NO_WORKER');
  assert.deepEqual(snapshot(store, wsB), emptyB);
});

test('an update that continues a finished employee is accounted as reuse once, archives old checks, and keeps monotonic checkpoints', () => {
  const { wsA, store } = setup();
  const lane = addFinished(store, wsA);
  finishAccepted(store, wsA, lane);
  const accepted = snapshot(store, wsA);
  const info = { mode: 'update', by: MAIN, previousRound: 1, updateId: 'l-1-u2', utteranceId: 'u-2' };
  // Guards protect against calling this from a non-idle or non-work lane.
  const runningLane = addFinished(store, wsA, { ...oldRound, rootSessionId: 'sess-a', title: '仍在运行', requirementIds: ['r-9'], acceptanceItems: [] });
  throwsCode(() => store.noteLaneReuse(wsA, runningLane.id, info), 'NOT_IDLE');
  store.patchLane(wsA, runningLane.id, { status: 'done' }, '模拟完成但无员工');
  throwsCode(() => store.noteLaneReuse(wsA, runningLane.id, info), 'NO_WORKER');
  const integrated = addFinished(store, wsA, { ...oldRound, title: '只读集成任务' }, 'integration');
  finishAccepted(store, wsA, integrated);
  throwsCode(() => store.noteLaneReuse(wsA, integrated.id, info), 'NOT_REUSABLE');
  // Remove the unrelated fixture from assertions: the original accepted lane is unchanged.
  const afterGuards = snapshot(store, wsA);
  assert.deepEqual(afterGuards.lanes[0], accepted.lanes[0]);

  const noted = store.noteLaneReuse(wsA, 'l-1', info);
  assert.equal(noted.lane.id, 'l-1');
  assert.equal(noted.lane.status, 'done', 'caller still owns the running transition');
  assert.equal(noted.lane.ownerSessionId, 'child-original');
  assert.equal(noted.lane.runCount, 1, 'note itself does not increment execution rounds');
  assert.equal(noted.lane.reuseCount, 1);
  assert.equal(noted.lane.lastReuse.mode, 'update');
  assert.equal(noted.lane.lastReuse.updateId, 'l-1-u2');
  assert.equal(noted.lane.lastReuse.previousVerificationStatus, 'accepted');
  assert.equal(noted.lane.resultStatus, null);
  assert.equal(noted.lane.verificationStatus, 'pending');
  assert.equal(noted.lane.verification, null);
  assert.equal(noted.lane.lastOutput, '');
  assert.equal(noted.lane.checkpoint, null);
  assert.equal(noted.lane.assignmentHistory.length, 1);
  assert.equal(noted.lane.assignmentHistory[0].verification.evidence, '旧验收：真实截图与单测日志');
  assert.deepEqual(noted.lane.assignmentHistory[0].verification.checks, accepted.lanes[0].verification.checks);
  assert.equal(noted.lane.assignmentHistory[0].checkpoint.verified, '旧检查实测通过');
  assert.equal(noted.lane.checkpointHistory.length, 1);
  assert.ok(store.load(wsA).events.some((event) => event.type === 'lane_reused' && /按主会话的补充指示继续处理/.test(event.text)));

  // The delivery wrapper marks the lane running. A second correction after
  // the next accepted round archives that later round too, without erasing
  // or duplicating the first archive.
  store.patchLane(wsA, 'l-1', { status: 'running', runCount: 2, lastError: '' }, '收到更新，继续推进');
  store.addLaneCheckpoint(wsA, 'l-1', { summary: '第二轮完成', verified: '新问题已修复', next: '待验收' }, { role: 'agent', name: '原员工-l-1', sessionId: 'child-original' });
  assert.equal(store.load(wsA).lanes[0].checkpoint.revision, 2);
  store.patchLane(wsA, 'l-1', { status: 'done', lastOutput: '第二轮汇报', resultStatus: 'accepted', verificationStatus: 'accepted', verification: { verdict: 'accepted', summary: '第二轮验收', evidence: '第二轮真实证据' } }, '第二轮验收');
  const second = store.noteLaneReuse(wsA, 'l-1', { ...info, updateId: 'l-1-u3', previousRound: 2, utteranceId: 'u-3' });
  assert.equal(second.lane.reuseCount, 2);
  assert.equal(second.lane.lastReuse.count, 2);
  assert.equal(second.lane.assignmentHistory.length, 2);
  assert.equal(second.lane.assignmentHistory[0].verification.evidence, '旧验收：真实截图与单测日志', 'first archived round still intact');
  assert.equal(second.lane.assignmentHistory[1].verification.evidence, '第二轮真实证据');
  assert.equal(second.lane.assignmentHistory[1].checkpoint.summary, '第二轮完成');
  assert.equal(second.lane.assignmentHistory[1].runCount, 2);
  assert.equal(second.lane.checkpointHistory.length, 2);
  store.patchLane(wsA, 'l-1', { status: 'running', runCount: 3 }, '第三轮继续推进');
  store.addLaneCheckpoint(wsA, 'l-1', { summary: '第三轮', verified: '待测', next: '继续' }, { role: 'agent', name: '原员工-l-1', sessionId: 'child-original' });
  assert.equal(store.load(wsA).lanes[0].checkpoint.revision, 3, 'checkpoint revisions never go backwards across reuse');
});
