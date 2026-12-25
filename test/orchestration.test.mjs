import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { apply } from '../index.js';
import { MAIN_ROUTING_GUIDE, mainRoutingPrompt, reuseMessage, workerPrompt } from '../lib/coordinator.js';

function harness(options = {}) {
  const base = mkdtempSync(join(tmpdir(), 'codrive-orch-'));
  const capacityLimit = Number.isInteger(options.capacityLimit) && options.capacityLimit > 0 ? options.capacityLimit : null;
  const activeByRoot = new Map();
  const endedChildren = new Set();
  const dirA = join(base, 'alpha');
  const dirB = join(base, 'beta');
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  const roots = [{ id: 'a', title: 'Alpha', path: dirA }, { id: 'b', title: 'Beta', path: dirB }];
  const sessions = new Map([
    ['sess-a', { id: 'sess-a', session: { header: { cwd: dirA, title: '甲的会话', agentPreset: 'standard' } } }],
    ['sess-b', { id: 'sess-b', session: { header: { cwd: dirB, title: '乙的会话', agentPreset: 'standard' } } }],
  ]);
  const tools = new Map();
  const prompts = [];
  const routes = [];
  const deliveries = [];
  const activations = [];
  const sent = [];
  const interrupts = [];
  const listeners = new Map();
  const warnings = [];
  const inbox = [];
  const cancels = [];
  const guards = [];
  const settlement = [];
  const initiatorCleared = [];
  let seq = 0;
  let settlementSeq = 0;
  const emit = (event, ...args) => listeners.get(event)?.(...args);
  if (options.liveInbox || options.humanInbox) {
    for (const id of ['sess-a', 'sess-b']) {
      const root = sessions.get(id);
      root.status = options.rootStatus || 'running';
      if (options.preemptInbox) root.abort = new AbortController();
      root.steer = (message) => {
        inbox.push({ id, mode: 'steer', message });
        if (options.humanInbox) {
          // Installed-host send(): a live, non-aborted driver takes next-step.
          // Only steering after an abort reroutes to next-turn and needs the
          // conditional wake latch. cancelNeverWakes models a host whose
          // aborted activity never replays that latch (the stuck regression).
          const wakingAfterAbort = Boolean(options.preemptInbox && root.status === 'running' && root.abort.signal.aborted);
          root.inbox[wakingAfterAbort ? 'nextTurn' : 'nextStep'].push(message);
          emit('agent/inbox/inserted', { agent: root, message });
          if (wakingAfterAbort && root.status === 'running' && !options.cancelNeverWakes) root.wakeRequested = true;
        }
      };
      root.followup = (message) => {
        inbox.push({ id, mode: 'followup', message });
        if (options.humanInbox) {
          root.inbox.nextTurn.push(message);
          emit('agent/inbox/inserted', { agent: root, message });
        }
      };
      if (options.humanInbox) {
        root.inbox = {
          nextTurn: [], nextStep: [],
          remove(id) {
            const index = [...this.nextTurn, ...this.nextStep].findIndex((item) => item.id === id);
            if (index < 0) return false;
            const turnIndex = this.nextTurn.findIndex((item) => item.id === id);
            if (turnIndex >= 0) this.nextTurn.splice(turnIndex, 1);
            else this.nextStep.splice(index - this.nextTurn.length, 1);
            return true;
          },
          append(target, message) {
            this[target === 'next-step' ? 'nextStep' : 'nextTurn'].push(message);
            emit('agent/inbox/inserted', { agent: root, message });
          },
          prepend(target, message) {
            this[target === 'next-step' ? 'nextStep' : 'nextTurn'].unshift(message);
            emit('agent/inbox/inserted', { agent: root, message });
          },
        };
        if (options.preemptInbox) {
          root.cancel = (cause, cancelOptions = {}) => {
            cancels.push({ id, cause, options: cancelOptions });
            if (options.cancelError) throw options.cancelError;
            if (!cancelOptions.keepInbox) { root.inbox.nextStep.length = 0; root.inbox.nextTurn.length = 0; }
            if (root.status !== 'idle') {
              if (!cancelOptions.keepInbox) root.wakeRequested = false;
              if (!root.abort.signal.aborted) root.abort.abort(cause);
            }
          };
        }
      }
    }
  }
  const subagents = {
    getProvider(kind) { return kind === 'spawn' ? { kind: 'spawn', local: true } : undefined; },
    capacityOf(root) {
      if (capacityLimit === null) return undefined;
      return { running: activeByRoot.get(root.id) || 0, limit: capacityLimit };
    },
    async startActivation(req) {
      req.signal?.throwIfAborted?.();
      assert.equal(req.provider, 'spawn');
      assert.ok(['caller', 'parent'].includes(req.delivery), 'host accepts only cataloged delivery modes');
      if (capacityLimit !== null) {
        const running = activeByRoot.get(req.parent.id) || 0;
        if (running >= capacityLimit) {
          const error = new Error('maximum concurrent activated agents reached');
          error.code = 'ACTIVATION_LIMIT_REACHED';
          throw error;
        }
        activeByRoot.set(req.parent.id, running + 1);
      }
      const childId = `child-${++seq}`;
      sessions.set(childId, { id: childId, parentId: req.parent.id, session: { header: { cwd: req.parent.session.header.cwd, title: req.label, agentPreset: 'subagent' } } });
      activations.push({ childId, name: req.name, label: req.label, parentId: req.parent.id, text: req.prompt[0].text });
      activations.at(-1).delivery = req.delivery;
      if (req.agentOptions !== undefined) activations.at(-1).agentOptions = req.agentOptions;
      return { childId, name: req.name };
    },
    async sendMessage(sender, targetId, content, opts) {
      opts?.signal?.throwIfAborted?.();
      if (!sessions.has(targetId)) throw new Error('目标会话不存在');
      sent.push({ senderId: sender.id, targetId, text: content[0].text });
      return { accepted: true };
    },
    interrupt(id, opts) {
      interrupts.push({ id, opts });
      return true;
    },
  };
  const services = {
    agents: {
      get: (id) => sessions.get(id),
      // Installed host AgentsService clears inherited initiator attribution
      // around lazy background work. Keep that exact synchronous-wrapper shape.
      withoutInitiator: (operation) => { initiatorCleared.push(true); return operation(); },
    },
    workspaceRegistry: { list: () => roots },
    sessionController: {
      async prompt(request, signal) { signal.throwIfAborted(); deliveries.push(request); return { accepted: true }; },
      ...(options.sessionController || {}),
    },
    subagents,
  };
  const ctx = {
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name); } },
    systemPrompt: { context(def) { prompts.push(def); return () => {}; } },
    webServer: { register(route) { routes.push(route); return () => {}; } },
    on(event, cb) { listeners.set(event, cb); return () => listeners.delete(event); },
    effect(fn) { return fn(); },
    get(key) { return services[key]; },
  };
  if (options.guard) {
    ctx.tools.guard = (fn) => {
      guards.push(fn);
      return () => { const index = guards.indexOf(fn); if (index >= 0) guards.splice(index, 1); };
    };
  }
  apply(ctx, {
    stateDir: join(base, 'state'),
    ...(options.enableTranscript ? { transcriptFile: join(base, 'host-transcript.jsonl'), sessionsRoot: join(base, 'host-sessions') } : {}),
  });
  const route = routes[0];
  const post = async (method, body) => {
    const req = Readable.from([Buffer.from(JSON.stringify(body ?? {}))]);
    req.method = 'POST';
    req.url = `/codrive/api/${method}`;
    let status = 0;
    let text = '';
    const res = { writeHead(code) { status = code; }, end(chunk = '') { text += chunk; } };
    await route.handler(req, res);
    return { status, json: text ? JSON.parse(text) : null };
  };
  const execFor = (id) => ({ agent: sessions.get(id) });
  // `again` models a later turn of the SAME already-existing child after the
  // plugin resumed it with subagents.sendMessage; a first turn still settles once.
  const end = (childId, stopReason = 'completed', text = '', again = false) => {
    const child = sessions.get(childId);
    const activation = activations.find((item) => item.childId === childId);
    const parent = child?.parentId ? sessions.get(child.parentId) : undefined;
    // Event-layer host model: dsh-subagent notifySettlement delivers the final
    // closing report to a parent-delivered child's direct parent before emitting
    // subagent/end. An idle parent is woken into a new native turn; a running
    // parent receives it in nextStep. This is NOT the real DSH runtime.
    if (activation?.delivery === 'parent' && parent && (again || !endedChildren.has(`settled:${childId}`))) {
      endedChildren.add(`settled:${childId}`);
      const message = {
        id: `settlement-${childId}-${++settlementSeq}`,
        role: 'user',
        source: { kind: 'agent', senderId: childId, senderName: activation.name },
        content: [{ type: 'text', text: `Agent ${activation.name} sent a message:\n${text || `(${stopReason}; no closing text)`}` }],
      };
      settlement.push({ childId, parentId: parent.id, stopReason, message });
      if (parent.inbox) {
        if (parent.status === 'idle') {
          parent.inbox.nextTurn.push(message);
          parent.status = 'running';
          parent.wakeCount = (parent.wakeCount || 0) + 1;
          emit('agent/inbox/inserted', { agent: parent, message });
        } else {
          parent.inbox.nextStep.push(message);
          emit('agent/inbox/inserted', { agent: parent, message });
        }
      }
    }
    if (capacityLimit !== null && !endedChildren.has(childId)) {
      endedChildren.add(childId);
      const parentId = child?.parentId;
      if (parentId) activeByRoot.set(parentId, Math.max(0, (activeByRoot.get(parentId) || 0) - 1));
    }
    const info = { id: childId, parentSessionId: child?.parentId, stopReason, lastAssistantMessage: text ? [{ type: 'text', text }] : [] };
    listeners.get('subagent/end')?.(info);
  };
  // Link each fake child to its activation parent without leaking runtime details into production.
  const start = subagents.startActivation.bind(subagents);
  subagents.startActivation = async (req) => {
    const activation = await start(req);
    sessions.get(activation.childId).parentId = req.parent.id;
    return activation;
  };
  const stateOf = async (sid = 'sess-a') => (await post('state', { sessionId: sid })).json.state;
  const waitFor = async (check, label = 'condition') => {
    for (let i = 0; i < 200; i += 1) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`timed out waiting for ${label}`);
  };
  const transcriptFile = options.enableTranscript ? join(base, 'host-transcript.jsonl') : undefined;
  return { base, dirA, dirB, sessions, services, tools, prompts, deliveries, inbox, activations, sent, interrupts, cancels, warnings, guards, settlement, initiatorCleared, post, execFor, end, stateOf, waitFor, activeByRoot, subagents, emit, transcriptFile };
}

async function firstLane(h, text = '实现登录页面并运行测试') {
  assert.equal((await h.post('state', { sessionId: 'sess-a' })).status, 200);
  assert.equal((await h.post('utterance', { sessionId: 'sess-a', text })).status, 200);
  await saveDesign(h, { title: '登录页', goals: ['实现并验证'], requirements: [
    { id: 'r-1', text: '实现登录页并验证', kind: 'requirement', acceptance: '测试通过并汇报', sources: ['u-1'] },
  ] }, { parentVersion: null, changeKind: 'initial', sourceUtteranceIds: ['u-1'] });
  const made = await h.tools.get('codrive_dispatch').execute({ utteranceId: 'u-1', action: 'create', title: '实现登录页', brief: '实现登录页并运行相关测试，汇报证据。', acceptance: '测试通过并汇报', requirementIds: ['r-1'] }, h.execFor('sess-a'));
  assert.match(made, /已创建 l-1/);
  await h.waitFor(() => h.activations.length === 1, 'first worker activation');
  return h.stateOf();
}


const saveDesign = async (h, spec, extra) => h.tools.get('codrive_spec').execute({
  action: 'save', title: spec.title, goals: spec.goals, constraints: spec.constraints || [],
  requirements: spec.requirements, assumptions: spec.assumptions || [], unknowns: spec.unknowns || [],
  parentVersion: extra.parentVersion, changeKind: extra.changeKind || 'amend',
  changeSummary: extra.changeSummary || '调整设计', sourceUtteranceIds: extra.sourceUtteranceIds || [],
}, h.execFor('sess-a'));

