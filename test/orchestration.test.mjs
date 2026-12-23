import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { apply } from '../index.js';
import { mainRoutingPrompt } from '../lib/coordinator.js';
import { createPrimaryReceipts, prioritizePrimaryUserMessage } from '../lib/primary-inbox.js';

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
      assert.equal(req.delivery, 'caller');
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
    if (capacityLimit !== null && !endedChildren.has(childId)) {
      endedChildren.add(childId);
      const parentId = sessions.get(childId)?.parentId;
      if (parentId) activeByRoot.set(parentId, Math.max(0, (activeByRoot.get(parentId) || 0) - 1));
    }
    const info = { id: childId, parentSessionId: sessions.get(childId)?.parentId, stopReason, lastAssistantMessage: text ? [{ type: 'text', text }] : [] };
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
  return { base, dirA, dirB, sessions, tools, prompts, deliveries, inbox, activations, sent, interrupts, cancels, warnings, post, execFor, end, stateOf, waitFor, activeByRoot, subagents, emit };
}

async function firstLane(h, text = '实现登录页面并运行测试') {
  const r = await h.post('utterance', { sessionId: 'sess-a', text });
  assert.equal(r.status, 200);
  await h.waitFor(async () => (await h.stateOf()).lanes[0]?.ownerSessionId === 'child-1', 'first worker activation');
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
  await h.waitFor(() => h.activations.length === 2, 'second worker');
  st = await h.stateOf();
  const docsLane = st.lanes.find((l) => l.title === '更新文档');
  assert.ok(docsLane, 'the new work lane is created independently of the main-session integration record');
  const vetoed = await h.tools.get('codrive_dispatch').execute({ utteranceId: 'u-3', action: 'veto', targetLaneId: docsLane.id }, h.execFor('sess-a'));
  assert.match(vetoed, /已否决并取消/);
  assert.ok(h.interrupts.some((x) => x.id === h.activations[1].childId && x.opts.kind === 'user'));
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

test('a running primary without cancel support still moves human follow-ups to the next step and shows a stepped receipt', async () => {
  const h = harness({ humanInbox: true });
  await h.post('state', { sessionId: 'sess-a' });
  const main = h.sessions.get('sess-a');
  const other = h.sessions.get('sess-b');
  const human = (id, text) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });

  const first = human('human-next-turn', '先别继续原来的，马上改做这个');
  main.inbox.nextTurn.push(first);
  h.emit('agent/inbox/inserted', { agent: main, message: first });
  assert.deepEqual(main.inbox.nextTurn, [], 'the human message no longer waits for a whole extra turn');
  assert.equal(main.inbox.nextStep[0], first, 'the exact host-owned message is moved without cloning or editing');
  assert.equal(h.inbox.filter((item) => item.message === first).length, 1, 'only the host message is steered once');
  let receipt = await h.post('primary_receipt', { sessionId: 'sess-a' });
  assert.equal(receipt.status, 200);
  assert.equal(receipt.json.primaryReceipt.messageId, first.id);
  assert.equal(receipt.json.primaryReceipt.delivery, 'stepped');
  assert.ok(receipt.json.primaryReceipt.expiresAt > receipt.json.primaryReceipt.at);
  const unboundPoll = await h.post('primary_receipt', { sessionId: 'sess-b' });
  assert.notEqual(unboundPoll.status, 200);
  assert.equal(unboundPoll.json.primaryReceipt, undefined, 'receipt polling cannot claim or leak into an unbound workspace');

  const second = human('human-second', '再补一个独立任务');
  main.inbox.nextTurn.push(second);
  h.emit('agent/inbox/inserted', { agent: main, message: second });
  assert.deepEqual(main.inbox.nextTurn, []);
  assert.deepEqual(main.inbox.nextStep, [first, second], 'follow-ups keep their original arrival order');
  receipt = await h.post('primary_receipt', { sessionId: 'sess-a' });
  assert.equal(receipt.json.primaryReceipt.messageId, second.id, 'the latest human message owns the single visible receipt');
  assert.equal(receipt.json.primaryReceipt.delivery, 'stepped');

  const workerLike = human('not-main', '别人的消息不能动');
  other.inbox.nextTurn.push(workerLike);
  h.emit('agent/inbox/inserted', { agent: other, message: workerLike });
  assert.deepEqual(other.inbox.nextTurn, [workerLike], 'a session bound to another workspace is untouched');
  assert.equal((await h.post('primary_receipt', { sessionId: 'sess-a' })).json.primaryReceipt.messageId, second.id);
  assert.notEqual((await h.post('primary_receipt', { sessionId: 'sess-b' })).status, 200);

  main.status = 'idle';
  const idle = human('human-idle', '空闲时本来就会立即开始');
  main.inbox.nextTurn.push(idle);
  h.emit('agent/inbox/inserted', { agent: main, message: idle });
  assert.deepEqual(main.inbox.nextTurn, [idle], 'idle turns start natively and are never touched');
  assert.equal((await h.post('primary_receipt', { sessionId: 'sess-a' })).json.primaryReceipt.messageId, second.id);
});

