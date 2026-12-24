import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { apply } from '../index.js';
import { mainRoutingPrompt } from '../lib/coordinator.js';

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
  let seq = 0;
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
    agents: { get: (id) => sessions.get(id) },
    workspaceRegistry: { list: () => roots },
    sessionController: { async prompt(request, signal) { signal.throwIfAborted(); deliveries.push(request); return { accepted: true }; } },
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
  apply(ctx, { stateDir: join(base, 'state') });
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
  const end = (childId, stopReason = 'completed', text = '') => {
    const child = sessions.get(childId);
    const activation = activations.find((item) => item.childId === childId);
    const parent = child?.parentId ? sessions.get(child.parentId) : undefined;
    // Event-layer host model: dsh-subagent notifySettlement delivers the final
    // closing report to a parent-delivered child's direct parent before emitting
    // subagent/end. An idle parent is woken into a new native turn; a running
    // parent receives it in nextStep. This is NOT the real DSH runtime.
    if (activation?.delivery === 'parent' && parent && !endedChildren.has(`settled:${childId}`)) {
      endedChildren.add(`settled:${childId}`);
      const message = {
        id: `settlement-${childId}-${seq}`,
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
  return { base, dirA, dirB, sessions, tools, prompts, deliveries, inbox, activations, sent, interrupts, cancels, warnings, guards, settlement, post, execFor, end, stateOf, waitFor, activeByRoot, subagents, emit };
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
  // Acceptance of the only work lane now also spawns the independent final
  // integration employee, so the newly dispatched docs worker is child-3.
  await h.waitFor(() => h.activations.some((a) => a.label.includes('更新文档')), 'docs worker');
  const docsActivation = h.activations.find((a) => a.label.includes('更新文档'));
  assert.equal(h.activations.filter((a) => a.label.includes('总控集成')).length, 1, 'real integration employee was scheduled by accepted verification');
  st = await h.stateOf();
  const docsLane = st.lanes.find((l) => l.title === '更新文档');
  assert.ok(docsLane, 'the new work lane is created independently of the main-session integration record');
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
  assert.match(workerText, /开始执行时先用原生 send_message.*已开始/);
  assert.match(workerText, /阻塞\/需拍板.*send_message.*checkpoint/s);
  assert.match(workerText, /完成\/失败：结果摘要/);
  assert.match(workerText, /不要给主会话发 wait_agent、等待完成、轮询/);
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
