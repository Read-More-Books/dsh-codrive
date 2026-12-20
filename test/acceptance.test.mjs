import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AcceptanceError, archiveVerification, basisFor, buildChecks,
  normalizeAcceptanceItems, reconcileLane, renderChecks, summarize,
} from '../lib/acceptance.js';

const at = '2026-12-20T12:00:00.000Z';
const actor = { role: 'agent', name: '主会话' };
const specV1 = {
  id: 'spec-v1',
  requirements: [
    { id: 'r-1', status: 'active', kind: 'requirement', text: '主按钮改蓝', acceptance: '截图里按钮为蓝色' },
    { id: 'r-2', status: 'active', kind: 'requirement', text: '更新使用文档', acceptance: 'README 有说明' },
    { id: 'r-3', status: 'active', kind: 'requirement', text: '移动端可用', acceptance: '窄屏能操作' },
  ],
};
const items = [
  { id: 'color', requirementId: 'r-1', text: '设置页主按钮实际为蓝色' },
  { id: 'docs', requirementId: 'r-2', text: 'README 有改色说明和示例' },
  { id: 'independence', text: '验证过程不依赖已缓存的旧截图' },
];
const acceptedRows = [
  { itemId: 'color', verdict: 'accepted', evidence: '截图 pixel(24,36) = #2563eb' },
  { itemId: 'docs', verdict: 'accepted', evidence: 'README 第 8 节包含改色示例' },
  { itemId: 'independence', verdict: 'accepted', evidence: '清空截图缓存后重新运行' },
];
const acceptedChecks = (spec = specV1) => buildChecks({ acceptanceItems: items }, spec, acceptedRows, actor, at);

test('acceptance items are normalized with stable ids and must reference bound requirements', () => {
  const normalized = normalizeAcceptanceItems([
    { id: 'color', requirementId: 'r-1', text: ' 按钮为蓝色 ' },
    { requirementId: 'r-2', text: ' README 有说明 ' },
    { text: '独立验收口径' },
  ], ['r-1', 'r-2']);
  assert.deepEqual(normalized.map((item) => item.id), ['color', 'ac-1', 'ac-2']);
  assert.equal(normalized[0].text, '按钮为蓝色');
  assert.equal(normalized[0].criterionVersion, 1);
  assert.equal(normalized[2].requirementId, null);
  for (const bad of [
    [{ id: 'x y', text: 'bad id' }],
    [{ id: 'dup', text: 'first' }, { id: 'dup', text: 'second' }],
    [{ requirementId: 'r-unbound', text: 'not bound' }],
    [{ text: '' }],
  ]) {
    assert.throws(() => normalizeAcceptanceItems(bad, ['r-1']), (error) => error instanceof AcceptanceError);
  }
});

