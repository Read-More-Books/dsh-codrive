import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { apply, inject, name } from '../index.js';
import { archiveResponse, makeUpdateArchive } from './update-fixture.mjs';

function harness(config = {}) {
  const base = mkdtempSync(join(tmpdir(), 'codrive-host-'));
  const dirA = join(base, 'alpha');
  const dirB = join(base, 'beta');
  const nestedA = join(dirA, 'packages', 'child');
  mkdirSync(nestedA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  const roots = [{ id: 'a', title: 'Alpha', path: dirA }, { id: 'b', title: 'Beta', path: dirB }];
  const sessions = new Map([
    ['sess-a', { id: 'sess-a', session: { header: { cwd: dirA, title: '甲的协调者', agentPreset: 'orch-coordinator' } } }],
    ['sess-a-worker', { id: 'sess-a-worker', session: { header: { cwd: dirA, agentPreset: 'orch-executor' } } }],
    ['sess-b', { id: 'sess-b', session: { header: { cwd: dirB, title: '乙的员工', agentPreset: 'orch-executor' } } }],
  ]);
  const tools = new Map();
  const prompts = [];
  const routes = [];
  const deliveries = [];
  const signals = [];
  const warnings = [];
  const effects = [];
  const controller = {
    // Mirror the real sessionController.prompt(request, signal) contract:
    // it requires an AbortSignal and acknowledges admission with accepted.
    async prompt(request, signal) {
      signals.push(signal);
      signal.throwIfAborted();
      deliveries.push(request);
      if (request.sessionId === 'sess-b') throw new Error('会话已结束');
      return { accepted: true };
    },
  };
  const services = {
    agents: { get: (id) => sessions.get(id) },
    workspaceRegistry: { list: () => roots },
    sessionController: controller,
  };
  const ctx = {
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name); } },
    systemPrompt: { context(def) { prompts.push(def); return () => {}; } },
    webServer: { register(route) { routes.push(route); return () => {}; } },
    effect(fn) { const dispose = fn(); effects.push(dispose); return dispose; },
    get(key) { return services[key]; },
  };
  const stateDir = join(base, 'state');
  apply(ctx, { stateDir, updateAutoCheck: false, ...config });
  const execFor = (id) => ({ agent: sessions.get(id) });
  return { base, dirA, dirB, nestedA, sessions, services, tools, prompts, routes, deliveries, signals, warnings, effects, execFor, stateDir };
}

async function post(route, method, body, rawMethod = 'POST') {
  const req = Readable.from([Buffer.from(JSON.stringify(body ?? {}))]);
  req.method = rawMethod;
  req.url = `/codrive/api/${method}`;
  let status = 0;
  let headers = {};
  let text = '';
  const res = {
    writeHead(code, h) { status = code; headers = h; },
    end(chunk = '') { text += chunk; },
  };
  await route.handler(req, res);
  return { status, headers, json: text ? JSON.parse(text) : null };
}

test('host registers the co-drive tools, one lightweight prompt pointer and one API route', () => {
  const h = harness();
  assert.equal(name, 'dsh-codrive');
  assert.deepEqual(inject, ['tools', 'systemPrompt', 'webServer']);
  assert.deepEqual([...h.tools.keys()].sort(), ['codrive_ask', 'codrive_brief', 'codrive_dispatch', 'codrive_history', 'codrive_lane', 'codrive_progress', 'codrive_spec', 'codrive_verify']);
  assert.equal(h.prompts.length, 1);
  assert.equal(h.prompts[0].name, 'codrive:brief-digest');
  assert.equal(h.prompts[0].interpolate, false);
  assert.equal(h.routes.length, 1);
  assert.equal(h.routes[0].kind, 'prefix');
  assert.equal(h.routes[0].path, '/codrive/api');
  assert.equal(h.routes[0].auth, undefined, 'keep the webserver default auth (required)');
  assert.equal(h.warnings.length, 0);
});

test('tool schemas stay compact while keeping every public action, field and bound', () => {
  const h = harness();
  const expectedNames = ['codrive_ask', 'codrive_brief', 'codrive_dispatch', 'codrive_history', 'codrive_lane', 'codrive_progress', 'codrive_spec', 'codrive_verify'];
  assert.deepEqual([...h.tools.keys()].sort(), expectedNames);
  const expectedKeys = {
    codrive_brief: ['action', 'kind', 'id', 'text', 'rationale', 'scope', 'decision', 'replacementId', 'reason', 'include_retired', 'include_drafts', 'full'],
    codrive_spec: ['action', 'parentVersion', 'title', 'goals', 'constraints', 'requirements', 'assumptions', 'unknowns', 'changeKind', 'changeSummary', 'sourceUtteranceIds', 'version', 'reason'],
    codrive_ask: ['action', 'id', 'question', 'context', 'options', 'recommended', 'rationale', 'risk', 'reversible', 'impact'],
    codrive_dispatch: ['utteranceId', 'action', 'targetLaneId', 'title', 'brief', 'priority', 'dependsOn', 'specVersion', 'requirementIds', 'acceptance', 'acceptanceItems', 'text', 'detail', 'role', 'contextMode', 'route'],
    codrive_lane: ['action', 'reason', 'summary', 'verified', 'open', 'next'],
    codrive_history: ['query', 'type', 'id', 'laneId', 'limit'],
    codrive_progress: ['action', 'title', 'note', 'reset', 'steps', 'stepId', 'detail', 'evidence', 'status', 'blockedReason', 'reason'],
    codrive_verify: ['laneId', 'command', 'cwd', 'force', 'verdict', 'summary', 'evidence', 'checks'],
  };
  for (const [name, keys] of Object.entries(expectedKeys)) {
    const tool = h.tools.get(name);
    assert.deepEqual(Object.keys(tool.parameters.properties), keys, name);
    assert.equal(tool.parameters.additionalProperties, false, name);
    assert.ok(tool.description.length > 80, name);
  }
  assert.deepEqual(h.tools.get('codrive_brief').parameters.properties.action.enum, ['read', 'set_goal', 'add', 'update', 'retire', 'supersede']);
  assert.deepEqual(h.tools.get('codrive_brief').parameters.properties.kind.enum, ['constraint', 'decision', 'contract', 'artifact', 'note']);
  assert.deepEqual(h.tools.get('codrive_spec').parameters.properties.action.enum, ['read', 'save', 'restore', 'versions']);
  assert.deepEqual(h.tools.get('codrive_ask').parameters.properties.action.enum, ['ask', 'list', 'cancel']);
  assert.deepEqual(h.tools.get('codrive_dispatch').parameters.properties.action.enum, ['create', 'reuse', 'update', 'veto', 'priority', 'clarify']);
  assert.deepEqual(h.tools.get('codrive_lane').parameters.properties.action.enum, ['list', 'park', 'checkpoint', 'relay']);
  assert.deepEqual(h.tools.get('codrive_history').parameters.properties.type.enum, ['all', 'raw', 'spec', 'receipt', 'verification']);
  assert.deepEqual(h.tools.get('codrive_progress').parameters.properties.action.enum, ['plan', 'status', 'start', 'update', 'complete', 'reopen', 'cancel']);
  assert.deepEqual(h.tools.get('codrive_progress').parameters.properties.status.enum, ['pending', 'in_progress', 'needs_review', 'blocked']);
  assert.deepEqual(h.tools.get('codrive_verify').parameters.properties.verdict.enum, ['accepted', 'rejected']);
  // The fields, types, enums and bounds above are the interface. Descriptions are
  // the only part we compress; keep the historical schema baseline visible so a
  // future change that adds fixed prompt bytes fails this budget on purpose.
  const schemaChars = expectedNames.reduce((sum, name) => {
    const { description = '', parameters } = h.tools.get(name);
    return sum + (description.length + JSON.stringify(parameters).length);
  }, 0);
  // v0.25 adds structured per-item acceptance and evidence fields; keep the
  // fixed per-turn schema bytes bounded (8548 measured) instead of silently
  // drifting upward.
  assert.ok(schemaChars < 8600, `tool schemas grew back to ${schemaChars} chars (v0.17 baseline 9374; v0.25 budget 8600)`);
  assert.ok(h.tools.get('codrive_spec').parameters.properties.requirements.items.properties.status.enum.includes('removed'));
  assert.equal(h.tools.get('codrive_ask').parameters.properties.options.minItems, 2);
  assert.equal(h.tools.get('codrive_ask').parameters.properties.options.maxItems, 8);
  assert.equal(h.tools.get('codrive_ask').parameters.properties.impact.maximum, 50);
  assert.equal(h.tools.get('codrive_spec').parameters.properties.requirements.maxItems, 200);
  assert.equal(h.tools.get('codrive_dispatch').parameters.properties.priority.maximum, 9);
});

test('main prompt is a tiny byte-stable pointer; state writes never trigger another runtime-context copy', async () => {
  const h = harness();
  const brief = h.tools.get('codrive_brief');
  const spec = h.tools.get('codrive_spec');
  const main = h.sessions.get('sess-a');
  const prompt = () => h.prompts[0].text({ agent: main });
  const before = prompt();
  assert.match(before, /唯一主会话｜工作区/);
  assert.match(before, /codrive_brief action=read/);
  assert.ok(before.length < 900, `main pointer should stay tiny, got ${before.length} chars`);
  assert.doesNotMatch(before, /｜修订 /, 'volatile state versions must not enter the persistent system context');
  assert.equal(prompt(), before, 'unchanged state must render identical bytes');

  const marker = '实时状态长文标记-7c91';
  const longGoal = `${marker}：${'目标细节'.repeat(120)}`;
  assert.match(await brief.execute({ action: 'set_goal', text: longGoal }, h.execFor('sess-a')), /已设定工作区目标/);
  assert.match(await brief.execute({ action: 'add', kind: 'decision', text: `${marker}：选定按需读取` }, h.execFor('sess-a')), /已记录已定决策/);
  assert.match(await spec.execute({ action: 'save', title: '缓存优化', goals: ['保持功能'], requirements: [{ text: `${marker}：设计也要可查` }] }, h.execFor('sess-a')), /已保存活设计/);
  const after = prompt();
  assert.equal(after, before, 'DSH appends runtime-context whenever this text differs; state writes must leave every byte unchanged');
  assert.equal(prompt(), before, 're-reading after writes still renders the same bytes');
  assert.doesNotMatch(after, /实时状态长文标记-7c91/);
  assert.doesNotMatch(after, /已定决策/);
  const fullBrief = await brief.execute({ action: 'read' }, h.execFor('sess-a'));
  assert.ok(fullBrief.includes(marker));
  assert.ok(fullBrief.length > 500, 'on-demand read still returns the full live brief');
  assert.ok(fullBrief.length > after.length, 'the on-demand brief is much richer than the pointer');
  assert.match(await spec.execute({ action: 'read' }, h.execFor('sess-a')), /设计也要可查/);
});

