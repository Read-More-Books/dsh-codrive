// End-to-end UI regression: actual client.js + actual React 19 from the
// installed DSH, driven through headless Edge. Backend is the real plugin
// route/store on a throwaway stateDir; real user state is never opened.
//
// Run: npm run ui-smoke
// Optional: DSH_REACT_LIB=<path to dsh-client-ui-react/lib>
//           UI_SMOKE_SCREENSHOT=<png output path>
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect as tcpConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { apply } from '../index.js';

const here = dirname(fileURLToPath(import.meta.url));
const project = dirname(here);
const pkg = JSON.parse(readFileSync(join(project, 'package.json'), 'utf8'));
const SMOKE_LATEST = '0.29.0';
const SMOKE_CURRENT = pkg.version;
const edge = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const reactDir = process.env.DSH_REACT_LIB || 'D:/DeepSeek Harness/resources/app/dsh/node_modules/@deepseek-ai/dsh-client-ui-react/lib';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const freePort = () => new Promise((resolve, reject) => {
  const probe = createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const port = probe.address().port;
    probe.close(() => resolve(port));
  });
});
async function waitFor(description, probe, timeout = 10_000) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeout) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) { lastError = error; }
    await sleep(80);
  }
  throw new Error(`Timed out: ${description}${lastError ? ` (${lastError.message})` : ''}`);
}

if (!existsSync(edge)) throw new Error(`Edge not found: ${edge}`);
for (const name of ['client.rolldown-runtime.js', 'client.react.js', 'client.react-dom.js', 'client.react-dom-client.js']) {
  if (!existsSync(join(reactDir, name))) throw new Error(`Missing DSH React asset ${name} in ${reactDir}; set DSH_REACT_LIB`);
}

const base = mkdtempSync(join(tmpdir(), 'codrive-ui-smoke-'));
const dirA = join(base, 'alpha');
const dirB = join(base, 'beta');
mkdirSync(dirA, { recursive: true });
mkdirSync(dirB, { recursive: true });
const sessions = new Map([
  ['sess-ui', { id: 'sess-ui', session: { header: { cwd: dirA, title: 'UI 验收会话', agentPreset: 'orch-executor' } } }],
  ['sess-worker', { id: 'sess-worker', session: { header: { cwd: dirA, agentPreset: 'orch-executor' } } }],
  ['sess-b', { id: 'sess-b', session: { header: { cwd: dirB, agentPreset: 'orch-executor' } } }],
]);
const tools = new Map();
const routes = [];
const prompts = [];
const signals = [];
let reachable = false;
let updateChecks = 0;
// Runtime double with the same contract the host uses for real continuable
// DSH children. It records start/steer/interrupt/end so the browser test can
// prove that UI actions actually reach the execution layer.
const subagentEvents = [];
const listeners = new Map();
let childSeq = 0;
const subagentRuntime = {
  getProvider(name) { return name === 'spawn' ? { name } : undefined; },
  async startActivation(options) {
    const childId = `child-${++childSeq}`;
    const entry = {
      childId, name: options.name, label: options.label, parentId: options.parent.id,
      prompt: options.prompt?.[0]?.text || '', status: 'running', messages: [],
    };
    subagentEvents.push({ type: 'start', id: childId, label: entry.label });
    subagentRuntime.activations.set(childId, entry);
    sessions.set(childId, { id: childId, session: { header: { cwd: options.parent.session.header.cwd, agentPreset: 'orch-executor', title: entry.label } } });
    return { childId, name: entry.name };
  },
  activations: new Map(),
  async sendMessage(root, targetId, content, options) {
    const entry = this.activations.get(targetId);
    if (!entry) throw new Error(`unknown child ${targetId}`);
    options?.signal?.throwIfAborted();
    entry.status = 'running';
    entry.messages.push(content?.[0]?.text || '');
    subagentEvents.push({ type: 'message', id: targetId, parentId: root?.id, text: content?.[0]?.text || '' });
    return { accepted: true };
  },
  interrupt(targetId, options) {
    const entry = this.activations.get(targetId);
    subagentEvents.push({ type: 'interrupt', id: targetId, kind: options?.kind });
    if (entry) {
      if (entry.status === 'running') entry.status = 'stopped';
      entry.interrupts = [...(entry.interrupts || []), options?.kind];
    }
    return true;
  },
  finish(targetId, stopReason = 'completed', text = '') {
    const entry = this.activations.get(targetId);
    if (!entry) throw new Error(`unknown child ${targetId}`);
    entry.status = 'done';
    entry.stopReason = stopReason;
    const info = { id: targetId, parentSessionId: entry.parentId, stopReason, lastAssistantMessage: [{ type: 'text', text }] };
    for (const listener of listeners.get('subagent/end') || []) listener(info);
  },
};
const services = {
  agents: { get: (id) => sessions.get(id) },
  subagents: subagentRuntime,
  workspaceRegistry: { list: () => [{ id: 'a', title: 'Alpha', path: dirA }, { id: 'b', title: 'Beta', path: dirB }] },
  sessionController: {
    async prompt(request, signal) {
      signals.push(signal);
      signal.throwIfAborted();
      if (!reachable) throw new Error('会话暂时离线');
      prompts.push(request);
      return { accepted: true };
    },
  },
};
const ctx = {
  logger: { warn() {} },
  tools: { register(def) { tools.set(def.name, def); return () => {}; } },
  systemPrompt: { context() { return () => {}; } },
  webServer: { register(route) { routes.push(route); return () => {}; } },
  on(event, listener) { listeners.set(event, [...(listeners.get(event) || []), listener]); return () => {}; },
  effect(fn) { return fn(); },
  get(key) { return services[key]; },
};
const stateDir = join(base, 'state');
const updateFetch = async () => {
  updateChecks++;
  return { ok: true, status: 200, json: async () => ({ tag_name: `v${SMOKE_LATEST}`, html_url: `https://github.com/Read-More-Books/dsh-codrive/releases/tag/v${SMOKE_LATEST}` }) };
};
apply(ctx, { stateDir, updateAutoCheck: false, updateFetch });
const route = routes[0];
const rpc = async (method, body) => {
  const req = Readable.from([Buffer.from(JSON.stringify(body || {}))]);
  req.method = 'POST';
  req.url = `/codrive/api/${method}`;
  let status = 0;
  let text = '';
  const res = { writeHead(code) { status = code; }, end(chunk = '') { text += chunk; } };
  await route.handler(req, res);
  return { status, json: text ? JSON.parse(text) : null };
};
const apiState = async () => (await rpc('state', { sessionId: 'sess-ui' })).json.state;
const apiStateFor = async (sessionId) => (await rpc('state', { sessionId })).json.state;
const tool = (name, args, session = 'sess-worker') => tools.get(name).execute(args, { agent: sessions.get(session) });