test('a representative running primary with host cancel available is never auto-cancelled, even when cancel would throw', async () => {
  const h = harness({ humanInbox: true, preemptInbox: true, cancelError: new Error('simulated abort-hook failure') });
  await h.post('state', { sessionId: 'sess-a' });
  const main = h.sessions.get('sess-a');
  const other = h.sessions.get('sess-b');
  const human = (id, text) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
  const olderTurn = human('older-queued-turn', '更早排入下一轮的消息');
  const olderStep = human('older-native-steer', '更早的下一步插话');
  main.inbox.nextTurn.push(olderTurn);
  main.inbox.nextStep.push(olderStep);
  assert.equal((await h.post('primary_receipt', { sessionId: 'sess-a' })).json.primaryReceipt, null);

  // Native followup already inserted the original into nextTurn and emitted
  // the event before the plugin is called. A throwing cancel must never run.
  const incoming = human('fresh-human', '正在做很长的任务时用户补充的新要求');
  main.inbox.nextTurn.push(incoming);
  h.emit('agent/inbox/inserted', { agent: main, message: incoming });
  assert.equal(h.cancels.length, 0, 'the default delivery path never requests cancellation');
  assert.equal(main.abort.signal.aborted, false, 'the active host activity is not aborted');
  assert.equal(Boolean(main.wakeRequested), false, 'no post-abort wake latch is needed or created');
  assert.equal(main.status, 'running', 'the main stays live and can keep receiving input');
  assert.deepEqual(main.inbox.nextTurn, [olderTurn], 'only this message is moved; older queued turns stay owned by the host');
  assert.deepEqual(main.inbox.nextStep, [olderStep, incoming], 'the exact original enters the next-step batch after earlier native input');
  assert.equal(main.inbox.nextStep[1] === incoming, true, 'no clone or rewrite of human words');
  assert.deepEqual(h.inbox.map((item) => item.mode), ['steer'], 'only the public steer primitive is used');
  assert.equal(h.inbox.filter((item) => item.message === incoming).length, 1);
  let receipt = await h.post('primary_receipt', { sessionId: 'sess-a' });
  assert.equal(receipt.status, 200);
  assert.equal(receipt.json.primaryReceipt.messageId, incoming.id);
  assert.equal(receipt.json.primaryReceipt.delivery, 'stepped');
  assert.ok(receipt.json.primaryReceipt.expiresAt > receipt.json.primaryReceipt.at);

  // Consecutive human follow-ups arrive while the same driver is still live.
  // Both stay in FIFO order and neither removes, overwrites nor wakes anything.
  const second = human('fresh-second', '还没处理完时的第二句原话');
  main.inbox.nextTurn.push(second);
  h.emit('agent/inbox/inserted', { agent: main, message: second });
  assert.deepEqual(main.inbox.nextStep, [olderStep, incoming, second], 'consecutive inputs preserve arrival order');
  assert.deepEqual(main.inbox.nextTurn, [olderTurn]);
  assert.equal(h.cancels.length, 0);
  assert.equal(main.abort.signal.aborted, false);
  assert.equal(Boolean(main.wakeRequested), false);
  receipt = await h.post('primary_receipt', { sessionId: 'sess-a' });
  assert.equal(receipt.json.primaryReceipt.messageId, second.id, 'the latest human input owns the visible stepped receipt');
  assert.equal(receipt.json.primaryReceipt.delivery, 'stepped');
  assert.equal(h.inbox.filter((item) => item.message === incoming).length, 1);
  assert.equal(h.inbox.filter((item) => item.message === second).length, 1);

  // Exact host claim order: every next-step entry is taken in FIFO order into
  // the live driver without waiting for another wake or dropping older input.
  const claimed = main.inbox.nextStep.splice(0);
  assert.deepEqual(claimed, [olderStep, incoming, second]);
  assert.deepEqual(main.inbox.nextTurn, [olderTurn]);

  // Internal notices, unbound/other workspaces and paused primaries keep their
  // host-owned queue. They cannot trigger a cancel or overwrite A's receipt.
  main.status = 'running';
  const notice = { id: 'internal', role: 'user', source: { kind: 'codrive-coordination', form: 'notice' }, content: [{ type: 'text', text: '内部协调，不是用户原话' }] };
  main.inbox.nextTurn.push(notice);
  h.emit('agent/inbox/inserted', { agent: main, message: notice });
  assert.deepEqual(main.inbox.nextTurn, [olderTurn, notice]);
  const unboundForeign = human('unbound-foreign', '未绑定的另一个会话');
  other.inbox.nextTurn.push(unboundForeign);
  h.emit('agent/inbox/inserted', { agent: other, message: unboundForeign });
  assert.equal(other.inbox.nextTurn[0], unboundForeign);
  assert.deepEqual(other.inbox.nextStep, []);
  other.inbox.nextTurn.length = 0;
  const betaBound = await h.post('state', { sessionId: 'sess-b' });
  assert.equal(betaBound.status, 200);
  const foreign = human('foreign-human', '另一个工作区的用户原话');
  other.inbox.nextTurn.push(foreign);
  h.emit('agent/inbox/inserted', { agent: other, message: foreign });
  assert.deepEqual(main.inbox.nextTurn, [olderTurn, notice], 'B input does not move A input');
  assert.deepEqual(main.inbox.nextStep, [], 'A queue is isolated from B delivery');
  assert.deepEqual(other.inbox.nextStep, [foreign], 'B own primary receives its human input in B live next-step');
  assert.equal(h.cancels.length, 0, 'neither workspace requests cancellation');
  const receiptB = await h.post('primary_receipt', { sessionId: 'sess-b' });
  assert.equal(receiptB.json.primaryReceipt.messageId, foreign.id);
  assert.equal(receiptB.json.primaryReceipt.delivery, 'stepped');
  assert.equal((await h.post('primary_receipt', { sessionId: 'sess-a' })).json.primaryReceipt.messageId, second.id);

  assert.equal((await h.post('set_session_paused', { sessionId: 'sess-a', paused: true })).status, 200);
  const paused = human('paused-human', '暂停期间，保持原本的宿主队列');
  main.inbox.nextTurn.push(paused);
  h.emit('agent/inbox/inserted', { agent: main, message: paused });
  assert.equal(h.cancels.length, 0, 'paused primary is never touched');
  assert.deepEqual(main.inbox.nextTurn, [olderTurn, notice, paused]);
  assert.deepEqual(main.inbox.nextStep, []);
  assert.equal((await h.post('primary_receipt', { sessionId: 'sess-a' })).json.primaryReceipt.messageId, second.id);
});

