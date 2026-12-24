import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COORDINATION_TOOL_PREFIX, PRIMARY_BLOCKED_TOOLS, attachPrimaryToolGuard,
  createPrimaryToolGuard, isCoordinationTool, isPrimaryPtcGateway,
  isPrimaryToolBlocked, primaryGuardMessage,
} from '../lib/primary-policy.js';

const prefs = { enabled: true };
const main = { agent: { id: 'main-1' }, name: 'bash' };
const worker = { agent: { id: 'worker-1' }, name: 'bash' };
const locate = (agent) => (agent.id === 'main-1' ? { role: 'main' } : { role: 'worker' });

test('v0.34 primary guard: only the bound main is denied implementation/waiting tools; workers and read-only PM tools pass through', () => {
  const guard = createPrimaryToolGuard({ prefs, locate });
  for (const name of ['wait_agent', 'subagent', 'workflow', 'bash', 'ops_bash', 'apply_patch', 'ops_edit', 'run_code', 'job_output']) {
    assert.equal(isPrimaryToolBlocked(name), true, `${name} is an employee execution/wait tool`);
    const verdict = guard({ ...main, name });
    assert.equal(typeof verdict, 'string');
    assert.match(verdict, /主会话只做项目经理/);
    assert.match(verdict, /codrive_dispatch/);
    assert.match(verdict, /结束本轮/);
    assert.match(verdict, /员工/);
  }
  for (const name of ['read', 'ops_glob', 'ops_grep', 'ops_inspect_local_file', 'web_search', 'codrive_dispatch', 'codrive_verify', 'codrive_spec', 'codrive_brief', 'codrive_lane', 'codrive_history', 'codrive_ask']) {
    assert.equal(guard({ ...main, name }), undefined, `${name} stays available`);
  }
  assert.equal(guard(worker), undefined, 'real employees keep their execution tools');
  assert.equal(guard({ name: 'bash' }), undefined, 'no agent identity means not the bound main');
  assert.equal(createPrimaryToolGuard({ prefs: { enabled: false }, locate })(main), undefined, 'disabled plugin does not interfere');
  assert.equal(createPrimaryToolGuard({ prefs, locate, paused: (id) => id === 'main-1' })(main), undefined, 'paused session is left to the host');
});

test('v0.34 primary guard is fail-open on broken identity lookup and gives name-specific retry guidance', () => {
  const broken = createPrimaryToolGuard({ prefs, locate: () => { throw new Error('registry offline'); } });
  assert.equal(broken(main), undefined, 'a lookup fault cannot break unrelated tools; prompt remains the fallback');
  const guard = createPrimaryToolGuard({ prefs, locate });
  assert.match(guard({ ...main, name: 'wait_agent' }), /不直接调用 wait_agent 等待或运行子任务/);
  assert.match(guard({ ...main, name: 'edit' }), /不亲自调用 edit 改代码、写文件或跑命令\/测试/);
  assert.match(guard({ ...main, name: 'cua_run_code' }), /不亲自调用 cua_run_code.*桌面控制与可执行代码工具/);
  assert.match(guard({ ...main, name: 'send_message' }), /不直接调用 send_message 联系或指挥员工/);
  assert.match(guard({ ...main, name: 'send_message' }), /codrive_dispatch 的 create\/update\/priority\/veto/);
  assert.match(guard({ ...main, name: 'send_message' }), /员工用原生 send_message 向主会话汇报不受影响/);
  assert.match(guard({ ...main, name: 'plugin_manager' }), /不亲自调用 plugin_manager 改插件/);
  assert.match(guard({ ...main, name: 'ask_user_question' }), /请用 codrive_ask 提交一个清晰选择/);
  assert.match(guard({ ...main, name: 'document_convert' }), /转换文档或重算交付文件/);
  assert.equal(guard({ ...main, name: undefined }), undefined);
  assert.equal(primaryGuardMessage('bash'), guard({ ...main, name: 'bash' }));
  assert.ok(Object.isFrozen(PRIMARY_BLOCKED_TOOLS));
  assert.equal(new Set(PRIMARY_BLOCKED_TOOLS).size, PRIMARY_BLOCKED_TOOLS.length, 'no duplicate guard names');
});

