import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../index.js';
import { resolveWorkspace } from '../lib/core.js';
import { createJournal } from '../lib/journal.js';
import { createPrimaryReceipts, prioritizePrimaryUserMessage } from '../lib/primary-inbox.js';

// The real host runs Session.append -> Session.commit -> synchronous
// observers. Its observer argument is a new deeply-frozen snapshot, not the
// object handed to append. This double keeps that contract, runs listeners
// synchronously, and puts steers back in next-turn while a driver is aborting.
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function userMessage(id, text = `message ${id}`) {
  return deepFreeze({
    id,
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text }],
  });
}

class InboxHost {
  constructor(options = {}) {
    this.options = { aborting: false, echo: 'clone', ...options };
    this.listeners = new Set();
    this.emissions = [];
    this.steerCalls = [];
    this.followupCalls = [];
    this.appendCalls = [];
    this.removeCalls = [];
    this.listenerCalls = 0;
    this.cancelCalls = 0;
    const host = this;
    this.agent = {
      id: options.id || 'primary-session',
      status: 'running',
      session: { header: { cwd: options.cwd || tmpdir() } },
      inbox: {
        nextTurn: [],
        nextStep: [],
        remove: (id) => host.remove(id),
        append: (target, message) => host.append(target, message),
      },
      steer: (message) => host.steer(message),
      followup: (message) => host.followup(message),
      cancel: () => { host.cancelCalls += 1; return { ok: true }; },
    };
  }

  emitInserted(stored) {
    // "same" deliberately re-emits the identical object. The default models
    // the installed host: every observer sees a fresh frozen snapshot.
    const message = this.options.echo === 'same' ? stored : deepFreeze(structuredClone(stored));
    this.emissions.push({ message, fresh: message !== stored, frozen: Object.isFrozen(message) });
    for (const listener of [...this.listeners]) {
      this.listenerCalls += 1;
      listener({ agent: this.agent, message });
    }
  }

  // A normal human follow-up accepted while the primary's current turn runs.
  accept(message) {
    this.agent.inbox.nextTurn.push(message);
    this.emitInserted(message);
  }

  remove(id) {
    this.removeCalls.push(id);
    for (const queue of [this.agent.inbox.nextTurn, this.agent.inbox.nextStep]) {
      const at = queue.findIndex((item) => item.id === id);
      if (at !== -1) return queue.splice(at, 1)[0];
    }
    return false;
  }

  steer(message) {
    this.steerCalls.push(message);
    const failure = this.options.steerFailure;
    if (failure === 'throw-before') throw new Error('steer rejected before insertion');
    if (failure === 'drop') return;
    // Same public effect as the installed host when an abort is in flight:
    // steer routes to next-turn, commits, then synchronously echoes a snapshot.
    const queue = this.options.aborting ? this.agent.inbox.nextTurn : this.agent.inbox.nextStep;
    queue.push(message);
    this.emitInserted(message);
    if (failure === 'throw-after') throw new Error('steer listener failed after commit');
  }

  followup(message) {
    this.followupCalls.push(message);
    if (this.options.followupFailure === 'throw-before') throw new Error('followup rejected before insertion');
    this.agent.inbox.nextTurn.push(message);
    this.emitInserted(message);
    if (this.options.followupFailure === 'throw-after') throw new Error('followup listener failed after commit');
  }

  append(target, message) {
    assert.equal(target, 'next-turn');
    this.appendCalls.push(message);
    if (this.options.appendFailure === 'throw-before') throw new Error('append rejected before insertion');
    this.agent.inbox.nextTurn.push(message);
    this.emitInserted(message);
    if (this.options.appendFailure === 'throw-after') throw new Error('append listener failed after commit');
  }

  // Claim next-step before next-turn, as the real live driver does at each
  // boundary. Removing a claimed message for execution emits no insertion.
  drain() {
    const delivered = [];
    while (this.agent.inbox.nextStep.length || this.agent.inbox.nextTurn.length) {
      const queue = this.agent.inbox.nextStep.length ? this.agent.inbox.nextStep : this.agent.inbox.nextTurn;
      delivered.push(queue.shift());
    }
    return delivered;
  }
}

