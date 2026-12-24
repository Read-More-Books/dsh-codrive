import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  PRIMARY_BLOCKED_TOOLS, attachPrimaryToolGuard, isPrimaryPtcGateway,
} from '../lib/primary-policy.js';

// Keep this a real-host contract test, not another hand-written exec mock.
// DSH is installed outside this plugin checkout; use its public packages when
// present (or DSH_CODRIVE_HOST_MODULES for another install), and explicitly
// skip on a bare CI checkout rather than pretending the host was exercised.
const HOST = [
  process.env.DSH_CODRIVE_HOST_MODULES,
  'D:/DeepSeek Harness/resources/app/dsh/node_modules/@deepseek-ai',
].filter(Boolean).find((root) => (
  existsSync(join(root, 'cordis/lib/index.js'))
  && existsSync(join(root, 'dsh-tools/lib/index.js'))
  && existsSync(join(root, 'dsh-tool-registry-ptc/lib/index.js'))
));
const SKIP = HOST ? false : 'installed @deepseek-ai host packages were not found; set DSH_CODRIVE_HOST_MODULES to run the real-host regression';

const host = HOST ? await (async () => {
  const fromHost = async (...parts) => import(pathToFileURL(join(HOST, ...parts)).href);
  const { Context } = await fromHost('cordis', 'lib', 'index.js');
  const { ToolsService, defineTool } = await fromHost('dsh-tools', 'lib', 'index.js');
  const { PtcToolRegistry } = await fromHost('dsh-tool-registry-ptc', 'lib', 'index.js');
  const { NativeToolRegistry } = await fromHost('dsh-tools', 'lib', 'pipeline.js');
  return { Context, ToolsService, defineTool, PtcToolRegistry, NativeToolRegistry };
})() : null;

const COORDINATION_TOOLS = [
  'codrive_brief', 'codrive_spec', 'codrive_dispatch', 'codrive_verify',
  'codrive_progress', 'codrive_ask', 'codrive_lane', 'codrive_history',
];
const COORDINATION_CALLS = [
  ['brief.read', 'codrive_brief', { action: 'read' }],
  ['spec.read', 'codrive_spec', { action: 'read' }],
  ['spec.save', 'codrive_spec', { action: 'save' }],
  ['dispatch.create', 'codrive_dispatch', { action: 'create' }],
  ['dispatch.update', 'codrive_dispatch', { action: 'update' }],
  ['verify.probe', 'codrive_verify', { action: 'probe' }],
  ['progress.probe', 'codrive_progress', { action: 'status' }],
  ['ask.probe', 'codrive_ask', { action: 'list' }],
  ['lane.probe', 'codrive_lane', { action: 'list' }],
  ['history.probe', 'codrive_history', { action: 'query' }],
];
// `run_code` is the reserved PTC root binding, not a registrable child tool.
// Its bare/direct/spoofed forms are covered in primary-policy.test.mjs; here
// every other blocked host tool is a real registration in the host registry.
const REGISTRABLE_BLOCKED = PRIMARY_BLOCKED_TOOLS.filter((name) => name !== 'run_code');

async function createHost(mode) {
  const { Context, ToolsService, PtcToolRegistry, NativeToolRegistry } = host;
  const ctx = new Context();
  const sections = [];
  ctx.provide('systemPrompt', {
    tools() { return () => {}; },
    section(section) { sections.push(section); return () => {}; },
    getSectionOrder() { return 0; },
  });
  const tools = new ToolsService(ctx);
  ctx.provide('workingDirectory', { async ensure() { return process.cwd(); } });

  const calls = [];
  const registerStub = (name) => tools.register(host.defineTool({
    name,
    description: `l-9 real-host stub for ${name}`,
    parameters: { action: { type: 'string' } },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      calls.push([name, args]);
      return `${name}:${args.action ?? 'ran'}`;
    },
  }));
  for (const name of [...COORDINATION_TOOLS, ...REGISTRABLE_BLOCKED]) registerStub(name);

  const roles = new Map([['main-1', 'main'], ['worker-1', 'worker']]);
  const agent = (id) => ({ id, ctx, session: { id: `session-${id}`, firstLiveSeq: 0, append() {} } });
  const main = agent('main-1');
  const worker = agent('worker-1');
  let lastGuardExec = null;
  tools.guard((exec) => { lastGuardExec = exec; });
  assert.equal(attachPrimaryToolGuard(ctx, {
    prefs: { enabled: true },
    locate: (who) => ({ role: roles.get(who.id) ?? 'unbound' }),
  }), true, 'the real host accepts the plugin guard');

  let runtimeRuns = 0;
  let activeProgram = null;
  let outerGuardExec = null;
  let lastBindings = null;
  if (mode === 'ptc') {
    const runtime = {
      language: 'typescript',
      retainsState: false,
      programFormat: 'function-body',
      sandboxMode: undefined,
      resolve(req) { return { ...req, timeoutMs: 60_000 }; },
      async run(spec) {
        runtimeRuns += 1;
        outerGuardExec = lastGuardExec;
        const functions = spec.bindings[0].functions;
        lastBindings = Object.keys(functions);
        return await activeProgram(spec, functions);
      },
      async release() {},
    };
    const registry = new PtcToolRegistry(ctx, { name: 'run_code', runtime });
    registry.mountRoot();
  } else {
    // Same wiring as the installed native-tool-registry plugin: direct calls.
    tools.setRoot(new NativeToolRegistry());
  }

  const execute = async (who, name, args = { action: 'probe' }) => {
    const output = await tools.execute({
      calls: [{ type: 'tool_call', id: 'call-1', name, arguments: args }],
      signal: new AbortController().signal,
      agent: who,
    });
    assert.equal(output.results.length, 1);
    return output.results[0].result;
  };

  return {
    main, worker, calls, execute,
    async program(who, body) {
      activeProgram = body;
      outerGuardExec = null;
      lastBindings = null;
      const runsBefore = runtimeRuns;
      const result = await execute(who, 'run_code', { code: '/* host fixture drives the real PTC binding */', description: 'l-9 coordination fixture' });
      assert.equal(runtimeRuns, runsBefore + 1, 'the real host pipeline invoked the PTC runtime boundary');
      return { result, exec: outerGuardExec, bindings: lastBindings };
    },
  };
}

