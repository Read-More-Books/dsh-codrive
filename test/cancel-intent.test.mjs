import test from 'node:test';
import assert from 'node:assert/strict';
import { detectCancelIntent, matchCancelTarget } from '../lib/cancel-intent.js';

const lanes = [
  { id: 'l-1', title: '修复安装包损坏', brief: '诊断安装包已损坏的问题并修复', status: 'running' },
  { id: 'l-2', title: '调整按钮颜色', brief: '把设置页按钮改为主色', status: 'running' },
  { id: 'l-3', title: '更新文档', brief: '更新 README', status: 'done' },
];

test('v0.35.0 intent: explicit resolution and stop instructions are recognized; questions, hypotheticals, reports and negations are not', () => {
  assert.equal(detectCancelIntent('安装包已损坏的问题已解决')?.kind, 'cancel');
  assert.equal(detectCancelIntent('这个不用做了')?.kind, 'cancel');
  assert.equal(detectCancelIntent('停止修复安装包损坏的任务')?.kind, 'cancel');
  assert.equal(detectCancelIntent('把修复安装包损坏的任务停掉')?.kind, 'cancel');
  assert.equal(detectCancelIntent('改按钮颜色的任务无需继续了')?.kind, 'cancel');
  for (const text of [
    '这个已完成了吗？', '安装包的问题已经解决了吗？', '暂时不要停止修复安装包损坏',
    '先别停，修复安装包损坏继续处理', '如果问题已解决就停止任务', '应该已经解决了吧',
    '还没解决，继续修复安装包', '按钮是什么颜色？', '你好',
    '执行者汇报：安装包的问题已解决，已停止修复安装包损坏',
  ]) assert.notEqual(detectCancelIntent(text)?.kind, 'cancel', text);
  assert.equal(detectCancelIntent('如果问题已解决就停止任务').kind, 'uncertain');
});

test('v0.35.0 match: related active lane is unique, completed/unrelated/primary are excluded, and ambiguous requests do not guess', () => {
  const resolved = detectCancelIntent('安装包已损坏的问题已解决');
  assert.equal(matchCancelTarget(resolved, lanes).action, 'cancel');
  assert.equal(matchCancelTarget(resolved, lanes).lane.id, 'l-1');
  const soft = detectCancelIntent('改按钮颜色的任务无需继续了');
  assert.equal(matchCancelTarget(soft, lanes).lane.id, 'l-2');
  // A completed task is never a cancellation target, even when its words match.
  const doneOnly = lanes.map((lane) => ({ ...lane, status: lane.id === 'l-1' ? 'done' : 'cancelled' }));
  assert.equal(matchCancelTarget(resolved, doneOnly).action, 'none');
  // "This" and "all" cannot choose between two active workers.
  assert.equal(matchCancelTarget(detectCancelIntent('这个不用做了'), lanes).action, 'ambiguous');
  assert.equal(matchCancelTarget(detectCancelIntent('停止所有任务'), lanes).action, 'ambiguous');
  assert.equal(matchCancelTarget(detectCancelIntent('停止所有任务'), [lanes[0]]).lane.id, 'l-1');
  assert.equal(matchCancelTarget(detectCancelIntent('停止主会话'), lanes).action, 'blocked');
  assert.equal(matchCancelTarget(detectCancelIntent('修复安装包损坏已完成'), [lanes[0]]).lane.id, 'l-1');
  assert.equal(matchCancelTarget(detectCancelIntent('无关的打印机驱动问题已解决'), lanes).action, 'no_match');
});