test('regression: a host that strands abort wake still receives new human input at next step without any cancel', async () => {
  const h = harness({ humanInbox: true, preemptInbox: true, cancelNeverWakes: true });
  await h.post('state', { sessionId: 'sess-a' });
  const main = h.sessions.get('sess-a');
  const human = (id, text) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
  const first = human('live-first', '不要取消当前任务，我把下一件事加到下一步');
  const second = human('live-second', '再连续补充一句，别丢任何原话');

  main.inbox.nextTurn.push(first);
  h.emit('agent/inbox/inserted', { agent: main, message: first });
  assert.equal(h.cancels.length, 0, 'old cancel-then-steer would enter the stranded aborted-nextTurn path here');
  assert.equal(main.abort.signal.aborted, false);
  assert.equal(main.status, 'running');
  assert.deepEqual(main.inbox.nextStep, [first], 'the live driver already owns a claimable next-step entry');
  assert.deepEqual(main.inbox.nextTurn, [], 'nothing is parked in the post-abort next-turn latch path');
  assert.equal(main.wakeRequested, undefined, 'delivery must not rely on a wake after abort convergence');

  // While that driver is still live, another followup follows the exact same
  // safe path. The first claimable entry is not lost or duplicated.
  main.inbox.nextTurn.push(second);
  h.emit('agent/inbox/inserted', { agent: main, message: second });
  assert.equal(h.cancels.length, 0);
  assert.equal(main.abort.signal.aborted, false);
  assert.deepEqual(main.inbox.nextStep, [first, second]);
  assert.equal(main.inbox.nextStep[0] === first && main.inbox.nextStep[1] === second, true);
  const receipt = await h.post('primary_receipt', { sessionId: 'sess-a' });
  assert.equal(receipt.json.primaryReceipt.messageId, second.id);
  assert.equal(receipt.json.primaryReceipt.delivery, 'stepped');

  // At the next boundary the still-running driver needs no new wake to take
  // both original human messages in order; after consuming them neither is
  // stuck in an aborted next-turn queue.
  const claimed = main.inbox.nextStep.splice(0);
  assert.deepEqual(claimed, [first, second]);
  assert.equal(main.status, 'running');
  assert.equal(main.wakeRequested, undefined);
  assert.deepEqual(main.inbox.nextTurn, []);
});