function probe(host) {
  const receipts = createPrimaryReceipts();
  const processed = [];
  const echoes = [];
  const allResults = [];
  let recorded = 0;
  const record = receipts.record;
  receipts.record = (...args) => { recorded += 1; return record(...args); };
  host.listeners.add(({ agent, message }) => {
    const result = prioritizePrimaryUserMessage(agent, message);
    allResults.push(result);
    if (result.handled && result.delivery !== 'already') {
      receipts.record(agent.id, { messageId: message.id, delivery: result.delivery });
      processed.push({ message, result });
    } else if (result.delivery === 'already') {
      echoes.push(message);
    }
  });
  return {
    processed, echoes, allResults, receipts,
    recorded: () => recorded,
  };
}

test('rapid human insertions keep order/content once each, with finite nested echoes', () => {
  const host = new InboxHost();
  const p = probe(host);
  const inputs = Array.from({ length: 320 }, (_, i) => userMessage(`m-${i}`, `连续任务 ${i}`));
  for (const input of inputs) host.accept(input);
  assert.equal(host.listenerCalls, inputs.length * 2, 'one insertion plus one echo per message, then stop');
  assert.equal(host.emissions.length, inputs.length * 2);
  assert.ok(host.emissions.every(({ fresh, frozen }) => fresh && frozen), 'the host echoed distinct frozen objects');
  assert.equal(host.steerCalls.length, inputs.length);
  assert.equal(p.processed.length, inputs.length, 'the outer event owns the only receipt');
  assert.equal(p.echoes.length, inputs.length, 'every nested clone is recognised as our own echo');
  assert.equal(p.recorded(), inputs.length);
  assert.ok(p.processed.every(({ result }, i) => result.handled && result.delivery === 'stepped'
    && result.error === undefined && host.steerCalls[i] === p.processed[i].message));
  assert.deepEqual(host.agent.inbox.nextStep.map((m) => m.id), inputs.map((m) => m.id));
  assert.equal(host.agent.inbox.nextTurn.length, 0);
  const delivered = host.drain();
  assert.equal(delivered.length, inputs.length);
  assert.ok(delivered.every((m, i) => m === host.steerCalls[i]));
  assert.deepEqual(delivered.map((m) => m.id), inputs.map((m) => m.id), 'FIFO, no duplicate or missing id');
  assert.deepEqual(delivered.map((m) => m.content[0].text), inputs.map((m) => m.content[0].text));
  assert.equal(host.cancelCalls, 0, 'prioritising never cancels the primary');
  assert.deepEqual(p.receipts.latest(host.agent.id), {
    messageId: inputs.at(-1).id, delivery: 'stepped', at: p.receipts.latest(host.agent.id).at,
    expiresAt: p.receipts.latest(host.agent.id).expiresAt,
  });
});

test('same-object echoes terminate too and retain the accepted object', () => {
  const host = new InboxHost({ echo: 'same' });
  const p = probe(host);
  const inputs = Array.from({ length: 24 }, (_, i) => userMessage(`same-${i}`));
  for (const input of inputs) host.accept(input);
  assert.equal(host.listenerCalls, inputs.length * 2);
  assert.ok(host.emissions.every(({ fresh }) => !fresh));
  assert.equal(p.processed.length, inputs.length);
  assert.equal(p.echoes.length, inputs.length);
  assert.ok(p.echoes.every((message, i) => message === inputs[i]));
  assert.deepEqual(host.drain(), inputs);
  assert.equal(host.cancelCalls, 0);
});

test('aborting primary: fresh steered echo reroutes to next-turn once and wakes in order', () => {
  const host = new InboxHost({ aborting: true });
  const p = probe(host);
  const inputs = Array.from({ length: 256 }, (_, i) => userMessage(`abort-${i}`, `中止收敛时到达 ${i}`));
  // This abort belongs to an earlier explicit user stop; the plugin itself
  // never calls cancel/abort and only delivers into the already-aborting host.
  for (const input of inputs) host.accept(input);
  assert.equal(host.listenerCalls, inputs.length * 2, 'old object-identity dedupe recurses here on the fresh clone');
  assert.equal(host.steerCalls.length, inputs.length);
  assert.equal(p.processed.length, inputs.length);
  assert.equal(p.echoes.length, inputs.length);
  assert.equal(p.recorded(), inputs.length);
  assert.ok(p.processed.every(({ result }) => result.handled && result.delivery === 'queued'
    && result.rerouted === true && result.error === undefined));
  assert.equal(host.agent.inbox.nextStep.length, 0);
  assert.deepEqual(host.agent.inbox.nextTurn.map((m) => m.id), inputs.map((m) => m.id));
  assert.equal(host.cancelCalls, 0);
  host.options.aborting = false; // the earlier abort has converged; latched wake runs
  const delivered = host.drain();
  assert.deepEqual(delivered.map((m) => m.id), inputs.map((m) => m.id));
  assert.ok(delivered.every((m, i) => m === host.steerCalls[i] && m.content[0].text === `中止收敛时到达 ${i}`));
  assert.equal(p.receipts.latest(host.agent.id).delivery, 'queued');
  assert.equal(p.receipts.latest(host.agent.id).messageId, inputs.at(-1).id);
});