test('large brief reads default to compact index; explicit full returns complete details', async () => {
  const h = harness();
  const brief = h.tools.get('codrive_brief');
  const lane = h.tools.get('codrive_lane');
  const exec = h.execFor('sess-a');
  assert.match(await brief.execute({ action: 'set_goal', text: '费用优化总目标-INDEX-KEEP' }, exec), /已设定工作区目标/);
  for (let i = 0; i < 9; i++) {
    const added = await brief.execute({ action: 'add', kind: 'note', text: `DETAIL-MARKER-${i}-${'细节'.repeat(700)}` }, exec);
    const id = added.match(/\[(e-\d+)\]/)?.[1];
    assert.ok(id, `created entry id: ${added}`);
    assert.equal((await post(h.routes[0], 'confirm_entry', { sessionId: 'sess-a', id })).status, 200, 'make the note a confirmed instruction so the routine view must include or index it');
  }
  const index = await brief.execute({ action: 'read' }, exec);
  assert.ok(index.length < 12000, `routine read stays small, got ${index.length}`);
  assert.match(index, /按需详情/);
  assert.match(index, /费用优化总目标-INDEX-KEEP/);
  assert.doesNotMatch(index, /DETAIL-MARKER-/);
  const full = await brief.execute({ action: 'read', full: true }, exec);
  assert.ok(full.length > 12000);
  for (let i = 0; i < 9; i++) assert.ok(full.includes(`DETAIL-MARKER-${i}-`), 'full read keeps every note');
  const listed = await lane.execute({ action: 'list' }, exec);
  assert.match(listed, /按需详情/);
  assert.doesNotMatch(listed, /DETAIL-MARKER-/);
});

test('only the bound main sees the brief; workers and other top-level sessions are closed out; workspaces stay isolated', async () => {
  const h = harness();
  const brief = h.tools.get('codrive_brief');
  const ask = h.tools.get('codrive_ask');
  let out = await brief.execute({ action: 'set_goal', text: '甲的机密交付目标' }, h.execFor('sess-a'));
  assert.match(out, /已设定工作区目标/);
  out = await brief.execute({ action: 'add', kind: 'constraint', text: '只改甲目录', rationale: '写域隔离' }, h.execFor('sess-a'));
  assert.match(out, /已记录硬约束 \[e-1\]/);
  out = await ask.execute(
    {
      action: 'ask',
      question: '甲要选哪个方案？',
      context: '两个都能用',
      options: [{ label: '先稳', description: '低风险' }, { label: '先快', description: '早点看到效果' }],
      recommended: '先稳',
      rationale: '先保证不串台',
      risk: 'low',
      reversible: true,
    },
    h.execFor('sess-a'),
  );
  assert.match(out, /已提交决策请求 \[q-1\]/);
  assert.match(out, /你的推荐：a\. 先稳/);
  assert.match(out, /不要轮询等待/);
  // A second top-level session is not allowed to read the shared brief or
  // receive it in its prompt. Executing children get only their own slice via
  // the scoped worker channel (covered in orchestration.test.mjs).
  const digestWorker = h.prompts[0].text({ agent: h.sessions.get('sess-a-worker') });
  assert.match(digestWorker, /不是主会话，只读查看任务/);
  assert.equal(digestWorker.includes('甲的机密交付目标'), false);
  assert.equal(digestWorker.includes('只改甲目录'), false);
  const readWorker = await brief.execute({ action: 'read' }, h.execFor('sess-a-worker'));
  assert.match(readWorker, /已有唯一主会话，本会话只读/);
  assert.equal(readWorker.includes('甲要选哪个方案'), false);
  assert.equal(readWorker.includes('先保证不串台'), false);
  const refusedWrite = await brief.execute({ action: 'add', kind: 'constraint', text: '越权写入' }, h.execFor('sess-a-worker'));
  assert.match(refusedWrite, /唯一主会话/);
  // Workspace B sees nothing, in prompt or via the API.
  const digestB = h.prompts[0].text({ agent: h.sessions.get('sess-b') });
  assert.match(digestB, /唯一主会话｜工作区 .*beta/);
  assert.equal(digestB.includes('甲的机密交付目标'), false);
  assert.equal(digestB.includes('只改甲目录'), false);
  assert.equal(digestB.includes('甲要选哪个方案'), false);
  const readB = await brief.execute({ action: 'read' }, h.execFor('sess-b'));
  assert.match(readB, /当前为空/);
  assert.equal(readB.includes('甲'), false);
  const route = h.routes[0];
  const stateB = await post(route, 'state', { sessionId: 'sess-b' });
  assert.equal(stateB.status, 200);
  assert.equal(stateB.json.state.goal, null);
  assert.equal(stateB.json.state.entries.length, 0);
  assert.equal(stateB.json.state.questions.length, 0);
  const stateA = await post(route, 'state', { sessionId: 'sess-a' });
  assert.equal(stateA.status, 200);
  assert.equal(stateA.json.state.goal.text, '甲的机密交付目标');
  assert.equal(stateA.json.state.questions.length, 1);
  assert.equal(stateA.json.state.identity.role, 'main');
  const workerView = await post(route, 'state', { sessionId: 'sess-a-worker' });
  assert.equal(workerView.json.state.identity.role, 'readonly');
  assert.equal(workerView.json.state.identity.isPrimary, false);
  const workerWrite = await post(route, 'set_goal', { sessionId: 'sess-a-worker', text: '旁路主会话' });
  assert.notEqual(workerWrite.status, 200);
  // B cannot answer or touch A's question and entry ids (they do not exist in B).
  const crossAnswer = await post(route, 'answer', { sessionId: 'sess-b', questionId: 'q-1', optionId: 'a' });
  assert.equal(crossAnswer.status, 409);
  assert.equal(crossAnswer.json.code, 'NOT_FOUND');
  const crossRetire = await post(route, 'retire_entry', { sessionId: 'sess-b', id: 'e-1' });
  assert.equal(crossRetire.status, 409);
  // A path in the body is ignored: workspace comes only from the live session.
  const spoof = await post(route, 'set_goal', { sessionId: 'sess-b', text: '只属于乙的目标', workspace: h.dirA, workspacePath: h.dirA, cwd: h.dirA });
  assert.equal(spoof.status, 200);
  assert.equal(spoof.json.state.goal.text, '只属于乙的目标');
  const stateAAfter = await post(route, 'state', { sessionId: 'sess-a' });
  assert.equal(stateAAfter.json.state.goal.text, '甲的机密交付目标');
  assert.equal(h.prompts[0].text({ agent: h.sessions.get('sess-a') }).includes('只属于乙的目标'), false);
  assert.equal(stateA.json.state.entries[0].by.name, '甲的协调者');
  assert.equal(stateAAfter.json.state.questions[0].by.sessionId, 'sess-a');
});

test('human answer via API becomes a decision, wakes the asking session, and is visible to the team', async () => {
  const h = harness();
  const brief = h.tools.get('codrive_brief');
  const ask = h.tools.get('codrive_ask');
  await brief.execute({ action: 'set_goal', text: '目标' }, h.execFor('sess-a'));
  await ask.execute(
    {
      action: 'ask',
      question: '采用哪个存储位置？',
      options: [{ label: '仓库内' }, { label: 'DSH_HOME' }],
      recommended: '仓库内',
    },
    h.execFor('sess-a'),
  );
  const route = h.routes[0];
  // Tools cannot answer: there is no answer action.
  const toolAnswer = await ask.execute({ action: 'answer', id: 'q-1', optionId: 'a' }, h.execFor('sess-a'));
  assert.match(toolAnswer, /action 必须是 ask \/ list \/ cancel/);
  const badOption = await post(route, 'answer', { sessionId: 'sess-a', questionId: 'q-1', optionId: 'z' });
  assert.equal(badOption.status, 400);
  assert.equal(badOption.json.code, 'INVALID_OPTION');
  const ok = await post(route, 'answer', { sessionId: 'sess-a', questionId: 'q-1', optionId: 'b', comment: '别进 git' });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.delivered, true);
  assert.equal(ok.json.answered, 'q-1');
  const q = ok.json.state.questions[0];
  assert.equal(q.status, 'answered');
  assert.equal(q.answer.optionId, 'b');
  assert.equal(q.answer.delivered, true);
  const decision = ok.json.state.entries.find((e) => e.kind === 'decision' && e.sourceQuestionId === 'q-1');
  assert.ok(decision);
  assert.equal(decision.by.role, 'human');
  assert.match(decision.text, /采用哪个存储位置？ → DSH_HOME/);
  assert.equal(h.deliveries.length, 1);
  assert.ok(h.signals[0] instanceof AbortSignal, 'prompt must receive an AbortSignal as its second argument');
  assert.equal(h.signals[0].aborted, false);
  assert.equal(h.deliveries[0].sessionId, 'sess-a');
  assert.equal(h.deliveries[0].mode, 'queue');
  assert.equal(h.deliveries[0].content[0].type, 'text');
  assert.match(h.deliveries[0].content[0].text, /用户选择：b\. DSH_HOME/);
  assert.match(h.deliveries[0].content[0].text, /补充说明：别进 git/);
  assert.match(h.deliveries[0].requestId, /^codrive-answer-/);
  const digest = h.prompts[0].text({ agent: h.sessions.get('sess-a-worker') });
  assert.match(digest, /不是主会话，只读查看任务/);
  assert.equal(digest.includes('采用哪个存储位置？'), false);
  const list = await ask.execute({ action: 'list' }, h.execFor('sess-a'));
  assert.match(list, /用户已选/);
  const again = await post(route, 'answer', { sessionId: 'sess-a', questionId: 'q-1', optionId: 'a' });
  assert.equal(again.status, 409);
  assert.equal(again.json.code, 'NOT_OPEN');
  assert.equal(h.deliveries.length, 1, 'no duplicate wake-up');
});

test('answer is saved even when waking the asker fails; API errors are contained', async () => {
  const h = harness();
  const ask = h.tools.get('codrive_ask');
  const brief = h.tools.get('codrive_brief');
  await ask.execute({ action: 'ask', question: '乙的问题', options: [{ label: '可以' }, { label: '不行' }] }, h.execFor('sess-b'));
  const route = h.routes[0];
  const res = await post(route, 'answer', { sessionId: 'sess-b', questionId: 'q-1', optionId: 'a' });
  assert.equal(res.status, 200);
  assert.equal(res.json.delivered, false);
  assert.match(res.json.deliveryError, /会话已结束/);
  assert.equal(res.json.state.questions[0].answer.delivered, false);
  assert.match(res.json.state.questions[0].answer.deliveryError, /会话已结束/);
  assert.match(await brief.execute({ action: 'read' }, h.execFor('sess-b')), /乙的问题 → 可以/);
  // Validation errors from tools come back as readable strings, not throws.
  assert.match(await brief.execute({ action: 'add', kind: 'nonsense', text: 'x' }, h.execFor('sess-b')), /codrive_brief 失败：kind 必须是/);
  assert.match(await ask.execute({ action: 'ask', question: '只有一个选项', options: [{ label: 'yes' }] }, h.execFor('sess-b')), /codrive_ask 失败：至少提供 2 个选项/);
  // API edge cases.
  assert.equal((await post(route, 'state', { sessionId: 'sess-b' }, 'GET')).status, 405);
  assert.equal((await post(route, 'nope', { sessionId: 'sess-b' })).status, 400);
  const dead = await post(route, 'state', { sessionId: 'ghost' });
  assert.equal(dead.status, 409);
  assert.equal(dead.json.code, 'SESSION_NOT_LIVE');
  const missing = await post(route, 'state', {});
  assert.equal(missing.status, 400);
  assert.equal(missing.json.code, 'INVALID_SESSION');
  const missingAgent = await post(route, 'state', { sessionId: 'sess-a', agent: 'sess-b' });
  assert.equal(missingAgent.status, 200);
  assert.equal(missingAgent.json.state.goal, null, 'extra identity fields in the body are ignored');
  assert.ok(h.warnings.some((w) => w.includes('答复未能送回原会话')));
});