test('worker model route is optional, validated, allowlisted, and passed as agentOptions to real activations', async () => {
  const h = harness();
  const bad = await h.post('set_settings', { sessionId: 'sess-a', workerRoute: { provider: 'cheap-only' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, 'INVALID_FIELD');
  assert.match(bad.json.error, /provider 与 model 必须同时填写/);
  for (const route of [{ maxTokens: 0 }, { maxTokens: 1.5 }, { effort: 'x'.repeat(40) }, { provider: 42, model: 'm' }]) {
    const rejected = await h.post('set_settings', { sessionId: 'sess-a', workerRoute: route });
    assert.equal(rejected.status, 400, JSON.stringify(route));
    assert.equal(rejected.json.code, 'INVALID_FIELD');
  }
  const cleared = await h.post('set_settings', { sessionId: 'sess-a', workerRoute: { provider: '', model: '' } });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.settings.workerRoute, null, 'empty fields normalize back to inheriting the main session');

  const saved = await h.post('set_settings', { sessionId: 'sess-a', workerRoute: { provider: 'cheap', model: 'mini', maxTokens: 2048, effort: 'off' } });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.deepEqual(saved.json.settings.workerRoute, { provider: 'cheap', model: 'mini', maxTokens: 2048, effort: 'off' });

  await firstLane(h);
  assert.deepEqual(h.activations[0].agentOptions, { provider: 'cheap', model: 'mini', maxTokens: 2048, reasoningEffort: 'off' });
  assert.match(h.activations[0].text, /汇报与产物保持精炼/);

  // A host-enabled allowlist is a ceiling, matching the built-in delegation gate.
  h.services.subagentModelSelection = { allowedRoutes: () => [{ provider: 'main', model: 'big' }] };
  const retried = await h.post('set_settings', { sessionId: 'sess-a', workerRoute: { provider: 'cheap', model: 'mini' } });
  assert.equal(retried.status, 200);
  assert.equal((await h.post('utterance', { sessionId: 'sess-a', text: '再做一个任务' })).status, 200);
  const sessionsBefore = h.sessions.size;
  const made = await h.tools.get('codrive_dispatch').execute({ utteranceId: 'u-2', action: 'create', title: '第二个任务', brief: '执行另一个切片', acceptance: '通过', requirementIds: ['r-1'] }, h.execFor('sess-a'));
  assert.match(made, /已创建 l-2/);
  await h.waitFor(async () => (await h.stateOf()).lanes.find((l) => l.id === 'l-2')?.status === 'failed', 'l-2 failed by allowlist');
  const denied = (await h.stateOf()).lanes.find((l) => l.id === 'l-2');
  assert.match(denied.lastError, /授权清单/);
  assert.equal(h.activations.length, 1, 'no child activation is started when the route is not authorized');
  assert.equal(h.sessions.size, sessionsBefore, 'no child session is created for the denied route');
});

test('economy defaults and presets are reversible; compact prompts keep a stable prefix', async () => {
  const h = harness();
  const defaults = (await h.post('settings', { sessionId: 'sess-a' })).json.settings;
  assert.equal(defaults.economyMode, true);
  assert.equal(defaults.planReviewMode, 'changes');
  assert.equal(defaults.routingPromptMode, 'compact');
  assert.equal(defaults.workerBriefingMode, 'compact');
  assert.equal(defaults.integrationMode, 'on_demand');
  assert.deepEqual(defaults.workerDefaults, { maxTokens: 8192, effort: 'off' });
  assert.equal(defaults.workerTokenBudget, 200000);
  assert.equal(defaults.reviewRoute, null);
  assert.equal(defaults.contextBudget.briefChars, 4500);
  assert.equal(defaults.contextBudget.reviewDebounceMs, 300);
  const diag = await h.post('request_diagnostics', { sessionId: 'sess-a', limit: 5 });
  assert.equal(diag.status, 200, JSON.stringify(diag.json));
  assert.equal(diag.json.diagnostics.summary.requests, 0);
  assert.ok(diag.json.fileBudget);

  const full = await h.post('set_settings', { sessionId: 'sess-a', preset: 'full' });
  assert.equal(full.status, 200, JSON.stringify(full.json));
  assert.equal(full.json.settings.economyMode, false);
  assert.equal(full.json.settings.planReviewMode, 'always');
  assert.equal(full.json.settings.routingPromptMode, 'full');
  assert.equal(full.json.settings.workerBriefingMode, 'full');
  assert.equal(full.json.settings.integrationMode, 'always');
  assert.equal(full.json.settings.workerDefaults, null);
  assert.equal(full.json.settings.workerTokenBudget, 0);
  const back = await h.post('set_settings', { sessionId: 'sess-a', preset: 'economy' });
  assert.equal(back.json.settings.economyMode, true);
  assert.equal(back.json.settings.integrationMode, 'on_demand');
  assert.deepEqual(back.json.settings.workerDefaults, { maxTokens: 8192, effort: 'off' });
  const badPreset = await h.post('set_settings', { sessionId: 'sess-a', preset: 'ultra' });
  assert.equal(badPreset.status, 400);

  await firstLane(h);
  assert.deepEqual(h.activations[0].agentOptions, { maxTokens: 8192, reasoningEffort: 'off' });

  const coreA = { lanes: [{ id: 'l-1', title: '实现登录页', status: 'running', priority: 2, specVersion: 'spec-v1', verificationStatus: 'pending', checkpoint: { summary: '正在跑测试' } }] };
  const coreB = { lanes: [{ id: 'l-9', title: '另一个任务', status: 'parked', priority: 1 }] };
  const a = mainRoutingPrompt({ id: 'u-1', text: '补充细节' }, { path: 'dsh-codrive' }, { currentSpecId: 'spec-v1' }, coreA);
  const b = mainRoutingPrompt({ id: 'u-2', text: '取消旧计划' }, { path: 'dsh-codrive' }, { currentSpecId: 'spec-v2' }, coreB);
  assert.ok(a.startsWith(`${MAIN_ROUTING_GUIDE}\n\n`), 'routing prompt starts with the static guide');
  assert.ok(b.startsWith(`${MAIN_ROUTING_GUIDE}\n\n`), 'other utterances share the same prefix');
  assert.equal(a.slice(0, MAIN_ROUTING_GUIDE.length), b.slice(0, MAIN_ROUTING_GUIDE.length));
  assert.doesNotMatch(MAIN_ROUTING_GUIDE, /l-1|l-9|实现登录页/, 'dynamic lanes never enter the stable prefix');
  assert.match(a, /活动任务摘要/);
  assert.match(a, /l-1/);
  assert.match(a, /实现登录页/);
  assert.doesNotMatch(a, /l-9/);
  assert.match(b, /l-9/);
  assert.doesNotMatch(b, /实现登录页/);
  assert.ok(a.length < 1900, `compact routing prompt should stay small, got ${a.length}`);
  assert.ok(a.length - MAIN_ROUTING_GUIDE.length < 600, 'dynamic summary stays bounded');
  const fullRoute = mainRoutingPrompt({ id: 'u-1', text: 'x' }, { path: 'dsh-codrive' }, { currentSpecId: 'spec-v1' }, { lanes: [] }, { mode: 'full' });
  assert.ok(fullRoute.length > a.length, 'full routing template remains available');

  const lane = { id: 'l-1', title: '实现登录页', text: '实现登录页并测试', brief: '实现登录页，运行测试', specVersion: 'spec-v1', requirementIds: ['r-1'], acceptance: '测试通过', runCount: 1 };
  const compactWorker = workerPrompt(lane, { path: '/w' }, { policy: { mode: 'ask' } });
  const fullWorker = workerPrompt(lane, { path: '/w' }, { policy: { mode: 'ask' } }, { mode: 'full' });
  assert.match(fullWorker, /开始执行时先用原生 send_message/);
  assert.doesNotMatch(compactWorker, /开始执行时先用原生 send_message/);
  assert.ok(compactWorker.length < fullWorker.length);
  const reuseCompact = reuseMessage({ ...lane, ownerName: 'n', ownerSessionId: 'c', runCount: 2, reuseCount: 1 }, { title: '旧任务' }, '/w');
  const reuseFull = reuseMessage({ ...lane, ownerName: 'n', ownerSessionId: 'c', runCount: 2, reuseCount: 1 }, { title: '旧任务' }, '/w', { mode: 'full' });
  assert.match(reuseFull, /已开始：任务编号/);
  assert.doesNotMatch(reuseCompact, /已开始：任务编号/);
  assert.ok(reuseCompact.length < reuseFull.length);
});

test('unsupported default reasoning effort falls back to the model default without failing the lane', async () => {
  const h = harness();
  const original = h.subagents.startActivation.bind(h.subagents);
  let attempts = 0;
  h.subagents.startActivation = async (req) => {
    attempts += 1;
    if (attempts === 1 && req.agentOptions?.reasoningEffort) {
      const error = new Error('provider model does not support reasoning effort "off"');
      error.code = 'UNSUPPORTED_REASONING_EFFORT';
      throw error;
    }
    return original(req);
  };
  await firstLane(h);
  assert.equal(attempts, 2);
  assert.equal(h.activations.length, 1);
  assert.deepEqual(h.activations[0].agentOptions, { maxTokens: 8192 }, 'only the unsupported effort is dropped');
  assert.equal((await h.stateOf()).lanes[0].status, 'running');
});

test('worker token budget parks and interrupts a runaway lane while keeping its usage', async () => {
  const h = harness();
  await firstLane(h);
  const childId = h.activations[0].childId;
  assert.equal((await h.post('set_settings', { sessionId: 'sess-a', workerTokenBudget: 100 })).status, 200);
  h.emit('agent/status', { agent: { id: childId }, status: 'running' });
  h.emit('session/event', { id: childId }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '步骤' }] }, usage: { inputTokens: 80, outputTokens: 30 } } });
  await h.waitFor(async () => {
    const lane = (await h.stateOf()).lanes[0];
    return lane.status === 'parked' && lane.parkReason === 'budget';
  }, 'budget guard parks the lane');
  const lane = (await h.stateOf()).lanes[0];
  assert.match(lane.parkNote, /预算上限 100/);
  assert.deepEqual(lane.usage, { inputTokens: 80, outputTokens: 30 });
  assert.ok(h.interrupts.some((item) => item.id === childId), 'runaway worker is interrupted');
  assert.deepEqual(lane.live.usage, { inputTokens: 0, outputTokens: 0 }, 'live segment resets for a later explicit resume');
});

test('on-demand integration runs only on conflict/failure triggers and reuses existing evidence', async () => {
  const h = harness();
  await firstLane(h);
  await h.post('utterance', { sessionId: 'sess-a', text: '再做一个共用同一需求的相关切片' });
  await h.tools.get('codrive_dispatch').execute({ utteranceId: 'u-2', action: 'create', title: '相关切片', brief: '处理相关切片', acceptance: '通过', requirementIds: ['r-1'] }, h.execFor('sess-a'));
  await h.waitFor(() => h.activations.length === 2, 'second worker');
  const [firstChild, secondChild] = h.activations.map((a) => a.childId);
  h.end(firstChild, 'completed', '完成一');
  h.end(secondChild, 'completed', '完成二');
  await h.waitFor(async () => (await h.stateOf()).lanes.filter((l) => l.kind === 'work').every((l) => l.status === 'done'), 'both workers done');
  const verify = h.tools.get('codrive_verify');
  const accepted = await verify.execute({ laneId: 'l-1', verdict: 'accepted', summary: '通过一', evidence: '真实证据一：单测 10 passed' }, h.execFor('sess-a'));
  assert.match(accepted, /按需创建|任务冲突/);
  await h.waitFor(() => h.activations.some((a) => a.label.includes('按需集成')), 'conflict integration activation');
  const integration = h.activations.find((a) => a.label.includes('按需集成'));
  assert.match(integration.text, /先复用已有验收证据/);
  assert.match(integration.text, /真实证据一：单测 10 passed/);
  const integrationLane = (await h.stateOf()).lanes.find((l) => l.kind === 'integration');
  assert.equal(integrationLane.title, '按需集成与冲突核对');

  // A multi-lane rejection also triggers on-demand integration; a single-lane
  // failure does not (covered by the earlier single-lane tests).
  const h2 = harness();
  await firstLane(h2);
  await h2.post('utterance', { sessionId: 'sess-a', text: '再做第二个独立需求' });
  await saveDesign(h2, { title: '两个需求', goals: ['完成两个切片'], requirements: [
    { id: 'r-1', text: '实现登录页并验证', kind: 'requirement', acceptance: '测试通过', sources: ['u-1'] },
    { id: 'r-2', text: '更新帮助文档', kind: 'requirement', acceptance: '文档更新', sources: ['u-2'] },
  ] }, { parentVersion: 'spec-v1', changeKind: 'amend', changeSummary: '新增文档需求', sourceUtteranceIds: ['u-2'] });
  await h2.tools.get('codrive_dispatch').execute({ utteranceId: 'u-2', action: 'create', title: '更新文档', brief: '更新帮助文档', acceptance: '文档更新', requirementIds: ['r-2'] }, h2.execFor('sess-a'));
  await h2.waitFor(() => h2.activations.length === 2, 'second independent worker');
  const [a1, a2] = h2.activations.map((a) => a.childId);
  h2.end(a1, 'completed', '完成一');
  h2.end(a2, 'completed', '完成二');
  await h2.waitFor(async () => (await h2.stateOf()).lanes.filter((l) => l.kind === 'work').every((l) => l.status === 'done'), 'both independent workers done');
  const verify2 = h2.tools.get('codrive_verify');
  await verify2.execute({ laneId: 'l-1', verdict: 'accepted', summary: '通过一', evidence: '证据一：测试通过' }, h2.execFor('sess-a'));
  assert.equal(h2.activations.filter((a) => a.label.includes('按需集成') || a.label.includes('总控集成')).length, 0, 'accepted independent lanes do not auto-spawn integration');
  const rejected = await verify2.execute({ laneId: 'l-2', verdict: 'rejected', summary: '文档缺失', evidence: '未找到章节' }, h2.execFor('sess-a'));
  assert.match(rejected, /按需创建/);
  await h2.waitFor(() => h2.activations.some((a) => a.label.includes('按需集成')), 'failure integration activation');
  const failureIntegration = h2.activations.find((a) => a.label.includes('按需集成'));
  assert.match(failureIntegration.text, /触发：验收失败/);
  assert.match(failureIntegration.text, /证据一：测试通过/);
  assert.equal((await h2.stateOf()).lanes.find((l) => l.kind === 'integration').title, '按需集成与失败复核');
});

test('full collaboration preset restores legacy worker defaults and automatic integration', async () => {
  const h = harness();
  assert.equal((await h.post('set_settings', { sessionId: 'sess-a', preset: 'full' })).status, 200);
  await firstLane(h);
  assert.equal(h.activations[0].agentOptions, undefined, 'full preset inherits the main session defaults');
  assert.match(h.activations[0].text, /开始执行时先用原生 send_message/);
  const child = h.activations[0].childId;
  h.end(child, 'completed', '完成');
  await h.waitFor(async () => (await h.stateOf()).lanes[0].status === 'done', 'worker done');
  assert.match(await h.tools.get('codrive_verify').execute({ laneId: 'l-1', verdict: 'accepted', summary: '通过', evidence: '真实证据' }, h.execFor('sess-a')), /验收通过/);
  await h.waitFor(() => h.activations.some((a) => a.label.includes('总控集成')), 'legacy auto integration restored');
});

test('worker token usage accumulates in live activity and is persisted on the lane at settlement', async () => {
  const h = harness();
  await firstLane(h);
  const childId = h.activations[0].childId;
  h.emit('agent/status', { agent: { id: childId }, status: 'running' });
  h.emit('session/event', { id: childId }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '第一步' }] }, usage: { inputTokens: 1500, outputTokens: 300 } } });
  h.emit('session/event', { id: childId }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '第二步' }] }, usage: { inputTokens: 500, outputTokens: 100 } } });
  const live = await h.stateOf();
  assert.deepEqual(live.lanes[0].live.usage, { inputTokens: 2000, outputTokens: 400 });
  h.end(childId, 'completed', '完成');
  await h.waitFor(async () => (await h.stateOf()).lanes[0].usage?.inputTokens === 2000, 'lane usage persisted');
  const done = await h.stateOf();
  assert.deepEqual(done.lanes[0].usage, { inputTokens: 2000, outputTokens: 400 });
});

test('one workspace has one bound main; other top-level sessions stay read-only and can only take over explicitly', async () => {
  const h = harness();
  h.sessions.set('sess-a2', { id: 'sess-a2', session: { header: { cwd: h.dirA, title: '同一工作区的第二个顶层会话', agentPreset: 'standard' } } });
  let a = await h.post('state', { sessionId: 'sess-a' });
  assert.equal(a.status, 200);
  assert.equal(a.json.state.identity.role, 'main');
  assert.equal(a.json.state.primary.sessionId, 'sess-a');
  const b = await h.post('state', { sessionId: 'sess-a2' });
  assert.equal(b.json.state.identity.role, 'readonly');
  assert.equal(b.json.state.primary.sessionId, 'sess-a');
  const denied = await h.post('utterance', { sessionId: 'sess-a2', text: '另一个顶层会话冒充主会话' });
  assert.equal(denied.status, 400);
  assert.equal(denied.json.code, 'NOT_PRIMARY');
  assert.equal((await h.stateOf('sess-a2')).utterances.length, 0);
  // Beta is an independent workspace with its own main binding.
  const beta = await h.post('state', { sessionId: 'sess-b' });
  assert.equal(beta.json.state.identity.role, 'main');
  assert.notEqual(beta.json.state.primary.sessionId, 'sess-a');
  // Takeover is a deliberate human action and keeps journal history.
  const t = await h.post('claim_primary', { sessionId: 'sess-a2' });
  assert.equal(t.status, 200);
  assert.equal(t.json.state.primary.sessionId, 'sess-a2');
  assert.equal((await h.post('state', { sessionId: 'sess-a' })).json.state.identity.role, 'readonly');
});