test('steer rejection falls back to followup once; its cloned echo does not re-enter the fallback', () => {
  const host = new InboxHost({ steerFailure: 'throw-before' });
  const p = probe(host);
  const inputs = Array.from({ length: 160 }, (_, i) => userMessage(`followup-${i}`));
  for (const input of inputs) host.accept(input);
  assert.equal(host.steerCalls.length, inputs.length);
  assert.equal(host.followupCalls.length, inputs.length);
  assert.equal(host.appendCalls.length, 0);
  assert.equal(host.listenerCalls, inputs.length * 2, 'outer insertion + synchronous followup echo');
  assert.equal(p.processed.length, inputs.length);
  assert.equal(p.echoes.length, inputs.length);
  assert.equal(p.recorded(), inputs.length);
  assert.ok(p.processed.every(({ result }) => result.handled && result.delivery === 'queued'
    && result.error instanceof Error && /steer rejected/.test(result.error.message)));
  const delivered = host.drain();
  assert.equal(delivered.length, inputs.length);
  assert.ok(delivered.every((m, i) => m === p.processed[i].message));
  assert.deepEqual(delivered.map((m) => m.id), inputs.map((m) => m.id));
  assert.equal(host.cancelCalls, 0);
});

test('failed followup restores through append exactly once', () => {
  const host = new InboxHost({ steerFailure: 'throw-before', followupFailure: 'throw-before' });
  const p = probe(host);
  const inputs = Array.from({ length: 96 }, (_, i) => userMessage(`append-${i}`));
  for (const input of inputs) host.accept(input);
  assert.equal(host.steerCalls.length, inputs.length);
  assert.equal(host.followupCalls.length, inputs.length);
  assert.equal(host.appendCalls.length, inputs.length);
  assert.equal(host.listenerCalls, inputs.length * 2, 'only the successful append echoes');
  assert.equal(p.processed.length, inputs.length);
  assert.equal(p.echoes.length, inputs.length);
  assert.ok(p.processed.every(({ result }) => result.handled && result.delivery === 'queued'
    && result.restored === true && result.error instanceof Error));
  const delivered = host.drain();
  assert.equal(delivered.length, inputs.length);
  assert.deepEqual(delivered.map((m) => m.id), inputs.map((m) => m.id));
  assert.ok(delivered.every((m, i) => m === p.processed[i].message));
  assert.equal(host.cancelCalls, 0);
});