test('an unacknowledged delivery is reported as not delivered and never throws', async () => {
  const h = harness();
  await h.tools.get('codrive_ask').execute(
    { action: 'ask', question: '甲的问题', options: [{ label: '可以' }, { label: '不行' }] },
    h.execFor('sess-a'),
  );
  // Real host acknowledges with { accepted: true }; anything else must not be
  // reported to the user as delivered.
  h.services.sessionController.prompt = async () => ({ accepted: false });
  const res = await post(h.routes[0], 'answer', { sessionId: 'sess-a', questionId: 'q-1', optionId: 'a' });
  assert.equal(res.status, 200);
  assert.equal(res.json.delivered, false);
  assert.equal(res.json.deliveryError, '原会话未接受答复投递');
  assert.equal(res.json.state.questions[0].status, 'answered');
  assert.equal(res.json.state.questions[0].answer.delivered, false);
  assert.equal(res.json.state.questions[0].answer.deliveryError, '原会话未接受答复投递');
  // The answer itself is durable and visible to the team even if the receipt is not.
  // The automatic prompt only points to state; the complete brief is read on demand.
  const reminder = h.prompts[0].text({ agent: h.sessions.get('sess-a') });
  assert.match(reminder, /唯一主会话｜工作区/);
  assert.equal(reminder.includes('甲的问题 → 可以'), false);
  assert.match(await h.tools.get('codrive_brief').execute({ action: 'read' }, h.execFor('sess-a')), /甲的问题 → 可以/);
});

test('retire through tools and bad JSON body', async () => {
  const h = harness();
  const brief = h.tools.get('codrive_brief');
  await brief.execute({ action: 'add', kind: 'note', text: '一条备注' }, h.execFor('sess-a'));
  assert.match(await brief.execute({ action: 'update', id: 'e-1', text: '一条已修订备注' }, h.execFor('sess-a')), /已修订 \[e-1\]/);
  assert.match(await brief.execute({ action: 'retire', id: 'e-1' }, h.execFor('sess-a')), /已移除 \[e-1\]/);
  assert.match(await brief.execute({ action: 'read', include_retired: true }, h.execFor('sess-a')), /一条已修订备注/);
  const route = h.routes[0];
  const req = Readable.from([Buffer.from('{bad')]);
  req.method = 'POST';
  req.url = '/codrive/api/state';
  let status = 0;
  let text = '';
  await route.handler(req, { writeHead(code) { status = code; }, end(chunk = '') { text += chunk; } });
  assert.equal(status, 400);
  assert.equal(JSON.parse(text).code, 'INVALID_JSON');
});

test('API protects human content, records revisions, and supports human undo', async () => {
  const h = harness();
  const route = h.routes[0];
  const brief = h.tools.get('codrive_brief');
  let res = await post(route, 'set_goal', { sessionId: 'sess-a', text: '用户定的目标' });
  assert.equal(res.status, 200);
  assert.equal(res.json.state.goal.by.role, 'human');
  assert.match(await brief.execute({ action: 'set_goal', text: 'agent 试图覆盖' }, h.execFor('sess-a')), /不能直接覆盖/);
  assert.equal((await post(route, 'state', { sessionId: 'sess-a' })).json.state.goal.text, '用户定的目标');

  res = await post(route, 'add_entry', { sessionId: 'sess-a', kind: 'constraint', text: '用户硬约束' });
  assert.equal(res.json.state.entries[0].by.role, 'human');
  assert.match(await brief.execute({ action: 'update', id: 'e-1', text: 'agent 改写硬约束' }, h.execFor('sess-a')), /不能直接改写/);
  assert.match(await brief.execute({ action: 'retire', id: 'e-1' }, h.execFor('sess-a')), /不能直接移除/);
  res = await post(route, 'state', { sessionId: 'sess-a' });
  assert.equal(res.json.state.entries[0].text, '用户硬约束');
  assert.equal(res.json.state.entries[0].status, 'active');

  await brief.execute({ action: 'add', kind: 'decision', text: 'agent 的草案', rationale: '初稿' }, h.execFor('sess-a'));
  res = await post(route, 'update_entry', { sessionId: 'sess-a', id: 'e-2', text: '用户修订确认', rationale: '用户理由' });
  assert.equal(res.status, 200);
  let confirmed = res.json.state.entries.find((e) => e.id === 'e-2');
  assert.equal(confirmed.protectedByHuman, true);
  assert.equal(confirmed.by.role, 'agent');
  assert.equal(confirmed.revisions.length, 1);
  assert.deepEqual(confirmed.revisions[0].previous, { text: 'agent 的草案', rationale: '初稿' });
  assert.match(await brief.execute({ action: 'update', id: 'e-2', text: 'agent 第二次覆盖' }, h.execFor('sess-a')), /不能直接改写/);
  assert.match(await brief.execute({ action: 'retire', id: 'e-2' }, h.execFor('sess-a')), /不能直接移除/);

  res = await post(route, 'retire_entry', { sessionId: 'sess-a', id: 'e-2' });
  assert.equal(res.status, 200);
  assert.equal(res.json.state.entries.find((e) => e.id === 'e-2').status, 'retired');
  res = await post(route, 'restore_entry', { sessionId: 'sess-a', id: 'e-2' });
  assert.equal(res.status, 200);
  confirmed = res.json.state.entries.find((e) => e.id === 'e-2');
  assert.equal(confirmed.status, 'active');
  assert.ok(confirmed.restoredAt);
  assert.equal(confirmed.revisions.length, 1, 'undo keeps revision history');
  res = await post(route, 'restore_entry', { sessionId: 'sess-a', id: 'e-2' });
  assert.equal(res.status, 409);
  assert.equal(res.json.code, 'ALREADY_ACTIVE');

  // Another workspace cannot restore or revise by id.
  res = await post(route, 'restore_entry', { sessionId: 'sess-b', id: 'e-2' });
  assert.equal(res.status, 409);
  assert.equal(res.json.code, 'NOT_FOUND');
  res = await post(route, 'update_entry', { sessionId: 'sess-b', id: 'e-2', text: '串台改写' });
  assert.equal(res.status, 409);
  assert.equal(res.json.code, 'NOT_FOUND');

  res = await post(route, 'clear_goal', { sessionId: 'sess-a' });
  assert.equal(res.status, 200);
  assert.equal(res.json.state.goal, null);
  res = await post(route, 'clear_goal', { sessionId: 'sess-a' });
  assert.equal(res.status, 400);
  assert.equal(res.json.code, 'NOTHING_TO_UPDATE');
});

test('failed answer delivery can be retried idempotently after the asker becomes reachable', async () => {
  const h = harness();
  await h.tools.get('codrive_ask').execute(
    { action: 'ask', question: '回执失败后能重试吗？', options: [{ label: '能' }, { label: '不能' }] },
    h.execFor('sess-b'),
  );
  const route = h.routes[0];
  let res = await post(route, 'answer', { sessionId: 'sess-b', questionId: 'q-1', optionId: 'a' });
  assert.equal(res.status, 200);
  assert.equal(res.json.delivered, false);
  assert.equal(res.json.accepted, false);
  assert.match(res.json.deliveryError, /会话已结束/);
  let answer = res.json.state.questions[0].answer;
  assert.equal(answer.deliveryState, 'failed');
  assert.ok(answer.deliveryUpdatedAt);
  assert.equal(h.deliveries.length, 1, 'the host attempted delivery once and rejected it');
  assert.equal((await post(route, 'retry_delivery', { sessionId: 'sess-b', questionId: 'q-1' })).status, 200);
  assert.equal(h.deliveries.length, 2, 'first retry is attempted again, but still fails; answer remains saved');

  h.services.sessionController.prompt = async (request, signal) => {
    h.signals.push(signal);
    signal.throwIfAborted();
    h.deliveries.push(request);
    return { accepted: true };
  };
  h.deliveries.length = 0;
  h.signals.length = 0;
  // Another workspace cannot retry sess-b's receipt.
  res = await post(route, 'retry_delivery', { sessionId: 'sess-a', questionId: 'q-1' });
  assert.equal(res.status, 409);
  assert.equal(res.json.code, 'NOT_FOUND');
  assert.equal(h.deliveries.length, 0);

  res = await post(route, 'retry_delivery', { sessionId: 'sess-b', questionId: 'q-1' });
  assert.equal(res.status, 200);
  assert.equal(res.json.delivered, true);
  assert.equal(res.json.accepted, true);
  assert.equal(res.json.retried, true);
  assert.equal('deliveryError' in res.json, false);
  assert.equal(h.deliveries.length, 1);
  assert.equal(h.deliveries[0].sessionId, 'sess-b');
  assert.equal(h.deliveries[0].mode, 'queue');
  assert.match(h.deliveries[0].content[0].text, /用户选择：a\. 能/);
  assert.ok(h.signals[0] instanceof AbortSignal);
  answer = res.json.state.questions[0].answer;
  assert.equal(answer.delivered, true);
  assert.equal(answer.deliveryState, 'queued');
  assert.equal('deliveryError' in answer, false);

  res = await post(route, 'retry_delivery', { sessionId: 'sess-b', questionId: 'q-1' });
  assert.equal(res.status, 200);
  assert.equal(res.json.delivered, true);
  assert.equal(res.json.alreadyQueued, true);
  assert.equal(h.deliveries.length, 1, 'a recorded queued receipt is never sent twice');

  await h.tools.get('codrive_ask').execute(
    { action: 'ask', question: '还没回答的问题', options: [{ label: '是' }, { label: '否' }] },
    h.execFor('sess-b'),
  );
  res = await post(route, 'retry_delivery', { sessionId: 'sess-b', questionId: 'q-2' });
  assert.equal(res.status, 409);
  assert.equal(res.json.code, 'NOT_ANSWERED');
  res = await post(route, 'retry_delivery', { sessionId: 'sess-b', questionId: 'q-999' });
  assert.equal(res.status, 409);
  assert.equal(res.json.code, 'NOT_FOUND');
});