test('safe delivery restores the same original exactly once when steer throws and never uses cancel on fallback', () => {
  const makeAgent = (withAppend) => {
    const original = { id: `restore-original-${withAppend ? 'append' : 'no-append'}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '原话不能丢' }] };
    const nextTurn = [original];
    const nextStep = [];
    const calls = [];
    const abort = new AbortController();
    const agent = {
      status: 'running', abort,
      inbox: {
        nextTurn, nextStep,
        remove(id) {
          const at = nextTurn.findIndex((item) => item.id === id);
          if (at < 0) return false;
          nextTurn.splice(at, 1);
          return true;
        },
        ...(withAppend ? { append(target, message) { calls.push(['append', target, message]); (target === 'next-turn' ? nextTurn : nextStep).push(message); } } : {}),
      },
      steer(message) {
        calls.push(['steer', message]);
        throw new Error('steer rejected');
      },
      followup(message) {
        calls.push(['followup', message]);
        throw new Error('followup also rejected');
      },
      cancel() { calls.push(['cancel']); throw new Error('cancel must be unreachable'); },
    };
    return { agent, original, calls, nextTurn, nextStep, abort };
  };
  const withAppend = makeAgent(true);
  const restored = prioritizePrimaryUserMessage(withAppend.agent, withAppend.original);
  assert.equal(restored.handled, true);
  assert.equal(restored.delivery, 'queued');
  assert.equal(restored.restored, true);
  assert.match(restored.error.message, /steer rejected/);
  assert.deepEqual(withAppend.calls.map((call) => call[0]), ['steer', 'followup', 'append']);
  assert.equal(withAppend.nextTurn.length, 1);
  assert.equal(withAppend.nextTurn[0] === withAppend.original, true, 'the exact original is restored once');
  assert.equal(withAppend.abort.signal.aborted, false);

  const withoutAppend = makeAgent(false);
  const failed = prioritizePrimaryUserMessage(withoutAppend.agent, withoutAppend.original);
  assert.equal(failed.handled, false);
  assert.equal(failed.delivery, 'failed');
  assert.match(failed.error.message, /steer rejected/);
  assert.equal(withoutAppend.calls.some((call) => call[0] === 'cancel'), false);
  assert.equal(withoutAppend.abort.signal.aborted, false);

  // Receipts can no longer claim the withdrawn automatic-preemption outcome.
  const receipts = createPrimaryReceipts({ now: () => 1000 });
  assert.equal(receipts.record('sess-a', { messageId: withAppend.original.id, delivery: 'preempted' }), null);
  assert.equal(receipts.latest('sess-a'), null);
  assert.equal(receipts.record('sess-a', { messageId: withAppend.original.id, delivery: 'queued' }).delivery, 'queued');
  assert.equal(receipts.latest('sess-a').messageId, withAppend.original.id);
});

test('v0.31 coordinator prompt requires an immediate visible status and delegates implementation', () => {
  const prompt = mainRoutingPrompt(
    { id: 'u-1', text: '把配色修一下，做完就发版' },
    { path: 'D:/work/demo' },
    { currentSpecId: 'spec-1' },
    { lanes: [] },
  );
  assert.match(prompt, /第一动作必须是先给用户一条立即可见的简短回复/);
  assert.match(prompt, /已收到/);
  assert.match(prompt, /已完成什么.*正在做什么.*卡在哪.*下一步由谁做/);
  assert.match(prompt, /不要等.*旧任务结束才开口/);
  assert.match(prompt, /你是管家，不是亲自干活的大员工/);
  assert.match(prompt, /绝不要亲自修改项目代码、配置或文档/);
  assert.match(prompt, /任何实现或修复.*必须 codrive_dispatch/);
  assert.match(prompt, /所有子任务都通过.*最终集成验证/);
  assert.match(prompt, /默认由你自行闭环/);
  assert.match(prompt, /自行判断复用现有未完成任务还是新建/);
  assert.match(prompt, /不要把先前被取消的协调当成完成/);
  assert.match(prompt, /不要取消仍在独立工作的后台子任务/);
});

test('v0.27 main routing prompt defaults to self closure and protects user attention', () => {
  const prompt = mainRoutingPrompt(
    { id: 'u-1', text: '按你建议改' },
    { path: 'D:/work/demo' },
    { currentSpecId: 'spec-1' },
    { lanes: [] },
  );
  assert.match(prompt, /默认由你自行闭环/);
  assert.match(prompt, /不要把活设计、简报、确认表或验收清单交给用户维护/);
  assert.match(prompt, /具体内部实现由子 Agent 决策/);
  assert.match(prompt, /只有用户方向\/外部阻塞确实无法推导才打扰/);
});

test('final integration belongs to the main session and never consumes an execution slot', async () => {
  const h = harness();
  await h.post('state', { sessionId: 'sess-a' });
  await h.post('utterance', { sessionId: 'sess-a', text: '改好主按钮并实际截图验收。' });
  await saveDesign(h, {
    title: '按钮改色', goals: ['主按钮改成蓝色'],
    requirements: [{ id: 'r-1', text: '主按钮蓝色', acceptance: '截图证明颜色', kind: 'requirement', sources: ['u-1'] }],
  }, { parentVersion: null, changeKind: 'initial', sourceUtteranceIds: ['u-1'] });
  assert.match(await h.tools.get('codrive_dispatch').execute({
    utteranceId: 'u-1', action: 'create', title: '改按钮', brief: '只改主按钮并截图。', requirementIds: ['r-1'],
    acceptance: '真实截图满足要', acceptanceItems: [{ id: 'color', requirementId: 'r-1', text: '真实截图主按钮为蓝色' }],
  }, h.execFor('sess-a')), /已创建 l-1/);
  await h.waitFor(() => h.activations.length === 1, 'one worker');
  h.end('child-1', 'completed', '已改好');
  await h.waitFor(async () => (await h.stateOf()).lanes[0]?.status === 'done', 'worker self report');

  const verified = await h.tools.get('codrive_verify').execute({
    laneId: 'l-1', verdict: 'accepted', summary: '截图与颜色符合', evidence: '检查实际截图，主按钮为蓝色',
    checks: [{ itemId: 'color', verdict: 'accepted', evidence: '截图像素检查通过' }],
  }, h.execFor('sess-a'));
  assert.match(verified, /已记录 l-1 验收通过/);
  let st = await h.stateOf();
  let integration = st.lanes.find((lane) => lane.kind === 'integration');
  assert.ok(integration, 'a main-owned integration record follows the last accepted worker');
  assert.equal(integration.ownerSessionId, null);
  assert.equal(integration.status, 'running');
  assert.equal(h.activations.length, 1, 'no additional runtime agent was started');
  assert.equal(h.interrupts.length, 0);
  assert.ok(h.deliveries.some((item) => JSON.stringify(item).includes('最终集成交接')), 'the main session receives the integration handoff');
  // A finished worker is no longer the blocker. Take the slot as if a new independent task arrived.
  const slotsBefore = h.activations.length;
  const accepted = await h.tools.get('codrive_verify').execute({
    laneId: integration.id, verdict: 'accepted', summary: '已实际完成合并回归', evidence: '主会话运行端到端验证并核对原始目标与交付产物',
    checks: [{ itemId: 'integration-e2e', verdict: 'accepted', evidence: '端到端运行结果与产物一致，覆盖原始需求' }],
  }, h.execFor('sess-a'));
  assert.match(accepted, new RegExp(`已记录 ${integration.id} 验收通过`));
  st = await h.stateOf();
  integration = st.lanes.find((lane) => lane.id === integration.id);
  assert.equal(integration.status, 'done');
  assert.equal(integration.verificationStatus, 'accepted');
  assert.equal(h.activations.length, slotsBefore);
  assert.equal(st.lanes.filter((lane) => lane.kind === 'integration').length, 1, 'an accepted integration is not queued or regenerated');
});