test('a committed steer or append that throws after notification is recognised, never retried or lost', () => {
  for (const failure of ['throw-after', 'drop']) {
    const host = new InboxHost({ steerFailure: failure });
    const p = probe(host);
    const input = userMessage(`steer-${failure}`);
    host.accept(input);
    if (failure === 'drop') {
      assert.deepEqual(p.processed.map(({ result }) => [result.handled, result.delivery]),
        [[true, 'queued']]);
      assert.equal(host.followupCalls.length, 1, 'a silent drop is restored via followup');
      assert.equal(host.listenerCalls, 2);
    } else {
      assert.deepEqual(p.processed.map(({ result }) => [result.handled, result.delivery]),
        [[true, 'queued']]);
      assert.equal(host.followupCalls.length, 0, 'already retained in nextStep, so no second insertion');
      assert.equal(host.listenerCalls, 2);
    }
    assert.equal(host.appendCalls.length, 0);
    assert.deepEqual(host.drain(), [p.processed[0].message]);
    assert.equal(host.cancelCalls, 0);
  }
  for (const failure of ['throw-before', 'throw-after']) {
    const host = new InboxHost({ steerFailure: 'throw-before', followupFailure: failure });
    const p = probe(host);
    host.accept(userMessage(`followup-${failure}`));
    assert.equal(p.processed.length, 1);
    assert.equal(p.processed[0].result.handled, true);
    assert.equal(p.processed[0].result.delivery, 'queued');
    assert.equal(host.followupCalls.length, 1);
    assert.equal(host.appendCalls.length, failure === 'throw-before' ? 1 : 0);
    assert.equal(host.listenerCalls, 2);
    assert.deepEqual(host.drain(), [p.processed[0].message]);
    assert.equal(host.cancelCalls, 0);
  }
  const appendedThenThrew = new InboxHost({
    steerFailure: 'throw-before', followupFailure: 'throw-before', appendFailure: 'throw-after',
  });
  const p = probe(appendedThenThrew);
  appendedThenThrew.accept(userMessage('append-committed-then-threw'));
  assert.equal(p.processed.length, 1);
  assert.equal(p.processed[0].result.handled, true);
  assert.equal(p.processed[0].result.restored, true);
  assert.equal(p.recorded(), 1, 'a committed append still produces a UI receipt');
  assert.equal(appendedThenThrew.appendCalls.length, 1);
  assert.equal(appendedThenThrew.listenerCalls, 2);
  assert.deepEqual(appendedThenThrew.drain(), [p.processed[0].message]);
  assert.equal(appendedThenThrew.cancelCalls, 0);
});

test('every fallback unavailable reports failure but releases the guard for later delivery', () => {
  const host = new InboxHost({
    steerFailure: 'throw-before', followupFailure: 'throw-before', appendFailure: 'throw-before',
  });
  const p = probe(host);
  const first = userMessage('unavailable');
  host.accept(first);
  assert.equal(p.processed.length, 0, 'nothing was retained, so no receipt claims success');
  assert.equal(p.allResults[0].handled, false);
  assert.equal(p.allResults[0].delivery, 'failed');
  assert.ok(p.allResults[0].error instanceof Error);
  assert.equal(host.listenerCalls, 1);
  // Reusing the same id later must be a new delivery, not permanently blocked.
  host.options.steerFailure = null;
  host.options.followupFailure = null;
  host.options.appendFailure = null;
  host.accept(first);
  assert.equal(p.processed.length, 1);
  assert.equal(p.processed[0].result.delivery, 'stepped');
  assert.equal(p.echoes.length, 1, 'the restored delivery has a clean guard and handles its own echo');
  assert.deepEqual(host.drain(), [p.processed[0].message]);
  assert.equal(host.cancelCalls, 0);
});

test('idle sessions, synthetic messages and already-prioritised mail are untouched', () => {
  const host = new InboxHost();
  const p = probe(host);
  const human = (id) => userMessage(id);
  // Outside a running turn the host owns the queue; even a human message stays there.
  const idleMessage = human('idle');
  host.agent.status = 'idle';
  host.agent.inbox.nextTurn.push(idleMessage);
  assert.deepEqual(prioritizePrimaryUserMessage(host.agent, deepFreeze(structuredClone(idleMessage))),
    { handled: false, delivery: 'idle-or-missing' });
  assert.equal(host.removeCalls.length, 0);
  host.agent.inbox.nextTurn.length = 0;
  host.agent.status = 'running';
  const synthetic = deepFreeze({ ...human('synthetic'), source: { kind: 'system' } });
  host.agent.inbox.nextTurn.push(synthetic);
  assert.equal(prioritizePrimaryUserMessage(host.agent, deepFreeze(structuredClone(synthetic))).delivery, 'not-human');
  assert.deepEqual(host.agent.inbox.nextTurn, [synthetic]);
  host.agent.inbox.nextTurn.length = 0;
  const outside = human('not-pending');
  assert.equal(prioritizePrimaryUserMessage(host.agent, outside).delivery, 'not-pending');
  assert.equal(host.removeCalls.length, 0);
  const already = human('already-stepped');
  host.agent.inbox.nextStep.push(already);
  assert.deepEqual(prioritizePrimaryUserMessage(host.agent, deepFreeze(structuredClone(already))),
    { handled: true, delivery: 'stepped', alreadyStepped: true });
  assert.equal(host.removeCalls.length, 0);
  assert.equal(host.steerCalls.length, 0);
  assert.equal(p.allResults.length, 0);
  assert.equal(p.recorded(), 0);
  assert.equal(host.cancelCalls, 0);
});