test('concurrent answer and retry requests share one delivery attempt', async () => {
  const h = harness();
  await h.tools.get('codrive_ask').execute(
    { action: 'ask', question: '连点会重复送回吗？', options: [{ label: '不会' }, { label: '会' }] },
    h.execFor('sess-b'),
  );
  const route = h.routes[0];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let attempts = 0;
  h.services.sessionController.prompt = async (request, signal) => {
    attempts += 1;
    await gate;
    signal.throwIfAborted();
    h.deliveries.push(request);
    return { accepted: true };
  };
  // First request commits the answer, then waits while the host acknowledges it.
  const answering = post(route, 'answer', { sessionId: 'sess-b', questionId: 'q-1', optionId: 'a' });
  await new Promise((resolve) => setImmediate(resolve));
  // A second panel (or a reload) asks to retry before the first receipt returns.
  const retrying = post(route, 'retry_delivery', { sessionId: 'sess-b', questionId: 'q-1' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 1, 'the retry joined the in-flight answer delivery');
  release();
  const [answered, retried] = await Promise.all([answering, retrying]);
  assert.equal(answered.status, 200);
  assert.equal(answered.json.delivered, true);
  assert.equal(retried.status, 200);
  assert.equal(retried.json.delivered, true);
  assert.equal(retried.json.accepted, true);
  assert.equal(h.deliveries.length, 1, 'only one message was queued');
  assert.equal(h.deliveries[0].requestId.startsWith('codrive-answer-'), true);
  assert.equal(answered.json.state.questions[0].answer.deliveryState, 'queued');
  assert.ok(answered.json.state.questions[0].answer.deliveryUpdatedAt);
  // Once acknowledged, even a later request is a no-op.
  const again = await post(route, 'retry_delivery', { sessionId: 'sess-b', questionId: 'q-1' });
  assert.equal(again.json.alreadyQueued, true);
  assert.equal(h.deliveries.length, 1);
});

test('concurrent failed retries collapse, but a later retry gets a fresh attempt', async () => {
  const h = harness();
  await h.tools.get('codrive_ask').execute(
    { action: 'ask', question: '失败后能再试吗？', options: [{ label: '能' }, { label: '不能' }] },
    h.execFor('sess-b'),
  );
  const route = h.routes[0];
  let res = await post(route, 'answer', { sessionId: 'sess-b', questionId: 'q-1', optionId: 'a' });
  assert.equal(res.json.delivered, false);
  assert.equal(h.deliveries.length, 1);
  let attempts = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  h.services.sessionController.prompt = async () => {
    attempts += 1;
    await gate;
    throw new Error('暂时不可达');
  };
  const first = post(route, 'retry_delivery', { sessionId: 'sess-b', questionId: 'q-1' });
  await new Promise((resolve) => setImmediate(resolve));
  const second = post(route, 'retry_delivery', { sessionId: 'sess-b', questionId: 'q-1' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 1, 'two simultaneous retries make one host call');
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.json.delivered, false);
  assert.equal(b.json.delivered, false);
  assert.match(a.json.deliveryError, /暂时不可达/);
  assert.match(b.json.deliveryError, /暂时不可达/);
  assert.equal(h.deliveries.length, 1, 'the failed retry was not recorded as queued');
  // The lock is released after settlement, so an explicit later retry can succeed.
  h.services.sessionController.prompt = async (request, signal) => {
    attempts += 1;
    return { accepted: true };
  };
  res = await post(route, 'retry_delivery', { sessionId: 'sess-b', questionId: 'q-1' });
  assert.equal(res.json.delivered, true);
  assert.equal(attempts, 2);
});

test('plugin enable switch persists, gates tools and RPC, and keeps existing records', async () => {
  const h = harness();
  const route = h.routes[0];
  const brief = h.tools.get('codrive_brief');
  let res = await post(route, 'set_goal', { sessionId: 'sess-a', text: '停用前的目标' });
  assert.equal(res.status, 200);
  res = await post(route, 'set_settings', { sessionId: 'sess-a', enabled: false });
  assert.equal(res.status, 200);
  assert.equal(res.json.settings.enabled, false);
  assert.equal(JSON.parse(readFileSync(join(h.stateDir, 'settings.json'), 'utf8')).enabled, false);

  // No context block, tool work, task dispatch or API mutation while disabled.
  assert.equal(h.prompts[0].text({ agent: h.sessions.get('sess-a') }), '');
  for (const name of h.tools.keys()) {
    const out = await h.tools.get(name).execute({ action: 'read' }, h.execFor('sess-a'));
    assert.match(out, /已.*停用|未启用/, name);
  }
  const blocked = await post(route, 'set_goal', { sessionId: 'sess-a', text: '不应写入' });
  assert.notEqual(blocked.status, 200);
  assert.match(blocked.json.error, /停用/);
  const state = await post(route, 'state', { sessionId: 'sess-a' });
  assert.equal(state.json.state.enabled, false);
  assert.equal(state.json.state.goal.text, '停用前的目标', 'records survive while disabled');
  assert.equal(h.deliveries.length, 0);

  res = await post(route, 'set_settings', { sessionId: 'sess-a', enabled: true });
  assert.equal(res.json.settings.enabled, true);
  const restoredReminder = h.prompts[0].text({ agent: h.sessions.get('sess-a') });
  assert.match(restoredReminder, /唯一主会话｜工作区/);
  assert.equal(restoredReminder.includes('停用前的目标'), false);
  assert.match(await h.tools.get('codrive_brief').execute({ action: 'read' }, h.execFor('sess-a')), /停用前的目标/);
  res = await post(route, 'set_goal', { sessionId: 'sess-a', text: '重新启用后的目标' });
  assert.equal(res.status, 200);
  assert.equal(res.json.state.goal.text, '重新启用后的目标');
});

test('per-session quick pause is ephemeral, leaves global enable and saved state untouched, and gates tools/prompts/RPC', async () => {
  const h = harness();
  const route = h.routes[0];
  let res = await post(route, 'set_goal', { sessionId: 'sess-a', text: '暂停前的目标' });
  assert.equal(res.status, 200);
  res = await post(route, 'set_session_paused', { sessionId: 'sess-a', paused: true });
  assert.equal(res.status, 200);
  assert.equal(res.json.state.paused, true);
  assert.equal(res.json.state.enabled, true);
  assert.equal(res.json.state.goal.text, '暂停前的目标');
  const settings = await post(route, 'settings', { sessionId: 'sess-a' });
  assert.equal(settings.json.settings.enabled, true, 'quick pause never toggles the global switch');
  assert.equal(settings.json.settings.paused, true);
  assert.equal(existsSync(join(h.stateDir, 'settings.json')), false, 'quick pause must not write the global settings file');
  assert.equal(h.prompts[0].text({ agent: h.sessions.get('sess-a') }), '');
  for (const name of ['codrive_brief', 'codrive_spec', 'codrive_ask', 'codrive_dispatch', 'codrive_lane', 'codrive_verify', 'codrive_history']) {
    const out = await h.tools.get(name).execute({ action: 'read' }, h.execFor('sess-a'));
    assert.match(out, /暂时关闭/, name);
  }
  const blocked = await post(route, 'set_goal', { sessionId: 'sess-a', text: '暂停中不应写入' });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json.code, 'SESSION_PAUSED');
  assert.equal((await post(route, 'state', { sessionId: 'sess-a' })).json.state.goal.text, '暂停前的目标');
  // Pausing this one session does not pause the global plugin for another one.
  assert.match(h.prompts[0].text({ agent: h.sessions.get('sess-a-worker') }) || '', /./);
  res = await post(route, 'set_session_paused', { sessionId: 'sess-a', paused: false });
  assert.equal(res.status, 200);
  assert.equal(res.json.state.paused, false);
  assert.equal(res.json.state.enabled, true);
  const resumedReminder = h.prompts[0].text({ agent: h.sessions.get('sess-a') });
  assert.match(resumedReminder, /唯一主会话｜工作区/);
  assert.equal(resumedReminder.includes('暂停前的目标'), false);
  assert.match(await h.tools.get('codrive_brief').execute({ action: 'read' }, h.execFor('sess-a')), /暂停前的目标/);
  res = await post(route, 'set_goal', { sessionId: 'sess-a', text: '恢复后继续' });
  assert.equal(res.status, 200);
  res = await post(route, 'set_session_paused', { sessionId: 'sess-a', paused: 'yes' });
  assert.notEqual(res.status, 200);
});

test('workspace defaults to the session folder, not the registered parent; override is explicit, warned and reversible', async () => {
  const h = harness();
  const route = h.routes[0];
  // sess-a is in dirA; sess-a-worker is in same folder by default. Create a sibling
  // session in a nested folder under the registered root: it must stay independent.
  const nestedId = 'sess-a-nested';
  h.sessions.set(nestedId, { id: nestedId, session: { header: { cwd: h.nestedA, title: '嵌套文件夹会话' } } });
  const a = (await post(route, 'settings', { sessionId: 'sess-a' })).json.settings;
  const nested = (await post(route, 'settings', { sessionId: nestedId })).json.settings;
  assert.equal(a.workspace.detected, a.workspace.effective);
  assert.equal(nested.workspace.detected, nested.workspace.effective);
  assert.notEqual(nested.workspace.effective.toLowerCase(), a.workspace.effective.toLowerCase());
  await post(route, 'set_goal', { sessionId: 'sess-a', text: '仅属于 alpha 文件目录' });
  const nestedState = (await post(route, 'state', { sessionId: nestedId })).json.state;
  assert.equal(nestedState.goal, null, 'nested session folder gets its own workspace');

  let res = await post(route, 'set_goal', { sessionId: nestedId, text: '写错前' });
  assert.equal(res.status, 200);
  res = await post(route, 'set_workspace_override', { sessionId: nestedId, folder: h.dirA });
  assert.equal(res.status, 200);
  assert.equal(res.json.settings.workspace.overridden, true);
  assert.equal(res.json.settings.workspace.effective.toLowerCase(), a.workspace.effective.toLowerCase());
  assert.equal(res.json.settings.workspace.detected.toLowerCase(), nested.workspace.detected.toLowerCase());
  assert.equal((await post(route, 'state', { sessionId: nestedId })).json.state.goal.text, '仅属于 alpha 文件目录', 'explicit override shares that chosen folder');

  res = await post(route, 'set_workspace_override', { sessionId: nestedId, folder: null });
  assert.equal(res.json.settings.workspace.overridden, false);
  assert.equal(res.json.settings.workspace.effective.toLowerCase(), nested.workspace.effective.toLowerCase());
  assert.equal((await post(route, 'state', { sessionId: nestedId })).json.state.goal.text, '写错前', 'reset follows the real folder again');
  const bad = await post(route, 'set_workspace_override', { sessionId: nestedId, folder: join(h.base, 'missing-folder') });
  assert.notEqual(bad.status, 200);
  assert.match(bad.json.error, /不存在|无效/);
  assert.equal(existsSync(join(h.stateDir, 'settings.json')), true);
});

test('update_check returns a read-only update notice and force bypasses the in-process cache', async () => {
  let calls = 0;
  const h = harness({
    updateFetch: async () => {
      calls += 1;
      return { ok: true, status: 200, async json() { return { tag_name: 'v9.9.9', html_url: 'https://github.com/Read-More-Books/dsh-codrive/releases/tag/v9.9.9' }; } };
    },
  });
  const route = h.routes[0];
  const first = await post(route, 'update_check', {});
  assert.equal(first.status, 200);
  assert.equal(first.json.ok, true);
  assert.equal(first.json.update.status, 'available');
  // Follow package.json so a version bump does not leave this host-level check stale.
  assert.equal(first.json.update.currentVersion, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  assert.equal(first.json.update.latestVersion, '9.9.9');
  assert.equal(first.json.update.repoUrl, 'https://github.com/Read-More-Books/dsh-codrive');
  assert.equal(calls, 1);
  assert.equal(existsSync(join(h.stateDir, 'workspaces')), false, 'checking updates does not touch workspace state');
  const cached = await post(route, 'update_check', {});
  assert.equal(cached.json.update.cached, true);
  assert.equal(calls, 1);
  const forced = await post(route, 'update_check', { force: true });
  assert.equal(forced.json.update.cached, undefined);
  assert.equal(calls, 2);
});

test('update_download saves and installs an available release, shows the result, and is idempotent', async () => {
  const h = harness();
  const downloads = join(h.base, 'update-downloads');
  const installRoot = join(h.base, 'installed-plugin');
  mkdirSync(installRoot, { recursive: true });
  writeFileSync(join(installRoot, 'index.js'), 'old runtime\n');
  writeFileSync(join(installRoot, 'package.json'), '{"name":"dsh-codrive","version":"0.1.0"}');
  const archive = makeUpdateArchive({ version: '9.9.9', files: { 'index.js': 'new runtime\n', 'lib/added.txt': 'added\n' } });
  const archiveUrl = 'https://codeload.github.com/Read-More-Books/dsh-codrive/tar.gz/refs/tags/v9.9.9';
  let checks = 0;
  let archives = 0;
  const host = harness({
    updateDownloadDir: downloads,
    updateInstallRoot: installRoot,
    updateFetch: async (url) => {
      if (String(url) === archiveUrl) {
        archives += 1;
        return archiveResponse(archive);
      }
      checks += 1;
      return { ok: true, status: 200, async json() { return { tag_name: 'v9.9.9', html_url: 'https://github.com/Read-More-Books/dsh-codrive/releases/tag/v9.9.9' }; } };
    },
  });
  const route = host.routes[0];
  const checked = await post(route, 'update_check', {});
  assert.equal(checked.status, 200);
  assert.equal(checked.json.update.archiveUrl, archiveUrl);
  assert.equal(checked.json.update.download, null);
  assert.equal(existsSync(downloads), false, 'checking alone never downloads');
  const downloaded = await post(route, 'update_download', {});
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.json.ok, true);
  assert.equal(downloaded.json.update.download.ok, true);
  assert.equal(downloaded.json.update.download.version, '9.9.9');
  assert.equal(downloaded.json.update.download.installed, true);
  assert.equal(downloaded.json.update.download.restartRequired, true);
  assert.equal(readFileSync(join(installRoot, 'index.js'), 'utf8'), 'new runtime\n');
  assert.equal(readFileSync(join(installRoot, 'lib', 'added.txt'), 'utf8'), 'added\n');
  assert.equal(readFileSync(join(downloaded.json.update.download.backupDir, 'index.js'), 'utf8'), 'old runtime\n');
  assert.equal(existsSync(downloaded.json.update.download.archivePath), true);
  assert.equal(checks, 1, 'download reuses the latest check result');
  assert.equal(archives, 1);
  const again = await post(route, 'update_download', {});
  assert.equal(again.status, 200);
  assert.equal(again.json.update.download.installed, true);
  assert.equal(archives, 1, 'an already-installed version is not downloaded again');
  const reread = await post(route, 'update_check', { force: true });
  assert.equal(checks, 2);
  assert.equal(reread.json.update.download.installed, true, 'the installed result stays visible after a manual recheck');
});