test('v0.34 primary guard registers only via the official ctx.tools.guard and disposes through ctx.effect', () => {
  const registered = [];
  const disposed = [];
  const cleanups = [];
  const ctx = {
    tools: { guard(fn) { registered.push(fn); return () => disposed.push(fn); } },
    effect(fn) { const cleanup = fn(); cleanups.push(cleanup); return cleanup; },
  };
  assert.equal(attachPrimaryToolGuard(ctx, { prefs, locate }), true);
  assert.equal(registered.length, 1);
  assert.match(registered[0](main), /主会话只做项目经理/);
  assert.equal(registered[0](worker), undefined);
  assert.equal(cleanups.length, 1);
  assert.deepEqual(disposed, [], 'not disposed while the plugin is active');
  cleanups[0]();
  assert.deepEqual(disposed, registered, 'effect cleanup unregisters the exact callback');
  assert.equal(attachPrimaryToolGuard({ tools: {} }, { prefs, locate }), false, 'missing extension is reported, not faked');
  assert.equal(attachPrimaryToolGuard({ tools: { guard: 'not-a-function' } }, { prefs, locate }), false);
});

test('v0.34.0 guard expansion: current executable tools, main-to-worker messages and installed host admin writes are covered without restricting employees', () => {
  const guard = createPrimaryToolGuard({ prefs, locate });
  const newDenied = [
    'cua_run_code', 'cua', 'fl_bash', 'send_message', 'session_send_message', 'ralph',
    'plugin_manager', 'schedule_create', 'schedule_edit', 'create_skill',
    'create_goal', 'update_goal', 'enter_worktree', 'exit_worktree', 'change_host',
    'team_task_create', 'team_task_update', 'document_convert', 'document_recalculate',
    'ask_user_question',
  ];
  for (const name of newDenied) {
    assert.equal(isPrimaryToolBlocked(name), true, `${name} is explicitly covered`);
    const verdict = guard({ ...main, name });
    assert.equal(typeof verdict, 'string', `${name} is rejected for the bound main`);
    assert.match(verdict, /^共驾台主会话守则：主会话只做项目经理/);
    assert.match(verdict, /codrive_dispatch/);
    assert.match(verdict, /结束本轮/);
    assert.match(verdict, /员工/);
    assert.equal(guard({ ...worker, name }), undefined, `${name} remains available to a real employee`);
  }
  for (const name of ['list_agents', 'list_subagent_models', 'get_goal', 'list_host', 'plugin_market', 'schedule_list', 'schedule_view', 'team_task_list', 'team_task_get', 'document_render', 'present', 'read_image', 'todo_write']) {
    assert.equal(isPrimaryToolBlocked(name), false, `${name} is read-only or PM presentation/planning`);
    assert.equal(guard({ ...worker, name }), undefined);
  }
  for (const name of ['list_agents', 'get_goal', 'list_host', 'plugin_market', 'schedule_list', 'schedule_view', 'team_task_list', 'team_task_get', 'document_render', 'present', 'read_image', 'todo_write']) {
    assert.equal(guard({ ...main, name }), undefined, `${name} stays available for inspection, presentation or personal planning`);
  }
});

const COORDINATION_TOOLS = [
  'codrive_brief', 'codrive_spec', 'codrive_dispatch', 'codrive_verify',
  'codrive_progress', 'codrive_ask', 'codrive_lane', 'codrive_history',
  // Present in the policy tests' allowlist although not yet registered;
  // any future tool in the plugin's own namespace must stay accessible too.
  'codrive_checkpoint', 'codrive_future_coordination',
];

// Shape observed from the installed DSH host's real ToolsService → PTC outer
// dispatch before the host invokes PTC runtime.run. It is not a native root:
// only a PTC root offers run_code directly to the model.
const outerPtc = {
  agent: main.agent, name: 'run_code', definition: { name: 'run_code' },
  token: 'host-call-token', callId: 'call-1', rootCallId: 'call-1',
};

function nestedExec(name, overrides = {}) {
  return {
    ...outerPtc, name, definition: { name }, callId: 'call-1:ptc:7',
    parent: { token: 'host-call-token', host: undefined }, ...overrides,
  };
}