test('v0.35.0 rework intent: capability negation, unfinished work, conditions, reports and keep-going wording never auto-cancel', () => {
  const unsafe = [
    '这个问题无法解决，先继续处理',
    '安装包已损坏的问题无法解决，先继续处理',
    '安装包损坏的问题不能解决',
    '这个故障难以彻底解决',
    '问题还不能算解决',
    '安装包问题还不能算已经解决',
    '安装包问题解决不了',
    '安装包还没解决，先别停，继续修',
    '安装包还没修好，继续任务',
    '先继续，不要停',
    '问题已经基本解决，还在验证',
    '安装包问题初步修复了，仍在验证',
    '安装包问题正在解决',
    '如果安装包损坏的问题已经解决了，请停止安装包任务',
    '要是这个登录问题已修复，就停止登录任务',
    '安装包损坏的问题已解决，请继续验证',
    '安装包已修复，但请先别停止任务',
    '暂时不要停，安装包损坏的问题已经解决',
    '登录已修复，请保留员工继续观察',
    '问题已解决，先别取消任务',
    '员工说问题已经解决了',
    '执行者说登录问题已经解决了',
    '他们说问题已经解决了，先别停',
    '刚才员工报告问题已解决，但我不确定',
    '负责人反馈安装包已经修复了',
    '“安装包的问题已经解决了”',
    '安装包已解决了吗？',
    '安装包的问题解决没有？',
    '安装包损坏的问题已解决，但是还没有完全解决',
    '安装包损坏的问题已解决，但还是有问题',
    '安装包已解决，但还没验证',
    '安装包损坏的问题已解决，但不确定是否彻底',
    '安装包问题已解决，但不知道是否完全修好',
    '安装包问题已解决，未确认是否稳定',
    '安装包问题已解决，尚未确认是否已稳定',
    '我猜安装包损坏的问题已经解决了',
    '我觉得安装包问题已解决',
    '怀疑安装包问题已解决',
  ];
  for (const text of unsafe) assert.notEqual(detectCancelIntent(text)?.kind, 'cancel', text);
  for (const text of ['如果问题已经解决，请停止安装包任务', '问题已解决，请继续验证', '问题已解决，但先别停', '问题已经基本解决，还在验证']) {
    assert.equal(detectCancelIntent(text)?.kind, 'uncertain', `conservative notice: ${text}`);
  }
  for (const text of ['员工说问题已经解决了', '执行者说登录问题已经解决了', '他们说问题已经解决了，先别停', '刚才员工报告问题已解决，但我不确定', '“安装包的问题已经解决”', '安装包的问题已经无法解决', '日志显示问题已经解决了', '据说安装包问题已解决']) {
    assert.equal(detectCancelIntent(text), null, `no uncertain-cancel noise for a report/question: ${text}`);
  }
});

test('v0.35.0 rework intent: natural repaired wording and no-need-to-continue phrases still identify their worker', () => {
  const runnable = [
    { id: 'l-1', title: '修复安装包损坏', brief: '诊断安装包损坏的问题并修复', status: 'running', kind: 'work' },
    { id: 'l-2', title: '修复登录无法连接', brief: '解决用户不能登录的问题', status: 'running', kind: 'work' },
    { id: 'l-3', title: '调整设置页按钮颜色', status: 'running', kind: 'work' },
    { id: 'l-4', title: '主会话提示词与验收清单', brief: '检查主会话和项目经理文档', status: 'running', kind: 'work' },
    { id: 'l-5', title: '总控集成与最终验收', status: 'running', kind: 'integration' },
  ];
  for (const [text, laneId] of [
    ['登录问题已经修复了', 'l-2'],
    ['安装包损坏已经修复了', 'l-1'],
    ['安装包问题已经好了', 'l-1'],
    ['安装包的问题已经处理完成', 'l-1'],
    ['没有其他问题，登录已经修复了', 'l-2'],
    ['无法连接的问题已解决', 'l-2'],
    ['不能登录的问题已解决', 'l-2'],
    ['安装包的问题不用继续修了', 'l-1'],
    ['按钮颜色任务无需继续了', 'l-3'],
    ['没必要继续修复登录', 'l-2'],
    ['没有必要继续修复登录', 'l-2'],
    ['务必停止安装包任务', 'l-1'],
    ['请停止修复登录', 'l-2'],
  ]) {
    const intent = detectCancelIntent(text);
    assert.equal(intent?.kind, 'cancel', `recognized: ${text}`);
    assert.equal(matchCancelTarget(intent, runnable).lane?.id, laneId, `unique worker: ${text}`);
  }
  // An inability phrase can NAME the problem that was fixed; it is not a
  // negation of the outer “已解决” predicate.
  assert.equal(detectCancelIntent('无法连接的问题已解决')?.reference, '无法连接的问题');
  assert.equal(detectCancelIntent('没有必要继续修复登录')?.reference, '登录');
});