const html = `<!doctype html><html><head><meta charset="utf-8"><title>共驾台 UI 回归</title>
<style>html,body{margin:0;height:100%;background:\#0b1220;color:\#dbe7ff;font-family:"Microsoft YaHei",system-ui,sans-serif}#root{min-height:100%}#native-root{position:fixed;top:0;right:0;bottom:0;width:720px;max-width:100vw;display:flex;z-index:10;background:\#0b1220}#settings-root{display:none;position:fixed;inset:0;z-index:30;overflow:auto;background:\#0b1220;padding:24px}</style></head>
<body><div id="composer"><div id="native-input" contenteditable="true" aria-label="DSH 原生输入框"></div><div id="root"></div></div><div id="native-root"></div><div id="settings-root"></div>
<script>
window.__defs=[];window.addEventListener('error',function(e){window.__bootError=String((e.error&&e.error.stack)||e.message)});
window.__ModuleLoader__={load:function(d){window.__defs.push(d)}};
</script>
${['client.rolldown-runtime.js', 'client.react.js', 'client.react-dom.js', 'client.react-dom-client.js'].map((name) => `<script src="/vendor/${name}"></script>`).join('')}
<script src="/client.js"></script><script src="/boot.js"></script></body></html>`;
// Fault injection for the browser regression: a restarted host may reject or
// take time to answer /state. Other RPCs stay available so we can inspect the
// real persisted model while the browser exercises its retry path.
let stateUnavailable = false;
let stateDelayMs = 0;
let stateRequests = 0;
const server = createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  if (req.method === 'POST' && pathname.startsWith('/codrive/api/')) {
    if (pathname === '/codrive/api/state') {
      stateRequests += 1;
      const delay = stateDelayMs;
      if (delay) await sleep(delay);
      if (stateUnavailable) {
        req.resume();
        res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: '模拟断线：共驾台暂时无法读取' }));
      }
    }
    return route.handler(req, res);
  }
  if (req.method !== 'GET') { res.writeHead(405); return res.end(); }
  const send = (type, body) => { res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
  if (pathname === '/') return send('text/html; charset=utf-8', html);
  if (pathname === '/client.js') return send('text/javascript; charset=utf-8', readFileSync(join(project, 'client.js')));
  if (pathname === '/boot.js') return send('text/javascript; charset=utf-8', readFileSync(join(here, 'ui-boot.js')));
  if (pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
  if (pathname.startsWith('/vendor/')) {
    const name = pathname.slice('/vendor/'.length);
    if (!/^client\.[a-z.-]+\.js$/.test(name)) { res.writeHead(404); return res.end(); }
    return send('text/javascript; charset=utf-8', readFileSync(join(reactDir, name)));
  }
  res.writeHead(404); res.end();
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const appUrl = `http://127.0.0.1:${server.address().port}/`;
const debugPort = await freePort();
const profile = mkdtempSync(join(tmpdir(), 'codrive-edge-'));
const browser = spawn(edge, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', '--hide-scrollbars', `--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`, '--window-size=1440,1000', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
let browserErr = '';
browser.stderr.on('data', (chunk) => { browserErr += chunk.toString().slice(-4000); });
let socket;
let cleanupDone = false;
const debug = {};
async function cleanup() {
  if (cleanupDone) return;
  cleanupDone = true;
  try { if (socket && socket.readyState === 1) socket.close(); } catch {}
  try { browser.kill(); } catch {}
  await new Promise((resolve) => server.close(resolve));
  await sleep(350);
  for (const dir of [profile, base]) { try { rmSync(dir, { recursive: true, force: true }); } catch {} }
}

try {
  const targets = await waitFor('Edge DevTools endpoint', async () => {
    const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
    return list.find((t) => t.type === 'page');
  }, 15_000);
  socket = new WebSocket(targets.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  let seq = 0;
  const pending = new Map();
  const pageErrors = [];
  socket.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id) {
      const job = pending.get(msg.id);
      if (!job) return;
      pending.delete(msg.id);
      if (msg.error) job.reject(new Error(`${job.method}: ${msg.error.message}`)); else job.resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      pageErrors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      pageErrors.push(msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
    }
  });
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject, method });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) throw new Error(`Page exception: ${result.exceptionDetails.exception?.description || result.exceptionDetails.text}`);
    return result.result.value;
  };
  debug.evaluate = evaluate;
  debug.pageErrors = pageErrors;
  const key = async (name, code, vk, modifiers = 0) => {
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
  };
  await cdp('Runtime.enable');
  await cdp('Page.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await cdp('Page.navigate', { url: appUrl });
  await waitFor('client bundle to mount', () => evaluate('window.__uiReady === true || window.__bootError'));
  assert.equal(await evaluate('window.__bootError || ""'), '', 'boot errors');
  // Browser-side helpers only find real rendered elements and trigger real DOM input events.
  await evaluate(`(() => {
    window.T = {
      btn(text, root) { return [...(root || document).querySelectorAll('button')].find((b) => b.textContent.includes(text)); },
      click(text, root) { const b = this.btn(text, root); if (!b) throw new Error('button not found: ' + text); if (b.disabled) throw new Error('button disabled: ' + text); b.click(); },
      set(el, value) {
        if (!el) throw new Error('missing input element');
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      },
      panel() { return document.querySelector('.cdv-page'); },
      text() { return this.panel() ? this.panel().textContent : ''; },
    };
  })()`);

  // Registration contract: one native tab type with a guide card, one native
  // body slot, plus the composer shortcut. No floating dialog implementation.
  const registration = await evaluate(`(() => {
    const t = [...window.__ui.tabTypes.values()][0];
    return {
      kinds: [...window.__ui.tabTypes.keys()],
      tab: t && { id: t.id, kind: t.kind, keepMounted: t.keepMounted, priority: t.priority, title: t.title(''), guide: (t.guide || []).map((g) => ({ id: g.id, order: g.order, title: g.title(), description: g.description(), icon: typeof g.icon })) },
      slots: [...window.__ui.registrations.keys()],
    };
  })()`);
  assert.deepEqual(registration.kinds, ['codrive']);
  assert.deepEqual(registration.tab, {
    id: 'dsh-codrive:codrive', kind: 'codrive', keepMounted: true, priority: 'extension', title: '共驾台',
    guide: [{ id: 'dsh-codrive:codrive', order: 60, title: '共驾台', description: '共享简报 · 决策收件箱', icon: 'function' }],
  });
  assert.ok(registration.slots.includes('sidebar.right.pane.tab:dsh-codrive:codrive'));
  assert.ok(registration.slots.includes('conversation.input.left:codrive:entry'));
  assert.ok(registration.slots.includes('settings.section:dsh-codrive'), 'native dedicated settings section is registered');

  await waitFor('composer shortcut', () => evaluate(`document.querySelector('.cdv-entry-btn') && document.querySelector('.cdv-entry-btn').textContent.includes('共驾台')`));
  assert.equal(await evaluate(`document.querySelector('[data-testid="codrive-quick-toggle"]').getAttribute('data-state')`), 'on', 'composer exposes a separate quick pause control beside 共驾台');
  assert.equal(await evaluate(`document.querySelectorAll('.cdv-layer,.cdv-panel,[role="dialog"]').length`), 0, 'floating dialog must not exist before or after the refactor');
  await evaluate(`document.querySelector('.cdv-entry-btn').click()`);

  const opened = await evaluate(`JSON.stringify(window.__ui.openedCalls)`);
  assert.equal(opened, '[{"sessionId":"sess-ui","kind":"codrive","options":{"revealIfOpened":true}}]', 'shortcut opens the native sidebar tab');
  await evaluate(`window.__ui.showTab('sess-ui')`);
  await waitFor('native page shows the unique-main collaboration surface', () => evaluate(`!!document.querySelector('.cdv-page [data-testid="codrive-flow"]') && T.text().includes('决策方式：先询问用户') && T.text().includes('用一句话告诉共驾台') && !!document.querySelector('[data-testid="sidebar-quick-toggle"][data-state="on"]') && !!document.querySelector('[data-testid="new-session-advice"]')`));
  assert.equal(await evaluate(`!!document.querySelector('.cdv-layer,.cdv-panel,[role="dialog"]')`), false, 'no floating modal');
  assert.match(await evaluate(`T.text()`), /唯一主会话/);
  assert.equal((await apiState()).identity.role, 'main');

  // Native composer ⇄ collaboration page draft sync: edits in the real DSH
  // input appear here, edits here flow back through InputActions.setDraft.
  // Only plain text is shared; no automatic submission happens on sync.
  await waitFor('plugin shortcut is live and subscribed to the native session draft', () => evaluate(`!!document.querySelector('[data-testid="codrive-entry"]') && !!window.__ui.nativeInputs.get('sess-ui') && window.__ui.nativeInputs.get('sess-ui').listeners.size > 0`));
  await evaluate(`window.__ui.setNativeDraft('sess-ui', '原生输入框里先写的一句想法')`);
  await waitFor('native draft appears in the plugin composer verbatim', () => evaluate(`document.querySelector('[data-testid="utterance-input"]').value === '原生输入框里先写的一句想法'`));
  await evaluate(`T.set(document.querySelector('[data-testid="utterance-input"]'), '在共驾台里改过的一句想法')`);
  await waitFor('plugin edit flows back to the native DSH input', () => evaluate(`window.__ui.nativeInputs.get('sess-ui').state.draft === '在共驾台里改过的一句想法' && document.getElementById('native-input').textContent === '在共驾台里改过的一句想法'`));
  await evaluate(`T.set(document.querySelector('[data-testid="utterance-input"]'), '')`);
  await waitFor('clearing either side clears the shared draft without submitting', () => evaluate(`window.__ui.nativeInputs.get('sess-ui').state.draft === '' && document.getElementById('native-input').textContent === ''`));
  assert.equal(prompts.length, 0, 'draft sync alone never submits anything');

  // Semantic colour system: crimson marks settled/confirmed items, while
  // different record types are visibly distinct.
  const palette = await evaluate(`(() => {
    const css = [...document.querySelectorAll('style')].map((s) => s.textContent).join('\\n');
    return {
      certain: css.includes('--cdv-certain:#e5484d'),
      decisionRed: css.includes('.cdv-group[data-kind="decision"]') && css.includes('--kind-color:#f87171'),
      settingRed: css.includes('.cdv-settings-card[data-tone="red"]') && css.includes('var(--cdv-certain)'),
      verifiedRed: css.includes('.cdv-chip-certain') && css.includes('rgba(220,38,38,.26)'),
    };
  })()`);
  assert.deepEqual(palette, { certain: true, decisionRed: true, settingRed: true, verifiedRed: true });

  // Persistent, revocable policy: first widening needs explicit UI confirmation.
  await evaluate(`document.querySelector('[data-testid="policy-request-auto"]').click()`);
  await waitFor('widening confirmation appears', () => evaluate(`!!document.querySelector('[data-testid="policy-confirm"]') && T.text().includes('下一次沿用、不用重复确认')`));
  assert.equal((await apiState()).policy.mode, 'ask', 'opening confirmation does not mutate policy');
  await evaluate(`document.querySelector('[data-testid="policy-confirm-auto"]').click()`);
  await waitFor('confirmed policy persists in workspace', async () => (await apiState()).policy.mode === 'auto' && await evaluate(`document.querySelector('[data-testid="policy-mode"]').dataset.mode === 'auto' && !!document.querySelector('[data-testid="policy-ask"]')`));
  const confirmedAt = (await apiState()).policy.confirmedAt;
  assert.ok(confirmedAt);
  await evaluate(`document.querySelector('[data-testid="policy-ask"]').click()`);
  await waitFor('policy can always be changed back', async () => (await apiState()).policy.mode === 'ask' && await evaluate(`!!document.querySelector('[data-testid="policy-auto"]')`));
  assert.equal((await apiState()).policy.confirmedAt, confirmedAt, 'consent history survives switching back');
  await evaluate(`document.querySelector('[data-testid="policy-auto"]').click()`);
  await waitFor('one click re-widens without a repeat prompt', async () => (await apiState()).policy.mode === 'auto' && !(await evaluate(`!!document.querySelector('[data-testid="policy-confirm"]')`)));
  assert.equal((await apiState()).policy.confirmedAt, confirmedAt);

  const say = async (text) => {
    await evaluate(`T.set(document.querySelector('[data-testid="utterance-input"]'), ${JSON.stringify(text)})`);
    await waitFor('composer shows typed raw words', () => evaluate(`document.querySelector('[data-testid="utterance-input"]').value.length > 0`));
    await evaluate(`document.querySelector('[data-testid="utterance-send"]').click()`);
  };

  reachable = true;
  const promptsBefore = prompts.length;
  const idea1 = '把设置页主按钮改蓝，并补上验收截图。预算最多 998 元，这是用户原话。';
  await say(idea1);
  await waitFor('raw request is staged as editable analysis with the normalized constraint, not yet sent or persisted', async () => { const s = await apiState(); return prompts.length === promptsBefore && s.utterances.length === 0 && await evaluate(`!!document.querySelector('[data-testid="intake-preview"]') && document.querySelector('[data-testid="intake-goal"]').value.length > 0 && document.querySelector('[data-testid="intake-constraints"]').value === '限额：预算 ≤ 998 元' && document.querySelector('[data-testid="utterance-input"]').value.length > 0`); });
  // The user can edit the proposal before it becomes the confirmed request.
  await evaluate(`(() => { const el = document.querySelector('[data-testid="intake-goal"]'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(el, el.value + '（用户已修改）'); el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await waitFor('edited proposal stays local until confirmation', async () => { const s = await apiState(); return prompts.length === promptsBefore && s.utterances.length === 0 && await evaluate(`document.querySelector('[data-testid="intake-goal"]').value.endsWith('（用户已修改）')`); });
  await evaluate(`document.querySelector('[data-testid="intake-confirm"]').click()`);
  await waitFor('confirmed sidebar draft is recorded and submitted natively as raw words only', async () => { const s = await apiState(); return s.utterances.length === 1 && s.utterances[0].text === idea1 && prompts.length === promptsBefore && await evaluate(`document.querySelector('[data-testid="utterance-input"]').value === '' && window.__ui.openedCalls.filter((x) => x.submitted === 'sess-ui').length === 1 && window.__ui.openedCalls.filter((x) => x.submitted === 'sess-ui').at(-1).text === ${JSON.stringify(idea1)}`); });
  assert.equal(prompts.length, promptsBefore, 'no wrapped internal steer/queue message accompanies the human submission');
  assert.ok(subagentEvents.filter((e) => e.type === 'start').length === 0, 'sending raw words itself starts no router model');
  let st = await apiState();
  assert.equal(st.utterances[0].status, 'received', 'raw words were submitted through DSH, not via a separate plugin routing envelope');
  assert.equal(st.identity.role, 'main');

  // Main interprets the raw request into a versioned living design. The raw
  // journal is separate and untruncated; the UI shows the structured version.
  const design1 = { title: '设置页改蓝并留验收证据', goals: ['设置页主按钮改蓝', '交付可验收截图'], requirements: [
    { id: 'r-1', text: '设置页主按钮改蓝', kind: 'requirement', acceptance: '真实截图确认主按钮为蓝色', sources: ['u-1'] },
    { text: '预算不超过 998 元', kind: 'constraint', sources: ['u-1'] },
  ], unknowns: ['尚未确认浏览器版本'] };
  let out = await tool('codrive_spec', { action: 'save', ...design1, parentVersion: null, changeKind: 'initial', changeSummary: '从用户原话整理首版', sourceUtteranceIds: ['u-1'] }, 'sess-ui');
  assert.match(out, /spec-v1/);
  await waitFor('design tab reflects first version', async () => (await apiState()).design.current.id === 'spec-v1' && await (async () => { await evaluate(`T.click('活设计', T.panel())`); return evaluate(`!!document.querySelector('[data-testid="design-current"]')`); })());
  await waitFor('living design text rendered', () => evaluate(`document.querySelector('[data-testid="design-current"]').textContent.includes('设置页改蓝并留验收证据') && !!document.querySelector('[data-testid="design-req-r-1"]') && T.text().includes('真实截图确认主按钮为蓝色')`));

  // Main now dispatches a real (contract-faked) child with only its slice.
  out = await tool('codrive_dispatch', { utteranceId: 'u-1', action: 'create', title: '设置页按钮改蓝', brief: '只修改设置页主按钮颜色为 #2563eb，并补充验收截图。', acceptance: '真实截图确认主按钮为蓝色', requirementIds: ['r-1'], priority: 2 }, 'sess-ui');
  assert.match(out, /已创建 l-1/);
  await waitFor('child starts through real runtime contract', async () => { const s = await apiState(); return s.lanes.length === 1 && s.lanes[0].status === 'running' && !!s.lanes[0].ownerSessionId; });
  st = await apiState();
  const firstChild = subagentRuntime.activations.get(st.lanes[0].ownerSessionId);
  assert.ok(firstChild, 'runtime activation exists');
  assert.ok(firstChild.prompt.includes('改蓝') && firstChild.prompt.includes('#2563eb'), 'worker gets its scoped brief');
  assert.equal(firstChild.prompt.includes('998'), false, 'worker does not receive unrelated raw budget or full history');
  await evaluate(`T.click('协作台', T.panel())`);
  await waitFor('collab card shows scoped worker, P2, binding and explanation', () => evaluate(`(() => { const l = document.querySelector('[data-testid="lane-l-1"]'); const w = document.querySelector('[data-testid="lane-why-l-1"]'); return !!l && l.dataset.status === 'running' && l.textContent.includes('设置页按钮改蓝') && l.textContent.includes('P2') && l.textContent.includes('spec-v1') && l.textContent.includes('r-1') && !!w && w.dataset.code === 'running'; })()`));

  // Worker can write its own bounded handoff; it cannot self-accept.
  const childId = st.lanes[0].ownerSessionId;
  out = await tool('codrive_lane', { action: 'checkpoint', summary: '按钮颜色已实现并补充截图脚本', verified: '组件测试 3/3 通过', open: '需主会话看真实截图', next: '等待主会话验收' }, childId);
  assert.match(out, /交接点 v1/);
  assert.match(await tool('codrive_verify', { laneId: 'l-1', verdict: 'accepted', summary: '子会话自称完成', evidence: '无' }, childId), /只由唯一主会话|主会话/);
  assert.equal((await apiState()).lanes[0].verificationStatus, 'pending', 'worker cannot accept itself');
  await waitFor('UI shows checkpoint while task still pending verification', async () => (await apiState()).lanes[0].checkpoint?.revision === 1 && await evaluate(`!!document.querySelector('[data-testid="lane-checkpoint-l-1"]') && T.text().includes('组件测试 3/3 通过') && T.text().includes('待主会话验收')`));

  // Completion is only a self report until the main verifies with evidence.
  subagentRuntime.finish(childId, 'completed', '实现完成：主按钮 #2563eb，附截图 screenshot.png。');
  await waitFor('finished worker becomes done but not accepted', async () => { const s = await apiState(); return s.lanes[0].status === 'done' && s.lanes[0].verificationStatus === 'pending' && s.lanes[0].lastOutput.includes('screenshot.png'); });
  await waitFor('UI labels completion as self-reported, not accepted', () => evaluate(`(() => { const l = document.querySelector('[data-testid="lane-l-1"]'); return !!l && l.dataset.status === 'done' && !document.querySelector('[data-testid="lane-verified-l-1"]') && l.textContent.includes('自报结果（待主会话验收）'); })()`));
  assert.equal(await evaluate(`localStorage.getItem('codrive.activeTab.v1:sess-ui')`), 'flow', 'active tab is persisted across plugin hot reloads');
  await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'C',altKey:true,shiftKey:true,bubbles:true}))`);
  await waitFor('Alt+Shift+C folds detailed task evidence without touching data', async () => (await apiState()).lanes[0].verificationStatus === 'pending' && evaluate(`document.querySelector('.cdv-page').dataset.compact === 'true' && !!document.querySelector('[data-testid="lane-checkpoint-l-1"]') && getComputedStyle(document.querySelector('[data-testid="lane-checkpoint-l-1"]')).display === 'none'`));
  await evaluate(`document.querySelector('[data-testid="codrive-compact-toggle"]').click()`);
  await waitFor('compact toggle expands all details again', () => evaluate(`document.querySelector('.cdv-page').dataset.compact === 'false' && getComputedStyle(document.querySelector('[data-testid="lane-checkpoint-l-1"]')).display !== 'none'`));
  assert.ok(await evaluate(`!!document.querySelector('[data-testid="translate-l-1"]')`), 'on-demand translate control keeps original output and is not automatic');
  const realFetchForTranslate = globalThis.fetch;
  globalThis.fetch = async (url, options) => String(url).includes('translate.googleapis.com') ? new Response(JSON.stringify([[['机器翻译：实现完成，主按钮已改蓝。', '实现完成']], null, 'en']), { status: 200, headers: { 'content-type': 'application/json' } }) : realFetchForTranslate(url, options);
  try {
    await evaluate(`document.querySelector('[data-testid="translate-l-1"]').click()`);
    await waitFor('translation appears only after click, labelled machine translation and original stays intact', () => evaluate(`(() => { const l = document.querySelector('[data-testid="lane-l-1"]'); const tr = document.querySelector('[data-testid="translation-l-1"]'); return !!tr && tr.textContent.includes('机器翻译') && tr.textContent.includes('可能不准确') && tr.textContent.includes('机器翻译：实现完成') && l.querySelector('.cdv-lane-output').textContent.includes('实现完成：主按钮 #2563eb'); })()`));
  } finally { globalThis.fetch = realFetchForTranslate; }
  out = await tool('codrive_verify', { laneId: 'l-1', verdict: 'accepted', summary: '按钮色值与截图符合 r-1', evidence: '检查 screenshot.png；组件测试 3/3 通过' }, 'sess-ui');
  assert.match(out, /验收通过/);
  await waitFor('main acceptance is recorded and surfaced', async () => { const s = await apiState(); return s.lanes[0].verificationStatus === 'accepted' && await evaluate(`!!document.querySelector('[data-testid="lane-verified-l-1"]') && T.text().includes('已验收结果') && T.text().includes('检查 screenshot.png')`); });
  const verifiedStyle = await evaluate(`(() => { const chip = document.querySelector('[data-testid="lane-verified-l-1"]'); return { chipClass: chip.className, chipColor: getComputedStyle(chip).color }; })()`);
  assert.match(verifiedStyle.chipClass, /cdv-chip-certain/, 'main-verified outcome uses the crimson certain style');
  assert.equal(verifiedStyle.chipColor, 'rgb(254, 202, 202)');
  assert.equal((await rpc('add_entry', { sessionId: 'sess-ui', kind: 'decision', text: '确认采用红色标记已定事项' })).status, 200);
  assert.equal((await rpc('add_entry', { sessionId: 'sess-ui', kind: 'constraint', text: '不要改动其他项目目录' })).status, 200);
  await evaluate(`T.click('共享简报', T.panel())`);
  await waitFor('brief tab exposes distinct colour accents for confirmed versus constraint records', () => evaluate(`!!document.querySelector('.cdv-group[data-kind="decision"]') && !!document.querySelector('.cdv-group[data-kind="constraint"]') && !!document.querySelector('.cdv-entry[data-kind="decision"]')`));
  const colors = await evaluate(`(() => {
    const confirmed = document.querySelector('.cdv-group[data-kind="decision"]');
    const pending = document.querySelector('.cdv-group[data-kind="constraint"]');
    return {
      decisionBorder: confirmed ? getComputedStyle(confirmed).borderLeftColor : '',
      constraintBorder: pending ? getComputedStyle(pending).borderLeftColor : '',
    };
  })()`);
  assert.equal(colors.decisionBorder, 'rgb(248, 113, 113)', 'settled decisions have a red accent');
  assert.equal(colors.constraintBorder, 'rgb(167, 139, 250)', 'constraints remain visually distinct from red decisions');
  await evaluate(`T.click('协作台', T.panel())`);
  await waitFor('collaboration composer returns for subsequent raw corrections', () => evaluate(`!!document.querySelector('[data-testid="utterance-input"]')`));

  // A correction is kept as new raw words; main revises design as a new
  // immutable version. The old acceptance against changed r-1 becomes stale.
  const idea2 = '刚才颜色太冷了，改为暖蓝；不要动其他页面。';
  const promptsBeforeCorrection = prompts.length;
  await say(idea2);
  await waitFor('correction preview is editable before delivery', async () => { const s = await apiState(); return s.utterances.length === 1 && prompts.length === promptsBeforeCorrection && await evaluate(`!!document.querySelector('[data-testid="intake-preview"]')`); });
  await evaluate(`document.querySelector('[data-testid="intake-confirm"]').click()`);
  await waitFor('correction is appended verbatim and submitted natively as raw words only', async () => { const s = await apiState(); return s.utterances.length === 2 && s.utterances[1].text === idea2 && prompts.length === promptsBeforeCorrection && await evaluate(`window.__ui.openedCalls.filter((x) => x.submitted === 'sess-ui').length === 2 && window.__ui.openedCalls.filter((x) => x.submitted === 'sess-ui').at(-1).text === ${JSON.stringify(idea2)}`); });
  assert.equal((await apiState()).utterances[0].text, idea1, 'older raw words are never rewritten');
  const design2 = { ...design1, title: '设置页改暖蓝并留验收证据', requirements: [
    { id: 'r-1', text: '设置页主按钮改为暖蓝', kind: 'requirement', acceptance: '真实截图确认主按钮为暖蓝', sources: ['u-2'] },
    { id: 'r-2', text: '预算不超过 998 元', kind: 'constraint', sources: ['u-1'] },
  ] };
  out = await tool('codrive_spec', { action: 'save', ...design2, parentVersion: 'spec-v1', changeKind: 'correct', changeSummary: '按用户纠错改暖蓝，旧验收失效', sourceUtteranceIds: ['u-2'] }, 'sess-ui');
  assert.match(out, /spec-v2/);
  assert.match(out, /旧验收已失效/);
  await waitFor('UI marks previous acceptance stale after design revision', async () => { const s = await apiState(); return s.design.current.id === 'spec-v2' && s.lanes[0].verificationStatus === 'stale' && await evaluate(`!!document.querySelector('[data-testid="lane-stale-l-1"]') && T.text().includes('设计已变更 · 待复核') && !document.querySelector('[data-testid="lane-verified-l-1"]')`); });

  // Design history is visible to the human and restore creates a NEW version;
  // it never erases the correction or silently flips the accepted result back.
  await evaluate(`T.click('活设计', T.panel())`);
  await waitFor('design tab lists both immutable versions and tombstones', () => evaluate(`!!document.querySelector('[data-testid="design-current"]') && document.querySelector('[data-testid="design-current"]').textContent.includes('spec-v2') && T.text().includes('spec-v1') && !!document.querySelector('[data-testid="restore-design-spec-v1"]')`));
  await evaluate(`document.querySelector('[data-testid="restore-design-spec-v1"]').click()`);
  await waitFor('restore becomes spec-v3 and keeps the revision history', async () => { const s = await apiState(); return s.design.current.id === 'spec-v3' && s.design.versions.length === 3 && s.utterances.length === 2 && s.utterances[1].text === idea2 && await evaluate(`document.querySelector('[data-testid="design-current"]').textContent.includes('spec-v3') && T.text().includes('恢复')`); });
  st = await apiState();
  assert.equal(st.lanes[0].verificationStatus, 'stale', 'restoring changed requirements requires re-verification');

  // Exclusive ownership is visible and actionable: another top-level session
  // in the same workspace gets a read-only page, and only explicit human-style
  // takeover changes the binding. Switching to another workspace never leaks.
  await evaluate(`window.__ui.showTab('sess-worker')`);
  const siblingState = await apiStateFor('sess-worker');
  if (siblingState.identity.role === 'main') throw new Error(`sibling unexpectedly got main identity; primary=${JSON.stringify(siblingState.primary || siblingState.identity.primary)}`);
  await waitFor('other top-level session is visibly read-only', () => evaluate(`!!document.querySelector('[data-testid="primary-readonly"]') && !!document.querySelector('[data-testid="claim-primary"]')`));
  await evaluate(`T.click('协作台', T.panel())`);
  await waitFor('read-only session cannot submit a request', () => evaluate(`!!document.querySelector('[data-testid="utterance-input"]') && document.querySelector('[data-testid="utterance-input"]').disabled`));
  assert.match(await evaluate(`document.querySelector('[data-testid="primary-readonly"]').textContent`), /已有唯一主会话/);
  assert.equal((await apiState()).identity.role, 'main', 'apiState still asks as original main sess-ui');
  await evaluate(`document.querySelector('[data-testid="claim-primary"]').click()`);
  await waitFor('explicit takeover changes primary while preserving history', async () => { const r = await rpc('state', { sessionId: 'sess-worker' }); return r.status === 200 && r.json.state.identity.role === 'main' && r.json.state.primary.sessionId === 'sess-worker' && r.json.state.utterances.length === 2 && r.json.state.design.versions.length === 3 && await evaluate(`!document.querySelector('[data-testid="primary-readonly"]')`); });
  await evaluate(`window.__ui.showTab('sess-ui')`);
  await waitFor('original session is now the read-only one', () => evaluate(`!!document.querySelector('[data-testid="primary-readonly"]')`));
  await evaluate(`document.querySelector('[data-testid="claim-primary"]').click()`);
  await waitFor('original main explicitly takes back coordination', async () => { const r = await rpc('state', { sessionId: 'sess-ui' }); return r.json.state.identity.role === 'main' && r.json.state.primary.sessionId === 'sess-ui' && await evaluate(`!document.querySelector('[data-testid="primary-readonly"]') && !!document.querySelector('[data-testid="utterance-input"]')`); });
  await evaluate(`window.__ui.showTab('sess-b')`);
  await waitFor('beta workspace starts as its own clean main', () => evaluate(`!!document.querySelector('[data-testid="utterance-input"]') && T.text().includes('/ beta') && !T.text().includes('设置页改蓝') && !T.text().includes('998')`));
  const beta = await apiStateFor('sess-b');
  assert.equal(beta.identity.role, 'main');
  assert.equal(beta.utterances.length, 0);
  assert.equal(beta.design.versions.length, 0);
  assert.equal(beta.lanes.length, 0);
  await evaluate(`window.__ui.showTab('sess-ui')`);
  await waitFor('alpha returns with its own durable history', () => evaluate(`!!document.querySelector('[data-testid="lane-l-1"]') && T.text().includes('设置页按钮改蓝') && T.text().includes('998 元') && !T.text().includes('beta')`));

  // Every tab exposes independent, persistent content folds. Unlike the old
  // whole-page switch, hiding one section must leave the other sections of
  // that same tab mounted and readable. Folding is local preference only and
  // must never mutate collaboration data.
  await tool('codrive_ask', { action: 'ask', question: '折叠验证：待决问题', options: ['甲方案', '乙方案'] }, 'sess-ui');
  await tool('codrive_ask', { action: 'ask', question: '折叠验证：已自动放行', options: ['采用', '不采用'], recommended: '采用' }, 'sess-ui');
  await waitFor('fold fixture has both an open and an auto-answered closed question', async () => { const qs = (await apiState()).questions; return qs.some((q) => q.status === 'open' && q.question.includes('折叠验证：待决问题')) && qs.some((q) => q.status === 'answered' && q.question.includes('折叠验证：已自动放行')); });
  const beforeFoldMutations = JSON.stringify(await apiState());
  await evaluate(`T.click('活设计', T.panel())`);
  await waitFor('design exposes separate folds for each content block', () => evaluate(`!!document.querySelector('[data-testid="design-folds"]') && ['summary','goals','requirements','versions'].every((id)=>!!document.querySelector('[data-testid="design-fold-'+id+'"]')) && !document.querySelector('[data-testid^="page-fold-"]')`));
  await evaluate(`document.querySelector('[data-testid="design-fold-goals"]').click()`);
  await waitFor('folding design goals does not fold summary, requirements or versions', () => evaluate(`(() => { const b=document.querySelector('[data-testid="design-fold-goals"]'); const s=document.querySelector('[data-testid="design-section-goals"]'); return b.dataset.folded==='true' && b.getAttribute('aria-expanded')==='false' && s.dataset.folded==='true' && s.childElementCount===0 && document.querySelector('[data-testid="design-section-summary"]').textContent.includes('spec-v3') && document.querySelector('[data-testid="design-section-requirements"]').childElementCount>0 && document.querySelector('[data-testid="design-section-versions"]').childElementCount>0; })()`));
  await evaluate(`document.querySelector('[data-testid="design-fold-goals"]').click()`);
  await waitFor('design goals expand again with original content', () => evaluate(`document.querySelector('[data-testid="design-section-goals"]').textContent.includes('设置页主按钮') || document.querySelector('[data-testid="design-section-goals"]').textContent.includes('目标')`));
  await evaluate(`document.querySelector('[data-testid="design-fold-versions"]').click()`);
  await waitFor('design version history can be folded independently', () => evaluate(`document.querySelector('[data-testid="design-section-versions"]').childElementCount===0 && document.querySelector('[data-testid="design-section-requirements"]').childElementCount>0`));
  await evaluate(`T.click('共享简报', T.panel())`);
  await waitFor('brief exposes separate folds for goal, each consensus kind, add and activity', () => evaluate(`['goal','kind-decision','kind-constraint','add','activity'].every((id)=>!!document.querySelector('[data-testid="brief-fold-'+id+'"]'))`));
  await waitFor('workspace goal is visibly distinguished from the current task and steps', () => evaluate(`document.querySelector('[data-testid="goal-title"]').textContent === '工作区长期目标' && document.querySelector('[data-testid="goal-help"]').textContent.includes('不随每条消息更新') && document.querySelector('[data-testid="goal-help"]').textContent.includes('任务进度')`));
  await evaluate(`document.querySelector('[data-testid="brief-fold-kind-decision"]').click()`);
  await waitFor('folding decided items leaves constraints, add box and activity visible', () => evaluate(`(() => { const off=document.querySelector('[data-testid="brief-section-kind-decision"]'); const con=document.querySelector('[data-testid="brief-section-kind-constraint"]'); const add=document.querySelector('[data-testid="brief-section-add"]'); const act=document.querySelector('[data-testid="brief-section-activity"]'); return document.querySelector('[data-testid="brief-fold-kind-decision"]').dataset.folded==='true' && off.childElementCount===0 && con.textContent.includes('不要改动其他项目目录') && add.childElementCount>0 && act.textContent.includes('最近动态'); })()`));
  await evaluate(`document.querySelector('[data-testid="brief-fold-add"]').click()`);
  await waitFor('add-consensus area folds alone without hiding other brief blocks', () => evaluate(`document.querySelector('[data-testid="brief-section-add"]').childElementCount===0 && document.querySelector('[data-testid="brief-section-kind-constraint"]').textContent.includes('不要改动其他项目目录') && document.querySelector('[data-testid="brief-section-goal"]').childElementCount>0`));
  await evaluate(`document.querySelector('[data-testid="brief-fold-activity"]').click()`);
  await waitFor('recent activity folds alone without hiding consensus groups', () => evaluate(`document.querySelector('[data-testid="brief-section-activity"]').childElementCount===0 && document.querySelector('[data-testid="brief-section-kind-constraint"]').childElementCount>0 && document.querySelector('[data-testid="brief-section-add"]').childElementCount===0`));
  await evaluate(`T.click('活设计', T.panel())`);
  await waitFor('section fold preferences persist across tab remounts', () => evaluate(`document.querySelector('[data-testid="design-fold-versions"]').dataset.folded==='true' && document.querySelector('[data-testid="design-section-versions"]').childElementCount===0`));
  await evaluate(`document.querySelector('[data-testid="design-fold-versions"]').click()`);
  await waitFor('version history reopens after tab remount', () => evaluate(`document.querySelector('[data-testid="design-section-versions"]').childElementCount>0 && document.querySelector('[data-testid="design-section-versions"]').textContent.includes('spec-v1')`));
  await evaluate(`T.click('决策收件箱', T.panel())`);
  await waitFor('inbox exposes separate folds for pending and finished questions', () => evaluate(`!!document.querySelector('[data-testid="inbox-fold-open"]') && !!document.querySelector('[data-testid="inbox-fold-closed"]') && !!document.querySelector('.cdv-qcard')`));
  await evaluate(`document.querySelector('[data-testid="inbox-fold-open"]').click()`);
  await waitFor('folding pending questions leaves finished history readable', () => evaluate(`document.querySelector('[data-testid="inbox-section-open"]').childElementCount===0 && !document.querySelector('.cdv-qcard') && document.querySelector('[data-testid="inbox-section-closed"]').textContent.includes('折叠验证：已自动放行')`));
  await evaluate(`document.querySelector('[data-testid="inbox-fold-open"]').click()`);
  await waitFor('pending questions reopen with their answer controls intact', () => evaluate(`!!document.querySelector('.cdv-qcard') && document.querySelector('.cdv-qcard').textContent.includes('折叠验证：待决问题') && document.querySelector('[data-testid="inbox-section-closed"]').childElementCount>0`));
  await evaluate(`document.querySelector('[data-testid="inbox-fold-closed"]').click()`);
  await waitFor('finished questions fold without hiding the pending card', () => evaluate(`document.querySelector('[data-testid="inbox-section-closed"]').childElementCount===0 && document.querySelector('.cdv-qcard').textContent.includes('折叠验证：待决问题')`));
  await evaluate(`T.click('协作台', T.panel())`);
  await waitFor('collaboration columns remain independently foldable as before', () => evaluate(`!!document.querySelector('[data-testid="column-folds"]') && ['policy','compose','tasks','utterances'].every((id)=>!!document.querySelector('[data-testid="fold-'+id+'"]'))`));
  await evaluate(`document.querySelector('[data-testid="fold-policy"]').click()`);
  await waitFor('folding collaboration policy leaves task cards visible', () => evaluate(`document.querySelector('[data-testid="policy-mode"]').style.display==='none' && !!document.querySelector('[data-testid="lane-l-1"]')`));
  await evaluate(`document.querySelector('[data-testid="fold-policy"]').click()`);
  await waitFor('collaboration policy reopens', () => evaluate(`document.querySelector('[data-testid="policy-mode"]').style.display!=='none'`));
  assert.equal(JSON.stringify(await apiState()), beforeFoldMutations, 'local section folding never mutates framework data');

  const screenshot = process.env.UI_SMOKE_SCREENSHOT;
  if (screenshot) {
    const shot = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    mkdirSync(dirname(screenshot), { recursive: true });
    writeFileSync(screenshot, Buffer.from(shot.data, 'base64'));
  }

  // Dedicated native settings section: one global enable switch, current
  // session's preference controls, real folder detection and explicit reset.
  await evaluate(`window.__ui.mountSettings()`);
  await waitFor('native settings section renders the enable switch, policy and real session folder', () => evaluate(`(() => { const root = document.querySelector('[data-testid="codrive-settings"]'); if (!root || !document.querySelector('[data-testid="settings-enabled"]')) return false; const text = root.textContent; return root.dataset.enabled === 'true' && text.includes('启用共驾台') && text.includes('决策方式') && text.includes('不建议手动修改') && document.querySelector('[data-testid="settings-detected-workspace"]').textContent.toLowerCase().endsWith('alpha'); })()`));
  await waitFor('settings shows the automatic update result and links to the release', () => evaluate(`(() => { const card = document.querySelector('[data-testid="settings-update"]'); if (!card || card.dataset.status !== 'available') return false; return card.textContent.includes('发现新版本 v${SMOKE_LATEST}') && card.textContent.includes('当前 v${SMOKE_CURRENT}') && card.textContent.includes('每 6 小时（默认）') && document.querySelector('[data-testid="settings-update-release"]').getAttribute('href') === 'https://github.com/Read-More-Books/dsh-codrive/releases/tag/v${SMOKE_LATEST}' && document.querySelector('[data-testid="settings-update-repo"]').getAttribute('href') === 'https://github.com/Read-More-Books/dsh-codrive'; })()`));
  if (updateChecks !== 1) throw new Error(`expected one automatic update check, got ${updateChecks}`);
  await waitFor('sidebar and settings both show the update reminder with a working release link', () => evaluate(`(() => { const bar = document.querySelector('[data-testid="sidebar-update-available"]'); const top = document.querySelector('[data-testid="settings-update-reminder"]'); if (!bar || !top) return false; const want = 'https://github.com/Read-More-Books/dsh-codrive/releases/tag/v${SMOKE_LATEST}'; return bar.textContent.includes('发现共驾台新版本 v${SMOKE_LATEST}') && bar.textContent.includes('当前 v${SMOKE_CURRENT}') && top.textContent.includes('发现共驾台新版本 v${SMOKE_LATEST}') && top.textContent.includes('当前 v${SMOKE_CURRENT}') && document.querySelector('[data-testid="sidebar-update-release"]').getAttribute('href') === want && document.querySelector('[data-testid="settings-update-reminder-release"]').getAttribute('href') === want; })()`));
  await evaluate(`document.querySelector('[data-testid="sidebar-update-check"]').click()`);
  await waitFor('sidebar manual check bypasses the cached result and refreshes both surfaces', async () => { return updateChecks === 2 && await evaluate(`document.querySelector('[data-testid="sidebar-update-check"]') && !document.querySelector('[data-testid="sidebar-update-check"]').disabled && document.querySelector('[data-testid="settings-update"]').dataset.status === 'available' && !!document.querySelector('[data-testid="settings-update-reminder"]')`); });
  await evaluate(`document.querySelector('[data-testid="settings-update-check"]').click()`);
  await waitFor('settings manual check bypasses the cached result and refreshes both surfaces', async () => { return updateChecks === 3 && await evaluate(`document.querySelector('[data-testid="settings-update"]').dataset.status === 'available' && !document.querySelector('[data-testid="settings-update-check"]').disabled && !document.querySelector('[data-testid="sidebar-update-check"]').disabled`); });
  const intervalOptions = await evaluate(`(() => { const s = document.querySelector('[data-testid="settings-update-interval-select"]'); return s ? [...s.options].map((o) => ({ value: o.value, label: o.textContent })) : []; })()`);
  assert.deepEqual(intervalOptions.map((o) => o.value), ['30', '60', '180', '360', '720', '1440']);
  assert.deepEqual(intervalOptions.map((o) => o.label), ['每 30 分钟', '每小时', '每 3 小时', '每 6 小时（默认）', '每 12 小时', '每天']);
  assert.equal(await evaluate(`document.querySelector('[data-testid="settings-update-interval-select"]').value`), '360', 'default interval is selected from server options');
  await evaluate(`(() => { const s = document.querySelector('[data-testid="settings-update-interval-select"]'); s.value = '30'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await waitFor('chosen automatic update interval is saved on the host and acknowledged', async () => { const r = await rpc('settings', { sessionId: 'sess-ui' }); return r.json.settings.updateCheckMinutes === 30 && await evaluate(`document.querySelector('[data-testid="settings-update-interval-select"]').value === '30' && document.body.innerText.includes('自动检查更新已改为「每 30 分钟」')`); });
  assert.equal((await rpc('set_settings', { updateCheckMinutes: 7 })).status, 400, 'arbitrary update interval is rejected by host');
  assert.equal((await rpc('settings', { sessionId: 'sess-ui' })).json.settings.updateCheckMinutes, 30, 'rejected interval leaves the saved choice intact');
  const settingsText = await evaluate(`document.querySelector('[data-testid="codrive-settings"]').textContent`);
  assert.doesNotMatch(settingsText, /我/, 'dedicated settings copy avoids first-person wording');
  assert.match(settingsText, /工作区对应“用户创建当前会话时所在的文件夹”/);
  assert.match(settingsText, /先新建会话，再启用共驾台/, 'settings recommend a fresh session before enabling');
  const autoLook = await evaluate(`(() => { const card = [...document.querySelectorAll('[data-testid="codrive-settings"] .cdv-settings-card')].find((el) => el.textContent.includes('决策方式')); const chosen = document.querySelector('[data-testid="settings-policy-auto"]'); const other = document.querySelector('[data-testid="settings-policy-ask"]'); return { tone: card.dataset.tone, border: getComputedStyle(card).borderLeftColor, chosen: chosen.getAttribute('aria-pressed'), chosenBg: getComputedStyle(chosen).backgroundImage, chosenTone: chosen.getAttribute('data-tone'), other: other.getAttribute('aria-pressed'), otherBg: getComputedStyle(other).backgroundImage, otherOpacity: getComputedStyle(other).opacity }; })()`);
  assert.equal(autoLook.tone, 'green', 'auto approval uses the same green semantic tone as the sidebar');
  assert.equal(autoLook.border, 'rgb(16, 185, 129)');
  assert.equal(autoLook.chosen, 'true');
  assert.equal(autoLook.chosenTone, null, 'selected auto approval is no longer marked as an error/red action');
  assert.match(autoLook.chosenBg, /gradient/, 'selected auto approval is filled and clearly highlighted');
  assert.equal(autoLook.other, 'false');
  assert.notEqual(autoLook.otherBg, autoLook.chosenBg, 'unselected option stays distinct and is not the highlighted state');
  assert.equal(autoLook.otherOpacity, '1', 'unselected option is not dimmed to look disabled');
  assert.equal((await rpc('set_settings', { sessionId: 'sess-ui', eventLimit: 1000 })).status, 400, 'arbitrary activity count is rejected by host');
  await evaluate(`(() => { const s = document.querySelector('[data-testid="settings-event-limit-select"]'); s.value = '20'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await waitFor('recent-activity count is chosen from bounded values, saved and acknowledged', async () => { const r = await rpc('settings', { sessionId: 'sess-ui' }); return r.json.settings.eventLimit === 20 && await evaluate(`document.querySelector('[data-testid="settings-event-limit-select"]').value === '20' && document.body.innerText.includes('立即生效') && document.body.innerText.includes('下次打开共驾台仍沿用')`); });
  const shotSettings = process.env.UI_SMOKE_SETTINGS_SCREENSHOT;
  if (shotSettings) {
    const shot = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    mkdirSync(dirname(shotSettings), { recursive: true });
    writeFileSync(shotSettings, Buffer.from(shot.data, 'base64'));
  }

  // Global disable is real: server state flips, shortcut disappears, tools stop,
  // and records remain intact. Re-enable brings everything back.
  const rawBeforeDisable = (await apiState()).journal.rawCount;
  await evaluate(`document.querySelector('[data-testid="settings-enabled"]').click()`);
  await waitFor('settings switch persists disabled and hides composer shortcut', async () => { const r = await rpc('settings', { sessionId: 'sess-ui' }); return r.json.settings && r.json.settings.enabled === false && await evaluate(`document.querySelector('[data-testid="codrive-settings"]').dataset.enabled === 'false' && !document.querySelector('[data-testid="codrive-entry"]') && !!document.querySelector('[data-testid="plugin-disabled"]') && !document.querySelector('[data-testid="utterance-input"]') && document.querySelector('[data-testid="codrive-quick-toggle"]').dataset.state === 'off' && document.querySelector('[data-testid="sidebar-quick-toggle"]').dataset.state === 'off'`); });
  assert.match(await tool('codrive_brief', { action: 'read' }, 'sess-ui'), /已.*停用|未启用/, 'tools return disabled message');
  assert.equal((await apiState()).journal.rawCount, rawBeforeDisable, 'disabling never deletes records');
  assert.match(await evaluate(`document.querySelector('[data-testid="codrive-settings"]').textContent`), /已停用/);
  await evaluate(`document.querySelector('[data-testid="settings-enabled"]').click()`);
  await waitFor('settings switch re-enables shortcut and collaboration immediately', async () => { const r = await rpc('settings', { sessionId: 'sess-ui' }); return r.json.settings && r.json.settings.enabled === true && await evaluate(`document.querySelector('[data-testid="codrive-settings"]').dataset.enabled === 'true' && !!document.querySelector('[data-testid="codrive-entry"]') && !!document.querySelector('[data-testid="utterance-input"]') && !document.querySelector('[data-testid="utterance-input"]').disabled`); });

  // The same persistent policy can be changed from settings. Consent already
  // granted is reused without nagging again; reverting to asking always works.
  assert.equal((await apiState()).policy.mode, 'auto');
  await evaluate(`document.querySelector('[data-testid="settings-policy-ask"]').click()`);
  await waitFor('settings can restore ask mode', async () => (await apiState()).policy.mode === 'ask' && await evaluate(`document.querySelector('[data-testid="settings-policy-ask"]').getAttribute('aria-pressed') === 'true' && document.querySelector('[data-testid="settings-policy-auto"]').getAttribute('aria-pressed') === 'false' && !document.querySelector('[data-testid="settings-policy-auto"]').hasAttribute('data-tone')`));
  await evaluate(`document.querySelector('[data-testid="settings-policy-auto"]').click()`);
  await waitFor('settings reuses remembered consent without a second prompt', async () => (await apiState()).policy.mode === 'auto' && await evaluate(`!document.querySelector('[data-testid="settings-confirm-auto"]') && document.querySelector('[data-testid="settings-policy-auto"]').getAttribute('aria-pressed') === 'true' && document.querySelector('[data-testid="settings-policy-auto"]').dataset.tone === undefined`));

  // Ephemeral per-session quick pause: visible beside both entrances, does
  // not touch global settings or the saved workspace, and stops interception.
  const pausedBefore = await apiState();
  const nativeDraftBeforePause = await evaluate(`window.__ui.nativeInputs.get('sess-ui').state.draft`);
  await evaluate(`window.__ui.setNativeDraft('sess-ui', '暂停前保留的原生草稿')`);
  await waitFor('draft is shared before pausing', () => evaluate(`document.querySelector('[data-testid="utterance-input"]').value === '暂停前保留的原生草稿'`));
  await evaluate(`document.querySelector('[data-testid="codrive-quick-toggle"]').click()`);
  await waitFor('composer quick pause switches both entrances immediately', async () => { const r = await rpc('settings', { sessionId: 'sess-ui' }); return r.json.settings.paused === true && r.json.settings.enabled === true && await evaluate(`document.querySelector('[data-testid="codrive-quick-toggle"]').dataset.state === 'paused' && document.querySelector('[data-testid="sidebar-quick-toggle"]').dataset.state === 'paused' && !!document.querySelector('[data-testid="session-paused"]') && !!document.querySelector('[data-testid="session-paused-resume"]') && !document.querySelector('[data-testid="codrive-entry"]') && document.querySelector('[data-testid="codrive-quick-toggle"]').textContent.includes('恢复共驾台')`); });
  assert.match(await tool('codrive_brief', { action: 'read' }, 'sess-ui'), /暂时关闭/);
  const pausedAfter = await apiState();
  assert.equal(pausedAfter.policy.mode, pausedBefore.policy.mode);
  assert.equal(pausedAfter.design.currentId, pausedBefore.design.currentId);
  assert.equal(pausedAfter.lanes.length, pausedBefore.lanes.length);
  assert.equal(pausedAfter.utteringCount ?? pausedAfter.utterances.length, pausedBefore.utteringCount ?? pausedBefore.utterances.length);
  assert.equal(await evaluate(`window.__ui.nativeInputs.get('sess-ui').state.draft`), '暂停前保留的原生草稿', 'pausing leaves the native draft alone');
  assert.equal((await rpc('set_goal', { sessionId: 'sess-ui', text: '暂停期间不写入' })).status, 409);
  await evaluate(`document.querySelector('[data-testid="sidebar-quick-toggle"]').click()`);
  await waitFor('sidebar quick resume restores both entrances and keeps the draft/history', async () => { const r = await rpc('settings', { sessionId: 'sess-ui' }); return r.json.settings.paused === false && r.json.settings.enabled === true && await evaluate(`document.querySelector('[data-testid="codrive-quick-toggle"]').dataset.state === 'on' && document.querySelector('[data-testid="sidebar-quick-toggle"]').dataset.state === 'on' && !!document.querySelector('[data-testid="codrive-entry"]') && !!document.querySelector('[data-testid="utterance-input"]') && document.querySelector('[data-testid="utterance-input"]').value === '暂停前保留的原生草稿' && !document.querySelector('[data-testid="session-paused"]')`); });
  assert.equal((await apiState()).design.currentId, pausedBefore.design.currentId);
  assert.equal((await apiState()).policy.mode, 'auto');
  assert.doesNotMatch(await tool('codrive_brief', { action: 'read' }, 'sess-ui'), /暂时关闭/);
  assert.match(await tool('codrive_brief', { action: 'read' }, 'sess-ui'), /决策方式/, 'resumed session receives normal collaboration tools again');
  if (nativeDraftBeforePause !== '暂停前保留的原生草稿') await evaluate(`T.set(document.querySelector('[data-testid="utterance-input"]'), ${JSON.stringify(nativeDraftBeforePause)})`);

  // Workspace is the actual folder of the current session. An explicit manual
  // override is reversible, and child sessions cannot change routing.
  const detectedFolder = await evaluate(`document.querySelector('[data-testid="settings-detected-workspace"]').textContent`);
  await evaluate(`T.set(document.querySelector('[data-testid="settings-workspace-override"]'), ${JSON.stringify(detectedFolder)})`);
  await waitFor('override input accepts a filename change', () => evaluate(`!document.querySelector('[data-testid="settings-apply-workspace"]').disabled`));
  await evaluate(`document.querySelector('[data-testid="settings-apply-workspace"]').click()`);
  await waitFor('manual workspace override is marked and can be reset', async () => { const r = await rpc('settings', { sessionId: 'sess-ui' }); return r.json.settings.workspace.overridden === true && await evaluate(`document.querySelector('[data-testid="codrive-settings"]').textContent.includes('已手动修改') && !document.querySelector('[data-testid="settings-reset-workspace"]').disabled`); });
  await evaluate(`document.querySelector('[data-testid="settings-reset-workspace"]').click()`);
  await waitFor('reset follows the real session folder again', async () => { const r = await rpc('settings', { sessionId: 'sess-ui' }); return r.json.settings.workspace.overridden === false && await evaluate(`!document.querySelector('[data-testid="codrive-settings"]') || !document.querySelector('[data-testid="codrive-settings"]').textContent.includes('已手动修改')`); });
  await evaluate(`window.__ui.unmountSettings()`);

  // Native Enter preflights against the selected model. A clean result may
  // use the original composer, but every proposed wording change or ambiguity
  // stays an unsigned draft until the human accepts/ignores hunks and signs.
  const modelQueue = [];
  const modelSystems = [];
  let modelCalls = 0;
  services.agentDefaultModel = { currentSelection: () => ({ provider: 'ui-smoke-provider', model: 'ui-smoke-model' }) };
  services.llm = {
    stream(input) {
      assert.equal(input.provider, 'ui-smoke-provider');
      assert.equal(input.model, 'ui-smoke-model');
      assert.match(input.system, /输入校订助手/);
      modelSystems.push(String(input.system || '') + '\n' + (input.messages || []).flatMap((m) => Array.isArray(m.content) ? m.content.map((c) => c.text || '') : [String(m.content || '')]).join('\n'));
      modelCalls += 1;
      const next = modelQueue.shift();
      if (!next) throw new Error('unexpected model review call');
      // A regression may hold the model reply behind a gate. The real provider
      // is a network request, so the human can hit the native Send button
      // before the review arrives.
      const reply = typeof next === 'string' ? next : next.reply;
      const gate = typeof next === 'string' ? null : next.gate;
      if (typeof reply !== 'string') throw new Error('model review fixture is missing reply text');
      return (async function* () {
        if (gate) await gate;
        yield { type: 'reasoning-delta', text: '不应被当作校订稿' };
        const half = Math.ceil(reply.length / 2);
        yield { type: 'text-delta', text: reply.slice(0, half) };
        yield { type: 'text-delta', text: reply.slice(half) };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const pressNativeEnter = async (raw) => {
    await evaluate(`window.__ui.setNativeDraft('sess-ui', ${JSON.stringify(raw)})`);
    await waitFor('draft reaches the shared composer', () => evaluate(`document.querySelector('[data-testid="utterance-input"]').value === ${JSON.stringify(raw)}`));
    return evaluate(`(() => { const el = document.getElementById('native-input'); if (!el) throw new Error('native input missing'); return el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); })()`);
  };
  const submittedTexts = async () => JSON.parse(await evaluate(`JSON.stringify(window.__ui.openedCalls.filter((x) => x.submitted === 'sess-ui').map((x) => x.text))`));

  // High-confidence suggestions are NOT auto-applied. The raw words stay in
  // the native composer; one correction can be ignored and re-accepted with
  // its choices recorded, then the human explicitly signs the corrected draft.
  const rawNative = '请把首页标题的名称在检查一下，这是原生输入框里的原话。';
  const correctedNative = '请把首页标题的名称再检查一下，这是原生输入框里的原话。';
  modelQueue.push(JSON.stringify({
    corrected: correctedNative, corrections: [{ from: '在检查', to: '再检查', kind: '在/再', reason: '表示重复检查用「再」' }],
    ambiguity: null, confidence: 'high', needsChoice: false, summary: '把「在」改成「再」',
  }));
  const beforeNative = await apiState();
  const promptsBeforeNative = prompts.length;
  const submitsBeforeNative = (await submittedTexts()).length;
  const notCancelled = await pressNativeEnter(rawNative);
  assert.equal(notCancelled, false, 'the plugin reserves Enter long enough to preflight the human input');
  await waitFor('high-confidence correction is only a recommendation until explicitly signed', async () => {
    const s = await apiState();
    const r = s.inputReviews[0];
    return s.journal.rawCount === beforeNative.journal.rawCount && prompts.length === promptsBeforeNative && modelCalls === 1
      && r.status === 'notice' && r.corrected === correctedNative && r.signoff.status === 'pending' && r.corrections[0].decision === 'accepted'
      && (await submittedTexts()).length === submitsBeforeNative
      && await evaluate(`window.__ui.nativeInputs.get('sess-ui').state.draft === ${JSON.stringify(rawNative)} && (() => { const n = document.querySelector('[data-testid="input-review"]'); const t = n ? n.textContent : ''; return !!n && n.dataset.status === 'notice' && t.includes('待你签收') && n.querySelector('[data-testid="input-review-correction-0"] del').textContent === '在' && n.querySelector('[data-testid="input-review-correction-0"] ins').textContent === '再' && document.querySelector('[data-testid="input-review-signoff"]').dataset.status === 'pending' && !!document.querySelector('[data-testid="input-review-correction-0-ignored"]') && !!document.querySelector('[data-testid="input-review-send-corrected"]') && !!document.querySelector('[data-testid="input-review-send-original"]'); })()`);
  });
  assert.equal((await apiState()).utterances.at(-1).text === rawNative, false, 'an unsigned model proposal is not journaled as a sent human message');
  // Ignore one suggestion: it reverts to raw, the decision is attributed and
  // traced, and nothing is sent merely by pressing that control.
  await evaluate(`document.querySelector('[data-testid="input-review-correction-0-ignored"]').click()`);
  await waitFor('ignoring one correction restores the raw words and leaves the review unsigned', async () => {
    const s = await apiState();
    const r = s.inputReviews[0];
    return r.status === 'notice' && r.signoff.status === 'pending' && r.corrected === rawNative && r.corrections[0].decision === 'ignored'
      && r.correctionTrail.length === 1 && r.correctionTrail[0].by.role === 'human' && r.correctionTrail[0].before === 'accepted' && r.correctionTrail[0].after === 'ignored'
      && (await submittedTexts()).length === submitsBeforeNative
      && await evaluate(`(() => { const n = document.querySelector('[data-testid="input-review"]'); return n.dataset.status === 'notice' && document.querySelector('[data-testid="input-review-correction-0"]').dataset.decision === 'ignored' && document.querySelector('[data-testid="input-review-correction-0-ignored"]').dataset.active === 'true' && document.querySelector('[data-testid="input-review-signoff"]').dataset.status === 'pending'; })()`);
  });
  await evaluate(`document.querySelector('[data-testid="input-review-correction-0-accepted"]').click()`);
  await waitFor('re-accepting applies only the accepted span and appends another human-reviewed trace', async () => {
    const s = await apiState();
    const r = s.inputReviews[0];
    return r.signoff.status === 'pending' && r.corrected === correctedNative && r.corrections[0].decision === 'accepted' && r.corrections[0].decidedBy === 'human'
      && r.correctionTrail.length === 2 && r.correctionTrail[1].after === 'accepted'
      && (await submittedTexts()).length === submitsBeforeNative
      && await evaluate(`document.querySelector('[data-testid="input-review-correction-0"]').dataset.decision === 'accepted' && document.querySelector('[data-testid="input-review"]').dataset.status === 'notice'`);
  });
  // A common term is added through the review card. It is persisted as a
  // workspace preference and supplied to subsequent model review prompts.
  await evaluate(`T.set(document.querySelector('[data-testid="review-dictionary-input"]'), 'Ponytail')`);
  await waitFor('review dictionary accepts a user term', () => evaluate(`!document.querySelector('[data-testid="review-dictionary-add"]').disabled`));
  await evaluate(`document.querySelector('[data-testid="review-dictionary-add"]').click()`);
  await waitFor('review dictionary saves and renders the added term without sending anything', async () => {
    const r = await rpc('settings', { sessionId: 'sess-ui' });
    return r.json.settings.userDictionary.includes('Ponytail') && (await submittedTexts()).length === submitsBeforeNative
      && await evaluate(`!!document.querySelector('[data-testid="review-dictionary"]') && document.querySelector('[data-testid="review-dictionary"]').textContent.includes('Ponytail') && document.querySelector('[data-testid="review-dictionary-input"]').value === ''`);
  });
  // Explicit sign-off is the only thing that sends the corrected draft. The
  // user's raw words stay intact in history; final text and signer are stored.
  await evaluate(`document.querySelector('[data-testid="input-review-send-corrected"]').click()`);
  await waitFor('explicit sign-off sends the corrected draft once and records user intent', async () => {
    const s = await apiState();
    const r = s.inputReviews[0];
    const sign = r.signoff || {};
    return s.journal.rawCount === beforeNative.journal.rawCount + 1 && prompts.length === promptsBeforeNative && modelCalls === 1
      && s.utterances.at(-1).text === rawNative && r.status === 'applied' && r.corrected === correctedNative
      && sign.status === 'signed' && sign.choice === 'corrected' && sign.text === correctedNative && sign.by && sign.by.role === 'human'
      && r.signoffHistory.length === 1 && r.signoffHistory[0].action === 'signed' && r.signoffHistory[0].choice === 'corrected'
      && (await submittedTexts()).length === submitsBeforeNative + 1 && (await submittedTexts()).at(-1) === correctedNative
      && await evaluate(`window.__ui.nativeInputs.get('sess-ui').state.draft === '' && !document.querySelector('[data-testid="input-review"]') && document.querySelector('[data-testid="codrive-entry"]').dataset.inputReviewCount === '0' && !document.querySelector('[data-testid="tab-flow-count"]')`);
  });
  assert.equal((await apiState()).utterances.at(-1).text, rawNative, 'the raw human words remain intact in the journal');

  // Even a confident model cannot rewrite a user-dictionary term. Once the
  // protective filter removes that hunk there is no wording change left, so a
  // clean original may take the normal native submit path and is signed as such.
  const rawProtected = '请用 Ponytail 写一下总结。';
  modelQueue.push(JSON.stringify({
    corrected: '请用 Pony Tail 写一下总结。', corrections: [{ from: 'Ponytail', to: 'Pony Tail', kind: '术语', reason: '错误地拆分术语' }],
    ambiguity: null, confidence: 'high', needsChoice: false, summary: '错误地改写用户词典术语',
  }));
  const beforeProtected = await apiState();
  const submitsBeforeProtected = (await submittedTexts()).length;
  await pressNativeEnter(rawProtected);
  await waitFor('user dictionary blocks a model rewrite and the unchanged original signs normally', async () => {
    const s = await apiState();
    const r = s.inputReviews[0];
    return s.journal.rawCount === beforeProtected.journal.rawCount + 1 && prompts.length === promptsBeforeNative && modelCalls === 2
      && s.utterances.at(-1).text === rawProtected && r.status === 'applied' && r.corrected === rawProtected && r.corrections.length === 0
      && r.signoff.status === 'signed' && r.signoff.choice === 'original' && r.signoff.text === rawProtected
      && (await submittedTexts()).length === submitsBeforeProtected + 1 && (await submittedTexts()).at(-1) === rawProtected
      && await evaluate(`window.__ui.nativeInputs.get('sess-ui').state.draft === '' && !document.querySelector('[data-testid="input-review"]') && document.querySelector('[data-testid="codrive-entry"]').dataset.inputReviewCount === '0'`);
  });
  assert.match(modelSystems.at(-1), /Ponytail/, 'the saved dictionary is included in the next model review request');

  // Medium-confidence ambiguity with a proposed reading: no automatic send.
  // Choosing a reading is only a local draft selection. Nothing is delivered
  // until explicit sign-off sends the revised wording exactly once (and then
  // routes the chosen interpretation). A signed review must also clear the
  // yellow badge instead of leaving a permanent "1" on the composer shortcut.
  const rawAmbiguous = '帮我把首页标题的那个改一下看看效果';
  const correctedAmbiguous = '帮我把首页标题的主标题改一下，看看效果';
  modelQueue.push(JSON.stringify({
    corrected: correctedAmbiguous, corrections: [{ from: '那个', to: '主标题', kind: '指代', reason: '按最可能读法' }],
    ambiguity: { question: '标题指主标题还是按钮文字？', detail: '两种读法修改的界面元素不同', options: [{ label: '主标题', description: '改页首标题' }, { label: '按钮文字', description: '改按钮标签' }], recommended: 0 },
    confidence: 'medium', needsChoice: false, summary: '按主标题理解，仍需你确认',
  }));
  const beforeAmbiguous = await apiState();
  const submitsBeforeAmbiguous = (await submittedTexts()).length;
  const promptsBeforeAmbiguous = prompts.length;
  await pressNativeEnter(rawAmbiguous);
  await waitFor('medium-confidence ambiguity is held as a proposed reading until the user chooses and signs', async () => {
    const s = await apiState();
    const r = s.inputReviews[0];
    return s.journal.rawCount === beforeAmbiguous.journal.rawCount && prompts.length === promptsBeforeAmbiguous && modelCalls === 3
      && r.status === 'notice' && r.corrected === correctedAmbiguous && r.signoff.status === 'pending' && r.ambiguity.recommended === 0
      && (await submittedTexts()).length === submitsBeforeAmbiguous
      && await evaluate(`window.__ui.nativeInputs.get('sess-ui').state.draft === ${JSON.stringify(rawAmbiguous)} && (() => { const n = document.querySelector('[data-testid="input-review"]'); const t = n ? n.textContent : ''; return !!n && n.dataset.status === 'notice' && t.includes('请你确认理解') && t.includes('标题指主标题还是按钮文字') && !!document.querySelector('[data-testid="input-review-option-1"]') && !!document.querySelector('[data-testid="input-review-dismiss"]') && !!document.querySelector('[data-testid="input-review-send-corrected"]') && document.querySelector('[data-testid="codrive-entry"]').dataset.inputReviewCount === '1' && document.querySelector('[data-testid="codrive-entry"]').dataset.openCount === '1' && document.querySelector('[data-testid="codrive-attention-badge"]').textContent === '2' && document.querySelector('[data-testid="tab-flow-count"]').textContent === '1'; })()`);
  });
  // A pending review is visible from every tab, and the yellow composer badge
  // jumps straight back to the review card instead of leaving the old tab open.
  await evaluate(`document.querySelector('[data-testid="tab-design"]').click()`);
  await waitFor('an unfinished input review stays visible from another sidebar tab', () => evaluate(`document.querySelector('[data-testid="tab-flow"]').getAttribute('aria-selected') === 'false' && (() => { const j = document.querySelector('[data-testid="input-review-jump"]'); return !!j && j.textContent.includes('输入校订待处理 · 1 条'); })()`));
  await evaluate(`document.querySelector('[data-testid="codrive-entry"]').click()`);
  await waitFor('clicking the yellow badge opens the flow tab with the waiting review card', () => evaluate(`document.querySelector('[data-testid="tab-flow"]').getAttribute('aria-selected') === 'true' && !!document.querySelector('[data-testid="input-review"]') && document.querySelector('[data-testid="input-review"]').dataset.status === 'notice' && document.querySelector('[data-testid="input-review"]').textContent.includes('请你确认理解')`));
  const deliveriesBeforeDecision = prompts.length;
  const submitsBeforeDecision = (await submittedTexts()).length;
  await evaluate(`document.querySelector('[data-testid="input-review-option-1"]').click()`);
  await waitFor('choosing an interpretation on a held draft only marks the local choice; nothing is delivered or sent yet', async () => {
    const s = await apiState();
    const r = s.inputReviews[0];
    return r.status === 'notice' && !r.decision && r.signoff.status === 'pending' && r.corrected === correctedAmbiguous
      && prompts.length === deliveriesBeforeDecision
      && (await submittedTexts()).length === submitsBeforeDecision
      && await evaluate(`window.__ui.nativeInputs.get('sess-ui').state.draft === ${JSON.stringify(rawAmbiguous)} && (() => { const n = document.querySelector('[data-testid="input-review"]'); return !!n && n.dataset.status === 'notice' && n.textContent.includes('已选理解：按钮文字') && n.textContent.includes('尚未发送') && document.querySelector('[data-testid="input-review-option-1"]').dataset.selected === 'true' && document.querySelector('[data-testid="input-review-send-corrected"]').textContent.includes('按「按钮文字」发送并签收'); })()`);
  });
  await evaluate(`document.querySelector('[data-testid="input-review-send-corrected"]').click()`);
  await waitFor('explicit signoff sends the chosen corrected wording once, records the interpretation, and clears the attention badge', async () => {
    const s = await apiState();
    const r = s.inputReviews[0];
    return s.journal.rawCount === beforeAmbiguous.journal.rawCount + 1 && prompts.length === deliveriesBeforeDecision + 1 && modelCalls === 3
      && r.status === 'resolved' && r.signoff.status === 'signed' && r.signoff.choice === 'corrected' && r.signoff.text === correctedAmbiguous
      && r.decision.label === '按钮文字' && (await submittedTexts()).length === submitsBeforeDecision + 1 && (await submittedTexts()).at(-1) === correctedAmbiguous
      && JSON.stringify(prompts.at(-1)).includes('按钮文字')
      && await evaluate(`window.__ui.nativeInputs.get('sess-ui').state.draft === '' && !document.querySelector('[data-testid="input-review"]') && document.querySelector('[data-testid="codrive-entry"]').dataset.inputReviewCount === '0' && !document.querySelector('[data-testid="tab-flow-count"]')`);
  });

  // Low confidence: never guess or submit until the human picks a draft in the
  // sidebar. That click both sends and signs; its ambiguity decision is still
  // routed as a clarification, never as a second human message.
  const rawLow = '把那个再弄一下';
  modelQueue.push(JSON.stringify({
    corrected: rawLow, corrections: [], ambiguity: { question: '“那个”指什么？', detail: '信息不足', options: [{ label: '首页标题', description: '' }, { label: '按钮颜色', description: '' }], recommended: null },
    confidence: 'low', needsChoice: true, summary: '拿不准，先问用户',
  }));
  const beforeLow = await apiState();
  const submitsBeforeLow = (await submittedTexts()).length;
  const promptsBeforeLow = prompts.length;
  await pressNativeEnter(rawLow);
  await waitFor('low-confidence input stays an unsigned draft in the composer until the human chooses', async () => {
    const s = await apiState();
    const r = s.inputReviews[0];
    return s.journal.rawCount === beforeLow.journal.rawCount && prompts.length === promptsBeforeLow && modelCalls === 4
      && r.status === 'needs_choice' && r.corrected === rawLow && r.signoff.status === 'pending'
      && (await submittedTexts()).length === submitsBeforeLow
      && await evaluate(`window.__ui.nativeInputs.get('sess-ui').state.draft === ${JSON.stringify(rawLow)} && (() => { const n = document.querySelector('[data-testid="input-review"]'); const t = n ? n.textContent : ''; return !!n && n.dataset.status === 'needs_choice' && t.includes('待你发送并签收') && t.includes('“那个”指什么？') && document.querySelector('[data-testid="input-review-signoff"]').dataset.status === 'pending' && !!document.querySelector('[data-testid="input-review-send-corrected"]') && !!document.querySelector('[data-testid="input-review-option-0"]'); })()`);
  });
  const submitsBeforeLowChoice = (await submittedTexts()).length;
  await evaluate(`document.querySelector('[data-testid="input-review-option-0"]').click()`);
  await waitFor('choosing a low-confidence reading sends and signs the draft once and routes the choice as clarification', async () => {
    const s = await apiState();
    const r = s.inputReviews[0];
    return s.journal.rawCount === beforeLow.journal.rawCount + 1 && r.decision.label === '首页标题'
      && r.signoff.status === 'signed' && r.signoff.choice === 'original' && r.signoff.text === rawLow
      && prompts.length === promptsBeforeLow + 1 && JSON.stringify(prompts.at(-1)).includes('首页标题')
      && (await submittedTexts()).length === submitsBeforeLowChoice + 1 && (await submittedTexts()).at(-1) === rawLow
      && await evaluate(`window.__ui.nativeInputs.get('sess-ui').state.draft === '' && !document.querySelector('[data-testid="input-review"]') && document.querySelector('[data-testid="codrive-entry"]').dataset.inputReviewCount === '0' && !document.querySelector('[data-testid="tab-flow-count"]')`);
  });

  // A legacy resolved-but-unsigned record can remain after the message was
  // already sent outside the review card. Acknowledge it without resending.
  const rawLegacy = '把那个设置再调整一下';
  modelQueue.push(JSON.stringify({
    corrected: rawLegacy, corrections: [],
    ambiguity: { question: '指哪个设置？', detail: '两处设置的效果不同', options: [{ label: '外观设置' }, { label: '通知设置' }], recommended: 0 },
    confidence: 'medium', needsChoice: false, summary: '需确认指代',
  }));
  const beforeLegacy = await apiState();
  const submitsBeforeLegacy = (await submittedTexts()).length;
  await pressNativeEnter(rawLegacy);
  await waitFor('legacy acknowledgement scenario starts with a held review', async () => {
    const s = await apiState();
    const r = s.inputReviews[0];
    return r.status === 'notice' && r.raw === rawLegacy && r.signoff.status === 'pending' && modelCalls === 5
      && (await submittedTexts()).length === submitsBeforeLegacy && s.journal.rawCount === beforeLegacy.journal.rawCount;
  });
  const legacyReview = (await apiState()).inputReviews[0];
  const legacyDecision = await rpc('intake_review_decide', { sessionId: 'sess-ui', id: legacyReview.id, option: 0 });
  assert.equal(legacyDecision.status, 200, 'simulate the old one-click path that left a resolved record unsigned');
  await waitFor('legacy resolved record offers acknowledgement without resending', async () => {
    const s = await apiState();
    const r = s.inputReviews.find((item) => item.id === legacyReview.id);
    return r.status === 'resolved' && r.decision.label === '外观设置' && r.signoff.status === 'pending'
      && await evaluate(`(() => { const a = document.querySelector('[data-testid="input-review-ack-area"]'); const b = document.querySelector('[data-testid="input-review-acknowledge"]'); return !!a && !!b && b.textContent.includes('不重发') && a.textContent.includes('已经用原生发送按钮发出'); })()`);
  });
  const submitsBeforeAck = (await submittedTexts()).length;
  const promptsBeforeAck = prompts.length;
  await evaluate(`document.querySelector('[data-testid="input-review-acknowledge"]').click()`);
  await waitFor('acknowledging a legacy resolved record signs it but does not resend or add an utterance', async () => {
    const s = await apiState();
    const r = s.inputReviews.find((item) => item.id === legacyReview.id);
    return r.status === 'applied' && r.signoff.status === 'signed' && r.signoff.by.role === 'human' && r.signoff.text === rawLegacy
      && r.decision.label === '外观设置' && prompts.length === promptsBeforeAck && (await submittedTexts()).length === submitsBeforeAck
      && s.journal.rawCount === beforeLegacy.journal.rawCount
      && await evaluate(`!document.querySelector('[data-testid="input-review"]') && document.querySelector('[data-testid="codrive-entry"]').dataset.inputReviewCount === '0' && !document.querySelector('[data-testid="tab-flow-count"]')`);
  });

  // v0.22.2: the model can be slower than the human. Pressing Enter starts a
  // preflight, then the human can click DSH's own Send button (or edit) before
  // the reply arrives. A late reply must not resend the original or overwrite
  // the new/cleared composer. Its unsigned proposal is withdrawn, not signed.
  const rawWhileReviewing = '请把首页标题的颜色在检查一下';
  const correctedWhileReviewing = '请把首页标题的颜色再检查一下';
  let releaseSlowReview;
  const slowReviewGate = new Promise((resolve) => { releaseSlowReview = resolve; });
  modelQueue.push({
    reply: JSON.stringify({
      corrected: correctedWhileReviewing, corrections: [{ from: '在检查', to: '再检查', kind: '在/再', reason: '表示重复检查用「再」' }],
      ambiguity: null, confidence: 'high', needsChoice: false, summary: '把「在」改成「再」',
    }),
    gate: slowReviewGate,
  });
  const beforeSlowReview = await apiState();
  const submitsBeforeSlowReview = (await submittedTexts()).length;
  const callsBeforeSlowReview = modelCalls;
  await pressNativeEnter(rawWhileReviewing);
  await waitFor('a pending model preflight stays visibly in progress and does not block the native composer', async () => {
    return modelCalls === callsBeforeSlowReview + 1
      && await evaluate(`(() => { const native = window.__ui.nativeInputs.get('sess-ui').state; const hint = document.querySelector('[data-testid="codrive-entry-preparing"]'); return native.draft === ${JSON.stringify(rawWhileReviewing)} && native.phase === 'plain' && !!hint && hint.textContent === '审校中…' && !document.querySelector('[data-testid="input-review"]'); })()`);
  });
  // Bypass the keyboard shortcut exactly as the host's own pointer/external
  // submit action can. This is the real Send button's path, not our side panel.
  await evaluate(`window.__ui.nativeInputs.get('sess-ui').actions.submit()`);
  await waitFor('native Send during a pending review sends the original exactly once and clears only the native draft', async () => {
    const s = await apiState();
    return (await submittedTexts()).length === submitsBeforeSlowReview + 1
      && (await submittedTexts()).at(-1) === rawWhileReviewing
      && s.journal.rawCount === beforeSlowReview.journal.rawCount
      && s.utterances.at(-1).text !== rawWhileReviewing
      && await evaluate(`window.__ui.nativeInputs.get('sess-ui').state.draft === '' && window.__ui.nativeInputs.get('sess-ui').state.phase === 'plain'`);
  });
  // Now the model reply finally arrives. The host has already sent, so the
  // only allowed outcome is to withdraw this unsigned review. No second send,
  // no new utterance, no draft resurrection, and no "please sign" attention.
  releaseSlowReview();
  await waitFor('a late preflight reply is withdrawn and never resends or overwrites a native send', async () => {
    const s = await apiState();
    const r = s.inputReviews.find((item) => item.raw === rawWhileReviewing);
    return !!r && r.status === 'superseded' && r.signoff.status === 'superseded'
      && r.signoff.choice === 'superseded' && r.signoff.by && r.signoff.by.role === 'system'
      && r.signoff.text === null && r.signoffHistory.some((item) => item.action === 'withdrawn' && item.by?.role === 'system' && item.reason.includes('原生入口'))
      && (await submittedTexts()).length === submitsBeforeSlowReview + 1
      && s.journal.rawCount === beforeSlowReview.journal.rawCount
      && await evaluate(`window.__ui.nativeInputs.get('sess-ui').state.draft === '' && window.__ui.nativeInputs.get('sess-ui').state.phase === 'plain' && !document.querySelector('[data-testid="input-review"]') && !document.querySelector('[data-testid="codrive-entry-preparing"]') && document.querySelector('[data-testid="codrive-entry"]').dataset.inputReviewCount === '0' && !document.querySelector('[data-testid="tab-flow-count"]')`);
  });

  // v0.22.2: typing on while the preflight is pending must also win. When the
  // delayed reply arrives it may only retire its own unsigned proposal; the
  // newer human draft, the journal, and the submitted-message count stay put.
  const rawWhileEditing = '请把页面标题在检查一下';
  const correctedWhileEditing = '请把页面标题再检查一下';
  const editedDuringReview = '先别发旧稿，继续写我刚补充的这一句。';
  let releaseEditReview;
  const editReviewGate = new Promise((resolve) => { releaseEditReview = resolve; });
  modelQueue.push({
    reply: JSON.stringify({
      corrected: correctedWhileEditing, corrections: [{ from: '在检查', to: '再检查', kind: '在/再', reason: '表示重复检查用「再」' }],
      ambiguity: null, confidence: 'high', needsChoice: false, summary: '把「在」改成「再」',
    }),
    gate: editReviewGate,
  });
  const beforeEditReview = await apiState();
  const submitsBeforeEditReview = (await submittedTexts()).length;
  const callsBeforeEditReview = modelCalls;
  await pressNativeEnter(rawWhileEditing);
  await waitFor('a pending preflight leaves room for the human to keep typing', async () => {
    return modelCalls === callsBeforeEditReview + 1
      && await evaluate(`window.__ui.nativeInputs.get('sess-ui').state.draft === ${JSON.stringify(rawWhileEditing)} && !!document.querySelector('[data-testid="codrive-entry-preparing"]')`);
  });
  await evaluate(`window.__ui.setNativeDraft('sess-ui', ${JSON.stringify(editedDuringReview)})`);
  await waitFor('the newer human draft reaches the composer and the plugin before the reply arrives', () => evaluate(`window.__ui.nativeInputs.get('sess-ui').state.draft === ${JSON.stringify(editedDuringReview)} && document.querySelector('[data-testid="utterance-input"]').value === ${JSON.stringify(editedDuringReview)}`));
  releaseEditReview();
  await waitFor('a late preflight reply never restores over a newer human draft and retires only its unsigned proposal', async () => {
    const s = await apiState();
    const r = s.inputReviews.find((item) => item.raw === rawWhileEditing);
    return !!r && r.status === 'superseded' && r.signoff.status === 'superseded'
      && r.signoff.by && r.signoff.by.role === 'system'
      && r.signoff.text === null && r.signoffHistory.some((item) => item.action === 'withdrawn' && item.by?.role === 'system' && item.reason.includes('修改'))
      && (await submittedTexts()).length === submitsBeforeEditReview
      && s.journal.rawCount === beforeEditReview.journal.rawCount
      && await evaluate(`window.__ui.nativeInputs.get('sess-ui').state.draft === ${JSON.stringify(editedDuringReview)} && window.__ui.nativeInputs.get('sess-ui').state.phase === 'plain' && !document.querySelector('[data-testid="input-review"]') && !document.querySelector('[data-testid="codrive-entry-preparing"]') && document.querySelector('[data-testid="codrive-entry"]').dataset.inputReviewCount === '0' && !document.querySelector('[data-testid="tab-flow-count"]')`);
  });
  // Leave the composer clean for the remaining native-facing checks.
  await evaluate(`window.__ui.setNativeDraft('sess-ui', '')`);
  await waitFor('clearing the edited draft does not submit or create an utterance', async () => {
    const s = await apiState();
    return s.journal.rawCount === beforeEditReview.journal.rawCount && (await submittedTexts()).length === submitsBeforeEditReview
      && await evaluate(`window.__ui.nativeInputs.get('sess-ui').state.draft === ''`);
  });

  // v0.22: a real progress plan is written by the main agent tool, then the
  // native sidebar shows step-level status. Only the buttons in that UI can
  // verify or reopen; the assistant's tool can only submit evidence.
  assert.equal((await apiState()).progress, null, 'progress starts empty in the browser fixture');
  await evaluate(`document.querySelector('.cdv-entry-btn[data-testid="codrive-entry"]').click()`);
  await evaluate(`window.__ui.showTab('sess-ui')`);
  await evaluate(`document.querySelector('[data-testid="tab-progress"]').click()`);
  await waitFor('the native progress tab explains its empty state', () => evaluate(`!!document.querySelector('[data-testid="progress-card"][data-plan-status="none"] [data-testid="progress-empty"]') && T.text().includes('只有你能在这里核对通过')`));
  let progressOut = await tool('codrive_progress', { action: 'plan', title: '发布 v0.22.0 进度面板', steps: [{ id: 'impl', title: '实现任务进度视图' }, { id: 'check', title: '回归浏览器验收' }] }, 'sess-ui');
  assert.match(progressOut, /已建立任务进度/);
  progressOut = await tool('codrive_progress', { action: 'start', stepId: 'impl' }, 'sess-ui');
  assert.match(progressOut, /进行中/);
  progressOut = await tool('codrive_progress', { action: 'complete', stepId: 'impl', evidence: 'npm test 实际输出 93 项通过；UI smoke 进行中' }, 'sess-ui');
  assert.match(progressOut, /已.*标为待核对|标为待核对/);
  progressOut = await tool('codrive_progress', { action: 'update', stepId: 'check', status: 'blocked', blockedReason: '等待真实浏览器回归结果' }, 'sess-ui');
  assert.match(progressOut, /阻塞/);
  await evaluate(`window.dispatchEvent(new Event('focus'))`);
  await waitFor('progress tab shows self-reported completion and blocked reason without calling it verified', async () => {
    const s = await apiState();
    return s.progress.steps[0].status === 'needs_review' && s.progress.steps[1].status === 'blocked'
      && await evaluate(`(() => {
        const p = document.querySelector('[data-testid="progress-card"]');
        const a = document.querySelector('[data-testid="progress-step-impl"]');
        const b = document.querySelector('[data-testid="progress-step-check"]');
        const badge = document.querySelector('[data-testid="tab-progress-count"]');
        const entry = document.querySelector('[data-testid="codrive-entry"]');
        return !!p && p.dataset.planStatus === 'active' && p.textContent.includes('发布 v0.22.0 进度面板')
          && document.querySelector('[data-testid="progress-count-needs_review"]').textContent === '待核对 1'
          && document.querySelector('[data-testid="progress-count-blocked"]').textContent === '阻塞 1'
          && a.dataset.status === 'needs_review' && document.querySelector('[data-testid="progress-evidence-impl"]').textContent.includes('npm test 实际输出 93 项通过')
          && b.dataset.status === 'blocked' && document.querySelector('[data-testid="progress-blocked-check"]').textContent.includes('等待真实浏览器回归结果')
          && badge.textContent === '1' && entry.dataset.progressReviewCount === '1' && !!document.querySelector('[data-testid="progress-verify-impl"]') && !!document.querySelector('[data-testid="progress-reopen-impl"]');
      })()`);
  });
  // Clicking the launcher badge jumps to the tab others would miss. At this
  // point there are no pending input reviews, so progress owns that attention.
  await evaluate(`document.querySelector('[data-testid="tab-design"]').click()`);
  await waitFor('attention click leaves the selected tab for the test setup', () => evaluate(`document.querySelector('[data-testid="tab-design"]').getAttribute('aria-selected') === 'true'`));
  await evaluate(`document.querySelector('.cdv-entry-btn[data-testid="codrive-entry"]').click()`);
  await waitFor('the entry attention badge opens the task-progress tab when a step awaits user review', () => evaluate(`document.querySelector('[data-testid="tab-progress"]').getAttribute('aria-selected') === 'true' && !!document.querySelector('[data-testid="progress-step-impl"]')`));
  const progressUiNote = '我实际看了测试输出，确认通过。';
  await evaluate(`T.set(document.querySelector('[data-testid="progress-note-impl"]'), ${JSON.stringify(progressUiNote)})`);
  await evaluate(`document.querySelector('[data-testid="progress-verify-impl"]').click()`);
  await waitFor('only the sidebar verify click turns the step verified and keeps the human note', async () => {
    const s = await apiState();
    const step = s.progress.steps.find((item) => item.id === 'impl');
    return step.status === 'verified' && step.verifiedBy.role === 'human' && step.verificationNote === progressUiNote
      && step.evidence.includes('npm test') && await evaluate(`(() => {
        const a = document.querySelector('[data-testid="progress-step-impl"]');
        return !!a && a.dataset.status === 'verified' && !!document.querySelector('[data-testid="progress-verification-impl"]')
          && document.querySelector('[data-testid="progress-verification-impl"]').textContent.includes(${JSON.stringify(progressUiNote)})
          && !document.querySelector('[data-testid="progress-verify-impl"]') && !document.querySelector('[data-testid="tab-progress-count"]');
      })()`);
  });
  await evaluate(`document.querySelector('[data-testid="progress-reopen-impl"]').click()`);
  await waitFor('only the sidebar reopen click returns a verified step to work and removes its evidence', async () => {
    const s = await apiState();
    const step = s.progress.steps.find((item) => item.id === 'impl');
    return step.status === 'in_progress' && !step.evidence && !step.verifiedAt && !step.verifiedBy
      && await evaluate(`document.querySelector('[data-testid="progress-step-impl"]').dataset.status === 'in_progress' && !document.querySelector('[data-testid="progress-evidence-impl"]') && !document.querySelector('[data-testid="progress-verification-impl"]') && !!document.querySelector('[data-testid="progress-reopen-check"]') === false`);
  });
  progressOut = await tool('codrive_progress', { action: 'complete', stepId: 'impl', evidence: '退回重开后重新运行 npm test：93 项通过' }, 'sess-ui');
  assert.match(progressOut, /标为待核对/);
  await evaluate(`window.dispatchEvent(new Event('focus'))`);
  await waitFor('reopened work can be reported again and is back in the human review queue', async () => {
    const s = await apiState();
    const step = s.progress.steps.find((item) => item.id === 'impl');
    return step.status === 'needs_review' && step.evidence.includes('退回重开后重新运行')
      && await evaluate(`document.querySelector('[data-testid="progress-step-impl"]').dataset.status === 'needs_review' && document.querySelector('[data-testid="tab-progress-count"]').textContent === '1'`);
  });

  // v0.22 retry regression: a stale sidebar survives a failed refresh and its
  // button both spins and recovers; a first-load failure keeps a clickable
  // launcher instead of leaving the old "retry" text with no handler.
  stateUnavailable = true;
  await evaluate(`window.dispatchEvent(new Event('focus'))`);
  await waitFor('failed sidebar refresh keeps the last view and offers a retry button', () => evaluate(`(() => { const b = document.querySelector('[data-testid="sidebar-retry"]'); return !!b && b.dataset.retrying === 'false' && !b.disabled && !!document.querySelector('[data-testid="progress-card"]') && b.closest('[role="alert"]').textContent.includes('模拟断线：共驾台暂时无法读取'); })()`));
  stateDelayMs = 450;
  const attemptsBeforeSidebarRetry = stateRequests;
  await evaluate(`document.querySelector('[data-testid="sidebar-retry"]').click()`);
  await waitFor('sidebar retry visibly enters its busy state while the request is pending', () => evaluate(`(() => { const b = document.querySelector('[data-testid="sidebar-retry"]'); return !!b && b.dataset.retrying === 'true' && b.disabled && b.textContent === '正在重试…'; })()`));
  await waitFor('a failed manual sidebar retry settles back to an actionable button with the error still visible', async () => stateRequests > attemptsBeforeSidebarRetry && await evaluate(`(() => { const b = document.querySelector('[data-testid="sidebar-retry"]'); return !!b && b.dataset.retrying === 'false' && !b.disabled && b.textContent === '重试' && b.closest('[role="alert"]').textContent.includes('模拟断线：共驾台暂时无法读取'); })()`));
  stateUnavailable = false;
  stateDelayMs = 450;
  const attemptsBeforeSidebarRecovery = stateRequests;
  await evaluate(`document.querySelector('[data-testid="sidebar-retry"]').click()`);
  await waitFor('sidebar retry again becomes disabled while reconnecting', () => evaluate(`(() => { const b = document.querySelector('[data-testid="sidebar-retry"]'); return !!b && b.dataset.retrying === 'true' && b.disabled; })()`));
  await waitFor('successful sidebar retry clears the error and restores live updates', async () => {
    return stateRequests > attemptsBeforeSidebarRecovery && await evaluate(`!document.querySelector('[data-testid="sidebar-retry"]') && !document.querySelector('[data-testid="codrive-entry-error"]') && !!document.querySelector('[data-testid="progress-step-impl"][data-status="needs_review"]')`);
  });
  stateDelayMs = 0;

  // Reload while the endpoint is down: this is the scenario that previously
  // removed the composer launcher entirely. The entry retry must stay mounted.
  stateUnavailable = true;
  await cdp('Page.reload', { ignoreCache: true });
  await waitFor('initial state failure still renders an actionable composer retry entry', () => evaluate(`window.__uiReady === true && (() => { const e = document.querySelector('[data-testid="codrive-entry-error"]'); const b = document.querySelector('[data-testid="codrive-entry-retry"]'); return !!e && e.dataset.state === 'error' && !!b && b.dataset.retrying === 'false' && !b.disabled && b.textContent.includes('共驾台 · 重试'); })()`), 20_000);
  stateDelayMs = 450;
  const attemptsBeforeEntryRetry = stateRequests;
  await evaluate(`document.querySelector('[data-testid="codrive-entry-retry"]').click()`);
  await waitFor('entry retry shows pending feedback while the failed request is in flight', () => evaluate(`(() => { const b = document.querySelector('[data-testid="codrive-entry-retry"]'); return !!b && b.dataset.retrying === 'true' && b.disabled && b.textContent === '正在重试…'; })()`));
  await waitFor('a failed entry retry returns to its retry label and does not get stuck', () => evaluate(`(() => { const b = document.querySelector('[data-testid="codrive-entry-retry"]'); return !!b && b.dataset.retrying === 'false' && !b.disabled && b.textContent.includes('共驾台 · 重试') && !!document.querySelector('[data-testid="codrive-entry-error"]'); })()`));
  assert.ok(stateRequests > attemptsBeforeEntryRetry, 'entry retry issued a new state request after the failed one');
  stateUnavailable = false;
  stateDelayMs = 450;
  const attemptsBeforeEntryRecovery = stateRequests;
  await evaluate(`document.querySelector('[data-testid="codrive-entry-retry"]').click()`);
  await waitFor('entry retry pending state is observable before success', () => evaluate(`(() => { const b = document.querySelector('[data-testid="codrive-entry-retry"]'); return !!b && b.dataset.retrying === 'true' && b.disabled; })()`));
  await waitFor('successful entry retry replaces the error with the live collaboration entry', async () => stateRequests > attemptsBeforeEntryRecovery && await evaluate(`!document.querySelector('[data-testid="codrive-entry-error"]') && !!document.querySelector('[data-testid="codrive-entry"]') && document.querySelector('[data-testid="codrive-entry"]').dataset.progressReviewCount === '1'`));
  await evaluate(`window.__ui.showTab('sess-ui')`);
  await waitFor('the reloaded sidebar reconnects and still shows the pending progress step', () => evaluate(`!document.querySelector('[data-testid="sidebar-retry"]') && !!document.querySelector('[data-testid="progress-step-impl"][data-status="needs_review"]')`));
  stateDelayMs = 0;

  console.log(`UI smoke OK v0.22: task-progress tab with human-only verify/reopen, evidence/blocker display, attention badge routing; failed sidebar refresh and initial-load entry both show actionable retry busy/settle/recovery states; plus v0.21 model input review (explicit sign-off before any proposed wording change sends, per-hunk accept/ignore with human trace, dictionary protection, ambiguity choice separate from sign-off, low-confidence hold and fail-safe fallback); update reminder on both sidebar and settings, shared forced-check refresh, persisted auto-check interval choices and live reschedule; stable adaptive polling and persisted active tab; composer + sidebar quick pause/resume; fresh-session guidance; consistent policy colours; native settings with bounded persisted recent-activity count; on-demand clearly labelled machine translation preserving original; keyboard/toggle folding without data loss; real folder detection plus reversible override warning; semantic colour hierarchy; native-composer draft sync; native right-sidebar page; unique-main identity and explicit takeover; read-only sibling UI; untruncated raw words only to main; living design versions/tombstones/restore; scoped worker; checkpoint; quiet self-report vs main-verified acceptance; stale acceptance; persistent revocable policy; cross-workspace isolation.`);
  console.log(`Final fixture v${st.version}: raw words=${(await apiState()).journal.rawCount}, design versions=${st.design.versions.length}, lanes=${st.lanes.length}, policy=${st.policy.mode}; ${prompts.length} prompts queued to main only.`);
} catch (error) {
  console.error('UI smoke FAILED:', error.stack || error);
  if (debug.evaluate) {
    try {
      console.error('Page state:', await debug.evaluate(`JSON.stringify({ ready: window.__uiReady, bootError: window.__bootError || null, body: document.body.innerText.slice(0, 1800), panel: !!document.querySelector('.cdv-page'), html: document.querySelector('.cdv-page') ? document.querySelector('.cdv-page').innerText.slice(0, 1400) : null })`));
    } catch (e) { console.error('Cannot inspect page:', e.message); }
  }
  if (debug.pageErrors?.length) console.error('Browser errors:', debug.pageErrors.join('\n'));
  if (browserErr.trim()) console.error('Edge stderr tail:', browserErr.trim().slice(-1200));
  process.exitCode = 1;
} finally {
  await cleanup();
}