test('raw words go only to the main session, are append-only, and living design versions keep tombstones and retrieval', async () => {
  const h = harness();
  const raw1 = '把设置页按钮改蓝，验收时截图确认；另外预算机密最多 998 元。';
  const first = await h.post('utterance', { sessionId: 'sess-a', text: raw1 });
  assert.equal(first.status, 200);
  assert.equal(first.json.routed, 'main');
  assert.equal(first.json.delivered, true);
  const prompt = h.deliveries.at(-1).content[0].text;
  assert.match(prompt, /只交给工作区/);
  assert.match(prompt, /唯一主会话/);
  assert.ok(prompt.includes(raw1));
  let st = await h.stateOf();
  assert.equal(st.utterances[0].text, raw1);
  assert.equal(st.utterances[0].status, 'awaiting_main');
  // Main cannot dispatch a worker before writing down its own design version.
  const tooEarly = await h.tools.get('codrive_dispatch').execute({ utteranceId: 'u-1', action: 'create', title: '改色', brief: '改按钮', requirementIds: ['r-1'] }, h.execFor('sess-a'));
  assert.match(tooEarly, /还没有活设计文档/);
  const design1 = { title: '设置页改色', goals: ['设置页更易用'], requirements: [
    { id: 'r-1', text: '设置页主按钮改蓝', kind: 'requirement', acceptance: '实际截图确认按钮为蓝色', sources: ['u-1'] },
    { text: '不要改登录页', kind: 'constraint', sources: ['u-1'] },
  ], unknowns: [] };
  assert.match(await saveDesign(h, design1, { parentVersion: null, changeKind: 'initial', sourceUtteranceIds: ['u-1'] }), /spec-v1/);
  st = await h.stateOf();
  assert.equal(st.design.current.id, 'spec-v1');
  assert.deepEqual(st.design.current.requirements.map((r) => r.id), ['r-1', 'r-2']);
  const raw2 = '刚才说错了：按钮不要蓝色，改为红色；移动端也一起适配。';
  await h.post('utterance', { sessionId: 'sess-a', text: raw2 });
  // A stale parent cannot silently overwrite a newer design.
  assert.match(await saveDesign(h, design1, { parentVersion: null }), /失败/);
  const design2 = { title: '设置页改红并适配移动端', goals: ['设置页更易用', '手机可用'], requirements: [
    { id: 'r-1', text: '设置页主按钮改红', kind: 'requirement', acceptance: '实际截图确认按钮为红色', sources: ['u-2'] },
    { id: 'r-2', text: '不要改登录页', kind: 'constraint', sources: ['u-1'] },
    { text: '移动端适配', kind: 'requirement', acceptance: '窄屏可操作', sources: ['u-2'] },
  ] };
  const changed = await saveDesign(h, design2, { parentVersion: 'spec-v1', changeKind: 'correct', changeSummary: '蓝色记录打错，改红；新增移动端', sourceUtteranceIds: ['u-2'] });
  assert.match(changed, /spec-v2/);
  assert.match(changed, /修改 r-1/);
  st = await h.stateOf();
  assert.equal(st.design.current.id, 'spec-v2');
  assert.equal(st.utterances.length, 2);
  assert.equal(st.utterances[0].text, raw1);
  assert.equal(st.utterances[1].text, raw2);
  const history = await h.tools.get('codrive_history').execute({ query: '说错' }, h.execFor('sess-a'));
  assert.ok(history.includes(raw2));
  const old = await h.tools.get('codrive_history').execute({ type: 'spec', id: 'spec-v1' }, h.execFor('sess-a'));
  assert.match(old, /主按钮改蓝/);
  // Retraction keeps a tombstone in the new version and the old snapshot unchanged.
  const retracted = { ...design2, requirements: [
    { id: 'r-2', text: '不要改登录页', kind: 'constraint', sources: ['u-1'] },
    { id: 'r-3', text: '移动端适配', kind: 'requirement', acceptance: '窄屏可操作', sources: ['u-2'] },
  ] };
  assert.match(await saveDesign(h, retracted, { parentVersion: 'spec-v2', changeKind: 'retract', changeSummary: '撤回按钮改红要求', sourceUtteranceIds: ['u-2'] }), /撤回 r-1/);
  st = await h.stateOf();
  assert.equal(st.design.current.id, 'spec-v3');
  assert.equal(st.design.current.requirements.find((r) => r.id === 'r-1').status, 'removed');
  assert.equal(st.design.versions.length, 3);
});

test('worker gets only its slice, cannot read global brief/spec or make decisions, and completion needs main verification', async () => {
  const h = harness();
  await h.post('state', { sessionId: 'sess-a' });
  const secretRaw = '给设置页做改色，另外顺便把登录页也改掉，预算机密上限 998 元。';
  await h.post('utterance', { sessionId: 'sess-a', text: secretRaw });
  const design = { title: '页面改色', goals: ['主按钮改蓝'], requirements: [
    { id: 'r-1', text: '设置页主按钮改蓝', kind: 'requirement', acceptance: '真实截图里按钮是蓝色', sources: ['u-1'] },
    { id: 'r-2', text: '登录页保持不动', kind: 'constraint', sources: ['u-1'] },
  ] };
  await saveDesign(h, design, { parentVersion: null, changeKind: 'initial', sourceUtteranceIds: ['u-1'] });
  const dispatch = h.tools.get('codrive_dispatch');
  const made = await dispatch.execute({ utteranceId: 'u-1', action: 'create', title: '设置页按钮改蓝', brief: '只改设置页主按钮，目标色值 #2563eb。', acceptance: '真实截图里主按钮是蓝色', requirementIds: ['r-1'], briefOnlyMarker: 'ignore' }, h.execFor('sess-a'));
  assert.match(made, /已创建 l-1/);
  await h.waitFor(() => h.activations.length === 1, 'worker activation');
  const worker = h.activations[0];
  assert.equal(worker.parentId, 'sess-a');
  assert.ok(worker.text.includes('#2563eb'));
  assert.ok(worker.text.includes('真实截图里主按钮是蓝色'));
  assert.ok(worker.text.includes('spec-v1'));
  assert.ok(!worker.text.includes(secretRaw), 'worker prompt must not receive the full raw words');
  assert.ok(!worker.text.includes('998'));
  assert.ok(!worker.text.includes('登录页也改掉'));
  const exec = h.execFor(worker.childId);
  const read = await h.tools.get('codrive_brief').execute({ action: 'read' }, exec);
  assert.match(read, /你的任务切片/);
  assert.match(read, /只改设置页主按钮/);
  assert.ok(!read.includes('998'));
  assert.match(read, /仅.*切片|不能读取或修改/);
  assert.match(await h.tools.get('codrive_ask').execute({ action: 'ask', question: '可以改登录页吗', options: ['可以', '不可以'] }, exec), /执行子会话/);
  assert.match(await h.tools.get('codrive_spec').execute({ action: 'read' }, exec), /只由掌握用户总需求/);
  assert.match(await dispatch.execute({ action: 'create', utteranceId: 'u-1', title: '越权', brief: '越权' }, exec), /唯一主会话|主会话专用|禁止/);
  const own = await h.tools.get('codrive_lane').execute({ action: 'list' }, exec);
  assert.match(own, /你的任务切片|l-1/);
  assert.ok(!own.includes('spec-v2'));
  const workerHistory = await h.tools.get('codrive_history').execute({ query: '998' }, exec);
  assert.ok(!workerHistory.includes('998'));
  // A worker cannot self-approve, even when insisting its result is perfect.
  const before = await h.stateOf();
  assert.equal(before.lanes[0].status, 'running');
  assert.match(await h.tools.get('codrive_verify').execute({ laneId: 'l-1', verdict: 'accepted', summary: '完美', evidence: '自拍' }, exec), /只由唯一主会话|仅供唯一主会话|主会话/);
  h.end(worker.childId, 'completed', '自报：按钮已经改蓝。');
  await h.stateOf();
  let st = await h.stateOf();
  assert.equal(st.lanes[0].status, 'done');
  assert.equal(st.lanes[0].resultStatus, 'completed');
  assert.equal(st.lanes[0].verificationStatus, 'pending');
  assert.match(st.lanes[0].lastOutput, /自报：按钮已经改蓝/);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(!h.deliveries.some((d) => JSON.stringify(d.content ?? '').includes('交付待验收')), 'quiet completion must not inject a user-visible coordination message');
  assert.equal((await h.stateOf()).lanes[0].verificationStatus, 'pending', 'main still sees the pending verification in state');
  // Main runs verification and records an evidence-backed verdict.
  const verify = h.tools.get('codrive_verify');
  const rejected = await verify.execute({ laneId: 'l-1', verdict: 'rejected', summary: '实际仍是灰色', evidence: '截图截取到 #808080' }, h.execFor('sess-a'));
  assert.match(rejected, /验收退回|退回|rejected/);
  st = await h.stateOf();
  assert.equal(st.lanes[0].status, 'failed');
  assert.equal(st.lanes[0].verificationStatus, 'rejected');
  // Resume the same worker, finish again, then accept with actual evidence.
  const resumed = await h.post('lane_resume', { sessionId: 'sess-a', id: 'l-1' });
  assert.equal(resumed.status, 200);
  h.end(worker.childId, 'completed', '自报：已修正为蓝色。');
  await h.stateOf();
  const accepted = await verify.execute({ laneId: 'l-1', verdict: 'accepted', summary: '通过', evidence: '检查新截图主按钮 #2563eb' }, h.execFor('sess-a'));
  assert.match(accepted, /验收通过/);
  st = await h.stateOf();
  assert.equal(st.lanes[0].verificationStatus, 'accepted');
  assert.equal(st.lanes[0].resultStatus, 'accepted');
  assert.equal(st.lanes[0].verification.verdict, 'accepted');
  const histV = await h.tools.get('codrive_history').execute({ type: 'verification', laneId: 'l-1' }, h.execFor('sess-a'));
  assert.match(histV, /截图/);
});

test('main-only update, design revision invalidation, restore-as-new-version and real veto', async () => {
  const h = harness();
  await h.post('state', { sessionId: 'sess-a' });
  await h.post('utterance', { sessionId: 'sess-a', text: '实现按钮改蓝' });
  const v1 = { title: '改色', goals: ['按钮改蓝'], requirements: [{ id: 'r-1', text: '按钮蓝', acceptance: '截图为蓝', kind: 'requirement', sources: ['u-1'] }] };
  await saveDesign(h, v1, { parentVersion: null, changeKind: 'initial', sourceUtteranceIds: ['u-1'] });
  await h.tools.get('codrive_dispatch').execute({ utteranceId: 'u-1', action: 'create', title: '改按钮', brief: '改成蓝色 #2563eb', requirementIds: ['r-1'], acceptance: '截图为蓝' }, h.execFor('sess-a'));
  await h.waitFor(() => h.activations.length === 1);
  const child = h.activations[0].childId;
  h.end(child, 'completed', '按钮已经改蓝');
  await h.waitFor(async () => (await h.stateOf()).lanes[0].status === 'done');
  assert.match(await h.tools.get('codrive_verify').execute({ laneId: 'l-1', verdict: 'accepted', summary: '截图确认', evidence: '截图蓝色像素' }, h.execFor('sess-a')), /验收通过/);
  // A new raw sentence yields a new immutable design. Only the main edits it.
  await h.post('utterance', { sessionId: 'sess-a', text: '按钮还是改红色，并顺便修正边框圆角。' });
  const v2 = { title: '改红', goals: ['按钮改红'], requirements: [
    { id: 'r-1', text: '按钮红', acceptance: '截图为红', kind: 'requirement', sources: ['u-2'] },
    { text: '圆角 8px', acceptance: '检查样式', kind: 'requirement', sources: ['u-2'] },
  ] };
  const out2 = await saveDesign(h, v2, { parentVersion: 'spec-v1', changeKind: 'amend', changeSummary: '蓝改红并补圆角', sourceUtteranceIds: ['u-2'] });
  assert.match(out2, /旧验收证据精准失效/);
  assert.match(out2, /l-1/);
  let st = await h.stateOf();
  assert.equal(st.lanes[0].verificationStatus, 'stale');
  assert.equal(st.lanes[0].resultStatus, 'needs_regression');
  assert.equal(st.lanes[0].verification.evidence, '截图蓝色像素', 'a legacy whole-task verdict keeps its actual evidence when invalidated');
  assert.equal(st.lanes[0].verification.invalidated.bySpecVersion, 'spec-v2');
  const req = st.design.current.requirements.find((r) => r.id === 'r-1');
  assert.equal(req.status, 'active');
  assert.equal(req.text, '按钮红');
  // Main sends only a scoped directive to the affected worker; raw correction stays in journal.
  const upd = await h.tools.get('codrive_dispatch').execute({ utteranceId: 'u-2', action: 'update', targetLaneId: 'l-1', text: '主色改为 #dc2626，并按新验收重新截图。' }, h.execFor('sess-a'));
  assert.match(upd, /已把用户原话完整记到 l-1/);
  await h.waitFor(() => h.sent.length === 1);
  assert.equal(h.sent[0].targetId, child);
  assert.ok(h.sent[0].text.includes('#dc2626'));
  assert.ok(h.sent[0].text.includes('重新截图'));
  st = await h.stateOf();
  assert.equal(st.lanes[0].status, 'running');
  // User can restore v1 from the UI RPC; that creates a new version and keeps history.
  const restored = await h.post('restore_spec', { sessionId: 'sess-a', version: 'spec-v1', reason: '回到蓝色' });
  assert.equal(restored.status, 200);
  st = await h.stateOf();
  assert.equal(st.design.currentId, 'spec-v3');
  assert.equal(st.design.current.change.kind, 'rollback');
  assert.equal(st.design.versions.length, 3);
  assert.equal(st.design.current.requirements.find((r) => r.id === 'r-1').text, '按钮蓝');
  // Cancel really calls runtime interrupt; other lanes remain untouched.
  await h.post('utterance', { sessionId: 'sess-a', text: '再做一个独立任务：更新文档。' });
  const v4 = { title: '改蓝并更新文档', goals: ['按钮蓝', '文档同步'], requirements: [
    { id: 'r-1', text: '按钮蓝', acceptance: '截图为蓝', kind: 'requirement', sources: ['u-3'] },
    { text: '更新使用文档', acceptance: '文档存在对应章节', kind: 'requirement', sources: ['u-3'] },
  ] };
  await saveDesign(h, v4, { parentVersion: 'spec-v3', changeKind: 'amend', changeSummary: '恢复蓝色并新增文档任务', sourceUtteranceIds: ['u-3'] });
  await h.tools.get('codrive_dispatch').execute({ utteranceId: 'u-3', action: 'create', title: '更新文档', brief: '只更新 README 的使用章节', requirementIds: ['r-3'], acceptance: '文档存在对应章节' }, h.execFor('sess-a'));
  await h.waitFor(() => h.activations.some((a) => a.label.includes('更新文档')), 'docs worker');
  const docsActivation = h.activations.find((a) => a.label.includes('更新文档'));
  assert.equal(h.activations.filter((a) => a.label.includes('总控集成') || a.label.includes('按需集成')).length, 0, 'on-demand mode does not spawn an integration employee after a single accepted work lane');
  st = await h.stateOf();
  const docsLane = st.lanes.find((l) => l.title === '更新文档');
  assert.ok(docsLane, 'the new work lane stays independent from any integration record');
  const vetoed = await h.tools.get('codrive_dispatch').execute({ utteranceId: 'u-3', action: 'veto', targetLaneId: docsLane.id }, h.execFor('sess-a'));
  assert.match(vetoed, /已否决并取消/);
  assert.ok(h.interrupts.some((x) => x.id === docsActivation.childId && x.opts.kind === 'user'));
  st = await h.stateOf();
  assert.equal(st.lanes.find((l) => l.id === docsLane.id).status, 'cancelled');
  assert.notEqual(st.lanes.find((l) => l.id === 'l-1').status, 'cancelled');
});