test('v0.35.0 rework match safety: weak generic mentions never stop docs/signing/navigation, and strong targets are not blocked by them', () => {
  const repair = { id: 'repair', title: '修复安装包损坏', brief: '诊断安装包损坏的问题并修复', status: 'running', kind: 'work' };
  const guide = { id: 'guide', title: '制作安装包发布文档', brief: '整理安装指引，处理发布说明排版', status: 'running', kind: 'work' };
  const signing = { id: 'sign', title: '排查安装包签名校验失败', status: 'running', kind: 'work' };
  const navigation = { id: 'nav', title: '调整安装包安装导航', status: 'running', kind: 'work' };
  const integration = { id: 'int', title: '安装包损坏验收', status: 'running', kind: 'integration' };
  const intent = detectCancelIntent('安装包已损坏的问题已解决了');
  for (const lanes of [[guide], [signing], [navigation], [integration, navigation]]) {
    const match = matchCancelTarget(intent, lanes);
    assert.notEqual(match.action, 'cancel', `shared installer noun alone is insufficient: ${lanes.map((lane) => lane.title).join(',')}`);
    assert.equal(match.lane, undefined);
  }
  assert.equal(matchCancelTarget(intent, [repair]).lane?.id, 'repair');
  assert.equal(matchCancelTarget(intent, [guide, repair, signing]).lane?.id, 'repair', 'weak generic candidates never block the precise repair worker');

  for (const text of ['安装包的问题已经解决了', '安装包的问题已经处理完成', '安装包的问题不用继续修了', '安装包问题已经好了']) {
    const generic = detectCancelIntent(text);
    assert.equal(generic?.kind, 'cancel', text);
    assert.equal(matchCancelTarget(generic, [guide]).action, 'no_match', `document prose is not a repair: ${text}`);
    assert.equal(matchCancelTarget(generic, [signing]).action, 'no_match', `signing validation is not the damaged installer repair: ${text}`);
    assert.equal(matchCancelTarget(generic, [repair]).lane?.id, 'repair', text);
    assert.equal(matchCancelTarget(generic, [guide, signing, repair]).lane?.id, 'repair', text);
  }

  const doc = { id: 'doc', title: '更新 CheckinHub 文档', brief: '补充安装包说明', status: 'running', kind: 'work' };
  const mixed = detectCancelIntent('CheckinHub 安装包已损坏的问题已解决了');
  assert.ok(mixed.tokens.includes('checkinhub'));
  assert.equal(matchCancelTarget(mixed, [doc]).action, 'no_match', 'one English brand token cannot outweigh missing Chinese defect coverage');
  const hub = { id: 'hub', title: '修复 CheckinHub 安装包损坏', status: 'running', kind: 'work' };
  assert.equal(matchCancelTarget(mixed, [doc, hub]).lane?.id, 'hub');
  assert.equal(matchCancelTarget(detectCancelIntent('CheckinHub 问题已解决'), [doc]).lane?.id, 'doc', 'pure brand referent still recalls its single task');
});

test('v0.35.0 rework match: a deictic English bug/issue needs evidence in the candidate, not just one unrelated active task', () => {
  const unrelated = { id: 'other', title: '调整按钮颜色', status: 'running', kind: 'work' };
  for (const text of ['这个bug搞定了', '这个issue已经解决了']) {
    const intent = detectCancelIntent(text);
    assert.equal(intent?.kind, 'cancel', text);
    assert.equal(intent.generic, true, text);
    assert.equal(intent.needsMention, true, text);
    assert.equal(matchCancelTarget(intent, [unrelated]).action, 'no_match', text);
  }
  assert.equal(matchCancelTarget(detectCancelIntent('这个bug搞定了'), [{ id: 'bug', title: '修复登录 bug', status: 'running', kind: 'work' }]).lane?.id, 'bug');
});