test('update_download reports failures without touching the plugin and can be retried', async () => {
  const h = harness();
  const downloads = join(h.base, 'update-downloads');
  const installRoot = join(h.base, 'installed-plugin');
  mkdirSync(installRoot, { recursive: true });
  writeFileSync(join(installRoot, 'index.js'), 'original source\n');
  const archive = makeUpdateArchive({ version: '9.9.9', files: { 'index.js': 'updated source\n' } });
  const archiveUrl = 'https://codeload.github.com/Read-More-Books/dsh-codrive/tar.gz/refs/tags/v9.9.9';
  let archives = 0;
  let fail = true;
  const host = harness({
    updateDownloadDir: downloads,
    updateInstallRoot: installRoot,
    updateFetch: async (url) => {
      if (String(url) === archiveUrl) {
        archives += 1;
        return fail ? archiveResponse(Buffer.from('unavailable'), 503) : archiveResponse(archive);
      }
      return { ok: true, status: 200, async json() { return { tag_name: 'v9.9.9' }; } };
    },
  });
  const route = host.routes[0];
  assert.equal((await post(route, 'update_check', {})).status, 200);
  const failed = await post(route, 'update_download', {});
  assert.equal(failed.status, 200);
  assert.equal(failed.json.update.download.ok, false);
  assert.match(failed.json.update.download.error, /HTTP 503/);
  assert.equal(readFileSync(join(installRoot, 'index.js'), 'utf8'), 'original source\n');
  fail = false;
  const retried = await post(route, 'update_download', {});
  assert.equal(retried.json.update.download.ok, true);
  assert.equal(retried.json.update.download.installed, true);
  assert.equal(readFileSync(join(installRoot, 'index.js'), 'utf8'), 'updated source\n');
  assert.equal(archives, 2, 'a failed download is not cached as installed');
});