test('item acceptance records evidence per criterion, invalidates only affected evidence, and carries verified items on reverify', async () => {
  const h = harness();
  await h.post('state', { sessionId: 'sess-a' });
  await h.post('utterance', { sessionId: 'sess-a', text: '打磨设置页改色交付，并按验收项逐条核对。' });
  const design1 = { title: '按钮改色', goals: ['主按钮改蓝'], requirements: [
    { id: 'r-1', text: '主按钮改蓝', acceptance: '真实截图按钮为蓝色', kind: 'requirement', sources: ['u-1'] },
    { id: 'r-2', text: '更新使用文档', acceptance: 'README 有改色说明', kind: 'requirement', sources: ['u-1'] },
  ] };
  await saveDesign(h, design1, { parentVersion: null, changeKind: 'initial', sourceUtteranceIds: ['u-1'] });
  const dispatch = h.tools.get('codrive_dispatch');
  const items = [
    { id: 'color', requirementId: 'r-1', text: '真实新截图主按钮为蓝色' },
    { id: 'docs', requirementId: 'r-2', text: 'README 有改色参数与示例' },
    { id: 'independent', text: '验收不依赖缓存的旧截图' },
  ];
  assert.match(await dispatch.execute({ utteranceId: 'u-1', action: 'create', title: '设置页改色', brief: '只修改设置页主按钮，目标色 #2563eb。', acceptance: '整体可验收', acceptanceItems: items, requirementIds: ['r-1', 'r-2'] }, h.execFor('sess-a')), /已创建 l-1/);
  await h.waitFor(() => h.activations.length === 1, 'worker activation');
  const prompt = h.activations[0].text;
  assert.match(prompt, /逐项验收条件/);
  assert.match(prompt, /\[color\]/);
  assert.match(prompt, /真实新截图主按钮为蓝色/);
  assert.match(prompt, /验收不依赖缓存的旧截图/);

  const verify = h.tools.get('codrive_verify');
  assert.match(await verify.execute({ laneId: 'l-1', verdict: 'accepted', summary: '未完成不能验收' }, h.execFor('sess-a')), /只能验收已完成/);
  h.end(h.activations[0].childId, 'completed', '改色与文档均已完成，请按清单实测。');
  await h.waitFor(async () => (await h.stateOf()).lanes[0].status === 'done', 'lane self-report');
  let message = await verify.execute({ laneId: 'l-1', verdict: 'accepted', summary: '尝试整包通过', evidence: '整体看起来不错', checks: [{ itemId: 'color', verdict: 'accepted', evidence: '截图蓝色' }] }, h.execFor('sess-a'));
  assert.match(message, /逐条验收必须覆盖|未记录验收/);
  assert.equal((await h.stateOf()).lanes[0].verificationStatus, 'pending', 'incomplete checklist must not record an accepted verdict');
  message = await verify.execute({ laneId: 'l-1', verdict: 'rejected', summary: '证据未覆盖', checks: [{ itemId: 'color', verdict: 'rejected', evidence: '实际是灰色' }] }, h.execFor('sess-a'));
  assert.match(message, /逐条验收必须覆盖|未记录验收/);
  assert.equal((await h.stateOf()).lanes[0].verificationStatus, 'pending');
  message = await verify.execute({ laneId: 'l-1', verdict: 'accepted', summary: '实际核对全部通过', evidence: '见逐项原始证据', checks: [
    { itemId: 'color', verdict: 'accepted', evidence: '截图 pixel(24,36) = #2563eb' },
    { itemId: 'docs', verdict: 'accepted', evidence: 'README 第 8 节有改色示例' },
    { itemId: 'independent', verdict: 'accepted', evidence: '清空截图缓存后重跑' },
  ] }, h.execFor('sess-a'));
  assert.match(message, /验收通过/);
  assert.match(message, /逐项验收/);
  assert.match(message, /pixel\(24,36\) = #2563eb/);
  let state = await h.stateOf();
  let lane = state.lanes[0];
  assert.equal(lane.verificationStatus, 'accepted');
  assert.equal(lane.resultStatus, 'accepted');
  assert.deepEqual(lane.verification.checks.map((c) => [c.itemId, c.verdict]), [['color', 'accepted'], ['docs', 'accepted'], ['independent', 'accepted']]);
  assert.equal(lane.verification.checks.length, 3);
  const oldColor = lane.verification.checks[0];
  const oldDocs = lane.verification.checks[1];
  assert.ok(oldColor.basis.digest && oldDocs.basis.digest);
  assert.ok(oldColor.basis.acceptanceDigest && oldColor.basis.textDigest);
  assert.notEqual(oldColor.basis.digest, oldColor.basis.acceptanceDigest);
  // A new raw sentence and design revision change only r-1's wording and
  // criterion. The lane's old verdict and evidence remain readable.
  await h.post('utterance', { sessionId: 'sess-a', text: '按钮还是改红色，验收看红色新截图；再补移动端适配。' });
  const design2 = { title: '改红并适配移动端', goals: ['主按钮改红', '移动端可用'], requirements: [
    { id: 'r-1', text: '主按钮改红', acceptance: '真实截图按钮为红色', kind: 'requirement', sources: ['u-2'] },
    { id: 'r-2', text: '更新使用文档', acceptance: 'README 有改色说明', kind: 'requirement', sources: ['u-2'] },
    { text: '窄屏可操作', acceptance: '375px 宽下按钮不溢出', kind: 'requirement', sources: ['u-2'] },
  ] };
  const revised = await saveDesign(h, design2, { parentVersion: 'spec-v1', changeKind: 'amend', changeSummary: '按钮蓝改红，并新增移动端适配', sourceUtteranceIds: ['u-2'] });
  assert.match(revised, /旧验收证据精准失效/);
  assert.match(revised, /l-1/);
  state = await h.stateOf();
  lane = state.lanes[0];
  assert.equal(lane.verificationStatus, 'stale');
  assert.equal(lane.resultStatus, 'needs_regression');
  assert.equal(lane.verification.checks[0].invalidated.reason, 'requirement_changed');
  assert.equal(lane.verification.checks[0].invalidated.bySpecVersion, 'spec-v2');
  assert.equal(lane.verification.checks[0].evidence, oldColor.evidence, 'old evidence is kept for audit');
  assert.equal(lane.verification.checks[1].invalidated, null, 'unchanged docs requirement keeps its verdict');
  assert.equal(lane.verification.checks[2].invalidated, null, 'standalone check is not tied to a revised requirement');
  assert.equal(lane.verification.evidence, '见逐项原始证据', 'old aggregate evidence survives invalidation');
  let history = await h.tools.get('codrive_history').execute({ type: 'verification', laneId: 'l-1' }, h.execFor('sess-a'));
  assert.match(history, /pixel\(24,36\) = #2563eb/);
  assert.match(history, /真实新截图主按钮为蓝色/);
  message = await verify.execute({ laneId: 'l-1', verdict: 'accepted', summary: '只重新验证改色项', evidence: '按新版截图核对', checks: [
    { itemId: 'color', verdict: 'accepted', evidence: '新截图像素 RGB(220,38,38)' },
  ] }, h.execFor('sess-a'));
  assert.match(message, /验收通过/, 'already verified docs and independence can be carried without re-testing');
  state = await h.stateOf();
  lane = state.lanes[0];
  assert.equal(lane.verificationStatus, 'accepted');
  assert.equal(lane.resultStatus, 'accepted');
  assert.deepEqual(lane.verification.checks.map((c) => c.itemId), ['color', 'docs', 'independent']);
  const newColor = lane.verification.checks[0];
  const carriedDocs = lane.verification.checks[1];
  const carriedStandalone = lane.verification.checks[2];
  assert.equal(newColor.evidence, '新截图像素 RGB(220,38,38)');
  assert.notEqual(newColor.basis.digest, oldColor.basis.digest);
  assert.equal(newColor.basis.specVersion, 'spec-v2');
  assert.deepEqual(carriedDocs, oldDocs, 'valid unchanged checks are carried with original evidence and timestamp');
  assert.equal(carriedStandalone.checkedAt, oldColor.checkedAt);
  assert.equal(lane.verificationHistory.length, 1);
  const archived = lane.verificationHistory[0];
  assert.equal(archived.checks[0].invalidated.reason, 'requirement_changed');
  assert.equal(archived.checks[0].evidence, oldColor.evidence);
  assert.equal(archived.checks[1].evidence, oldDocs.evidence);
  history = await h.tools.get('codrive_history').execute({ type: 'verification', laneId: 'l-1' }, h.execFor('sess-a'));
  assert.match(history, /新截图像素 RGB\(220,38,38\)/);
  assert.match(history, /pixel\(24,36\) = #2563eb/, 'previous verification journal entry is not overwritten');
});

test('policy stays explicit per workspace and persistent; when auto is enabled recommended asks continue without blocking', async () => {
  const h = harness();
  const ask = h.tools.get('codrive_ask');
  await h.post('state', { sessionId: 'sess-a' });
  const opts = [{ label: '推荐方案', description: '快速' }, { label: '备选', description: '保守' }];
  const first = await ask.execute({ action: 'ask', question: '采用哪个方案？', options: opts, recommended: '推荐方案', note: '用户明确授权自动时无需卡住；未授权时必须询问' }, h.execFor('sess-a'));
  assert.match(first, /等待用户作答/);
  assert.equal((await h.post('set_policy', { sessionId: 'sess-a', mode: 'auto' })).json.code, 'CONFIRM_REQUIRED');
  const enabled = await h.post('set_policy', { sessionId: 'sess-a', mode: 'auto', confirm: true });
  assert.equal(enabled.status, 200);
  assert.deepEqual(enabled.json.autoResolved, ['q-1']);
  let st = await h.stateOf();
  assert.equal(st.policy.mode, 'auto');
  assert.equal(st.questions[0].answer.auto, true);
  assert.equal(st.questions[0].answer.answeredBy, 'policy');
  assert.ok(st.policy.confirmedAt);
  const auto = await ask.execute({ action: 'ask', question: '缓存库？', options: ['lru', 'redis'], recommended: 'lru' }, h.execFor('sess-a'));
  assert.match(auto, /自动放行|采用推荐/);
  const noRec = await ask.execute({ action: 'ask', question: '品牌名？', options: ['星海', '远山'] }, h.execFor('sess-a'));
  assert.match(noRec, /等待用户作答/);
  st = await h.stateOf();
  assert.equal(st.questions.find((q) => q.question === '品牌名？').status, 'open');
  // Authorization is local to workspace A; B remains ask.
  assert.equal((await h.post('state', { sessionId: 'sess-b' })).json.state.policy.mode, 'ask');
  // Human can always switch back; enabling again reuses explicit consent.
  assert.equal((await h.post('set_policy', { sessionId: 'sess-a', mode: 'ask' })).json.state.policy.mode, 'ask');
  assert.equal((await h.post('set_policy', { sessionId: 'sess-a', mode: 'auto' })).status, 200);
});

test('u-3: internal routing uses the live Agent inbox immediately, never a delayed human-role queue prompt', async () => {
  const h = harness({ liveInbox: true, rootStatus: 'running' });
  const raw = '原话里的完整内容：不要把内部路由显示成用户发的消息。';
  const first = await h.post('utterance', { sessionId: 'sess-a', text: raw });
  assert.equal(first.status, 200);
  assert.equal(first.json.delivered, true);
  assert.equal(first.json.routed, 'main');
  assert.equal(h.deliveries.length, 0, 'sessionController.prompt(queue) must not carry internal routing');
  assert.equal(h.inbox.length, 1);
  assert.equal(h.inbox[0].id, 'sess-a');
  assert.equal(h.inbox[0].mode, 'steer', 'a running primary receives the route at the next step boundary');
  assert.equal(h.inbox[0].message.role, 'user');
  assert.notEqual(h.inbox[0].message.source.kind, 'user', 'must render as internal context, not a human bubble');
  assert.equal(h.inbox[0].message.source.kind, 'codrive-utterance-route');
  assert.equal(h.inbox[0].message.source.form, 'notice');
  assert.match(h.inbox[0].message.source.summary, /u-1|内部路由/);
  assert.ok(h.inbox[0].message.content[0].text.includes(raw), 'routing context carries the untruncated raw words');
  assert.ok(h.inbox[0].message.content[0].text.includes('u-1'));
  assert.ok(Object.isFrozen(h.inbox[0].message) && Object.isFrozen(h.inbox[0].message.source));
  const routed = (await h.stateOf()).utterances[0];
  assert.equal(routed.delivery.accepted, true);
  assert.equal(routed.status, 'awaiting_main');
  // Idle main is woken by follow-up, again with non-human source. Other workspace stays untouched.
  h.sessions.get('sess-a').status = 'idle';
  assert.equal((await h.post('utterance', { sessionId: 'sess-a', text: '第二句补充' })).status, 200);
  assert.equal(h.inbox.length, 2);
  assert.equal(h.inbox[1].id, 'sess-a');
  assert.equal(h.inbox[1].mode, 'followup');
  assert.equal(h.inbox[1].message.source.kind, 'codrive-utterance-route');
  assert.equal(h.inbox.some((x) => x.id === 'sess-b'), false);
  assert.equal(h.deliveries.length, 0);
  // Decision replies use the same internal context channel, not a fake user message.
  await h.tools.get('codrive_ask').execute({ action: 'ask', question: '选哪个？', options: ['甲', '乙'], recommended: '甲' }, h.execFor('sess-a'));
  assert.equal((await h.post('set_policy', { sessionId: 'sess-a', mode: 'auto', confirm: true })).status, 200);
  const answerEntry = h.inbox.at(-1);
  assert.equal(answerEntry.id, 'sess-a');
  assert.equal(answerEntry.mode, 'followup');
  assert.equal(answerEntry.message.source.kind, 'codrive-coordination');
  assert.match(answerEntry.message.content[0].text, /用户已答复|自动放行/);
  assert.equal(h.deliveries.length, 0);
});

const deepFreeze = (value) => {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
};
const nativeHumanMessage = (id, text) => deepFreeze({
  id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }],
});
// Event-layer model of the installed host's live inbox send: a truly idle
// primary is woken into nextTurn; a busy primary queues for its next step.
function nativeReceive(h, message) {
  const main = h.sessions.get('sess-a');
  main.inbox.nextTurn.push(message);
  if (main.status === 'idle') {
    main.status = 'running';
    main.wakeCount = (main.wakeCount || 0) + 1;
  }
  h.emit('agent/inbox/inserted', { agent: main, message });
}
const finishMainTurn = (h) => {
  const main = h.sessions.get('sess-a');
  main.inbox.nextTurn.shift();
  main.status = 'idle';
};
const humanReport = (id, senderId, senderName, text) => deepFreeze({
  id, role: 'user', source: { kind: 'agent', senderId, senderName }, content: [{ type: 'text', text }],
});

test('v0.34 no-steer: running-primary human bursts stay native, frozen same-id clones are never re-queued, and priority receipts are gone', async () => {
  const h = harness({ humanInbox: true, preemptInbox: true, guard: true });
  await h.post('state', { sessionId: 'sess-a' });
  const main = h.sessions.get('sess-a');
  const calls = [];
  for (const name of ['remove', 'append', 'prepend']) {
    const original = main.inbox[name].bind(main.inbox);
    main.inbox[name] = (...args) => { calls.push(name); return original(...args); };
  }
  for (const name of ['steer', 'followup', 'cancel']) {
    const original = main[name].bind(main);
    main[name] = (...args) => { calls.push(name); return original(...args); };
  }
  const originals = [];
  for (let i = 0; i < 18; i += 1) {
    const original = nativeHumanMessage(`burst-${i}`, `运行中追加 ${i}：保留原话与顺序`);
    originals.push(original);
    nativeReceive(h, original);
    // Host stores deep clones / duplicate event notices carrying the same id.
    for (let echo = 0; echo < 3; echo += 1) {
      h.emit('agent/inbox/inserted', { agent: main, message: deepFreeze(structuredClone(original)) });
    }
  }
  assert.deepEqual(main.inbox.nextTurn, originals, 'every original queued once, in insertion order');
  main.inbox.nextTurn.forEach((message, index) => assert.strictEqual(message, originals[index], 'same frozen object, no rewrite/clone'));
  assert.equal(main.inbox.nextStep.length, 0, 'no steer bypass into the running step');
  assert.deepEqual(calls, [], 'no remove/append/prepend/steer/followup/cancel calls');
  assert.equal(h.inbox.length, 0);
  assert.deepEqual(h.cancels, []);
  assert.equal(h.deliveries.length, 0, 'no synthetic session prompt');
  assert.equal(h.interrupts.length, 0);
  assert.equal(main.status, 'running');
  assert.equal(h.guards[0]({ agent: main, name: 'bash' }) !== undefined, true, 'host guard can reject main execution');
  const state = await h.stateOf();
  assert.equal(state.pmGuard.installed, true);
  assert.equal(state.pmGuard.mode, 'host-enforced');
  assert.ok(!('primaryReceipt' in state));
  assert.ok(!JSON.stringify(state).includes('preempted'));
  const receipt = await h.post('primary_receipt', { sessionId: 'sess-a' });
  assert.notEqual(receipt.status, 200);
  assert.equal(receipt.json?.receipt, undefined);
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(!/primary_receipt|usePrimaryReceipt|已插话|优先处理|已捕获/.test(source), 'old priority receipt/UI path and copy removed');
});

test('v0.34 host guard: main execution tools are rejected by the registered hook, native-inbox scheduling is untouched, workers stay unrestricted, prompt-only fallback is explicit', async () => {
  const h = harness({ guard: true, humanInbox: true });
  await h.post('state', { sessionId: 'sess-a' });
  const main = h.sessions.get('sess-a');
  const guard = h.guards[0];
  const check = (name, agent = main) => guard({ agent, name });
  for (const name of ['bash', 'run_code', 'apply_patch', 'edit', 'write', 'ops_bash', 'subagent', 'subagent_fork', 'workflow', 'wait_agent', 'job_output', 'ralph', 'cua_run_code', 'cua', 'fl_bash', 'send_message', 'session_send_message', 'plugin_manager', 'schedule_create', 'schedule_edit', 'create_skill', 'create_goal', 'update_goal', 'enter_worktree', 'exit_worktree', 'change_host', 'team_task_create', 'team_task_update', 'document_convert', 'document_recalculate', 'ask_user_question']) {
    assert.match(check(name) || '', /项目经理|主会话/, `${name} rejected for the main`);
  }
  for (const name of ['codrive_brief', 'codrive_spec', 'codrive_dispatch', 'codrive_verify', 'codrive_lane', 'codrive_history', 'codrive_progress', 'codrive_checkpoint', 'codrive_ask', 'read', 'ops_glob', 'ops_grep', 'ops_inspect_local_file', 'web_search', 'list_agents', 'list_subagent_models', 'get_goal', 'list_host', 'plugin_market', 'schedule_list', 'schedule_view', 'team_task_list', 'team_task_get', 'document_render', 'present', 'todo_write']) {
    assert.equal(check(name), undefined, `${name} stays available to the main`);
  }
  assert.equal(check('bash', h.sessions.get('sess-b')), undefined, 'bound read-only workspace session is not blocked as the main');
  const made = await h.tools.get('codrive_dispatch').execute({ utteranceId: 'u-missing', action: 'create', title: '测试员工', brief: '仅做探针', acceptance: '回执', requirementIds: ['r-x'] }, h.execFor('sess-a'));
  assert.match(made, /失败|错误|无法/, 'sanity: main tool invocations still reach normal validation');
  const prompt = h.prompts[0].text({ agent: main });
  assert.ok(prompt.length < 1800, `main PM context stays bounded (${prompt.length} chars)`);
  assert.match(prompt, /只是项目经理/);
  assert.match(prompt, /codrive_dispatch 返回后.*结束本轮.*保持空闲/);
  assert.match(prompt, /不调用 wait_agent、subagent、workflow/);
  assert.match(prompt, /坏调用不是成功.*重试或重派/s);
  assert.match(prompt, /不抬升、不插话、不取消/);
  // A live employee is not restricted by the main-only host guard.
  const worker = harness({ guard: true, humanInbox: true });
  await firstLane(worker);
  assert.equal(worker.guards[0]({ agent: worker.sessions.get('child-1'), name: 'bash' }), undefined);
  // Pausing the plugin releases its ownership guard; it never traps the user's main.
  const paused = await h.post('set_session_paused', { sessionId: 'sess-a', paused: true });
  assert.equal(paused.status, 200);
  assert.equal(check('bash'), undefined);
  const plain = harness({ humanInbox: true });
  const plainState = await plain.stateOf();
  assert.deepEqual(plainState.pmGuard, { installed: false, mode: 'prompt-only' });
  assert.match(plain.prompts[0].text({ agent: plain.sessions.get('sess-a') }), /即使未被拒绝也必须分派给真实员工/);
});

test('v0.34 pm-loop: dispatch returns before the employee is activated; the main gives a status, ends its turn and handles appended humans without waiting', async () => {
  const h = harness({ guard: true, humanInbox: true, preemptInbox: true, capacityLimit: 1 });
  await h.post('state', { sessionId: 'sess-a' });
  const raw = '实现登录页并跑测试，把真实结果反馈给我。';
  await h.post('utterance', { sessionId: 'sess-a', text: raw });
  await saveDesign(h, { title: '登录页', goals: ['可登录'], requirements: [
    { id: 'r-1', text: '实现登录页并验证', kind: 'requirement', acceptance: '测试通过', sources: ['u-1'] },
  ] }, { parentVersion: null, changeKind: 'initial', sourceUtteranceIds: ['u-1'] });
  const dispatch = h.tools.get('codrive_dispatch');
  const before = performance.now();
  const made = await dispatch.execute({ utteranceId: 'u-1', action: 'create', title: '实现登录页', brief: '实现登录页并运行相关测试，汇报证据。', acceptance: '测试通过并汇报证据', requirementIds: ['r-1'] }, h.execFor('sess-a'));
  const elapsed = performance.now() - before;
  assert.match(made, /已创建 l-1/);
  assert.match(made, /不代表员工完成/);
  assert.match(made, /立即用一句话告诉用户.*然后结束本轮.*保持空闲/);
  assert.match(made, /不要在本轮等待员工、亲自实现或跑测试/);
  assert.ok(elapsed < 500, `dispatch must return fast, took ${elapsed}ms`);
  assert.equal(h.settlement.length, 0, 'no employee has finished when dispatch returns');
  await h.waitFor(() => h.activations.length === 1, 'async employee activation');
  assert.equal(h.activations[0].delivery, 'parent', 'employee final report is delivered back to the main by the host');
  assert.equal(h.activations[0].parentId, 'sess-a');
  const workerText = h.activations[0].text;
  assert.match(workerText, /不要发送「已开始」类汇报/);
  assert.match(workerText, /阻塞\/需拍板.*原生 send_message.*codrive_lane action=checkpoint/s);
  assert.match(workerText, /完成\/失败：结果摘要/);
  assert.match(workerText, /不要给主会话发 wait_agent、等待完成、轮询/);
  assert.ok(workerText.length < 1700, `compact worker prompt should stay small, got ${workerText.length}`);
  const state = await h.stateOf();
  assert.equal(state.lanes[0].status, 'running');
  assert.equal(state.lanes[0].ownerSessionId, 'child-1');
  // The main now gives its status and finishes its turn: no wait_agent, no polling.
  const main = h.sessions.get('sess-a');
  main.status = 'idle';

  // 1) Employee start report reaches an idle main through the native message path.
  const startReport = humanReport('report-start', 'child-1', h.activations[0].name, '已开始：l-1，先读登录路由与现有测试。');
  nativeReceive(h, startReport);
  assert.equal(main.wakeCount, 1);
  assert.equal(main.inbox.nextTurn.at(-1), startReport);
  assert.equal(h.deliveries.length, 0, 'coordination arrives as native agent input, not a fabricated user prompt');
  finishMainTurn(h);

  // 2) While the employee is still running, the user appends a normal request.
  const appended = nativeHumanMessage('u-2-human', '登录成功后请把错误提示也改成中文。');
  const nextStepBaseline = main.inbox.nextStep.length;
  nativeReceive(h, appended);
  assert.equal(main.wakeCount, 2, 'idle main is woken for the appended human');
  assert.deepEqual(main.inbox.nextTurn, [appended]);
  assert.equal(main.inbox.nextStep.length, nextStepBaseline, 'appended human is not steered into nextStep');
  assert.deepEqual(h.cancels, [], 'never auto-cancel the running turn');
  assert.ok(h.inbox.every((x) => x.message.source.kind !== 'user'), 'never steer/followup any human message; only the plugin\'s own internal notice used the ordinary inbox before this burst');
  const lanesBefore = (await h.stateOf()).lanes;
  assert.equal(lanesBefore[0].ownerSessionId, 'child-1');
  assert.equal(lanesBefore[0].status, 'running');
  assert.equal(appended.content[0].text, '登录成功后请把错误提示也改成中文。', 'the appended human object stays verbatim; the plugin did not rewrite it');
  assert.equal(main.inbox.nextTurn.at(-1), appended, 'the exact same frozen-by-native-host human object is delivered, not a clone');
  assert.equal(h.activations.length, 1, 'no duplicate employee spawned for the appended request before PM dispatch');
  finishMainTurn(h);

  // 3) Employee blocking update wakes the idle main for a decision.
  const blocked = humanReport('report-block', 'child-1', h.activations[0].name, '阻塞/需拍板：单点登录外部配置缺失；可选补 mock 或等待配置，推荐先用 mock 并标注未做真实 SSO。');
  nativeReceive(h, blocked);
  assert.equal(main.wakeCount, 3);
  assert.equal(main.inbox.nextTurn.at(-1), blocked);
  assert.match(main.inbox.nextTurn.at(-1).content[0].text, /阻塞\/需拍板/);
  finishMainTurn(h);

  // 4) Parent-delivered settlement wakes the idle main again and the lane is ready for verification.
  h.end('child-1', 'completed', '完成：实现登录页；npm test 132 passed；遗留：未做真实 SSO。');
  assert.equal(h.settlement.length, 1);
  assert.equal(h.settlement[0].parentId, 'sess-a');
  assert.equal(h.settlement[0].stopReason, 'completed');
  assert.equal(main.wakeCount, 4, 'native completion settlement wakes the idle main');
  assert.equal(main.status, 'running');
  assert.equal(main.inbox.nextTurn.at(-1), h.settlement[0].message);
  assert.match(h.settlement[0].message.content[0].text, /完成：实现登录页/);
  const completed = await h.stateOf();
  assert.equal(completed.lanes[0].status, 'done');
  assert.equal(completed.lanes[0].resultStatus, 'completed');
  assert.equal(completed.lanes[0].verificationStatus, 'pending');
  const verdict = await h.tools.get('codrive_verify').execute({ laneId: 'l-1', verdict: 'accepted', summary: '演示验收', evidence: '员工完成报告：测试 132 passed（流程夹具，不是项目真实测试数）' }, h.execFor('sess-a'));
  assert.match(verdict, /验收通过/);
});

test('v0.34 reports-wake: a failed employee settlement reaches the idle main without claiming acceptance, and the plugin never duplicates the host notice', async () => {
  const h = harness({ humanInbox: true, guard: true, capacityLimit: 1 });
  await firstLane(h);
  const main = h.sessions.get('sess-a');
  main.status = 'idle';
  const promptCount = h.deliveries.length;
  h.end('child-1', 'failed', '失败报告：登录页测试 2 项失败，未交付，需返工。');
  assert.equal(h.settlement.length, 1);
  assert.equal(h.settlement[0].stopReason, 'failed');
  assert.match(h.settlement[0].message.content[0].text, /失败报告.*未交付/);
  assert.equal(main.wakeCount, 1);
  assert.equal(main.inbox.nextTurn.length, 1);
  assert.equal(main.inbox.nextTurn[0], h.settlement[0].message);
  assert.equal(h.deliveries.length, promptCount, 'no duplicate synthetic completion message from the plugin');
  const st = await h.stateOf();
  assert.equal(st.lanes[0].status, 'failed');
  assert.equal(st.lanes[0].verificationStatus, 'pending', 'failure is not accepted as success');
  assert.equal(st.lanes[0].resultStatus, 'failed');
});

test('v0.34 bad-tools: malformed plugin arguments fail without dispatching or mutating raw words; a later valid retry works and the host guards its own invalid JSON boundary', async () => {
  const h = harness({ guard: true, humanInbox: true });
  await h.post('state', { sessionId: 'sess-a' });
  const raw = '帮我检查 lib 下所有 JS，不要修改，只汇报。';
  await h.post('utterance', { sessionId: 'sess-a', text: raw });
  const before = await h.stateOf();
  assert.equal(before.utterances[0].text, raw);
  const dispatch = h.tools.get('codrive_dispatch');
  for (const bad of ['{not json', 42, null, { action: 'create', utteranceId: 'u-1', title: '缺字段' }]) {
    const result = await dispatch.execute(bad, h.execFor('sess-a'));
    assert.match(result, /codrive_dispatch 失败/);
    assert.doesNotMatch(result, /已创建 l-/);
  }
  const afterBad = await h.stateOf();
  assert.equal(afterBad.utterances[0].text, raw, 'raw original is not swallowed or rewritten');
  assert.equal(afterBad.lanes.length, 0, 'no task was created from a failed call');
  assert.equal(h.activations.length, 0);
  assert.equal(h.warnings.length, 0);
  // Following dispatch is not hung by the earlier failures.
  await saveDesign(h, { title: '只读排查', goals: ['检查 lib JS'], requirements: [
    { id: 'r-1', text: '检查 lib 下全部 JS 并只汇报', kind: 'requirement', acceptance: '汇报发现且无改动', sources: ['u-1'] },
  ] }, { parentVersion: null, changeKind: 'initial', sourceUtteranceIds: ['u-1'] });
  const ok = await dispatch.execute({ utteranceId: 'u-1', action: 'create', title: '只读排查', brief: '只读检查 lib 下全部 JS，汇报发现，不改文件。', acceptance: '汇报发现且无改动', requirementIds: ['r-1'] }, h.execFor('sess-a'));
  assert.match(ok, /已创建 l-1/);
  await h.waitFor(() => h.activations.length === 1, 'retry dispatch activates employee');
  const mainPrompt = h.prompts[0].text({ agent: h.sessions.get('sess-a') });
  assert.match(mainPrompt, /工具参数必须是合法 JSON；坏调用不是成功/);
  const routing = mainRoutingPrompt({ id: 'u-1', text: raw }, { path: 'dsh-codrive' }, { currentSpecId: 'spec-v1' }, { lanes: [] });
  assert.match(routing, /Unexpected token/);
  assert.match(routing, /没有执行/);
  assert.match(routing, /重新生成合法 JSON 再试/);
  assert.match(routing, /重试或重派/);
  assert.match(routing, /不要把失败当成功/);
});

test('v0.34.1 reuse: an accepted idle employee is woken in the same lane for a related slice, with no new activation, while the idle PM first handles the appended human', async () => {
  const h = harness({ guard: true, humanInbox: true, capacityLimit: 2 });
  let st = await firstLane(h, '先实现登录页并跑测试。');
  const main = h.sessions.get('sess-a');
  main.status = 'idle';
  const firstChild = h.activations[0].childId;
  const firstWorkerName = h.activations[0].name;
  assert.equal(st.lanes[0].ownerSessionId, firstChild);
  // The employee executes, then the native settlement wakes the idle PM.
  h.end(firstChild, 'completed', '完成：登录页可用，单测 12 passed。');
  await h.waitFor(async () => (await h.stateOf()).lanes[0].status === 'done', 'first employee finishes');
  assert.equal(main.wakeCount, 1);
  assert.equal(main.inbox.nextTurn.at(-1), h.settlement[0].message);
  finishMainTurn(h);
  st = await h.stateOf();
  assert.equal(st.lanes[0].resultStatus, 'completed');
  assert.equal(st.lanes[0].verificationStatus, 'pending');
  const oldEvidence = '第一轮验收：真实单测日志 12 passed，登录截图核对通过';
  assert.match(await h.tools.get('codrive_verify').execute({ laneId: 'l-1', verdict: 'accepted', summary: '第一轮通过', evidence: oldEvidence }, h.execFor('sess-a')), /验收通过|按需集成模式/);
  assert.equal(h.activations.filter((a) => a.label.includes('总控集成') || a.label.includes('按需集成')).length, 0, 'on-demand mode reuses evidence without spawning an integration employee');
  const baselineActivations = h.activations.length;
  st = await h.stateOf();
  assert.equal(st.lanes.find((l) => l.id === 'l-1').verificationStatus, 'accepted');
  assert.equal(st.lanes.find((l) => l.id === 'l-1').verification.evidence, oldEvidence);
  assert.equal(main.status, 'idle');

  // The user sends a related new requirement while the old employee is idle,
  // and the PM is idle too. It arrives as a normal native human turn.
  const rawSecond = '登录成功后请把错误提示也改成中文，补对应测试；沿用刚才熟悉登录页的员工。';
  await h.post('utterance', { sessionId: 'sess-a', text: rawSecond });
  const human = nativeHumanMessage('human-related-slice', rawSecond);
  nativeReceive(h, human);
  assert.equal(main.wakeCount, 2, 'idle PM is woken naturally by the new user request');
  assert.equal(main.inbox.nextTurn.at(-1), human);
  assert.equal(main.status, 'running');
  await saveDesign(h, { title: '登录页及中文错误提示', goals: ['登录可用', '错误提示中文化'], requirements: [
    { id: 'r-1', text: '实现登录页并验证', kind: 'requirement', acceptance: '测试通过并汇报', sources: ['u-1'] },
    { id: 'r-2', text: '登录失败的错误提示改为中文并验证', kind: 'requirement', acceptance: '中文错误提示有测试证据', sources: ['u-2'] },
  ] }, { parentVersion: 'spec-v1', changeKind: 'amend', changeSummary: '追加中文错误提示切片', sourceUtteranceIds: ['u-2'] });
  const sentBefore = h.sent.length;
  const started = performance.now();
  const reused = await h.tools.get('codrive_dispatch').execute({
    utteranceId: 'u-2', action: 'reuse', targetLaneId: 'l-1', title: '错误提示中文化',
    brief: '沿用原员工对登录页的上下文，只改错误提示为中文并补测试；不要重做已完成登录功能。',
    acceptance: '中文错误提示有对应测试且实际通过', requirementIds: ['r-2'],
    acceptanceItems: [{ id: 'zh-error-test', text: '中文错误提示的自动化测试实际通过', requirementId: 'r-2' }],
  }, h.execFor('sess-a'));
  const elapsed = performance.now() - started;
  assert.match(reused, new RegExp(`已复用原员工 ${firstWorkerName}（会话 ${firstChild}）`));
  assert.match(reused, /在 l-1 的原会话承接新任务切片「错误提示中文化」/);
  assert.match(reused, /没有新建员工/);
  assert.match(reused, /第 2 轮执行 \/ 第 1 次复用/);
  assert.match(reused, /旧任务「实现登录页」的结果、验收证据与交接点已归档保留/);
  assert.match(reused, /不代表员工完成/);
  assert.match(reused, /立即用一句话告诉用户已复用哪位原员工.*结束本轮.*保持空闲/);
  assert.match(reused, /不要在本轮等待员工、亲自实现、重派新员工或跑测试/);
  assert.ok(elapsed < 500, `reuse dispatch returns on host acceptance, not employee completion (${elapsed}ms)`);
  assert.equal(h.sent.length, sentBefore + 1, 'exactly one directive is addressed to the old child');
  assert.equal(h.sent.at(-1).targetId, firstChild);
  assert.equal(h.sent.at(-1).senderId, 'sess-a');
  assert.match(h.sent.at(-1).text, /复用原员工承接新任务切片/);
  assert.match(h.sent.at(-1).text, /本次任务标题】错误提示中文化/);
  assert.match(h.sent.at(-1).text, /对应设计基线 spec-v2；覆盖需求 r-2/);
  assert.match(h.sent.at(-1).text, /沿用原员工对登录页的上下文/);
  assert.match(h.sent.at(-1).text, /zh-error-test.*中文错误提示的自动化测试实际通过/);
  assert.match(h.sent.at(-1).text, /上一项已完成的任务：「实现登录页」/);
  assert.equal(h.activations.length, baselineActivations, 'reuse never starts a new employee activation');
  assert.equal(h.settlement.length, 1, 'no new employee has completed when dispatch returns');
  assert.deepEqual(h.cancels, [], 'no auto-cancel');
  assert.deepEqual(h.interrupts, [], 'no interrupt of the old employee or anyone else');

  st = await h.stateOf();
  const lane = st.lanes.find((l) => l.id === 'l-1');
  assert.equal(st.lanes.filter((l) => l.ownerSessionId === firstChild).length, 1);
  assert.equal(lane.id, 'l-1');
  assert.equal(lane.ownerSessionId, firstChild);
  assert.equal(lane.ownerName, firstWorkerName, 'the same named employee continues');
  assert.equal(lane.kind, 'work');
  assert.equal(lane.status, 'running');
  assert.equal(lane.runCount, 2);
  assert.equal(lane.reuseCount, 1);
  assert.equal(lane.title, '错误提示中文化');
  assert.equal(lane.specVersion, 'spec-v2');
  assert.deepEqual(lane.requirementIds, ['r-2']);
  assert.equal(lane.acceptance, '中文错误提示有对应测试且实际通过');
  assert.deepEqual(lane.acceptanceItems.map((item) => item.id), ['zh-error-test']);
  assert.equal(lane.originUtteranceId, 'u-2');
  assert.equal(lane.resultStatus, null);
  assert.equal(lane.verificationStatus, 'pending', 'old acceptance cannot pass the new slice');
  assert.equal(lane.verification, null);
  assert.equal(lane.checkpoint, null);
  assert.equal(lane.lastOutput, '');
  assert.equal(lane.lastReuse.mode, 'reuse');
  assert.equal(lane.lastReuse.ownerSessionId, firstChild);
  assert.equal(lane.lastReuse.previousVerificationStatus, 'accepted');
  assert.equal(lane.lastReuse.updateId, undefined);
  assert.equal(lane.assignmentHistory.length, 1);
  const archived = lane.assignmentHistory[0];
  assert.equal(archived.title, '实现登录页');
  assert.equal(archived.verificationStatus, 'accepted');
  assert.equal(archived.resultStatus, 'accepted');
  assert.equal(archived.verification.summary, '第一轮通过');
  assert.equal(archived.verification.evidence, oldEvidence);
  assert.match(archived.lastOutput, /完成：登录页可用/);
  assert.deepEqual(st.utterances.find((u) => u.id === 'u-2').text, rawSecond, 'user raw words are unchanged');
  assert.ok(st.events.some((event) => event.type === 'lane_reused' && /复用原员工/.test(event.text) && /不新建员工/.test(event.text)));
  // Dispatch returned immediately; the PM can now give its one-line status and become idle again.
  finishMainTurn(h);
  assert.equal(main.status, 'idle');

  // A second, unrelated human follow-up is also accepted while the SAME
  // original child is still busy on its reused turn.
  const interruption = nativeHumanMessage('human-while-reused-child-busy', '另外把回归测试清单发我，先别改其他模块。');
  nativeReceive(h, interruption);
  assert.equal(main.wakeCount, 3, 'idle PM accepts another human although the reused employee is running');
  assert.equal(main.inbox.nextTurn.at(-1), interruption);
  assert.equal(main.status, 'running');
  assert.equal(st.lanes.find((l) => l.id === 'l-1').status, 'running', 'employee is genuinely still running');
  assert.deepEqual(h.cancels, []);
  assert.ok(h.inbox.every((entry) => entry.message.source.kind !== 'user'), 'no human message was moved to steer/followup');
  finishMainTurn(h);

  // The SAME child settles a second time; the native notification wakes the idle PM.
  const newEvidence = '第二轮验收：中文错误提示自动化测试 3 passed，旧登录测试仍通过';
  h.end(firstChild, 'completed', '完成新切片：错误提示已中文化，新增测试 3 passed，旧测试仍通过。', true);
  assert.equal(h.settlement.length, 2);
  assert.equal(h.settlement[1].childId, firstChild);
  assert.equal(h.settlement[1].parentId, 'sess-a');
  assert.equal(main.wakeCount, 4, 'settlement from the reused original child wakes the idle PM');
  assert.equal(main.status, 'running');
  assert.equal(main.inbox.nextTurn.at(-1), h.settlement[1].message);
  assert.equal(main.inbox.nextTurn.at(-1).source.senderId, firstChild);
  assert.match(main.inbox.nextTurn.at(-1).content[0].text, /完成新切片：错误提示已中文化/);
  assert.equal(h.activations.length, baselineActivations, 'still no new activation after the reused child finishes');
  st = await h.stateOf();
  assert.equal(st.lanes.find((l) => l.id === 'l-1').status, 'done');
  assert.equal(st.lanes.find((l) => l.id === 'l-1').resultStatus, 'completed');
  assert.equal(st.lanes.find((l) => l.id === 'l-1').verificationStatus, 'pending');
  assert.equal(st.lanes.find((l) => l.id === 'l-1').assignmentHistory[0].verification.evidence, oldEvidence);
  finishMainTurn(h);
  assert.match(await h.tools.get('codrive_verify').execute({ laneId: 'l-1', verdict: 'accepted', summary: '新切片通过', evidence: newEvidence, checks: [{ itemId: 'zh-error-test', verdict: 'accepted', evidence: 'zh 测试文件实际输出 3 passed' }] }, h.execFor('sess-a')), /验收通过/);
  st = await h.stateOf();
  const finalLane = st.lanes.find((l) => l.id === 'l-1');
  assert.equal(finalLane.verification.evidence, newEvidence);
  assert.equal(finalLane.verification.checks[0].itemId, 'zh-error-test');
  assert.equal(finalLane.reuseCount, 1);
  assert.equal(finalLane.assignmentHistory.length, 1);
  assert.equal(finalLane.assignmentHistory[0].verification.evidence, oldEvidence, 'new acceptance did not overwrite archived old evidence');
  assert.equal(finalLane.assignmentHistory[0].title, '实现登录页');
  assert.equal(finalLane.title, '错误提示中文化');
  assert.equal(finalLane.ownerSessionId, firstChild);
});

test('v0.34.1 reuse: updating a finished employee archives its accepted round, reuses the same child, and a failed wake never claims started or leaves the old verdict current', async () => {
  const h = harness({ guard: true, humanInbox: true, capacityLimit: 2 });
  await firstLane(h, '先实现登录页并验证。');
  const main = h.sessions.get('sess-a');
  main.status = 'idle';
  const child = h.activations[0].childId;
  const workerName = h.activations[0].name;
  h.end(child, 'completed', '第一轮完成：登录校验通过，单测 12 passed。');
  await h.waitFor(async () => (await h.stateOf()).lanes[0].status === 'done', 'employee finishes first turn');
  assert.equal(main.wakeCount, 1);
  finishMainTurn(h);
  const oldEvidence = '第一轮真实测试输出：12 passed';
  assert.match(await h.tools.get('codrive_verify').execute({ laneId: 'l-1', verdict: 'accepted', summary: '第一轮通过', evidence: oldEvidence }, h.execFor('sess-a')), /验收通过|按需集成模式/);
  assert.equal(h.activations.filter((a) => a.label.includes('总控集成') || a.label.includes('按需集成')).length, 0, 'on-demand mode reuses evidence without spawning an integration employee');
  const baselineActivations = h.activations.length;
  assert.equal((await h.stateOf()).lanes[0].verificationStatus, 'accepted');

  const rawDirective = '刚才登录页的空格校验还漏了全角空格；请在同一员工继续修好并补测试。';
  await h.post('utterance', { sessionId: 'sess-a', text: rawDirective });
  await saveDesign(h, { title: '登录页及边界修复', goals: ['登录可用', '修复空格边界'], requirements: [
    { id: 'r-1', text: '实现登录页并验证', kind: 'requirement', acceptance: '测试通过并汇报', sources: ['u-1'] },
    { id: 'r-2', text: '修复登录空格边界并补测试', kind: 'requirement', acceptance: '边界测试实际通过', sources: ['u-2'] },
  ] }, { parentVersion: 'spec-v1', changeKind: 'amend', changeSummary: '追加空格边界修复', sourceUtteranceIds: ['u-2'] });
  const oldState = await h.stateOf();
  assert.equal(oldState.lanes.find((l) => l.id === 'l-1').verification.evidence, oldEvidence, 'amend does not erase accepted evidence');

  const before = performance.now();
  const updated = await h.tools.get('codrive_dispatch').execute({ utteranceId: 'u-2', action: 'update', targetLaneId: 'l-1', text: '只修复登录空格边界（包含全角空格），补自动化测试并重新取证。' }, h.execFor('sess-a'));
  assert.ok(performance.now() - before < 500, 'update returns on wake acceptance');
  assert.match(updated, /已把用户原话完整记到 l-1/);
  assert.match(updated, /本次复用原员工 .*在原会话继续，没有新建员工（累计复用 1 次）/);
  assert.match(updated, /没有改写原话/);
  assert.match(updated, /结束本轮保持空闲/);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].targetId, child);
  assert.match(h.sent[0].text, /只修复登录空格边界/);
  assert.equal(h.activations.length, baselineActivations, 'no new employee for a done-worker update');
  assert.deepEqual(h.cancels, []);
  let st = await h.stateOf();
  let lane = st.lanes.find((l) => l.id === 'l-1');
  assert.equal(st.utterances.find((u) => u.id === 'u-2').text, rawDirective, 'raw user message stays immutable');
  assert.equal(lane.id, 'l-1');
  assert.equal(lane.ownerSessionId, child);
  assert.equal(lane.ownerName, workerName);
  assert.equal(lane.updates.length, 1);
  assert.equal(lane.updates[0].text, '只修复登录空格边界（包含全角空格），补自动化测试并重新取证。', 'the main scoped directive is delivered');
  assert.equal(lane.updates[0].delivered, true);
  assert.equal(lane.status, 'running');
  assert.equal(lane.runCount, 2);
  assert.equal(lane.reuseCount, 1);
  assert.equal(lane.lastReuse.mode, 'update');
  assert.equal(lane.lastReuse.updateId, lane.updates[0].id);
  assert.equal(lane.resultStatus, null);
  assert.equal(lane.verificationStatus, 'pending');
  assert.equal(lane.verification, null);
  assert.equal(lane.lastOutput, '');
  assert.equal(lane.assignmentHistory.length, 1);
  assert.equal(lane.assignmentHistory[0].title, '实现登录页');
  assert.equal(lane.assignmentHistory[0].verificationStatus, 'accepted');
  assert.equal(lane.assignmentHistory[0].verification.evidence, oldEvidence);
  assert.match(lane.assignmentHistory[0].lastOutput, /第一轮完成/);
  assert.equal(st.lanes.filter((l) => l.ownerSessionId === child).length, 1);
  assert.ok(st.events.some((event) => event.type === 'lane_reused' && /按主会话的补充指示继续处理/.test(event.text)));

  const newEvidence = '第二轮真实测试输出：边界测试 4 passed，全部 16 passed';
  h.end(child, 'completed', '第二轮完成：全角/半角空格边界已修复，新增 4 条测试通过。', true);
  assert.equal(h.settlement.length, 2);
  assert.equal(h.settlement[1].childId, child);
  assert.equal(main.wakeCount, 2, 'second settlement of same child wakes the idle PM');
  finishMainTurn(h);
  assert.match(await h.tools.get('codrive_verify').execute({ laneId: 'l-1', verdict: 'accepted', summary: '边界修复通过', evidence: newEvidence }, h.execFor('sess-a')), /验收通过/);
  st = await h.stateOf();
  lane = st.lanes.find((l) => l.id === 'l-1');
  assert.equal(lane.verification.evidence, newEvidence);
  assert.equal(lane.assignmentHistory[0].verification.evidence, oldEvidence);
  assert.equal(lane.reuseCount, 1);
  assert.equal(h.activations.length, baselineActivations);

  // Failure path: the transport rejects when updating another finished
  // employee. The old acceptance is already safely archived, the lane is
  // failed (not running/done), nothing is reported as acknowledged, and a
  // retry wakes exactly the same original child without creating an employee.
  const failureRaw = '再修一个已验收任务的遗漏，只改它对应的提示文本。';
  await h.post('utterance', { sessionId: 'sess-a', text: failureRaw });
  const savedSend = h.subagents.sendMessage.bind(h.subagents);
  const wakes = [];
  h.subagents.sendMessage = async (sender, targetId, content, opts) => {
    wakes.push(targetId);
    throw new Error('simulated host wake transport unavailable');
  };
  const failed = await h.tools.get('codrive_dispatch').execute({ utteranceId: 'u-3', action: 'update', targetLaneId: 'l-1', text: '只修改提示文本并重新执行对应测试。' }, h.execFor('sess-a'));
  assert.match(failed, /已把用户原话完整记到 l-1（遇到错误）/);
  assert.match(failed, /已保存但暂未送达：simulated host wake transport unavailable/);
  assert.match(failed, /本次尝试复用原员工 .*未送达，不当作已开工；旧一轮验收已归档保留，当前不沿用为已通过/);
  assert.match(failed, /请如实向用户说明原员工暂未收到更新/);
  assert.doesNotMatch(failed, /在原会话继续，没有新建员工/);
  assert.deepEqual(wakes, [child], 'only the original child was attempted once');
  assert.equal(h.activations.length, baselineActivations, 'failed update spawns no replacement employee');
  st = await h.stateOf();
  lane = st.lanes.find((l) => l.id === 'l-1');
  assert.equal(lane.status, 'failed');
  assert.match(lane.lastError, /更新未送达：simulated host wake transport unavailable/);
  assert.equal(lane.verificationStatus, 'pending');
  assert.equal(lane.verification, null);
  assert.equal(lane.resultStatus, null);
  assert.equal(lane.assignmentHistory.length, 2, 'the second accepted round is also archived before the failed wake');
  assert.equal(lane.assignmentHistory[1].verification.evidence, newEvidence);
  assert.equal(lane.assignmentHistory[0].verification.evidence, oldEvidence);
  assert.equal(lane.updates.at(-1).delivered, false);
  assert.equal(lane.updates.at(-1).id, 'l-1-u2');
  assert.equal(st.utterances.find((u) => u.id === 'u-3').text, failureRaw, 'the failed wake did not swallow the raw user words');

  h.subagents.sendMessage = savedSend;
  await h.post('utterance', { sessionId: 'sess-a', text: '刚才只是送达失败；请重新尝试把上一条修复交给同一原员工。' });
  const retried = await h.tools.get('codrive_dispatch').execute({ utteranceId: 'u-4', action: 'update', targetLaneId: 'l-1' }, h.execFor('sess-a'));
  assert.match(retried, /本次复用原员工 .*在原会话继续，没有新建员工（累计复用 2 次）/);
  assert.equal(h.sent.length, 2, 'the failed wake is not counted as sent; the retry sends only the new directive');
  assert.equal(h.sent[1].targetId, child);
  assert.match(h.sent[1].text, /刚才只是送达失败/);
  assert.equal(h.activations.length, baselineActivations);
  st = await h.stateOf();
  lane = st.lanes.find((l) => l.id === 'l-1');
  assert.equal(lane.status, 'running');
  assert.equal(lane.ownerSessionId, child);
  assert.equal(lane.lastReuse.mode, 'update');
  assert.equal(lane.verificationStatus, 'pending');
  assert.equal(lane.assignmentHistory.length, 2);
  assert.equal(lane.assignmentHistory[0].verification.evidence, oldEvidence);
  assert.equal(lane.assignmentHistory[1].verification.evidence, newEvidence);
  assert.equal(h.activations.length, baselineActivations, 'recovery still uses the original employee');
});