test('v0.35.0 rework match: primary-session possessive is blocked, reports never target a worker, and integration lanes are not auto-cancelled', () => {
  const live = [
    { id: 'l-1', title: '修复主会话的登录问题', brief: '员工负责主会话登录入口', status: 'running', kind: 'work' },
    { id: 'l-int', title: '总控集成与最终验收', brief: '主会话负责最终验收', status: 'running', kind: 'integration' },
  ];
  for (const text of ['主会话的问题已经解决了', '主会话已经完成', '项目经理的问题已修复', '你完成了', '主会话的任务不用继续了']) {
    const intent = detectCancelIntent(text);
    if (intent?.kind === 'cancel') {
      assert.equal(intent.blockedPrimary, true, `explicitly marked primary, never treated as a worker referent: ${text}`);
      assert.notEqual(matchCancelTarget(intent, live).action, 'cancel', text);
    } else {
      assert.notEqual(intent?.kind, 'cancel', text);
    }
  }
  const wholeIntegration = detectCancelIntent('总控集成与最终验收已经完成，无需继续做最终验收了');
  assert.equal(wholeIntegration?.kind, 'cancel');
  assert.notEqual(matchCancelTarget(wholeIntegration, live).lane?.id, 'l-int');
  // Even a matching title cannot auto-stop an integration lane; accountable
  // work is still selected normally when both kinds are present.
  const integrationOnly = [{ id: 'l-i', title: '修复登录无法连接', status: 'running', kind: 'integration' }];
  assert.equal(matchCancelTarget(detectCancelIntent('登录问题已经修复了'), integrationOnly).action, 'none');
  const mixed = detectCancelIntent('安装包已损坏的问题已解决');
  assert.equal(matchCancelTarget(mixed, [
    { id: 'l-int', title: '安装包集成验收', status: 'running', kind: 'integration' },
    { id: 'l-work', title: '修复安装包损坏', status: 'running', kind: 'work' },
  ]).lane?.id, 'l-work');
});

test('v0.35.0 rework intent: natural relay subjects stay reports, while “刚才提到的问题” remains a human referent', () => {
  const reports = [
    '员工说问题已经解决了', '执行者说登录问题已经解决了', '他们说问题已经解决了，先别停',
    '刚才员工报告问题已解决，但我不确定', '老板说问题已经解决了', '经理反馈登录问题已解决了',
    '主管说问题已修复', '负责人通知安装包已经修好', '客服：问题已经解决了', '测试人员说安装包问题已解决',
    '刚才通知说问题已解决', '刚才反馈说登录已经修复', '收到通知：问题已解决',
  ];
  for (const text of reports) assert.equal(detectCancelIntent(text), null, `reported result never auto-stops: ${text}`);

  const installer = { id: 'l-install', title: '修复安装包损坏', brief: '诊断安装包损坏', status: 'running', kind: 'work' };
  const other = { id: 'l-other', title: '调整按钮颜色', status: 'running', kind: 'work' };
  for (const text of ['刚才提到的问题已解决', '刚才反馈的问题已解决了', '之前说的问题已解决', '你刚才讲的问题已经修好了']) {
    const intent = detectCancelIntent(text);
    assert.equal(intent?.kind, 'cancel', `time-deictic problem is still a human resolution: ${text}`);
    assert.equal(intent.reference, '问题');
    assert.equal(intent.generic, true);
    assert.equal(matchCancelTarget(intent, [installer]).lane?.id, 'l-install', `single accountable worker only: ${text}`);
    assert.equal(matchCancelTarget(intent, [installer, other]).action, 'ambiguous', `two workers are never guessed: ${text}`);
  }
  const named = detectCancelIntent('刚才说的安装包问题已解决');
  assert.equal(named?.kind, 'cancel');
  assert.equal(matchCancelTarget(named, [installer, other]).lane?.id, 'l-install');
  // “主会话的问题” is a possessive referent, not a worker whose title happens
  // to mention the primary. It is recognized only to refuse touching primary.
  const primary = detectCancelIntent('主会话的问题已经解决了');
  assert.equal(primary?.blockedPrimary, true);
  assert.equal(matchCancelTarget(primary, [{ id: 'l-primary', title: '在错误提示中说明主会话与员工的职责', status: 'running', kind: 'work' }]).action, 'blocked');
});