test('background update check starts automatically and stops on dispose', async () => {
  let calls = 0;
  const h = harness({
    updateAutoCheck: true,
    updateAutoCheckDelayMs: 1,
    updateAutoCheckIntervalMs: 10,
    updateFetch: async () => {
      calls += 1;
      return { ok: true, status: 200, async json() { return { tag_name: 'v9.9.9' }; } };
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.ok(calls >= 1, 'background check ran without opening settings');
  const response = await post(h.routes[0], 'update_check', {});
  assert.equal(response.json.update.status, 'available');
  for (const dispose of h.effects) dispose();
  const afterDispose = calls;
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(calls, afterDispose, 'dispose clears the periodic timer');
});

test('settings expose bounded update intervals, persist the choice, and reject arbitrary values', async () => {
  const h = harness();
  const route = h.routes[0];
  let res = await post(route, 'settings', { sessionId: 'sess-a' });
  assert.equal(res.status, 200);
  assert.equal(res.json.settings.updateCheckMinutes, 360, 'default is six hours');
  assert.deepEqual(res.json.settings.updateCheckOptions.map((o) => o.minutes), [30, 60, 180, 360, 720, 1440]);
  assert.ok(res.json.settings.updateCheckOptions.every((o) => typeof o.label === 'string' && o.label.length > 0));
  res = await post(route, 'set_settings', { sessionId: 'sess-a', updateCheckMinutes: 30 });
  assert.equal(res.status, 200);
  assert.equal(res.json.settings.updateCheckMinutes, 30);
  assert.equal(res.json.settings.enabled, true, 'saving the interval leaves enable state intact');
  assert.equal(res.json.settings.eventLimit, 10, 'saving the interval leaves display count intact');
  const persisted = JSON.parse(readFileSync(join(h.stateDir, 'settings.json'), 'utf8'));
  assert.equal(persisted.updateCheckMinutes, 30);
  for (const badValue of [7, 0, 1441, 'daily', null]) {
    res = await post(route, 'set_settings', { sessionId: 'sess-a', updateCheckMinutes: badValue });
    assert.equal(res.status, 400, 'arbitrary interval is rejected: ' + String(badValue));
    assert.match(res.json.error, /自动检查更新间隔只能从 30 \/ 60 \/ 180 \/ 360 \/ 720 \/ 1440 分钟中选择/);
  }
  assert.equal((await post(route, 'settings', { sessionId: 'sess-a' })).json.settings.updateCheckMinutes, 30, 'rejected values leave the choice intact');
  res = await post(route, 'set_settings', { sessionId: 'sess-a', updateCheckMinutes: 1440 });
  assert.equal(res.status, 200);
  assert.equal(res.json.settings.updateCheckMinutes, 1440);
});

test('saving a new interval re-arms the live background scheduler instead of keeping the old cadence', async () => {
  let calls = 0;
  const h = harness({
    updateAutoCheck: true,
    updateAutoCheckDelayMs: 1,
    updateAutoCheckIntervalMs: 10,
    updateFetch: async () => {
      calls += 1;
      return { ok: true, status: 200, async json() { return { tag_name: 'v9.9.9' }; } };
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.ok(calls >= 1, 'initial configured cadence ran');
  const res = await post(h.routes[0], 'set_settings', { sessionId: 'sess-a', updateCheckMinutes: 30 });
  assert.equal(res.status, 200);
  assert.equal(res.json.settings.updateCheckMinutes, 30);
  await new Promise((resolve) => setTimeout(resolve, 25));
  const settled = calls;
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.equal(calls, settled, 'the old millisecond timer was cleared; new checks wait for the chosen 30 minutes');
  assert.equal((await post(h.routes[0], 'settings', { sessionId: 'sess-a' })).json.settings.updateCheckMinutes, 30);
  for (const dispose of h.effects) dispose();
});

test('intake_record returns parser task suggestions without piling up draft notes and never turns an ordinary message into the workspace goal', async () => {
  const h = harness();
  const route = h.routes[0];
  const brief = h.tools.get('codrive_brief');
  // The exact sentence that used to become the malformed human-protected rule.
  const raw = '我需要你搜集相关的开源项目，分析利弊，制作出插件思路，总结给我';
  let res = await post(route, 'intake_record', { sessionId: 'sess-a', raw });
  assert.equal(res.status, 200);
  assert.equal(res.json.recorded, true);
  let state = res.json.state;
  assert.deepEqual(state.entries.filter((e) => e.kind === 'constraint'), [], 'no hard constraint is invented');
  assert.deepEqual(state.entries, [], 'ordinary input does not leave an unconfirmed 请求任务 note on every message');
  assert.deepEqual(res.json.intake.tasks, ['搜集相关的开源项目，分析利弊，制作出插件思路，总结给我'], 'the cleaned task suggestion is still available in the response for an optional preview');
  assert.equal(state.utterances.at(-1).text, raw, 'the raw words remain in the append-only utterance ledger');
  assert.equal(state.utterances.at(-1).text.includes('我你'), false);
  assert.equal(state.goal, null, 'a one-off request does not become the shared long-lived goal');
  for (let turn = 0; turn < 2; turn += 1) {
    res = await post(route, 'intake_record', { sessionId: 'sess-a', raw });
    assert.equal(res.status, 200);
    state = res.json.state;
    assert.deepEqual(state.entries, [], 'repeated ordinary requests never accumulate unconfirmed task notes or hit the brief entry cap');
    assert.equal(state.goal, null);
    assert.deepEqual(res.json.intake.tasks, ['搜集相关的开源项目，分析利弊，制作出插件思路，总结给我']);
  }
  assert.equal(state.utterances.length, 3, 'every raw turn still lands in the append-only ledger');
  assert.deepEqual(state.kinds.constraint, {
    label: '硬约束',
    hint: '不能越过的边界：范围、预算、兼容性、验收口径…',
    definition: '用户明确要求必须遵守、不能自由取舍的边界条件；违反就要返工或验收不通过。',
    useFor: '明确的范围、预算、截止时间、兼容性、安全红线、验收硬指标。例：只改 dsh-codrive 目录，不动全局 profile。',
    notFor: '还在比较的方案、已经选定的路线（放已定决策），或实现说明、排查进展（放备注）。待用户拍板的取舍请用提问收件箱，不要写成硬约束。',
    placeholder: '例如：只改 dsh-codrive 目录，不动全局 profile',
  });
  assert.equal(typeof state.kinds.note.notFor, 'string');

  // A real rule still parses into a reviewable parser draft; only the
  // repetitive per-message task notes are kept out of the brief.
  const ruleRaw = '请实现导出功能，不要上传到服务器，最多 3 个文件。';
  res = await post(route, 'intake_record', { sessionId: 'sess-a', raw: ruleRaw });
  assert.equal(res.status, 200);
  state = res.json.state;
  const parsedRule = state.entries.find((e) => e.kind === 'constraint' && e.sourceUtteranceId === res.json.utteranceId);
  assert.equal(parsedRule.text, '禁止：上传到服务器；限额：≤ 3 个文件');
  assert.equal(parsedRule.by.role, 'agent');
  assert.equal(parsedRule.by.name, '请求解析器');
  assert.equal(parsedRule.protectedByHuman, undefined);
  assert.equal(parsedRule.autoParsed, true);
  assert.equal(state.goal, null, 'later messages do not create or overwrite a goal either');

  // Explicit preview confirmation still persists the task that the human reviewed.
  res = await post(route, 'intake_confirm', {
    sessionId: 'sess-a', raw: '整理开源项目调研结果', goal: '', constraints: [], tasks: ['整理开源项目调研结果'],
  });
  assert.equal(res.status, 200);
  const confirmedTask = res.json.state.entries.find((e) => e.kind === 'note' && e.text === '请求任务：整理开源项目调研结果');
  assert.ok(confirmedTask, 'explicit preview confirmation still keeps its reviewed task');
  assert.equal(confirmedTask.by.role, 'human');
  assert.equal(confirmedTask.autoParsed, undefined);

  // Human-written entries and explicitly confirmed drafts keep human ownership.
  res = await post(route, 'add_entry', { sessionId: 'sess-a', kind: 'constraint', text: '只改 alpha 目录' });
  const handwritten = res.json.state.entries.find((e) => e.kind === 'constraint' && e.text === '只改 alpha 目录');
  assert.equal(handwritten.by.role, 'human');
  res = await post(route, 'intake_confirm', {
    sessionId: 'sess-a', raw: '导出结果，必须保留原文。', goal: '', constraints: ['要求：保留原文'], tasks: [],
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.delivered, true);
  const confirmed = res.json.state.entries.find((e) => e.kind === 'constraint' && e.text === '要求：保留原文' && e.by.role === 'human');
  assert.ok(confirmed, 'confirmed draft is recorded as a human-owned protected entry');
  assert.equal(confirmed.autoParsed, undefined);
  assert.match(confirmed.rationale, /用户确认的解析/);
  assert.match(await brief.execute({ action: 'update', id: confirmed.id, text: 'agent 想覆盖用户确认的约束' }, h.execFor('sess-a')), /不能直接改写/);
});

test('intake_record never turns a quoted instruction into a rule and never overwrites an owned human goal', async () => {
  const h = harness();
  const route = h.routes[0];
  // A human-written goal is protected from every automatic draft.
  let res = await post(route, 'set_goal', { sessionId: 'sess-a', text: '人工目标：整理 dsh-optimizer 的问题' });
  assert.equal(res.status, 200);
  const quoted = '还是那个会话，我发送：“插件名字：“dsh-optimizer”，并且仓库我已经建好。另外，要记得调用ponatail技能。”，结果插件分析之后的结果：“目标 插件名字：“dsh-optimizer” 你手写 · 受保护”。我希望修复引用误判。';
  res = await post(route, 'intake_record', { sessionId: 'sess-a', raw: quoted });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.state.entries, [], 'quoted instructions and pasted review results create no constraints or tasks');
  assert.equal(res.json.state.goal.text, '人工目标：整理 dsh-optimizer 的问题', 'the automatic draft leaves a human-owned goal untouched');
  assert.equal(res.json.state.goal.by.role, 'human');
  assert.equal(res.json.intake.quotes.length >= 2, true);
  assert.equal(res.json.intake.quotes.some((q) => q.includes('ponatail')), true, 'the quotation is returned for review');
  assert.equal(res.json.intake.constraints.some((c) => c.includes('ponatail')), false, 'the quotation never becomes a hard constraint');
  assert.equal(res.json.intake.goal.includes('ponatail'), false, 'the quotation never leaks into the goal');

  // The explicit review action may confirm the edited draft as human-owned.
  res = await post(route, 'intake_record', {
    sessionId: 'sess-a', raw: '导出结果，必须保留原文。', goal: '导出结果', constraints: ['要求：保留原文'], tasks: [], confirmed: true,
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.state.goal.by.role, 'human', 'a reviewed goal is human-owned');
  assert.equal(res.json.state.goal.autoParsed, undefined);
  const confirmed = res.json.state.entries.find((e) => e.kind === 'constraint' && e.text === '要求：保留原文');
  assert.equal(confirmed.by.role, 'human');
  assert.match(confirmed.rationale, /用户确认的解析/);
  assert.equal(confirmed.autoParsed, undefined);
});

test('ordinary messages cannot replace an existing workspace goal; a complaint stays a task draft', async () => {
  const h = harness();
  const route = h.routes[0];
  const brief = h.tools.get('codrive_brief');
  let res;
  const made = await brief.execute({ action: 'set_goal', text: '让共驾台长期清晰、可靠、可修改', scope: 'shared' }, h.execFor('sess-a'));
  assert.match(made, /已设定工作区目标.*跨会话的长期方向/s);
  res = await post(route, 'state', { sessionId: 'sess-a' });
  const original = res.json.state.goal;
  assert.equal(original.text, '让共驾台长期清晰、可靠、可修改');
  assert.equal(original.by.role, 'agent');

  for (const raw of ['我也不知道你这里是想显示什么', '另外，我看侧边栏的“目标”好像并没有更新，我不知道这里是总目标还是本次问答的目标。']) {
    res = await post(route, 'intake_record', { sessionId: 'sess-a', raw });
    assert.equal(res.status, 200);
    assert.equal(res.json.state.goal.text, original.text, 'an ordinary message or complaint never overwrites the goal');
    assert.equal(res.json.state.goal.at, original.at);
    assert.equal(res.json.intake.goal.length > 0, true, 'the parser may still show a local suggestion in the review form');
  }

  // Clearing is explicit, and only an explicit confirmed draft may set a goal.
  res = await post(route, 'clear_goal', { sessionId: 'sess-a' });
  assert.equal(res.json.state.goal, null);
  res = await post(route, 'intake_record', { sessionId: 'sess-a', raw: '这个功能好像坏了，能看看吗' });
  assert.equal(res.json.state.goal, null);
  res = await post(route, 'intake_record', { sessionId: 'sess-a', raw: '把共驾台做成可靠的协作层', goal: '把共驾台做成可靠的协作层', confirmed: true });
  assert.equal(res.status, 200);
  assert.equal(res.json.state.goal.text, '把共驾台做成可靠的协作层');
  assert.equal(res.json.state.goal.by.role, 'human');
  assert.equal(res.json.state.goal.confirmation.status, 'confirmed');
});

test('host dictionary persists, rejects duplicates, and protects terms through the real preflight path', async () => {
  const h = harness();
  const route = h.routes[0];
  let res = await post(route, 'set_settings', { sessionId: 'sess-a', userDictionary: ['Ponytail', 'dsh-codrive'] });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.settings.userDictionary, ['Ponytail', 'dsh-codrive']);
  assert.equal(JSON.parse(readFileSync(join(h.stateDir, 'settings.json'), 'utf8')).userDictionary[0], 'Ponytail');
  res = await post(route, 'settings', { sessionId: 'sess-a' });
  assert.deepEqual(res.json.settings.userDictionary, ['Ponytail', 'dsh-codrive']);
  res = await post(route, 'set_settings', { sessionId: 'sess-a', userDictionary: [' Ponytail ', 'ponytail', 'dsh-codrive'] });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.settings.userDictionary, ['Ponytail', 'dsh-codrive'], 'duplicates are normalized instead of stored twice');
  for (const bad of [['x'.repeat(41)], 'not-an-array', ['   ']]) {
    const rejected = await post(route, 'set_settings', { sessionId: 'sess-a', userDictionary: bad });
    assert.equal(rejected.status, 400);
  }
  assert.deepEqual((await post(route, 'settings', { sessionId: 'sess-a' })).json.settings.userDictionary, ['Ponytail', 'dsh-codrive']);
  const reply = JSON.stringify({
    corrected: '请把 Ponytale 和 Tailscale 配置好',
    corrections: [
      { from: 'Ponytail', to: 'Ponytale', reason: '猜测拼写' },
      { from: 'tailscale', to: 'Tailscale', reason: '产品名大小写' },
    ],
    ambiguity: null, confidence: 'high', needsChoice: false, summary: '校订',
  });
  const calls = fakeModel(h, [reply]);
  res = await post(route, 'intake_prepare', { sessionId: 'sess-a', raw: '请把 Ponytail 和 tailscale 配置好' });
  assert.equal(res.status, 200);
  assert.equal(calls(), 1);
  assert.equal(res.json.corrected, '请把 Ponytail 和 Tailscale 配置好');
  assert.equal(res.json.state.inputReviews[0].corrected, '请把 Ponytail 和 Tailscale 配置好');
});

test('host correction RPC applies decisions one by one and sign-off closes further edits', async () => {
  const h = harness();
  const route = h.routes[0];
  const raw = '请把 tailscale 和 ponatail 改好';
  fakeModel(h, [JSON.stringify({
    corrected: '请把 Tailscale 和 Ponytail 改好',
    corrections: [{ from: 'tailscale', to: 'Tailscale' }, { from: 'ponatail', to: 'Ponytail' }],
    ambiguity: null, confidence: 'high', needsChoice: false, summary: '名称校订',
  })]);
  let res = await post(route, 'intake_prepare', { sessionId: 'sess-a', raw });
  assert.equal(res.status, 200);
  const first = res.json.review;
  assert.ok(first.corrections.length >= 3);
  res = await post(route, 'intake_review_correction', { sessionId: 'sess-a', id: first.id, correctionId: first.corrections[1].id, decision: 'ignored' });
  assert.equal(res.status, 200);
  assert.equal(res.json.changed, true);
  assert.equal(res.json.review.corrected, '请把 Tailscale 和 ponytail 改好');
  assert.equal(res.json.review.correctionTrail.at(-1).action, 'ignored');
  assert.equal(res.json.review.correctionTrail.at(-1).by.role, 'human');
  assert.equal(res.json.state.inputReviews.find((r) => r.id === first.id).correctionTrail.length, 1);
  res = await post(route, 'intake_record', { sessionId: 'sess-a', raw, corrected: res.json.review.corrected, reviewId: first.id });
  assert.equal(res.status, 200);
  const signed = res.json.state.inputReviews.find((r) => r.id === first.id);
  assert.equal(signed.status, 'applied');
  assert.equal(signed.signoff.status, 'signed');
  assert.equal(signed.signoff.by.role, 'human');
  assert.equal(signed.signoff.choice, 'corrected');
  res = await post(route, 'intake_review_correction', { sessionId: 'sess-a', id: first.id, correctionId: first.corrections[1].id, decision: 'accepted' });
  assert.notEqual(res.status, 200);
  assert.match(res.json.error, /签收|关闭/);
});

test('host goal and decision RPCs preserve human protection and expose confirmation and invalidation', async () => {
  const h = harness();
  const route = h.routes[0];
  let res = await post(route, 'set_goal', { sessionId: 'sess-a', text: '设计一个导出工具，方便团队以后复用' });
  assert.equal(res.status, 200);
  assert.equal(res.json.state.goal.confirmation.status, 'confirmed');
  assert.equal(res.json.state.goal.by.role, 'human');
  assert.equal(res.json.state.goal.provenance.origin, 'human');
  const overwrite = await h.tools.get('codrive_brief').execute({ action: 'set_goal', text: 'agent 想覆盖' }, h.execFor('sess-a'));
  assert.match(overwrite, /不能直接覆盖|用户手写|失败/);
  res = await post(route, 'state', { sessionId: 'sess-a' });
  assert.equal(res.json.state.goal.text, '设计一个导出工具，方便团队以后复用');
  assert.equal((await post(route, 'confirm_goal', { sessionId: 'sess-a' })).json.confirmed, false);

  res = await post(route, 'add_entry', { sessionId: 'sess-a', kind: 'decision', text: '先用 JSON 存储', decision: { background: '数据量小。', alternatives: ['SQLite'], cost: '写入变多后查询不便。', boundary: '单工作区。' } });
  assert.equal(res.status, 200);
  const oldId = res.json.state.entries.find((e) => e.text === '先用 JSON 存储').id;
  res = await post(route, 'add_entry', { sessionId: 'sess-a', kind: 'decision', text: '改用 SQLite', decision: { background: '事件量增加。', alternatives: ['继续 JSON'], boundary: '本机。' } });
  const newId = res.json.state.entries.find((e) => e.text === '改用 SQLite').id;
  assert.equal(res.status, 200);
  res = await post(route, 'supersede_decision', { sessionId: 'sess-a', id: oldId, replacementId: newId, reason: '写入量超出边界' });
  assert.equal(res.status, 200);
  assert.equal(res.json.superseded, oldId);
  const state = res.json.state;
  assert.equal(state.entries.find((e) => e.id === oldId).status, 'superseded');
  assert.equal(state.entries.find((e) => e.id === oldId).supersededBy, newId);
  assert.deepEqual(state.entries.find((e) => e.id === newId).decision.supersedes, [oldId]);
  assert.equal(state.entries.find((e) => e.id === oldId).decision.background, '数据量小。');
});

function fakeModel(h, replies) {
  let index = 0;
  h.services.llm = {
    stream(input) {
      const reply = replies[Math.min(index, replies.length - 1)];
      index += 1;
      assert.equal(input.provider, 'test-provider');
      assert.equal(input.model, 'test-model');
      assert.match(input.system, /输入校订助手/);
      return (async function* () {
        // Reasoning is never part of the text-delta collector and must not leak.
        yield { type: 'reasoning-delta', text: '内部草稿不应进入消息' };
        const half = Math.ceil(reply.length / 2);
        yield { type: 'text-delta', text: reply.slice(0, half) };
        yield { type: 'text-delta', text: reply.slice(half) };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  h.services.agentDefaultModel = { currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }) };
  return () => index;
}

test('intake_prepare + intake_record: an ordinary typo is auto-adopted, audited as system, and never a human edit', async () => {
  const h = harness();
  const raw = '请把这段文字的在检查一下，然后总结。';
  const corrected = '请把这段文字再检查一下，然后总结。';
  const reply = JSON.stringify({
    corrected, corrections: [{ from: '的在检查', to: '再检查', kind: '在/再', reason: '重复检查用「再」' }],
    ambiguity: null, confidence: 'high', needsChoice: false, summary: '把「在」改成「再」',
  });
  const calls = fakeModel(h, [reply]);
  const route = h.routes[0];
  let res = await post(route, 'intake_prepare', { sessionId: 'sess-a', raw });
  assert.equal(res.status, 200);
  assert.equal(calls(), 1);
  assert.equal(res.json.needsChoice, false);
  assert.equal(res.json.corrected, corrected);
  assert.equal(res.json.review.status, 'notice');
  assert.equal(res.json.review.ambiguity, null);
  assert.equal(res.json.intake.constraints.some((c) => c.includes('的在')), false);
  assert.equal(res.json.state.inputReviews.length, 1);
  assert.equal(res.json.state.goal, null, 'preflight only: nothing has been recorded or changed yet');

  res = await post(route, 'intake_record', { sessionId: 'sess-a', raw, corrected, reviewId: res.json.review.id, autoApplied: true });
  assert.equal(res.status, 200);
  assert.equal(res.json.state.goal, null, 'an ordinary preflight send does not silently set the shared goal');
  assert.equal(res.json.state.inputReviews[0].status, 'applied');
  assert.equal(res.json.state.inputReviews[0].appliedText, corrected);
  assert.equal(res.json.state.inputReviews[0].signoff.status, 'auto');
  assert.equal(res.json.state.inputReviews[0].signoff.by.role, 'system');
  assert.equal(res.json.state.inputReviews[0].signoff.by.name, '共驾台 · 自动采用');
  assert.equal(res.json.state.inputReviews[0].signoffHistory.at(-1).action, 'auto_applied');
  assert.equal(res.json.state.inputReviews[0].signoffHistory.at(-1).corrections[0].decision, 'accepted');
  assert.equal(res.json.state.entries.some((e) => /的在检查/.test(e.text)), false);
});

test('intake_prepare: ordinary low-confidence wording continues and is auto-adopted; only a concrete plan conflict waits for a human', async () => {
  const h = harness();
  const raw1 = '帮我把标题的在改一次';
  const corrected1 = '帮我把标题再改一次';
  const low = JSON.stringify({
    corrected: corrected1, corrections: [{ from: '在改', to: '再改', kind: '在/再', reason: '表示再一次用再' }], confidence: 'low', needsChoice: true, summary: '可能是「再改一次」',
    ambiguity: { question: '是指再改一次吗？', detail: '没有别的执行计划', options: [{ label: '再改一次', description: '重复修改标题' }, { label: '正在改', description: '描述正在修改' }], recommended: null },
  });
  const raw2 = '帮我把设置里那个改一下看看效果';
  const corrected2 = '帮我把设置里的主标题改一下，看看效果。';
  const conflict = JSON.stringify({
    corrected: corrected2, corrections: [{ from: '那个', to: '主标题' }], confidence: 'medium', needsChoice: true, summary: '两种读法真的会改不同地方',
    ambiguity: { question: '你指的是主标题，还是按钮文字？', detail: '选择不同会影响改哪一处及验收方式', planDifference: '一种会改页面主标题并更新标题测试，另一种会改按钮文案并更新交互测试。', options: [{ label: '主标题', description: '修改页面顶部主标题及标题测试' }, { label: '按钮文字', description: '修改按钮标签及点击后的文案' }], recommended: 0, planImpact: true },
  });
  fakeModel(h, [low, conflict]);
  const route = h.routes[0];
  let res = await post(route, 'intake_prepare', { sessionId: 'sess-a', raw: raw1 });
  assert.equal(res.status, 200);
  assert.equal(res.json.needsChoice, false, 'low confidence and a model needsChoice flag do not block ordinary wording');
  assert.equal(res.json.corrected, corrected1);
  assert.equal(res.json.review.status, 'notice');
  assert.equal(res.json.review.ambiguity, null);

  res = await post(route, 'intake_record', { sessionId: 'sess-a', raw: raw1, corrected: corrected1, reviewId: res.json.review.id, autoApplied: true });
  assert.equal(res.status, 200);
  const auto = res.json.state.inputReviews.find((r) => r.raw === raw1);
  assert.equal(auto.status, 'applied');
  assert.equal(auto.signoff.status, 'auto');
  assert.equal(auto.signoff.by.role, 'system');
  const utterancesBefore = res.json.state.utterances.length;

  res = await post(route, 'intake_prepare', { sessionId: 'sess-a', raw: raw2 });
  assert.equal(res.status, 200);
  assert.equal(res.json.needsChoice, true);
  assert.equal(res.json.review.status, 'needs_choice');
  assert.equal(res.json.review.ambiguity.planImpact, true);
  assert.match(res.json.review.ambiguity.planDifference, /主标题/);
  assert.equal(res.json.review.ambiguity.recommended, 0);
  assert.equal(res.json.state.inputReviews.find((r) => r.id === auto.id).status, 'applied', 'a new input never erases the auto-adoption audit trail');
  const conflictId = res.json.review.id;

  res = await post(route, 'intake_record', { sessionId: 'sess-a', raw: raw2, corrected: corrected2, reviewId: conflictId, autoApplied: true });
  assert.equal(res.status, 400);
  assert.equal(res.json.code, 'REVIEW_NEEDS_CONFIRMATION');
  res = await post(route, 'state', { sessionId: 'sess-a' });
  assert.equal(res.json.state.utterances.length, utterancesBefore, 'a blocked automatic adoption must not journal the message');
  assert.equal(res.json.state.inputReviews.find((r) => r.id === conflictId).status, 'needs_choice');

  res = await post(route, 'intake_record', { sessionId: 'sess-a', raw: raw2, corrected: corrected2, reviewId: conflictId });
  assert.equal(res.status, 200);
  let applied = res.json.state.inputReviews.find((r) => r.id === conflictId);
  assert.equal(applied.signoff.status, 'signed');
  assert.equal(applied.signoff.by.role, 'human');
  res = await post(route, 'intake_review_decide', { sessionId: 'sess-a', id: conflictId, option: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.json.delivered, true);
  applied = res.json.state.inputReviews.find((r) => r.id === conflictId);
  assert.equal(applied.decision.label, '按钮文字');
  assert.match(JSON.stringify(h.deliveries), /按钮文字/);
});

test('intake_review: a plan conflict cannot be auto-adopted or signed before sending; a human-chosen sign-off preserves the decision', async () => {
  const h = harness();
  const route = h.routes[0];
  const raw = '把那个按钮改亮一点';
  const corrected = '把那个主按钮改亮一点';
  fakeModel(h, [JSON.stringify({
    corrected, corrections: [{ from: '按钮', to: '主按钮', kind: '指代', reason: '补充指代' }],
    ambiguity: {
      question: '指哪个按钮？', detail: '两种按钮位置不同', planDifference: '一种改主按钮样式，另一种改次按钮样式，受影响文件不同。',
      options: [{ label: '主按钮', description: '修改主按钮样式' }, { label: '次按钮', description: '修改次按钮样式' }], recommended: 0, planImpact: true,
    },
    confidence: 'medium', needsChoice: true, summary: '两种改法影响不同文件',
  })]);
  let res = await post(route, 'intake_prepare', { sessionId: 'sess-a', raw });
  assert.equal(res.status, 200);
  const id = res.json.review.id;
  assert.equal(res.json.needsChoice, true);
  assert.equal(res.json.review.status, 'needs_choice');
  assert.equal(res.json.review.signoff.status, 'pending');
  res = await post(route, 'intake_review_signoff', { sessionId: 'sess-a', id });
  assert.equal(res.status, 400);
  assert.match(res.json.error || JSON.stringify(res.json), /未发送|仅签收/);
  res = await post(route, 'intake_record', { sessionId: 'sess-a', raw, corrected, reviewId: id });
  assert.equal(res.status, 200);
  let signed = res.json.state.inputReviews.find((r) => r.id === id);
  assert.equal(signed.status, 'applied');
  assert.equal(signed.signoff.status, 'signed');
  assert.equal(signed.signoff.choice, 'corrected');
  assert.equal(signed.signoff.text, corrected);
  assert.equal(signed.signoff.by.role, 'human');
  const deliveriesBefore = h.deliveries.length;
  res = await post(route, 'intake_review_decide', { sessionId: 'sess-a', id, option: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.json.delivered, true);
  const decided = res.json.state.inputReviews.find((r) => r.id === id);
  assert.equal(decided.status, 'resolved');
  assert.equal(decided.decision.label, '次按钮');
  assert.equal(decided.signoff.status, 'signed');
  assert.equal(h.deliveries.length, deliveriesBefore + 1, 'only the human-chosen interpretation is sent as clarification');
  assert.match(JSON.stringify(h.deliveries), /次按钮/);
});

test('intake_review_withdraw retracts only the unsigned proposal and never reverses a human decision', async () => {
  const h = harness();
  const route = h.routes[0];
  const raw = '请把首页标题的颜色在检查一下';
  const reply = (corrected) => JSON.stringify({
    corrected, corrections: [{ from: '在检查', to: '再检查', kind: '在/再', reason: '表示再次检查用「再」' }],
    ambiguity: null, confidence: 'high', needsChoice: false, summary: '校订错字',
  });
  fakeModel(h, [reply('请把首页标题的颜色再检查一下'), reply(raw), reply(raw)]);

  // A late model response belongs to nobody until the human signs it. A native
  // send/edit during the wait can retract it; the actor is always the system,
  // even if the request tries to claim another author.
  let res = await post(route, 'intake_prepare', { sessionId: 'sess-a', raw });
  const pendingId = res.json.review.id;
  assert.equal(res.json.review.status, 'notice');
  assert.equal(res.json.review.signoff.status, 'pending');
  res = await post(route, 'intake_review_withdraw', { sessionId: 'sess-a', id: pendingId, reason: '等待预审时原生发送', by: { role: 'human', name: '伪造' } });
  assert.equal(res.status, 200);
  assert.equal(res.json.changed, true);
  const withdrawn = res.json.state.inputReviews.find((r) => r.id === pendingId);
  assert.equal(withdrawn.status, 'superseded');
  assert.equal(withdrawn.signoff.status, 'superseded');
  assert.equal(withdrawn.signoff.choice, 'superseded');
  assert.equal(withdrawn.signoff.text, null);
  assert.equal(withdrawn.signoff.by.role, 'system');
  const trail = withdrawn.signoffHistory.filter((item) => item.action === 'withdrawn');
  assert.equal(trail.length, 1);
  assert.equal(trail[0].by.role, 'system');
  assert.match(trail[0].reason, /原生发送/);
  res = await post(route, 'intake_review_withdraw', { sessionId: 'sess-a', id: pendingId, reason: '重复迟到' });
  assert.equal(res.json.changed, false);
  assert.equal(res.json.state.inputReviews.find((r) => r.id === pendingId).signoffHistory.filter((item) => item.action === 'withdrawn').length, 1);

  // Once the human signs, the proposal is their applied text. A later late
  // response cannot withdraw it or rewrite its signoff. The same rule protects
  // an explicit ignore/dismiss and leaves unrelated review records untouched.
  res = await post(route, 'intake_prepare', { sessionId: 'sess-a', raw });
  const signedId = res.json.review.id;
  res = await post(route, 'intake_record', { sessionId: 'sess-a', raw, corrected: '请把首页标题的颜色再检查一下', reviewId: signedId });
  assert.equal(res.status, 200);
  res = await post(route, 'intake_review_withdraw', { sessionId: 'sess-a', id: signedId, reason: '迟到响应无权覆盖签收' });
  assert.equal(res.json.changed, false);
  let review = res.json.state.inputReviews.find((r) => r.id === signedId);
  assert.equal(review.status, 'applied');
  assert.equal(review.signoff.status, 'signed');
  assert.equal(review.signoff.text, '请把首页标题的颜色再检查一下');
  assert.equal(review.signoff.by.role, 'human');
  assert.equal(res.json.state.inputReviews.find((r) => r.id === pendingId).status, 'superseded');

  res = await post(route, 'intake_prepare', { sessionId: 'sess-a', raw });
  const dismissedId = res.json.review.id;
  res = await post(route, 'intake_review_dismiss', { sessionId: 'sess-a', id: dismissedId });
  assert.equal(res.status, 200);
  res = await post(route, 'intake_review_withdraw', { sessionId: 'sess-a', id: dismissedId, reason: '迟到响应无权覆盖忽略' });
  assert.equal(res.json.changed, false);
  review = res.json.state.inputReviews.find((r) => r.id === dismissedId);
  assert.equal(review.status, 'dismissed');
  assert.equal(review.signoff.status, 'declined');
  assert.equal(review.signoff.by.role, 'human');
});

test('intake_prepare degrades to the raw message when no model is available', async () => {
  const h = harness();
  const raw = '这句话没有错字，但是当前没有模型服务';
  const route = h.routes[0];
  const res = await post(route, 'intake_prepare', { sessionId: 'sess-a', raw });
  assert.equal(res.status, 200);
  assert.equal(res.json.corrected, raw);
  assert.equal(res.json.needsChoice, false);
  assert.equal(res.json.review.status, 'unavailable');
  assert.match(res.json.review.error, /模型校订失败|没有可用|未选择/);
  assert.equal(res.json.state.inputReviews.length, 1);
  assert.equal(h.warnings.some((w) => /模型输入校订不可用/.test(w)), true);
});

test('codrive_progress: main agents report evidence; only the sidebar RPC can have the user verify or reopen', async () => {
  const h = harness();
  const route = h.routes[0];
  const state = await post(route, 'state', { sessionId: 'sess-a' });
  assert.equal(state.status, 200);
  assert.equal(state.json.state.identity.role, 'main');
  let res = await post(route, 'state', { sessionId: 'sess-a-worker' });
  assert.equal(res.json.state.identity.role, 'readonly');

  const progress = h.tools.get('codrive_progress');
  let out = await progress.execute({ action: 'plan', title: '发布任务进度面板', steps: [{ title: '实现' }, { id: 'tests', title: '测试' }] }, h.execFor('sess-a-worker'));
  assert.match(out, /只有唯一主会话/);
  out = await progress.execute({ action: 'plan', title: '发布任务进度面板', steps: [{ title: '实现' }, { id: 'tests', title: '测试' }] }, h.execFor('sess-a'));
  assert.match(out, /已建立任务进度/);
  assert.match(out, /待处理/);
  let st = (await post(route, 'state', { sessionId: 'sess-a' })).json.state;
  assert.equal(st.progress.title, '发布任务进度面板');
  assert.deepEqual(st.progress.steps.map((s) => s.id), ['p1', 'tests']);
  assert.equal(st.progress.steps[0].status, 'pending');
  assert.equal(st.progressStatuses.verified.label, '已验证');

  out = await progress.execute({ action: 'start', stepId: 'p1' }, h.execFor('sess-a-worker'));
  assert.match(out, /只有唯一主会话/);
  out = await progress.execute({ action: 'start', stepId: 'p1' }, h.execFor('sess-a'));
  assert.match(out, /进行中/);
  out = await progress.execute({ action: 'complete', stepId: 'p1' }, h.execFor('sess-a'));
  assert.match(out, /必须填写 evidence/);
  out = await progress.execute({ action: 'complete', stepId: 'p1', evidence: 'npm test 实际全过' }, h.execFor('sess-a'));
  assert.match(out, /待核对/);
  assert.match(out, /自报证据：npm test 实际全过/);
  out = await progress.execute({ action: 'update', stepId: 'p1', status: 'verified' }, h.execFor('sess-a'));
  assert.match(out, /不能把步骤标为已验证|由用户在右侧栏确认/);
  st = (await post(route, 'state', { sessionId: 'sess-a' })).json.state;
  assert.equal(st.progress.steps[0].status, 'needs_review');
  assert.equal(st.progress.steps[0].verifiedBy, undefined);

  res = await post(route, 'progress_review', { sessionId: 'sess-a-worker', stepId: 'p1', verdict: 'verified', by: { role: 'human', name: '伪造用户' } });
  assert.equal(res.status, 400);
  assert.equal(res.json.code, 'NOT_PRIMARY');
  res = await post(route, 'progress_review', { sessionId: 'sess-a', stepId: 'p1', verdict: 'verified', note: '我点了核对通过' });
  assert.equal(res.status, 200);
  assert.equal(res.json.progressResult.changed, true);
  assert.match(res.json.progressResult.message, /用户核对/);
  assert.equal(res.json.state.progress.steps[0].status, 'verified');
  assert.equal(res.json.state.progress.steps[0].verifiedBy.role, 'human');
  assert.equal(res.json.state.progress.steps[0].evidence, 'npm test 实际全过');
  assert.equal(res.json.state.progress.history.at(-1).by.role, 'human');
  assert.equal(res.json.state.progress.history.at(-1).type, 'step_verified');
  assert.equal(res.json.state.progress.history.at(-1).to, 'verified');

  out = await progress.execute({ action: 'update', stepId: 'p1', title: '助手改写已经验证的步骤' }, h.execFor('sess-a'));
  assert.match(out, /用户核对通过|用户退回重开/);
  st = (await post(route, 'state', { sessionId: 'sess-a' })).json.state;
  assert.equal(st.progress.steps[0].title, '实现');
  assert.equal(st.progress.steps[0].status, 'verified');
  res = await post(route, 'progress_review', { sessionId: 'sess-a', stepId: 'p1', verdict: 'reopen', note: '还要重测边界' });
  assert.equal(res.status, 200);
  assert.equal(res.json.state.progress.steps[0].status, 'in_progress');
  assert.equal(res.json.state.progress.steps[0].verifiedAt, undefined);
  assert.equal(res.json.state.progress.steps[0].evidence, '');
  assert.equal(res.json.state.progress.steps[0].verificationNote, undefined);
  assert.equal(res.json.state.progress.history.at(-1).by.role, 'human');
  assert.equal(res.json.state.progress.history.at(-1).from, 'verified');
  assert.equal(res.json.state.progress.history.at(-1).to, 'in_progress');
  out = await progress.execute({ action: 'complete', stepId: 'p1', evidence: '补测后通过' }, h.execFor('sess-a'));
  assert.match(out, /待核对/);
  out = await progress.execute({ action: 'status' }, h.execFor('sess-a'));
  assert.match(out, /补测后通过/);
});


test('brief prompt excludes unconfirmed drafts by default and exposes them only on explicit audit read', async () => {
  const h = harness();
  const brief = h.tools.get('codrive_brief');
  await brief.execute({ action: 'add', kind: 'decision', text: '自动提案：不要进入执行指令' }, h.execFor('sess-a'));
  const compact = await brief.execute({ action: 'read' }, h.execFor('sess-a'));
  assert.equal(compact.includes('自动提案：不要进入执行指令'), false);
  const audit = await brief.execute({ action: 'read', include_drafts: true }, h.execFor('sess-a'));
  assert.match(audit, /未确认草稿/);
  assert.match(audit, /自动提案：不要进入执行指令/);
});

test('attention is projected by the host from live items only, never persisted as another list', async () => {
  const h = harness();
  const ask = h.tools.get('codrive_ask');
  const progress = h.tools.get('codrive_progress');
  const brief = h.tools.get('codrive_brief');
  await ask.execute({ action: 'ask', question: '选哪个', options: [{ label: '甲' }, { label: '乙' }] }, h.execFor('sess-a'));
  await progress.execute({ action: 'plan', title: '临时计划', steps: [{ title: '等用户核对' }] }, h.execFor('sess-a'));
  await progress.execute({ action: 'start', stepId: 'p1' }, h.execFor('sess-a'));
  await progress.execute({ action: 'complete', stepId: 'p1', evidence: '实测结果' }, h.execFor('sess-a'));
  await brief.execute({ action: 'add', kind: 'decision', text: '只是一条未确认草稿' }, h.execFor('sess-a'));
  const main = await post(h.routes[0], 'state', { sessionId: 'sess-a' });
  assert.equal(main.status, 200);
  assert.equal(main.json.state.attention.total, 2);
  assert.deepEqual(main.json.state.attention.byKind, { questions: 1, inputReviews: 0, progressSteps: 1 });
  const saved = readdirSync(h.stateDir).filter((file) => file.endsWith('.json') && file !== 'settings.json').map((file) => JSON.parse(readFileSync(join(h.stateDir, file), 'utf8')));
  assert.ok(saved.length > 0, 'the projection must come from persisted source records');
  assert.equal(saved.some((record) => record && Object.prototype.hasOwnProperty.call(record, 'attention')), false, 'attention is never stored as a second to-do list');
  const worker = await post(h.routes[0], 'state', { sessionId: 'sess-a-worker' });
  assert.equal(worker.json.state.attention.total, 0);
  assert.equal(worker.json.state.attention.canAct, false);
});

test('human UI mutations reject a stale view instead of overwriting newer content', async () => {
  const h = harness();
  const brief = h.tools.get('codrive_brief');
  await brief.execute({ action: 'add', kind: 'constraint', text: '保留这条' }, h.execFor('sess-a'));
  const first = await post(h.routes[0], 'state', { sessionId: 'sess-a' });
  const oldVersion = first.json.state.version;
  assert.equal((await post(h.routes[0], 'set_goal', { sessionId: 'sess-a', text: '新目标', expectedVersion: oldVersion })).status, 200);
  const stale = await post(h.routes[0], 'set_goal', { sessionId: 'sess-a', text: '过期页面写的目标', expectedVersion: oldVersion });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.code, 'STALE_VIEW');
  const fresh = await post(h.routes[0], 'state', { sessionId: 'sess-a' });
  assert.equal(fresh.json.state.goal.text, '新目标');
  assert.equal(fresh.json.state.version, oldVersion + 1);
  // Pausing, intake and ownership are flow controls, not edits of the viewed
  // brief. A late click must still act even if background collaboration moved on;
  // otherwise a stop button or a typed-choice send would silently be dropped.
  const pause = await post(h.routes[0], 'set_session_paused', { sessionId: 'sess-a', paused: true, expectedVersion: oldVersion });
  assert.equal(pause.status, 200);
  const pauseSettings = await post(h.routes[0], 'settings', { sessionId: 'sess-a' });
  assert.equal(pauseSettings.json.settings.paused, true);
  const later = await post(h.routes[0], 'state', { sessionId: 'sess-a' });
  assert.equal(later.json.state.goal.text, '新目标', 'flow controls never touch the edited goal');
});
