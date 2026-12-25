import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveActivity, attachLiveActivity } from '../lib/live-activity.js';

function listen(ctx) {
  ctx.handlers = new Map();
  ctx.on = (name, fn) => {
    const list = ctx.handlers.get(name) || [];
    list.push(fn);
    ctx.handlers.set(name, list);
    return () => ctx.handlers.set(name, (ctx.handlers.get(name) || []).filter((item) => item !== fn));
  };
  ctx.call = (name, ...args) => {
    assert.equal((ctx.handlers.get(name) || []).length, 1, `one ${name} listener is registered`);
    return ctx.handlers.get(name)[0](...args);
  };
  return ctx;
}

async function collect(iterable) {
  const chunks = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

test('live progress exposes only bounded assistant text, phase, tool name and elapsed time', async () => {
  let clock = 1000;
  const live = createLiveActivity({ now: () => clock });
  const ctx = listen({});
  let enabled = true;
  const off = attachLiveActivity(ctx, live, { enabled: () => enabled });

  ctx.call('agent/status', { agent: { id: 'child-1' }, status: 'running' });
  assert.equal(live.snapshot('child-1').phase, 'starting');
  ctx.call('session/event', { id: 'child-1' }, { type: 'turn/start' });
  clock = 4200;

  const source = [
    { type: 'reasoning-delta', index: 0, text: 'SECRET internal reasoning' },
    { type: 'text-delta', index: 1, text: '正在检查' },
    { type: 'text-delta', index: 1, text: '  登录流程' },
    { type: 'tool-call-delta', index: 2, id: 'call-1', name: 'read_file', argumentsDelta: '{"token":"do-not-show"}' },
    { type: 'finish', reason: 'tool_use' },
  ];
  const received = [];
  const observed = ctx.call('llm/stream', { sessionId: 'child-1', purpose: undefined }, () => (async function* () {
    for (const chunk of source) yield chunk;
  })());
  for await (const chunk of observed) {
    received.push(chunk);
    if (chunk.type === 'text-delta') {
      const snap = live.snapshot('child-1');
      assert.equal(snap.phase, 'writing');
      assert.match(snap.text, /正在检查/);
      assert.ok(snap.elapsedMs >= 3200);
    }
  }
  assert.deepEqual(received, source, 'chunks arrive unchanged and in order');
  let snap = live.snapshot('child-1');
  assert.equal(snap.phase, 'tool');
  assert.equal(snap.tool, 'read_file');
  assert.ok(snap.text.length <= 1800);
  const serialized = JSON.stringify(snap);
  assert.doesNotMatch(serialized, /SECRET|do-not-show/);
  assert.deepEqual(Object.keys(snap).sort(), ['elapsedMs', 'phase', 'startedAt', 'text', 'tool', 'updatedAt', 'usage']);
  assert.deepEqual(snap.usage, { inputTokens: 0, outputTokens: 0 });

  let continued = false;
  const result = await ctx.call('tools/execute', { agent: { id: 'child-1' }, name: 'read_file', arguments: { token: 'do-not-show' } }, async () => {
    continued = true;
    assert.equal(live.snapshot('child-1').phase, 'tool');
    return 'the real result';
  });
  assert.equal(result, 'the real result');
  assert.equal(continued, true);
  assert.equal(live.snapshot('child-1').phase, 'tool');
  ctx.call('tools/result', { agent: { id: 'child-1' }, name: 'read_file' }, { secret: 'tool output' });
  assert.equal(live.snapshot('child-1').phase, 'tool-result');
  assert.doesNotMatch(JSON.stringify(live.snapshot('child-1')), /tool output/);

  ctx.call('session/event', { id: 'child-1' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '已定位到登录校验的位置' }] }, usage: { inputTokens: 1200, outputTokens: 340 } } });
  snap = live.snapshot('child-1');
  assert.equal(snap.phase, 'writing');
  assert.equal(snap.text, '已定位到登录校验的位置');
  assert.deepEqual(snap.usage, { inputTokens: 1200, outputTokens: 340 });
  ctx.call('session/event', { id: 'child-1' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '继续核对' }] }, usage: { inputTokens: 800, outputTokens: 160 } } });
  assert.deepEqual(live.snapshot('child-1').usage, { inputTokens: 2000, outputTokens: 500 }, 'assistant/message usage accumulates across steps');
  assert.doesNotMatch(JSON.stringify(live.snapshot('child-1')), /1200|340/, 'snapshot carries only totals, not per-step payloads');
  ctx.call('agent/status', { agent: { id: 'child-1' }, status: 'idle' });
  assert.equal(live.snapshot('child-1').phase, 'finishing');

  ctx.call('subagent/end', { id: 'child-1' });
  assert.equal(live.snapshot('child-1'), null);
  off();
  assert.equal(ctx.handlers.get('tools/execute').length, 0);
});

test('live observation never blocks tools, respects disabled state, and releases finished sessions', async () => {
  const live = createLiveActivity({ now: () => 50 });
  const ctx = listen({});
  let enabled = true;
  attachLiveActivity(ctx, live, { enabled: () => enabled });
  ctx.call('agent/status', { agent: { id: 'child-2' }, status: 'running' });

  enabled = false;
  assert.equal(live.snapshot('child-2').phase, 'starting');
  let called = false;
  const answer = await ctx.call('tools/execute', { agent: { id: 'child-2' }, name: 'bash', arguments: { secret: true } }, async () => {
    called = true;
    return 42;
  });
  assert.equal(answer, 42);
  assert.equal(called, true);
  assert.equal(live.snapshot('child-2').phase, 'starting', 'disabled diagnostics do not advance');
  const original = (async function* () { yield { type: 'text-delta', text: 'hidden' }; })();
  assert.equal(ctx.call('llm/stream', { sessionId: 'child-2' }, () => original), original, 'disabled waterfall returns the original stream');

  enabled = true;
  ctx.call('session/event', { id: 'child-2' }, { type: 'tool/call', data: { name: 'bash', arguments: '{"command":"private"}' } });
  assert.equal(live.snapshot('child-2').tool, 'bash');
  assert.doesNotMatch(JSON.stringify(live.snapshot('child-2')), /private/);
  ctx.call('session/disposed', { id: 'child-2' });
  assert.equal(live.snapshot('child-2'), null);
  ctx.call('session/event', { id: 'child-2' }, { type: 'tool/result' });
  assert.equal(live.snapshot('child-2'), null, 'a disposed session does not leave diagnostics behind');
});

test('the live map is bounded and only the latest assistant text is retained', () => {
  const live = createLiveActivity({ maxSessions: 2 });
  live.status({ agent: { id: 'a' }, status: 'running' });
  live.status({ agent: { id: 'b' }, status: 'running' });
  live.status({ agent: { id: 'c' }, status: 'running' });
  assert.equal(live.snapshot('a'), null);
  assert.ok(live.snapshot('b'));
  assert.ok(live.snapshot('c'));
  live.tool({ agent: { id: 'c' }, name: 'x'.repeat(200) });
  assert.equal(live.snapshot('c').tool.length, 60);
  live.sessionEvent({ id: 'c' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'word '.repeat(700) }] } } });
  assert.ok(live.snapshot('c').text.length <= 1800);
});