test('l-9/r-33+r-36: real native root keeps all codrive_* direct calls available to the main and denies direct execution/waiting before its stub body runs', { skip: SKIP }, async () => {
  const h = await createHost('native');
  for (const [key, name, args] of COORDINATION_CALLS) {
    const result = await h.execute(h.main, name, args);
    assert.equal(result.isError, false, `native main ${key}`);
    assert.equal(result.value, `${name}:${args.action}`);
  }
  assert.deepEqual(h.calls, COORDINATION_CALLS.map(([, name, args]) => [name, args]));
  h.calls.length = 0;
  for (const name of REGISTRABLE_BLOCKED) {
    const result = await h.execute(h.main, name);
    assert.equal(result.isError, true, `native main ${name} is rejected`);
    assert.match(result.error?.message || '', /^共驾台主会话守则：主会话只做项目经理/);
  }
  assert.deepEqual(h.calls, [], 'none of the blocked direct main tools reached its execute body');
});

test('l-9/r-35+r-36: real native root lets every employee execution/waiting tool run unchanged', { skip: SKIP }, async () => {
  const h = await createHost('native');
  for (const name of REGISTRABLE_BLOCKED) {
    const result = await h.execute(h.worker, name);
    assert.equal(result.isError, false, `employee native ${name}`);
    assert.equal(result.value, `${name}:probe`);
  }
  assert.deepEqual(h.calls.map(([name]) => name), REGISTRABLE_BLOCKED);
});

test('l-9/r-33+r-36: real PTC root delivers brief/spec/dispatch/verify/progress/ask/lane/history from the bound main to the actual registered tool bodies', { skip: SKIP }, async () => {
  const h = await createHost('ptc');
  h.calls.length = 0;
  const { result, exec, bindings } = await h.program(h.main, async (_spec, functions) => {
    const outcomes = {};
    for (const [key, name, args] of COORDINATION_CALLS) {
      try { outcomes[key] = await functions[name](args); } catch (error) { outcomes[key] = `ERROR:${error.message}`; }
    }
    return { output: [{ type: 'text', text: JSON.stringify(outcomes) }] };
  });
  assert.equal(result.isError, false, 'outer PTC run_code must no longer be denied');
  assert.equal(isPrimaryPtcGateway(exec), true, 'this is the host-dispatched model-direct root');
  assert.equal(exec.callId, exec.rootCallId);
  assert.equal(exec.parent, undefined);
  for (const name of [...COORDINATION_TOOLS, ...REGISTRABLE_BLOCKED]) assert.ok(bindings.includes(name), `binding ${name}`);
  assert.deepEqual(parseProgramOutcome(result), Object.fromEntries(
    COORDINATION_CALLS.map(([key, name, args]) => [key, `${name}:${args.action}`]),
  ));
  assert.deepEqual(h.calls, COORDINATION_CALLS.map(([, name, args]) => [name, args]));
});

function parseProgramOutcome(result) {
  const logs = result.value?.logs;
  assert.ok(Array.isArray(logs) && logs.length > 0, 'PTC runtime returned structured logs');
  return JSON.parse(logs[0]);
}

test('l-9/r-35+r-36: inside a real PTC program every non-coordination host binding is denied for the main without executing, while the employee still runs through the same binding path', { skip: SKIP }, async () => {
  const h = await createHost('ptc');
  h.calls.length = 0;
  const run = await h.program(h.main, async (_spec, functions) => {
    const outcomes = {};
    for (const name of REGISTRABLE_BLOCKED) {
      try { outcomes[name] = await functions[name]({ action: 'probe' }); } catch (error) { outcomes[name] = `ERROR:${error.message}`; }
    }
    return { output: [{ type: 'text', text: JSON.stringify(outcomes) }] };
  });
  assert.equal(run.result.isError, false, 'the outer coordination bridge is usable');
  const mainOutcomes = parseProgramOutcome(run.result);
  for (const name of REGISTRABLE_BLOCKED) {
    assert.match(mainOutcomes[name], /^ERROR:共驾台主会话守则：主会话只做项目经理/, `nested main ${name} is blocked by name`);
  }
  assert.deepEqual(h.calls, [], 'no blocked nested main tool reached its execute body');

  const runWorker = await h.program(h.worker, async (_spec, functions) => {
    const outcomes = {};
    for (const name of REGISTRABLE_BLOCKED) {
      try { outcomes[name] = await functions[name]({ action: 'probe' }); } catch (error) { outcomes[name] = `ERROR:${error.message}`; }
    }
    return { output: [{ type: 'text', text: JSON.stringify(outcomes) }] };
  });
  assert.equal(runWorker.result.isError, false);
  const workerOutcomes = parseProgramOutcome(runWorker.result);
  for (const name of REGISTRABLE_BLOCKED) assert.equal(workerOutcomes[name], `${name}:probe`, `employee nested ${name} still runs`);
  assert.deepEqual(h.calls.map(([name]) => name), REGISTRABLE_BLOCKED);
});
