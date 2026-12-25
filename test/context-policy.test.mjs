import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PREFIX_REWRITING_TOOLS, REUSE_COST_REMINDER, WORKER_COST_RULE,
  isPrefixRewritingTool, prefixRewriteGuardMessage,
} from '../lib/context-policy.js';
import { attachPrimaryToolGuard, createPrimaryToolGuard } from '../lib/primary-policy.js';
import { reuseMessage, workerPrompt } from '../lib/coordinator.js';

const prefs = { enabled: true };
const roles = new Map([['main-1', 'main'], ['worker-1', 'worker'], ['readonly-1', 'readonly']]);
const locate = (agent) => ({ role: roles.get(agent.id) });
const exec = (id, name) => ({ agent: { id }, name });

test('cost policy: only the observed cache-cliff tool is hard-blocked; decompress stays available', () => {
  assert.deepEqual(PREFIX_REWRITING_TOOLS, ['compress']);
  assert.ok(Object.isFrozen(PREFIX_REWRITING_TOOLS));
  assert.throws(() => PREFIX_REWRITING_TOOLS.push('bash'), TypeError);
  for (const name of PREFIX_REWRITING_TOOLS) assert.equal(isPrefixRewritingTool(name), true);
  assert.equal(isPrefixRewritingTool('decompress'), false, 'restoring evidence from old folds is not denied');
  for (const name of ['compress ', 'COMPRESS', 'auto_compress', 'bash', '', undefined, null]) {
    assert.equal(isPrefixRewritingTool(name), false, `${String(name)} is not a rewrite tool`);
  }
});

test('cache guard stops only managed main/worker history rewrites with actionable, functional guidance', () => {
  const guard = createPrimaryToolGuard({ prefs, locate });
  for (const role of ['main', 'worker']) {
    for (const name of ['compress']) {
      const verdict = guard(exec(`${role}-1`, name));
      assert.equal(typeof verdict, 'string', `${role} ${name} is denied`);
      assert.equal(verdict, prefixRewriteGuardMessage(name));
      assert.match(verdict, /费用保护/);
      assert.match(verdict, /前缀缓存/);
      assert.match(verdict, new RegExp(`不要调用 ${name}`));
      assert.match(verdict, /原有任务、验收与历史均保留/);
      assert.match(verdict, /codrive_lane action=checkpoint/);
      assert.match(verdict, /action=relay 换新执行者/);
    }
    assert.equal(guard(exec(`${role}-1`, 'decompress')), undefined, 'old folded evidence can still be restored');
  }
  // The guard must not turn into a broad work restriction: employees keep
  // their tools, the main keeps coordination and read-only inspection.
  for (const name of ['bash', 'apply_patch', 'read', 'send_message', 'todo_write']) {
    assert.equal(guard(exec('worker-1', name)), undefined, `worker keeps ${name}`);
  }
  for (const name of ['codrive_lane', 'codrive_verify', 'read', 'codrive_spec']) {
    assert.equal(guard(exec('main-1', name)), undefined, `main keeps ${name}`);
  }
  assert.match(guard(exec('main-1', 'bash')), /主会话只做项目经理/, 'existing main policy is unchanged');
});

test('cache guard leaves unmanaged, disabled and paused sessions untouched and can be rolled back', () => {
  const guard = createPrimaryToolGuard({ prefs, locate });
  assert.equal(guard(exec('readonly-1', 'compress')), undefined);
  assert.equal(guard({ agent: { id: 'unbound-1' }, name: 'compress' }), undefined);
  assert.equal(guard({ name: 'compress' }), undefined);
  for (const id of ['main-1', 'worker-1']) {
    assert.equal(createPrimaryToolGuard({ prefs: { enabled: false }, locate })(exec(id, 'compress')), undefined);
    assert.equal(createPrimaryToolGuard({ prefs, locate, paused: (x) => x === id })(exec(id, 'compress')), undefined);
  }
  const rolledBack = createPrimaryToolGuard({ prefs, locate, protectPromptCache: false });
  assert.equal(rolledBack(exec('worker-1', 'compress')), undefined);
  assert.equal(rolledBack(exec('main-1', 'decompress')), undefined);
  assert.match(rolledBack(exec('main-1', 'bash')), /主会话只做项目经理/, 'opt-out only removes the new cache policy');
  const broken = createPrimaryToolGuard({ prefs, locate: () => { throw new Error('offline'); } });
  assert.equal(broken(exec('worker-1', 'compress')), undefined, 'identity lookup faults stay fail-open');
});

test('cache guard is installed through the same official host registration and uses no live model', () => {
  const registered = [];
  const cleanups = [];
  const ctx = {
    tools: { guard(fn) { registered.push(fn); return () => {}; } },
    effect(fn) { cleanups.push(fn()); },
  };
  assert.equal(attachPrimaryToolGuard(ctx, { prefs, locate }), true);
  assert.equal(registered.length, 1);
  assert.match(registered[0](exec('main-1', 'compress')), /费用保护/);
  assert.equal(registered[0](exec('worker-1', 'decompress')), undefined, 'decompress stays available for already folded evidence');
  assert.equal(registered[0](exec('worker-1', 'bash')), undefined);
  assert.equal(cleanups.length, 1);
  cleanups[0]();
});

test('cost guidance is fixed text wired into fresh and reused worker prompts without changing task criteria', () => {
  const lane = { id: 'l-1', title: '保持功能', text: '完成原任务并验证', brief: '只改目标模块', status: 'running' };
  const workspace = { path: 'C:/fixture-project' };
  const state = { policy: { mode: 'ask' } };
  for (const current of [lane, { ...lane, status: 'done', checkpoint: { revision: 2, summary: '已实现', verified: '测试通过', open: '', next: '' }, runCount: 2, updates: [] }]) {
    const prompt = workerPrompt(current, workspace, state);
    assert.ok(prompt.includes(WORKER_COST_RULE));
    assert.ok(prompt.includes(current.title));
    assert.ok(prompt.includes(current.text));
    assert.match(WORKER_COST_RULE, /不改变任务目标、质量或验收/);
    assert.match(WORKER_COST_RULE, /逐项验收证据/);
    assert.match(WORKER_COST_RULE, /checkpoint→relay/);
    assert.match(WORKER_COST_RULE, /短指针/);
    assert.match(WORKER_COST_RULE, /仍可使用 decompress/);
    assert.match(WORKER_COST_RULE, /宿主提示压缩或上下文将满时.*阶段交接信号/);
    assert.match(WORKER_COST_RULE, /同一失败且工作区未改时不要原样重跑/);
    assert.match(WORKER_COST_RULE, /最终交付前及每次新改动后仍运行受影响范围的完整检查/);
    assert.match(WORKER_COST_RULE, /通常不超过 2000 字符/);
  }
  const reused = reuseMessage({ ...lane, ownerName: '员工', ownerSessionId: 'w-1', runCount: 2, reuseCount: 1, acceptanceItems: [] }, { title: '旧切片', resultStatus: 'done' }, workspace.path);
  assert.ok(reused.includes(REUSE_COST_REMINDER));
  assert.match(reused, /不新建员工/);
  assert.match(REUSE_COST_REMINDER, /开发中先做受影响的最小检查/);
  assert.match(REUSE_COST_REMINDER, /最终交付前及新改动后仍做受影响范围的完整检查/);
  assert.match(REUSE_COST_REMINDER, /通常不超过 2000 字符/);
});