test('server fingerprints distinguish criterion changes, requirement text changes, removals, and standalone items', () => {
  const checks = acceptedChecks();
  assert.equal(checks[0].basis.digest, basisFor(items[0], specV1).digest);
  assert.equal(checks[2].requirementId, null);
  const lane = { acceptanceItems: items, verification: { checks }, verificationStatus: 'accepted' };

  const criterionChanged = structuredClone(specV1);
  criterionChanged.id = 'spec-v2';
  criterionChanged.requirements[0].acceptance = '截图里按钮为红色';
  let result = reconcileLane(lane, criterionChanged, { at, by: actor });
  assert.equal(result.changed, true);
  assert.equal(result.staleItems[0].requirementId, 'r-1');
  assert.equal(result.staleItems[0].invalidated.reason, 'criterion_changed');
  assert.equal(lane.verification.checks[0].evidence, '截图 pixel(24,36) = #2563eb', 'invalidated evidence remains readable');
  assert.equal(lane.verification.checks[1].invalidated, null, 'unrelated accepted evidence is untouched');
  assert.deepEqual(summarize({ ...lane, verificationStatus: result.status }).counts, { total: 3, accepted: 2, rejected: 0, stale: 1, pending: 0 });
  assert.match(renderChecks(lane.verification), /color.*\[r-1\].*失效.*验收口径已变化/);
  assert.match(renderChecks(lane.verification), /颜色|蓝色|#2563eb/);

  // Restoring the old wording never revives the already invalidated check.
  result = reconcileLane(lane, specV1, { at, by: actor });
  assert.equal(result.staleItems.length, 0);
  assert.equal(result.status, 'stale');
  assert.equal(lane.verification.checks[0].invalidated.reason, 'criterion_changed');

  const textChanged = structuredClone(specV1);
  textChanged.id = 'spec-v3';
  textChanged.requirements[0].text = '主按钮改成蓝紫色';
  const textLane = { acceptanceItems: items, verification: { checks: acceptedChecks() }, verificationStatus: 'accepted' };
  result = reconcileLane(textLane, textChanged, { at, by: actor });
  assert.equal(result.staleItems[0].invalidated.reason, 'requirement_changed');

  const removed = structuredClone(specV1);
  removed.id = 'spec-v4';
  removed.requirements[0].status = 'removed';
  const removedLane = { acceptanceItems: items, verification: { checks: acceptedChecks() }, verificationStatus: 'accepted' };
  result = reconcileLane(removedLane, removed, { at, by: actor });
  assert.equal(result.staleItems[0].invalidated.reason, 'requirement_removed');
});

test('item verification requires evidence, covers outstanding items, and carries unchanged accepted checks', () => {
  const lane = { acceptanceItems: items };
  assert.throws(() => buildChecks(lane, specV1, undefined, actor, at), /必须用 checks 逐项提交/);
  assert.throws(() => buildChecks(lane, specV1, [{ itemId: 'color', verdict: 'accepted', evidence: '' }], actor, at), /证据.*不能为空/);
  assert.throws(() => buildChecks(lane, specV1, [{ itemId: 'ghost', verdict: 'accepted', evidence: 'x' }], actor, at), /未知的验收项/);
  assert.throws(() => buildChecks(lane, specV1, [
    { itemId: 'color', verdict: 'accepted', evidence: 'x' },
    { itemId: 'color', verdict: 'accepted', evidence: 'y' },
  ], actor, at), /重复提交/);
  assert.throws(() => buildChecks(lane, specV1, [{ itemId: 'color', verdict: 'accepted', evidence: '截图蓝色' }], actor, at), /缺少：docs、independence/);
  assert.throws(() => buildChecks({ acceptanceItems: [] }, specV1, [{ itemId: 'x', verdict: 'accepted', evidence: 'x' }], actor, at), /没有逐项验收清单/);

  const complete = buildChecks(lane, specV1, acceptedChecks().map(({ itemId, verdict, evidence }) => ({ itemId, verdict, evidence })), actor, at);
  assert.deepEqual(complete.map((check) => check.itemId), ['color', 'docs', 'independence']);
  assert.deepEqual(summarize({ acceptanceItems: items, verification: { checks: complete } }).counts,
    { total: 3, accepted: 3, rejected: 0, stale: 0, pending: 0 });

  // After only one fingerprint changes, resubmitting that evidence keeps the two
  // valid accepted checks byte-for-byte, including their original timestamps.
  const changed = structuredClone(specV1);
  changed.id = 'spec-v2';
  changed.requirements[0].text = '主按钮改红';
  const working = { acceptanceItems: items, verification: { checks: structuredClone(complete) }, verificationStatus: 'accepted' };
  reconcileLane(working, changed, { at, by: actor });
  const merged = buildChecks(working, changed, [
    { itemId: 'color', verdict: 'accepted', evidence: '新截图显示红色', note: '复验' },
  ], actor, '2026-12-20T13:00:00.000Z');
  assert.equal(merged[0].evidence, '新截图显示红色');
  assert.equal(merged[0].basis.specVersion, 'spec-v2');
  assert.equal(merged[1], working.verification.checks[1]);
  assert.equal(merged[2], working.verification.checks[2]);
  assert.equal(buildChecks({ acceptanceItems: items }, changed, acceptedRows, actor, at)[0].basis.digest, basisFor(items[0], changed).digest,
    'the server computes fingerprints rather than trusting caller-supplied basis');
  assert.deepEqual(summarize({ acceptanceItems: items, verification: { checks: merged } }).counts,
    { total: 3, accepted: 3, rejected: 0, stale: 0, pending: 0 });

  const withReject = buildChecks({ acceptanceItems: items, verification: { checks: structuredClone(complete) } }, specV1, [
    { itemId: 'color', verdict: 'rejected', evidence: '截图按钮仍是灰色' },
  ], actor, at);
  const rejected = summarize({ acceptanceItems: items, verification: { checks: withReject } });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.counts.rejected, 1);
  assert.equal(rejected.counts.accepted, 2);
});

test('verification history keeps bounded evidence snapshots when newer rounds replace a verdict', () => {
  const lane = { verification: null, verificationHistory: [] };
  for (let i = 0; i < 15; i += 1) {
    lane.verification = { summary: `第 ${i} 轮`, evidence: `证据 ${i}` };
    lane.verificationHistory = archiveVerification(lane);
  }
  assert.equal(lane.verificationHistory.length, 12);
  assert.equal(lane.verificationHistory[0].summary, '第 3 轮');
  assert.equal(lane.verificationHistory.at(-1).summary, '第 14 轮');
  assert.notEqual(lane.verification, lane.verificationHistory.at(-1));
});