const transcriptRow = (seq, at, message) => `${JSON.stringify({ type: 'user/message', seq, time: Date.parse(at), data: { message } })}\n`;

test('v0.34.3 P0: a brand-new native human message is captured on arrival, needs no guessed id, and the first dispatch wakes a cold primary and starts its worker', async () => {
  let h;
  const restored = [];
  const attempts = [];
  h = harness({
    enableTranscript: true,
    humanInbox: true,
    sessionController: {
      async resolveAgent(sessionId) {
        attempts.push(sessionId);
        await new Promise((resolve) => setTimeout(resolve, 15));
        if (sessionId !== 'sess-a') return { error: { message: '会话不存在' } };
        restored.push(sessionId);
        // Like the real sessionController.resolveAgent, rehydration puts the
        // persisted session back into the host's live agent registry.
        const revived = h.sessions.get('sess-a') || savedRoot;
        h.sessions.set('sess-a', revived);
        return { agent: revived };
      },
    },
  });
  const savedRoot = h.sessions.get('sess-a');
  await h.post('state', { sessionId: 'sess-a' });
  const freshText = '请诊断壁纸视频先动后卡住；先查证据再修复，不要改无关文件。';
  nativeReceive(h, nativeHumanMessage('m-fresh-13676', freshText));
  let state = await h.stateOf();
  assert.deepEqual(state.utterances.map((u) => [u.id, u.text, u.messageId, u.origin]), [['u-1', freshText, 'm-fresh-13676', 'native-inbox']], 'inbox observer writes the canonical ledger immediately');
  assert.equal(h.activations.length, 0);
  const saved = await saveDesign(h, { title: '壁纸诊断', goals: ['定位根因并修复'], requirements: [
    { id: 'r-10', text: '诊断并修复壁纸视频卡顿', kind: 'requirement', acceptance: '有根因证据与回归', sources: ['u-1'] },
  ] }, { parentVersion: null, changeKind: 'initial', sourceUtteranceIds: ['u-1'] });
  assert.match(saved, /已保存活设计 spec-v1/, 'the original is already available to design tools without an RPC intake');
  const history = await h.tools.get('codrive_history').execute({ type: 'raw' }, h.execFor('sess-a'));
  assert.match(history, /u-1/);
  assert.ok(history.includes(freshText));
  // The host's live agent map can lose the primary while its persisted session
  // and transcript remain. Dispatch must revive it and return before the child starts.
  const caller = h.execFor('sess-a');
  h.sessions.delete('sess-a');
  const began = Date.now();
  const made = await h.tools.get('codrive_dispatch').execute({ action: 'create', title: '诊断壁纸视频卡顿', brief: '在真实播放证据中定位先动后卡住的根因，完成修复与回归。', acceptance: '提交根因证据、修复与测试。', requirementIds: ['r-10'] }, caller);
  const dispatchMs = Date.now() - began;
  assert.match(made, /已创建 l-1/);
  assert.match(made, /原话 u-1/);
  assert.match(made, /当前 queued（已入待启动队列，尚未确认 running）/);
  assert.match(made, /插件已请求自动恢复原主会话/);
  assert.equal(h.activations.length, 0, 'dispatch returns without waiting for the worker activation');
  assert.ok(dispatchMs < 1000, `dispatch should return promptly (took ${dispatchMs}ms)`);
  await h.waitFor(() => h.activations.length === 1, 'worker starts after dispatch');
  assert.deepEqual(attempts, ['sess-a'], 'the original persisted primary is revived once, not a replacement session');
  assert.deepEqual(restored, ['sess-a']);
  assert.equal(h.activations[0].parentId, 'sess-a');
  assert.equal(h.activations[0].delivery, 'parent');
  assert.match(h.activations[0].text, /你是受主会话分派的真实执行员工/);
  await h.waitFor(async () => (await h.stateOf()).lanes[0].status === 'running', 'lane running after accepted activation');
  state = await h.stateOf();
  const lane = state.lanes.find((item) => item.id === 'l-1');
  assert.equal(lane.status, 'running');
  assert.equal(lane.ownerSessionId, 'child-1');
  assert.equal(lane.runCount, 1);
  assert.equal(lane.lastError, '');
  assert.equal(state.utterances.find((u) => u.id === 'u-1').text, freshText);
  assert.equal(state.utterances.length, 1, 'capture, dispatch recovery and mirror do not duplicate u-1');
});