test('the actual plugin handler records one primary receipt for cloned nested echoes', async () => {
  const base = mkdtempSync(join(tmpdir(), 'codrive-inbox-handler-'));
  try {
    const cwd = join(base, 'project');
    mkdirSync(cwd, { recursive: true });
    const stateDir = join(base, 'state');
    const workspace = resolveWorkspace(realpathSync(cwd), []);
    const sessionId = 'ui-primary';
    const journal = createJournal({ root: stateDir });
    journal.bindPrimary(workspace, sessionId,
      { role: 'human', name: '用户', sessionId });
    const host = new InboxHost({ id: sessionId, cwd, aborting: true });
    const child = new InboxHost({ id: 'worker-child', cwd, aborting: true });
    const childReceives = child.accept.bind(child);
    const agents = new Map([[sessionId, host.agent], [child.agent.id, child.agent]]);
    const handlers = new Map();
    const routes = [];
    const services = {
      agents: { get: (id) => agents.get(id) },
      workspaceRegistry: { list: () => [] },
    };
    const ctx = {
      logger: { info() {}, warn() {} },
      tools: { register() { return () => {}; } },
      systemPrompt: { context() { return () => {}; } },
      webServer: { register(route) { routes.push(route); return () => {}; } },
      on(event, listener) { handlers.set(event, [...(handlers.get(event) || []), listener]); return () => {}; },
      effect(fn) { return fn(); },
      get(key) { return services[key]; },
    };
    apply(ctx, { stateDir, updateAutoCheck: false });
    const inserted = handlers.get('agent/inbox/inserted') || [];
    assert.ok(inserted.length > 0, 'plugin subscribed to the real host event');
    for (const listener of inserted) host.listeners.add(listener);
    for (const listener of inserted) child.listeners.add(listener);
    const childInputs = [userMessage('child-1', '交给子任务一'), userMessage('child-2', '交给子任务二')];
    for (const input of childInputs) childReceives(input);
    assert.equal(child.listenerCalls, childInputs.length, 'a bound worker is not treated as the primary');
    assert.equal(child.steerCalls.length, 0, 'the worker keeps the host\'s own dispatch order');
    assert.deepEqual(child.agent.inbox.nextTurn, childInputs, 'child messages remain pending, never dropped');
    assert.equal(child.agent.inbox.nextStep.length, 0);
    assert.deepEqual(child.drain(), childInputs);
    assert.equal(child.cancelCalls, 0);
    const inputs = [userMessage('ui-1', '第一条'), userMessage('ui-2', '第二条'), userMessage('ui-3', '第三条')];
    for (const input of inputs) host.accept(input);
    assert.equal(host.listenerCalls, inputs.length * 2);
    assert.deepEqual(host.agent.inbox.nextTurn.map((m) => m.id), ['ui-1', 'ui-2', 'ui-3']);
    assert.equal(host.cancelCalls, 0);
    const route = routes.find((r) => typeof r.path === 'string' && r.path.includes('/api/')) || routes[0];
    assert.ok(route?.handler, 'plugin registered its local RPC route');
    const request = {
      method: 'POST',
      url: '/codrive/api/primary_receipt',
      headers: { host: '127.0.0.1' },
      [Symbol.asyncIterator]() {
        let sent = false;
        return { next: async () => sent ? { done: true, value: undefined } : (sent = true, {
          done: false,
          value: Buffer.from(JSON.stringify({ method: 'primary_receipt', sessionId })),
        }) };
      },
    };
    let received = null;
    const response = {
      statusCode: 200,
      headers: {},
      setHeader(name, value) { this.headers[name] = value; },
      writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers || {}); },
      end(body) { received = JSON.parse(String(body)); },
    };
    await route.handler(request, response);
    assert.equal(received?.ok, true, JSON.stringify(received));
    assert.equal(received?.primaryReceipt?.messageId, 'ui-3');
    assert.equal(received?.primaryReceipt?.delivery, 'queued');
    assert.equal(host.cancelCalls, 0);
    host.options.aborting = false;
    assert.deepEqual(host.drain().map((m) => m.id), ['ui-1', 'ui-2', 'ui-3']);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