test('l-9/r-33: every codrive_* tool is permanently allowed for the bound main, including future coordination tools', () => {
  const guard = createPrimaryToolGuard({ prefs, locate });
  assert.equal(COORDINATION_TOOL_PREFIX, 'codrive_');
  for (const name of COORDINATION_TOOLS) {
    assert.equal(isCoordinationTool(name), true, `${name} is in the plugin-owned coordination namespace`);
    assert.equal(isPrimaryToolBlocked(name), false, `${name} is never treated as an employee tool`);
    assert.equal(PRIMARY_BLOCKED_TOOLS.includes(name), false, `${name} is not in the blocked snapshot`);
    assert.equal(guard({ ...main, name }), undefined, `${name} direct call is open to the main`);
    assert.equal(guard({ ...nestedExec(name), agent: main.agent }), undefined, `${name} nested PTC call is also allowed`);
  }
  for (const name of ['codrive_', 'codrive', 'codrivebash', 'not_codrive_bash', 'Codrive_bash', 'bash']) {
    if (name !== 'bash') assert.equal(isCoordinationTool(name), false, `${name} does not spoof the coordination namespace`);
  }
  assert.equal(isPrimaryToolBlocked('bash'), true, 'the namespace exception does not make host tools readable as coordination');
});

test('l-9/r-33+r-35: only the host-dispatched outer PTC run_code gateway is prompt-only; direct or nested execution keeps its denial', () => {
  const guard = createPrimaryToolGuard({ prefs, locate });
  assert.equal(isPrimaryPtcGateway(outerPtc), true);
  assert.equal(guard(outerPtc), undefined, 'outer PTC program may enter and reach its inner codrive_* bindings');
  assert.equal(guard({ ...outerPtc, agent: worker.agent }), undefined, 'employees were already unrestricted');

  // A bare { name: 'run_code', agent } is not evidence of a host PTC root.
  const bareRunCode = { ...main, name: 'run_code' };
  assert.equal(isPrimaryPtcGateway(bareRunCode), false);
  assert.match(guard(bareRunCode), /不亲自调用 run_code/);
  // Any missing/contradictory part of the observed host shape fails closed.
  for (const [label, broken] of [
    ['no definition', { ...outerPtc, definition: undefined }],
    ['non-root definition', { ...outerPtc, definition: { name: 'bash' } }],
    ['no token', { ...outerPtc, token: undefined }],
    ['missing call id', { ...outerPtc, callId: undefined }],
    ['not root', { ...outerPtc, rootCallId: 'outer-2' }],
    ['nested call id', { ...outerPtc, callId: 'call-1:ptc:1' }],
    ['nested parent', { ...outerPtc, parent: {} }],
  ]) {
    assert.equal(isPrimaryPtcGateway(broken), false, `${label} is not the outer gateway`);
    assert.match(guard(broken) || '', /主会话只做项目经理/, `${label} remains denied`);
  }
  for (const name of ['cua_run_code', 'cua', 'bash', 'edit', 'write', 'wait_agent', 'subagent', 'send_message', 'ask_user_question', 'plugin_manager']) {
    assert.equal(isPrimaryPtcGateway({ ...outerPtc, name }), false);
    assert.match(guard({ ...outerPtc, name, definition: { name } }) || '', /主会话只做项目经理/, `${name} is not the coordination gateway`);
  }
});

test('l-9/r-35: inside an allowed PTC program every non-coordination host tool still reaches the guard, keeps its denial and never executes; employees remain unrestricted', () => {
  const guard = createPrimaryToolGuard({ prefs, locate });
  for (const name of PRIMARY_BLOCKED_TOOLS) {
    const exec = nestedExec(name);
    const verdict = guard({ ...exec, agent: main.agent });
    assert.equal(typeof verdict, 'string', `bound main nested ${name} must still be rejected`);
    assert.match(verdict, /^共驾台主会话守则：主会话只做项目经理/);
    assert.equal(guard({ ...exec, agent: worker.agent }), undefined, `worker nested ${name} remains unrestricted`);
  }
  assert.equal(isPrimaryPtcGateway(nestedExec('run_code')), false, 'a hypothetical nested run_code binding is not a gateway');
  assert.match(guard({ ...nestedExec('run_code'), agent: main.agent }) || '', /主会话只做项目经理/);
});