test('v0.34.3 live follow-up: running-worker reuse is classified before schema checks, guides update, and the corrected update delivers the new original once without restart', async () => {
  const h = harness({ humanInbox: true });
  await h.post('state', { sessionId: 'sess-a' });
  const firstText = '诊断壁纸视频先动后卡住，先查明播放证据。';
  nativeReceive(h, nativeHumanMessage('m-live-first', firstText));
  await saveDesign(h, { title: '诊断壁纸卡顿', goals: ['查明卡顿根因'], requirements: [
    { id: 'r-10', text: '定位并修复壁纸视频先动后卡住', kind: 'requirement', acceptance: '提供根因证据与回归', sources: ['u-1'] },
  ] }, { parentVersion: null, changeKind: 'initial', sourceUtteranceIds: ['u-1'] });
  const first = await h.tools.get('codrive_dispatch').execute({
    action: 'create', title: '诊断壁纸卡顿', brief: '用真实播放证据定位根因并完成回归。',
    requirementIds: ['r-10'], acceptance: '提供根因证据与回归',
  }, h.execFor('sess-a'));
  assert.match(first, /已创建 l-1/);
  assert.match(first, /原话 u-1/);
  await h.waitFor(() => h.activations.length === 1, 'original worker starts');
  await h.waitFor(async () => (await h.stateOf()).lanes[0].status === 'running', 'original worker running');
  const child = h.activations[0].childId;
  assert.equal(h.sessions.get('sess-a').status, 'running');

  // The next real human sentence arrives while both the primary and its
  // worker are busy. The host retains it natively and the observer captures it.
  const secondText = '补充：先回报根因证据，再修复并回归；不要扩大范围。';
  nativeReceive(h, nativeHumanMessage('m-live-follow-up', secondText));
  let state = await h.stateOf();
  assert.deepEqual(state.utterances.map((u) => [u.id, u.text, u.messageId, u.origin]), [
    ['u-1', firstText, 'm-live-first', 'native-inbox'],
    ['u-2', secondText, 'm-live-follow-up', 'native-inbox'],
  ]);
  assert.notEqual(state.utterances[1].status, 'routed', 'the fresh sentence is waiting for a real dispatch');
  await saveDesign(h, { title: '诊断壁纸卡顿', goals: ['查明卡顿根因'], requirements: [
    { id: 'r-10', text: '定位壁纸视频先动后卡住，先交根因证据再修复回归', kind: 'requirement', acceptance: '提供根因证据与回归', sources: ['u-1', 'u-2'] },
  ] }, { parentVersion: 'spec-v1', changeKind: 'clarify', changeSummary: '先交根因证据，不扩大范围', sourceUtteranceIds: ['u-2'] });

  const caller = h.execFor('sess-a');
  // Exact live mistake #1: reuse the still-running l-7/l-1 without the new-round
  // payload fields. The old ordering complained about requirementIds first.
  const incompleteReuse = await h.tools.get('codrive_dispatch').execute({
    action: 'reuse', targetLaneId: 'l-1', title: '继续诊断壁纸卡顿', brief: '补充根因证据要求', acceptance: '重新验收',
  }, caller);
  assert.match(incompleteReuse, /^codrive_dispatch 失败：不能 reuse l-1「诊断壁纸卡顿」：当前为「推进中」（running）/);
  assert.match(incompleteReuse, /reuse 只供已完成且空闲的原员工承接新切片/);
  assert.match(incompleteReuse, /请直接改用 action:"update"、targetLaneId:"l-1"/);
  assert.match(incompleteReuse, /不要 create 新员工重复启动/);
  assert.doesNotMatch(incompleteReuse, /找不到用户输入|必须声明.*requirementIds|已复用原员工|已创建 l-/);

  // Exact live mistake #2: submit every field for a new round. The target is
  // still running, so this is not a new slice; it must reject before claiming
  // the lane, changing its archived rounds, consuming u-2 or sending anything.
  const completeReuse = await h.tools.get('codrive_dispatch').execute({
    action: 'reuse', targetLaneId: 'l-1', title: '另起壁纸续查', brief: '把补充当成新的员工轮次',
    acceptance: '重新验收', requirementIds: ['r-10'], specVersion: 'spec-v2',
  }, caller);
  assert.equal(completeReuse, incompleteReuse, 'classification is independent of optional payload completeness');
  state = await h.stateOf();
  const laneAfterReject = state.lanes.find((lane) => lane.id === 'l-1');
  assert.equal(state.design.currentId, 'spec-v2', 'the valid design saved by main is intact');
  assert.equal(state.utterances.find((u) => u.id === 'u-2').status, 'received');
  assert.equal(state.utterances.find((u) => u.id === 'u-2').routerSessionId, undefined);
  assert.equal(laneAfterReject.status, 'running');
  assert.equal(laneAfterReject.ownerSessionId, child);
  assert.equal(laneAfterReject.title, '诊断壁纸卡顿');
  assert.equal(laneAfterReject.runCount, 1);
  assert.equal(laneAfterReject.reuseCount, 0);
  assert.equal(laneAfterReject.assignmentHistory.length, 0);
  assert.equal(laneAfterReject.lastReuse, null);
  assert.equal(h.activations.length, 1, 'neither rejected reuse attempt starts or replaces an employee');
  assert.equal(h.sent.length, 0, 'no directive was sent on a rejected reuse');
  const receiptCount = (history) => (history.match(/\[receipt /g) || []).length;
  const receiptsAfterReject = await h.tools.get('codrive_history').execute({ type: 'receipt', limit: 100 }, caller);
  assert.equal(receiptCount(receiptsAfterReject), 1, 'only the original create is a recorded receipt');
  assert.match(receiptsAfterReject, /create → l-1/);
  assert.doesNotMatch(receiptsAfterReject, /reuse →|update →/);

  // Correct contract: update the already-running original employee. Omitting
  // both utteranceId and text selects the latest true original and preserves it.
  const updated = await h.tools.get('codrive_dispatch').execute({ action: 'update', targetLaneId: 'l-1' }, caller);
  assert.match(updated, /已把用户原话完整记到 l-1（推进中）/);
  assert.match(updated, /宿主消息运行时已接受更新，任务保持 running（推进中，尚未完成）/);
  assert.ok(updated.includes(`已送达正在推进的原员工 ${laneAfterReject.ownerName}（${child}）`));
  assert.match(updated, /没有新建员工、没有再次启动，任务保持 running/);
  assert.doesNotMatch(updated, /本次复用原员工|找不到用户输入|代表员工完成/);
  await h.waitFor(() => h.sent.length === 1, 'update reaches the existing worker');
  assert.equal(h.sent[0].targetId, child);
  assert.ok(h.sent[0].text.includes(secondText), 'the new raw sentence, not a guess at an older id, reaches the worker');
  state = await h.stateOf();
  const consumed = state.utterances.find((u) => u.id === 'u-2');
  assert.equal(consumed.text, secondText);
  assert.equal(consumed.status, 'routed');
  const receiptsAfterUpdate = await h.tools.get('codrive_history').execute({ type: 'receipt', limit: 100 }, caller);
  assert.equal(receiptCount(receiptsAfterUpdate), 2, 'two visible receipts: the original create and the corrected update');
  assert.match(receiptsAfterUpdate, /create → l-1/);
  assert.match(receiptsAfterUpdate, /update → l-1/);
  assert.doesNotMatch(receiptsAfterUpdate, /reuse →/);
  const rawAfterUpdate = await h.tools.get('codrive_history').execute({ type: 'raw', limit: 100 }, caller);
  assert.ok(rawAfterUpdate.includes(secondText), 'the latest raw sentence is retrievable from history after routing');
  const laneAfterUpdate = state.lanes.find((lane) => lane.id === 'l-1');
  assert.equal(laneAfterUpdate.status, 'running');
  assert.equal(laneAfterUpdate.ownerSessionId, child);
  assert.equal(laneAfterUpdate.title, '诊断壁纸卡顿');
  assert.equal(laneAfterUpdate.runCount, 1);
  assert.equal(laneAfterUpdate.reuseCount, 0);
  assert.equal(laneAfterUpdate.assignmentHistory.length, 0);
  assert.equal(h.activations.length, 1, 'update continues the same owner without a second activation');
  assert.equal(state.utterances.length, 2, 'capture and dispatch neither drop nor duplicate either raw sentence');
});

test('v0.34.3 race: a missed inbox event is backfilled before the very first dispatch, which selects the latest real utterance and starts running', async () => {
  const h = harness({ enableTranscript: true, humanInbox: true });
  h.sessions.get('sess-a').status = 'running';
  await h.post('state', { sessionId: 'sess-a' });
  const oldText = '上一轮要求：记录诊断方案。';
  nativeReceive(h, nativeHumanMessage('m-old', oldText));
  assert.match(await saveDesign(h, { title: '壁纸诊断', goals: ['定位根因并修复'], requirements: [
    { id: 'r-10', text: '诊断并修复壁纸视频卡顿', kind: 'requirement', acceptance: '有根因证据与回归', sources: ['u-1'] },
  ] }, { parentVersion: null, changeKind: 'initial', sourceUtteranceIds: ['u-1'] }), /已保存活设计 spec-v1/);
  const clarified = await h.tools.get('codrive_dispatch').execute({ action: 'clarify', utteranceId: 'u-1', detail: '上一轮方案等待用户确认' }, h.execFor('sess-a'));
  assert.match(clarified, /已将 u-1 标为待用户澄清/);

  const newText = '新原话：现在就开始把诊断分派给员工，不要让我再回到原会话。';
  const rows = [
    transcriptRow(11, '2026-12-24T12:00:00.100Z', nativeHumanMessage('m-old', oldText)),
    transcriptRow(12, '2026-12-24T12:00:01.200Z', { id: 'agent-report-1', role: 'user', source: { kind: 'agent', senderId: 'child-old' }, content: [{ type: 'text', text: '员工回报不是用户原话' }] }),
    transcriptRow(13, '2026-12-24T12:00:02.300Z', { id: 'tool-result-1', role: 'tool', source: { kind: 'tool' }, content: [{ type: 'text', text: '工具输出不是用户原话' }] }),
    transcriptRow(14, '2026-12-24T12:00:03.400Z', nativeHumanMessage('m-fresh-13676', newText)),
  ];
  writeFileSync(h.transcriptFile, rows.join(''));

  const made = await h.tools.get('codrive_dispatch').execute({ action: 'create', title: '立即诊断壁纸卡顿', brief: '根据新原话启动员工排查先动后卡住，运行针对性回归并汇报。', acceptance: '真实启动并完成诊断。', requirementIds: ['r-10'] }, h.execFor('sess-a'));
  assert.match(made, /已创建 l-1/);
  assert.match(made, /原话 u-2/, 'the newly recovered genuine human utterance is selected, not old u-1');
  assert.doesNotMatch(made, /找不到用户输入/);
  await h.waitFor(() => h.activations.length === 1, 'worker activation after missed-event recovery');
  await h.waitFor(async () => (await h.stateOf()).lanes[0].status === 'running', 'lane running after recovery');
  let state = await h.stateOf();
  assert.deepEqual(state.utterances.map((u) => [u.id, u.text, u.messageId, u.origin]), [
    ['u-1', oldText, 'm-old', 'native-inbox'],
    ['u-2', newText, 'm-fresh-13676', 'transcript-backfill'],
  ]);
  assert.equal(state.utterances.some((u) => u.text.includes('员工回报') || u.text.includes('工具输出')), false);
  assert.equal(state.utterances.find((u) => u.id === 'u-1').status, 'needs_user');
  assert.equal(state.utterances.find((u) => u.id === 'u-2').status, 'routed');
  assert.equal(state.lanes[0].ownerSessionId, 'child-1');
  assert.equal(h.activations[0].parentId, 'sess-a');
  const history = await h.tools.get('codrive_history').execute({ type: 'raw' }, h.execFor('sess-a'));
  assert.ok(history.includes(newText));
  assert.ok(history.includes(oldText));
  assert.equal(history.includes('员工回报不是用户原话'), false);
});

test('v0.34.3 receipt race: the first dispatch waits a bounded grace for a real human turn whose host transcript append is still in flight', async () => {
  const h = harness({ enableTranscript: true, humanInbox: true });
  await h.post('state', { sessionId: 'sess-a' });
  const freshText = '刚发出的新原话：先核对播放日志，再分派诊断壁纸卡顿。';
  assert.match(await saveDesign(h, { title: '壁纸诊断', goals: ['定位根因'], requirements: [
    { id: 'r-10', text: '诊断并修复壁纸卡顿', kind: 'requirement', acceptance: '有根因证据与回归', sources: [] },
  ] }, {
    parentVersion: null, changeKind: 'initial', sourceUtteranceIds: [],
  }), /已保存活设计 spec-v1/, 'design can be saved before the human ledger append settles');
  let state = await h.stateOf();
  assert.equal(state.utterances.length, 0, 'the model turn is already live, but the host has not written the human row yet');
  const message = nativeHumanMessage('m-delayed-real-human', freshText);
  const writer = setTimeout(() => {
    // The real host owns this append; the plugin only reads its completed row.
    writeFileSync(h.transcriptFile, transcriptRow(1, '2026-12-24T12:10:00.000Z', message));
  }, 80);
  let made;
  const began = Date.now();
  try {
    made = await h.tools.get('codrive_dispatch').execute({
      action: 'create', title: '诊断壁纸卡顿', brief: '依据播放日志定位先动后卡住的根因。', acceptance: '提交根因证据与修复。', requirementIds: ['r-10'],
    }, h.execFor('sess-a'));
  } finally {
    clearTimeout(writer);
  }
  const elapsed = Date.now() - began;
  assert.match(made, /已创建 l-1/, 'the very first dispatch succeeds without a guessed utteranceId');
  assert.match(made, /原话 u-1/);
  assert.match(made, /当前 queued.*尚未确认 running/);
  assert.ok(elapsed >= 65 && elapsed < 1000, `one bounded wait covers the real append, not a hang (took ${elapsed}ms)`);
  await h.waitFor(() => h.activations.length === 1, 'worker activation after delayed arrival');
  await h.waitFor(async () => (await h.stateOf()).lanes[0].status === 'running', 'lane truthfully running after delayed arrival');
  state = await h.stateOf();
  assert.deepEqual(state.utterances.map((u) => [u.id, u.text, u.messageId, u.origin, u.status]), [
    ['u-1', freshText, 'm-delayed-real-human', 'transcript-backfill', 'routed'],
  ], 'exactly one human row is recovered, bound and consumed by that first dispatch');
  assert.equal(h.activations.length, 1);
  assert.equal(state.lanes.length, 1);
  assert.equal(state.lanes[0].ownerSessionId, 'child-1');
  assert.equal(state.lanes[0].runCount, 1);
  const history = await h.tools.get('codrive_history').execute({ type: 'raw' }, h.execFor('sess-a'));
  assert.ok(history.includes(freshText), 'the original human words remain readable in the raw ledger');
});

test('v0.34.3 stale ids: an explicitly requested old pending utterance cannot swallow the newest request; omitting id binds the latest', async () => {
  const h = harness({ humanInbox: true });
  h.sessions.get('sess-a').status = 'running';
  await h.post('state', { sessionId: 'sess-a' });
  assert.equal((await h.post('utterance', { sessionId: 'sess-a', text: '旧要求：先写方案。' })).status, 200);
  assert.match(await saveDesign(h, { title: '诊断', goals: ['完成诊断'], requirements: [
    { id: 'r-10', text: '诊断并修复卡顿', kind: 'requirement', acceptance: '有证据', sources: ['u-1'] },
  ] }, { parentVersion: null, changeKind: 'initial', sourceUtteranceIds: ['u-1'] }), /已保存活设计 spec-v1/);
  const newest = '最新要求：别等旧编号，立刻分派排查壁纸卡顿。';
  nativeReceive(h, nativeHumanMessage('m-newest', newest));
  let state = await h.stateOf();
  assert.deepEqual(state.utterances.map((u) => u.id), ['u-1', 'u-2']);
  const brief = { action: 'create', title: '排查壁纸卡顿', brief: '复现并定位卡顿根因。', acceptance: '真实测试证据', requirementIds: ['r-10'] };
  const stale = await h.tools.get('codrive_dispatch').execute({ ...brief, utteranceId: 'u-1' }, h.execFor('sess-a'));
  assert.match(stale, /不是最新待分派消息/);
  assert.match(stale, /当前最新待分派原话是 u-2/);
  assert.match(stale, /请省略 utteranceId 重试/);
  assert.equal(h.activations.length, 0, 'stale explicit id never dispatches or starts a worker');
  state = await h.stateOf();
  assert.equal(state.lanes.length, 0);
  assert.equal(state.utterances.find((u) => u.id === 'u-1').status, 'awaiting_main', 'the earlier RPC-routed original was delivered to main but not yet dispatched');
  assert.equal(state.utterances.find((u) => u.id === 'u-2').status, 'received');
  const fresh = await h.tools.get('codrive_dispatch').execute(brief, h.execFor('sess-a'));
  assert.match(fresh, /已创建 l-1/);
  assert.match(fresh, /原话 u-2/);
  await h.waitFor(() => h.activations.length === 1, 'latest utterance dispatch starts worker');
  await h.waitFor(async () => (await h.stateOf()).lanes[0].status === 'running', 'worker running');
  state = await h.stateOf();
  assert.equal(state.lanes.length, 1, 'the rejected stale attempt created no lane');
  assert.equal(state.lanes[0].originUtteranceId, 'u-2');
  assert.equal(state.utterances.find((u) => u.id === 'u-1').status, 'awaiting_main', 'old request is preserved as delivered to main, neither routed as the new instruction nor discarded');
  assert.equal(state.utterances.find((u) => u.id === 'u-2').status, 'routed');
});

test('v0.34.3 unavailable host: dispatch stays truthfully queued with a diagnostic, then the plugin retries itself and starts exactly one worker without returning to the old session', async () => {
  let mode = 'writer-held';
  const attempts = [];
  let h;
  h = harness({
    humanInbox: true,
    sessionController: {
      async resolveAgent(sessionId) {
        attempts.push({ sessionId, mode });
        if (mode === 'writer-held') return { error: { message: 'session/writer-held: another writer owns the persisted session' } };
        const revived = h.sessions.get('sess-a') || savedRoot;
        h.sessions.set('sess-a', revived);
        return { agent: revived };
      },
    },
  });
  const savedRoot = h.sessions.get('sess-a');
  await h.post('state', { sessionId: 'sess-a' });
  const freshText = '新原话：把壁纸卡顿排查交给员工，原会话暂时离线也要自动启动。';
  nativeReceive(h, nativeHumanMessage('m-fresh-retry', freshText));
  assert.match(await saveDesign(h, { title: '壁纸诊断', goals: ['定位卡顿根因'], requirements: [
    { id: 'r-10', text: '诊断壁纸视频卡顿', kind: 'requirement', acceptance: '可验证的根因证据', sources: ['u-1'] },
  ] }, { parentVersion: null, changeKind: 'initial', sourceUtteranceIds: ['u-1'] }), /已保存活设计 spec-v1/);

  const caller = h.execFor('sess-a');
  h.sessions.delete('sess-a');
  const receipt = await h.tools.get('codrive_dispatch').execute({
    action: 'create', title: '排查壁纸视频卡顿', brief: '复现先动后卡住，定位根因并运行回归。', acceptance: '根因证据和测试结果。', requirementIds: ['r-10'],
  }, caller);
  assert.match(receipt, /已创建 l-1/);
  assert.match(receipt, /当前 queued（已入待启动队列，尚未确认 running）/);
  assert.match(receipt, /若宿主暂不可用，队列会保留诊断与重试能力/);
  await h.waitFor(() => attempts.length >= 1, 'first revival attempt');
  const queuedReport = await h.tools.get('codrive_lane').execute({ action: 'list' }, caller);
  assert.match(queuedReport, /l-1.*待启动/, 'unavailable host is not reported as running and not turned into a fake failure');
  assert.equal(h.activations.length, 0);
  assert.match(queuedReport, /自动恢复尚未成功.*session\/writer-held.*仍保留在队列/);
  assert.equal(attempts[0].sessionId, 'sess-a', 'only the original persisted primary is asked to resume');
  const rawWhileQueued = await h.tools.get('codrive_history').execute({ type: 'raw' }, caller);
  assert.ok(rawWhileQueued.includes(freshText), 'a startup failure never swallows the original human words');

  // The other writer releases the session; no new user message, UI click, or
  // manual dispatch is needed. The already-scheduled unref'ed retry recovers it.
  mode = 'ready';
  await h.waitFor(() => h.activations.length === 1, 'self-scheduled retry starts the worker');
  await h.waitFor(async () => (await h.stateOf()).lanes[0].status === 'running', 'lane truthfully running after retry');
  let state = await h.stateOf();
  let lane = state.lanes.find((item) => item.id === 'l-1');
  assert.equal(state.utterances.find((u) => u.id === 'u-1').text, freshText, 'a startup failure never swallows the original human words');
  assert.equal(lane.status, 'running');
  assert.equal(lane.ownerSessionId, 'child-1');
  assert.equal(lane.runCount, 1);
  assert.equal(lane.lastError, '');
  assert.equal(h.activations.length, 1, 'retries never create duplicate workers');
  assert.equal(h.activations[0].parentId, 'sess-a');
  // The first self-scheduled retry may also fire before the simulated writer
  // releases the session; only the final attempt may see a ready host, and all
  // failed attempts must keep the lane queued without activating a child.
  assert.ok(attempts.length >= 2, 'at least one automatic retry happened');
  assert.deepEqual(attempts.slice(0, -1).map((item) => item.mode), Array(attempts.length - 1).fill('writer-held'));
  assert.equal(attempts.at(-1).mode, 'ready');
  assert.ok(attempts.every((item) => item.sessionId === 'sess-a'));
  assert.equal(h.initiatorCleared.length, attempts.length, 'every background revival clears inherited initiator attribution like the host auto-resume path');
  const retryReceipt = await h.tools.get('codrive_dispatch').execute({
    utteranceId: 'u-1', action: 'create', title: '重复分派', brief: '不应重复执行。', acceptance: '不重复。', requirementIds: ['r-10'],
  }, caller);
  assert.match(retryReceipt, /已经处理完毕，没有重复执行/);
  state = await h.stateOf();
  assert.equal(state.lanes.length, 1);
  assert.equal(h.activations.length, 1);
});
