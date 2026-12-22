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
import { archiveResponse, makeUpdateArchive } from '../test/update-fixture.mjs';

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
const updateDownloadDir = join(base, 'downloads');
const updateInstallRoot = join(base, 'installed-plugin');
mkdirSync(updateInstallRoot, { recursive: true });
writeFileSync(join(updateInstallRoot, 'package.json'), '{"name":"dsh-codrive","version":"0.1.0"}');
writeFileSync(join(updateInstallRoot, 'index.js'), '// old version before the update\n');
const smokeArchive = makeUpdateArchive({
  version: SMOKE_LATEST,
  files: { 'index.js': '// updated by the real download flow\n', 'lib/update-added.txt': 'installed\n' },
});
let updateArchiveFetches = 0;
const updateFetch = async (url) => {
  if (String(url || '').includes('codeload.github.com')) {
    updateArchiveFetches++;
    return archiveResponse(smokeArchive);
  }
  updateChecks++;
  return { ok: true, status: 200, json: async () => ({ tag_name: `v${SMOKE_LATEST}`, html_url: `https://github.com/Read-More-Books/dsh-codrive/releases/tag/v${SMOKE_LATEST}` }) };
};
apply(ctx, { stateDir, updateAutoCheck: false, updateFetch, updateDownloadDir, updateInstallRoot });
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
const rpcRequestCounts = new Map();
const server = createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  if (req.method === 'POST' && pathname.startsWith('/codrive/api/')) {
    rpcRequestCounts.set(pathname, (rpcRequestCounts.get(pathname) || 0) + 1);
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
    guide: [{ id: 'dsh-codrive:codrive', order: 60, title: '共驾台', description: '任务台 · 只在该你决定时提问', icon: 'function' }],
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
  // v0.27 default: an ordinary fresh session opens on a quiet task desk.
  await waitFor('a fresh session opens on the quiet task desk, not a wall of records', () => evaluate(`(() => {
    const page = document.querySelector('.cdv-page');
    const more = document.querySelector('[data-testid="tabs-more-toggle"]');
    return !!document.querySelector('.cdv-page [data-testid="codrive-flow"]') && page.dataset.compact === 'true'
      && !!document.querySelector('[data-testid="simple-flow-intro"]')
      && T.text().includes('直接说你要什么。') && T.text().includes('只在该你决定时提问')
      && !!document.querySelector('[data-testid="codrive-compact-toggle"]') && document.querySelector('[data-testid="codrive-compact-toggle"]').textContent === '完整详情'
      && !!more && more.getAttribute('aria-expanded') === 'false' && more.textContent.includes('更多')
      && !document.querySelector('[data-testid="tab-progress"]') && !document.querySelector('[data-testid="tab-design"]') && !document.querySelector('[data-testid="tab-brief"]') && !document.querySelector('[data-testid="tab-inbox"]')
      && !document.querySelector('[data-testid="utterance-input"]') && !document.querySelector('[data-testid="policy-mode"]') && !document.querySelector('[data-testid="column-folds"]') && !document.querySelector('[data-testid="review-dictionary"]') && !document.querySelector('[data-testid="input-review-auto-log"]')
      && !!document.querySelector('[data-testid="sidebar-quick-toggle"][data-state="on"]') && !!document.querySelector('[data-testid="new-session-advice"]');
  })()`));
  assert.equal(await evaluate(`!!document.querySelector('.cdv-layer,.cdv-panel,[role="dialog"]')`), false, 'no floating modal');
  assert.equal((await apiState()).identity.role, 'main');

  // The detailed surfaces remain available on demand. Open them explicitly
  // for the existing technical regression suite below; the compact-to-full
  // preference persists just like a returning user would expect.
  await evaluate(`document.querySelector('[data-testid="codrive-compact-toggle"]').click()`);
  await waitFor('完整详情 restores the composer and editing controls on demand', () => evaluate(`document.querySelector('.cdv-page').dataset.compact === 'false' && !!document.querySelector('[data-testid="utterance-input"]') && !!document.querySelector('[data-testid="policy-mode"]') && !!document.querySelector('[data-testid="column-folds"]') && !!document.querySelector('[data-testid="review-dictionary"]')`));
  await evaluate(`document.querySelector('[data-testid="tabs-more-toggle"]').click()`);
  await waitFor('更多 expands the advanced records tabs', () => evaluate(`document.querySelector('[data-testid="tabs-more-toggle"]').getAttribute('aria-expanded') === 'true' && ['progress','design','brief','inbox'].every((id) => !!document.querySelector('[data-testid="tab-'+id+'"]'))`));
  await evaluate(`T.click('任务台', T.panel())`);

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
  out = await tool('codrive_dispatch', { utteranceId: 'u-1', action: 'create', title: '设置页按钮改蓝', brief: '只修改设置页主按钮颜色为 #2563eb，并补充验收截图。', acceptance: '真实截图确认主按钮为蓝色', requirementIds: ['r-1'], priority: 2, acceptanceItems: [
    { id: 'color', requirementId: 'r-1', text: '真实新截图主按钮为蓝色' },
    { id: 'independent', text: '验收不依赖缓存的旧截图' },
  ] }, 'sess-ui');
  assert.match(out, /已创建 l-1/);
  await waitFor('child starts through real runtime contract', async () => { const s = await apiState(); return s.lanes.length === 1 && s.lanes[0].status === 'running' && !!s.lanes[0].ownerSessionId; });
  st = await apiState();
  const firstChild = subagentRuntime.activations.get(st.lanes[0].ownerSessionId);
  assert.ok(firstChild, 'runtime activation exists');
  assert.ok(firstChild.prompt.includes('改蓝') && firstChild.prompt.includes('#2563eb'), 'worker gets its scoped brief');
  assert.equal(firstChild.prompt.includes('998'), false, 'worker does not receive unrelated raw budget or full history');
  assert.ok(firstChild.prompt.includes('逐项验收条件') && firstChild.prompt.includes('[color]') && firstChild.prompt.includes('验收不依赖缓存的旧截图'), 'worker receives the stable item ids and criteria');
  await evaluate(`T.click('任务台', T.panel())`);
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
  // Alt+Shift+C now returns all the way to the quiet desk, including the
  // advanced tabs. The compatibility suite below uses technical pages, so it
  // reopens them explicitly after turning 完整详情 back on.
  await evaluate(`document.querySelector('[data-testid="tabs-more-toggle"]').click()`);
  await waitFor('returning to full details lets the advanced tabs be reopened on demand', () => evaluate(`document.querySelector('[data-testid="tabs-more-toggle"]').getAttribute('aria-expanded') === 'true' && !!document.querySelector('[data-testid="tab-brief"]') && !!document.querySelector('[data-testid="tab-progress"]')`));
  assert.ok(await evaluate(`!!document.querySelector('[data-testid="translate-l-1"]')`), 'on-demand translate control keeps original output and is not automatic');
  const realFetchForTranslate = globalThis.fetch;
  globalThis.fetch = async (url, options) => String(url).includes('translate.googleapis.com') ? new Response(JSON.stringify([[['机器翻译：实现完成，主按钮已改蓝。', '实现完成']], null, 'en']), { status: 200, headers: { 'content-type': 'application/json' } }) : realFetchForTranslate(url, options);
  try {
    await evaluate(`document.querySelector('[data-testid="translate-l-1"]').click()`);
    await waitFor('translation appears only after click, labelled machine translation and original stays intact', () => evaluate(`(() => { const l = document.querySelector('[data-testid="lane-l-1"]'); const tr = document.querySelector('[data-testid="translation-l-1"]'); return !!tr && tr.textContent.includes('机器翻译') && tr.textContent.includes('可能不准确') && tr.textContent.includes('机器翻译：实现完成') && l.querySelector('.cdv-lane-output').textContent.includes('实现完成：主按钮 #2563eb'); })()`));
  } finally { globalThis.fetch = realFetchForTranslate; }
  out = await tool('codrive_verify', { laneId: 'l-1', verdict: 'accepted', summary: '按钮色值与截图符合 r-1', evidence: '检查 screenshot.png；组件测试 3/3 通过', checks: [
    { itemId: 'color', verdict: 'accepted', evidence: '真实截图 screenshot.png 主按钮像素 #2563eb', note: '重新截图，不采用历史缓存' },
    { itemId: 'independent', verdict: 'accepted', evidence: '清空截图缓存后重跑，结果一致' },
  ] }, 'sess-ui');
  assert.match(out, /验收通过/);
  assert.match(out, /逐项验收/);
  assert.match(out, /真实截图 screenshot\.png 主按钮像素 #2563eb/);
  await waitFor('main item checks are recorded and each criterion shows its matching evidence', async () => {
    const s = await apiState();
    const checks = s.lanes[0].verification?.checks || [];
    return s.lanes[0].verificationStatus === 'accepted'
      && s.lanes[0].acceptanceItems.length === 2
      && checks.length === 2
      && checks.every((check) => check.verdict === 'accepted' && !check.invalidated && check.basis?.digest && check.basis.specVersion === 'spec-v1')
      && await evaluate(`(() => {
        const box = document.querySelector('[data-testid="lane-acceptance-l-1"]');
        const color = document.querySelector('[data-testid="acceptance-row-l-1-color"]');
        const independent = document.querySelector('[data-testid="acceptance-row-l-1-independent"]');
        const colorEvidence = document.querySelector('[data-testid="acceptance-evidence-l-1-color"]');
        const colorMeta = document.querySelector('[data-testid="acceptance-meta-l-1-color"]');
        const independentEvidence = document.querySelector('[data-testid="acceptance-evidence-l-1-independent"]');
        return !!document.querySelector('[data-testid="lane-verified-l-1"]') && T.text().includes('已验收结果') && T.text().includes('检查 screenshot.png')
          && !!box && box.dataset.status === 'accepted' && document.querySelector('[data-testid="lane-acceptance-count-l-1"]').textContent === '2/2 项通过'
          && color?.dataset.status === 'accepted' && independent?.dataset.status === 'accepted'
          && color.textContent.includes('color') && color.textContent.includes('需求 r-1') && color.textContent.includes('真实新截图主按钮为蓝色') && color.textContent.includes('重新截图，不采用历史缓存')
          && colorEvidence?.textContent.includes('真实截图 screenshot.png 主按钮像素 #2563eb')
          && colorMeta?.textContent.includes('对照 spec-v1') && /指纹 [0-9a-f]{10}/.test(colorMeta?.textContent || '')
          && independent?.textContent.includes('任务级口径') && independent.textContent.includes('验收不依赖缓存的旧截图')
          && independentEvidence?.textContent.includes('清空截图缓存后重跑，结果一致');
      })()`);
  });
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

  // v0.23.2: unconfirmed automatic/agent entries are not another pile of
  // pending cards in the main brief. They stay available in a closed, neutral
  // shelf; confirming one moves it live into the adopted groups.
  const draftNote = '自动记录：未确认的进度草稿不应占满共享简报';
  const draftDecision = '未确认决定：暂不采用这个方案';
  await tool('codrive_brief', { action: 'add', kind: 'note', text: draftNote }, 'sess-ui');
  await tool('codrive_brief', { action: 'add', kind: 'decision', text: draftDecision }, 'sess-ui');
  const draftState = await apiState();
  const draftNoteEntry = draftState.entries.find((e) => e.text === draftNote);
  const draftDecisionEntry = draftState.entries.find((e) => e.text === draftDecision);
  assert.equal(draftNoteEntry.confirmation.status, 'unconfirmed');
  assert.equal(draftDecisionEntry.confirmation.status, 'unconfirmed');
  await waitFor('unconfirmed drafts live in a default-closed shelf outside the adopted brief groups', () => evaluate(`(() => {
    const shelf = document.querySelector('[data-testid="brief-drafts"]');
    const groups = [...document.querySelectorAll('.cdv-group')];
    return !!shelf && !shelf.open && shelf.querySelector('summary').textContent.includes('默认收起')
      && groups.every((g) => !g.textContent.includes(${JSON.stringify(draftNote)}) && !g.textContent.includes(${JSON.stringify(draftDecision)}));
  })()`));
  await evaluate(`document.querySelector('[data-testid="brief-drafts"] summary').click()`);
  await waitFor('opening the draft shelf reveals existing confirm/edit/ignore actions', () => evaluate(`(() => {
    const shelf = document.querySelector('[data-testid="brief-drafts"]');
    return shelf.open && shelf.textContent.includes(${JSON.stringify(draftNote)}) && shelf.textContent.includes(${JSON.stringify(draftDecision)})
      && !!document.querySelector('[data-testid="entry-confirm-${draftNoteEntry.id}"]')
      && !!document.querySelector('[data-testid="entry-confirm-${draftDecisionEntry.id}"]');
  })()`));
  await evaluate(`document.querySelector('[data-testid="entry-confirm-${draftNoteEntry.id}"]').click()`);
  await waitFor('confirming a draft immediately moves it into the adopted brief and leaves the other draft tucked away', async () => {
    const s = await apiState();
    const entry = s.entries.find((e) => e.id === draftNoteEntry.id);
    return entry.confirmation.status === 'confirmed' && await evaluate(`(() => {
      const adopted = document.querySelector('.cdv-group[data-kind="note"]');
      const shelf = document.querySelector('[data-testid="brief-drafts"]');
      return !!adopted && adopted.textContent.includes(${JSON.stringify(draftNote)})
        && !!shelf && shelf.textContent.includes(${JSON.stringify(draftDecision)}) && !shelf.textContent.includes(${JSON.stringify(draftNote)});
    })()`);
  });
  await evaluate(`T.click('任务台', T.panel())`);
  await waitFor('collaboration composer returns for subsequent raw corrections', () => evaluate(`!!document.querySelector('[data-testid="utterance-input"]')`));
  await evaluate(`T.click('共享简报', T.panel())`);
  await waitFor('draft shelf returns closed after remount while confirmed work stays in the main brief', () => evaluate(`(() => {
    const shelf = document.querySelector('[data-testid="brief-drafts"]');
    const adopted = document.querySelector('.cdv-group[data-kind="note"]');
    return !!shelf && !shelf.open && shelf.textContent.includes(${JSON.stringify(draftDecision)})
      && !document.querySelector('.cdv-group[data-kind="decision"]').textContent.includes(${JSON.stringify(draftDecision)})
      && !!adopted && adopted.textContent.includes(${JSON.stringify(draftNote)});
  })()`));
  await evaluate(`T.click('任务台', T.panel())`);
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
  assert.match(out, /旧验收证据精准失效/);
  assert.match(out, /l-1\/color（r-1·requirement_changed）/);
  await waitFor('UI marks only the changed criterion stale after design revision and keeps the unaffected evidence readable', async () => {
    const s = await apiState();
    const color = s.lanes[0].verification?.checks?.find((check) => check.itemId === 'color');
    const independent = s.lanes[0].verification?.checks?.find((check) => check.itemId === 'independent');
    return s.design.current.id === 'spec-v2' && s.lanes[0].verificationStatus === 'stale'
      && color?.invalidated?.reason === 'requirement_changed' && color.basis.specVersion === 'spec-v1'
      && independent?.verdict === 'accepted' && !independent.invalidated
      && await evaluate(`(() => {
        const box = document.querySelector('[data-testid="lane-acceptance-l-1"]');
        const colorRow = document.querySelector('[data-testid="acceptance-row-l-1-color"]');
        const independentRow = document.querySelector('[data-testid="acceptance-row-l-1-independent"]');
        const colorEvidence = document.querySelector('[data-testid="acceptance-evidence-l-1-color"]');
        const invalid = document.querySelector('[data-testid="acceptance-invalid-l-1-color"]');
        const oldVerification = document.querySelector('[data-testid="lane-verification-l-1"]');
        return !!document.querySelector('[data-testid="lane-stale-l-1"]') && T.text().includes('设计已变更 · 待复核') && !document.querySelector('[data-testid="lane-verified-l-1"]')
          && box?.dataset.status === 'stale' && document.querySelector('[data-testid="lane-acceptance-count-l-1"]').textContent === '1/2 项通过 · 1 项失效待复验'
          && colorRow?.dataset.status === 'stale' && colorRow.textContent.includes('⚠ 已失效 · 待复验')
          && colorEvidence?.textContent.includes('失效前的旧证据') && colorEvidence.textContent.includes('真实截图 screenshot.png 主按钮像素 #2563eb')
          && invalid?.textContent.includes('失效原因：需求内容已变化') && invalid.textContent.includes('spec-v2') && invalid.textContent.includes('原判定「通过」只属于旧依据')
          && independentRow?.dataset.status === 'accepted' && independentRow.textContent.includes('✓ 通过')
          && document.querySelector('[data-testid="acceptance-evidence-l-1-independent"]')?.textContent.includes('清空截图缓存后重跑，结果一致')
          && oldVerification?.dataset.status === 'stale' && oldVerification.textContent.includes('旧证据已失效，待复验');
      })()`);
  });

  // Re-verifying after the design change needs fresh evidence only for the
  // changed item. The unchanged task-level check carries its original proof.
  out = await tool('codrive_verify', { laneId: 'l-1', verdict: 'accepted', summary: '暖蓝新截图已核对，独立可复现证据沿用', evidence: '只复验验收口径变化的 color；independent 未变，保留原证据', checks: [
    { itemId: 'color', verdict: 'accepted', evidence: '新截图 screenshot-warm.png 暖蓝主按钮像素 #3b82f6', note: '对照 spec-v2 的新口径重新截图' },
  ] }, 'sess-ui');
  assert.match(out, /验收通过/);
  assert.match(out, /逐项验收/);
  assert.match(out, /清空截图缓存后重跑，结果一致/);
  await waitFor('selective re-verification replaces only changed evidence while the unchanged item keeps its original proof', async () => {
    const s = await apiState();
    const checks = s.lanes[0].verification?.checks || [];
    const color = checks.find((check) => check.itemId === 'color');
    const independent = checks.find((check) => check.itemId === 'independent');
    return s.lanes[0].verificationStatus === 'accepted'
      && color?.verdict === 'accepted' && !color.invalidated && color.basis.specVersion === 'spec-v2' && color.evidence.includes('screenshot-warm.png')
      && independent?.verdict === 'accepted' && !independent.invalidated && independent.basis.specVersion === 'spec-v1' && independent.evidence.includes('清空截图缓存后重跑')
      && await evaluate(`(() => {
        const box = document.querySelector('[data-testid="lane-acceptance-l-1"]');
        const colorRow = document.querySelector('[data-testid="acceptance-row-l-1-color"]');
        const independentRow = document.querySelector('[data-testid="acceptance-row-l-1-independent"]');
        return !!document.querySelector('[data-testid="lane-verified-l-1"]')
          && box?.dataset.status === 'accepted' && document.querySelector('[data-testid="lane-acceptance-count-l-1"]').textContent === '2/2 项通过'
          && colorRow?.dataset.status === 'accepted' && !document.querySelector('[data-testid="acceptance-invalid-l-1-color"]')
          && document.querySelector('[data-testid="acceptance-evidence-l-1-color"]').textContent.includes('新截图 screenshot-warm.png 暖蓝主按钮像素 #3b82f6')
          && document.querySelector('[data-testid="acceptance-meta-l-1-color"]').textContent.includes('对照 spec-v2')
          && independentRow?.dataset.status === 'accepted'
          && document.querySelector('[data-testid="acceptance-evidence-l-1-independent"]').textContent.includes('清空截图缓存后重跑，结果一致')
          && document.querySelector('[data-testid="acceptance-meta-l-1-independent"]').textContent.includes('对照 spec-v1');
      })()`);
  });

  // Design history is visible to the human and restore creates a NEW version;
  // it never erases the correction or silently flips the accepted result back.
  await evaluate(`T.click('活设计', T.panel())`);
  await waitFor('old design versions and history are tucked away by default', () => evaluate(`(() => { const b=document.querySelector('[data-testid="design-fold-versions"]'); const sec=document.querySelector('[data-testid="design-section-versions"]'); return document.querySelector('[data-testid="design-current"]').textContent.includes('spec-v2') && b.dataset.folded==='true' && sec.childElementCount===0; })()`));
  await evaluate(`document.querySelector('[data-testid="design-fold-versions"]').click()`);
  await waitFor('design history expands on demand with both immutable versions and tombstones', () => evaluate(`!!document.querySelector('[data-testid="design-current"]') && T.text().includes('spec-v1') && !!document.querySelector('[data-testid="restore-design-spec-v1"]')`));
  await evaluate(`document.querySelector('[data-testid="restore-design-spec-v1"]').click()`);
  await waitFor('restore becomes spec-v3 and keeps the revision history', async () => { const s = await apiState(); return s.design.current.id === 'spec-v3' && s.design.versions.length === 3 && s.utterances.length === 2 && s.utterances[1].text === idea2 && await evaluate(`document.querySelector('[data-testid="design-current"]').textContent.includes('spec-v3') && T.text().includes('恢复')`); });
  st = await apiState();
  assert.equal(st.lanes[0].verificationStatus, 'stale', 'restoring changed requirements requires re-verification');
  {
    const color = st.lanes[0].verification.checks.find((check) => check.itemId === 'color');
    const independent = st.lanes[0].verification.checks.find((check) => check.itemId === 'independent');
    assert.equal(color.invalidated?.reason, 'requirement_changed', 'evidence for the warm-blue criterion is stale again under the restored blue baseline');
    assert.equal(color.invalidated?.bySpecVersion, 'spec-v3');
    assert.equal(independent.verdict, 'accepted', 'the task-level criterion is independent of the changed requirement');
    assert.ok(!independent.invalidated, 'unrelated evidence is not invalidated when another requirement changes');
    assert.equal(independent.basis.specVersion, 'spec-v1', 'carried evidence keeps the version it was actually checked against');
  }

  // Exclusive ownership is visible and actionable: another top-level session
  // in the same workspace gets a read-only page, and only explicit human-style
  // takeover changes the binding. Switching to another workspace never leaks.
  await evaluate(`window.__ui.showTab('sess-worker')`);
  const siblingState = await apiStateFor('sess-worker');
  if (siblingState.identity.role === 'main') throw new Error(`sibling unexpectedly got main identity; primary=${JSON.stringify(siblingState.primary || siblingState.identity.primary)}`);
  await waitFor('other top-level session is visibly read-only', () => evaluate(`!!document.querySelector('[data-testid="primary-readonly"]') && !!document.querySelector('[data-testid="claim-primary"]')`));
  await evaluate(`T.click('任务台', T.panel())`);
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
  await waitFor('the explicit expansion from earlier remains a human preference after remount', () => evaluate(`document.querySelector('[data-testid="design-fold-versions"]').dataset.folded==='false' && document.querySelector('[data-testid="design-section-versions"]').childElementCount>0`));
  await evaluate(`document.querySelector('[data-testid="design-fold-goals"]').click()`);
  await waitFor('folding design goals does not fold summary, requirements or versions', () => evaluate(`(() => { const b=document.querySelector('[data-testid="design-fold-goals"]'); const s=document.querySelector('[data-testid="design-section-goals"]'); return b.dataset.folded==='true' && b.getAttribute('aria-expanded')==='false' && s.dataset.folded==='true' && s.childElementCount===0 && document.querySelector('[data-testid="design-section-summary"]').textContent.includes('spec-v3') && document.querySelector('[data-testid="design-section-requirements"]').childElementCount>0 && document.querySelector('[data-testid="design-section-versions"]').childElementCount>0; })()`));
  await evaluate(`document.querySelector('[data-testid="design-fold-goals"]').click()`);
  await waitFor('design goals expand again with original content', () => evaluate(`document.querySelector('[data-testid="design-section-goals"]').textContent.includes('设置页主按钮') || document.querySelector('[data-testid="design-section-goals"]').textContent.includes('目标')`));
  await evaluate(`document.querySelector('[data-testid="design-fold-versions"]').click()`);
  await waitFor('design version history can be folded independently', () => evaluate(`document.querySelector('[data-testid="design-section-versions"]').childElementCount===0 && document.querySelector('[data-testid="design-section-requirements"]').childElementCount>0`));
  await evaluate(`T.click('共享简报', T.panel())`);
  await waitFor('brief exposes separate folds for goal, each consensus kind, add and activity', () => evaluate(`['goal','kind-decision','kind-constraint','add','activity'].every((id)=>!!document.querySelector('[data-testid="brief-fold-'+id+'"]'))`));
  await waitFor('recent activity and unconfirmed residue start folded instead of crowding the brief', () => evaluate(`(() => { const a=document.querySelector('[data-testid="brief-fold-activity"]'); const sec=document.querySelector('[data-testid="brief-section-activity"]'); const shelf=document.querySelector('[data-testid="brief-drafts"]'); return a.dataset.folded==='true' && sec.childElementCount===0 && (!shelf || (!shelf.open && /未确认/.test(shelf.querySelector('summary').textContent))); })()`));
  await waitFor('workspace goal is visibly distinguished from the current task and steps', () => evaluate(`document.querySelector('[data-testid="goal-title"]').textContent === '工作区长期目标' && document.querySelector('[data-testid="goal-help"]').textContent.includes('不随每条消息更新') && document.querySelector('[data-testid="goal-help"]').textContent.includes('任务进度')`));
  await evaluate(`document.querySelector('[data-testid="brief-fold-activity"]').click()`);
  await waitFor('expanding recent activity reveals the audit trail', () => evaluate(`document.querySelector('[data-testid="brief-fold-activity"]').dataset.folded==='false' && document.querySelector('[data-testid="brief-section-activity"]').textContent.includes('最近动态')`));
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
  await waitFor('finished question history starts folded and out of the way', () => evaluate(`document.querySelector('[data-testid="inbox-fold-closed"]').dataset.folded==='true' && document.querySelector('[data-testid="inbox-section-closed"]').childElementCount===0`));
  await evaluate(`document.querySelector('[data-testid="inbox-fold-closed"]').click()`);
  await waitFor('finished history expands on demand', () => evaluate(`document.querySelector('[data-testid="inbox-fold-closed"]').dataset.folded==='false' && document.querySelector('[data-testid="inbox-section-closed"]').textContent.includes('折叠验证：已自动放行')`));
  await evaluate(`document.querySelector('[data-testid="inbox-fold-open"]').click()`);
  await waitFor('folding pending questions leaves finished history readable', () => evaluate(`document.querySelector('[data-testid="inbox-section-open"]').childElementCount===0 && !document.querySelector('.cdv-qcard') && document.querySelector('[data-testid="inbox-section-closed"]').textContent.includes('折叠验证：已自动放行')`));
  await evaluate(`document.querySelector('[data-testid="inbox-fold-open"]').click()`);
  await waitFor('pending questions reopen with their answer controls intact', () => evaluate(`!!document.querySelector('.cdv-qcard') && document.querySelector('.cdv-qcard').textContent.includes('折叠验证：待决问题') && document.querySelector('[data-testid="inbox-section-closed"]').childElementCount>0`));
  await evaluate(`document.querySelector('[data-testid="inbox-fold-closed"]').click()`);
  await waitFor('finished questions fold without hiding the pending card', () => evaluate(`document.querySelector('[data-testid="inbox-section-closed"]').childElementCount===0 && document.querySelector('.cdv-qcard').textContent.includes('折叠验证：待决问题')`));
  await evaluate(`T.click('任务台', T.panel())`);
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
  await waitFor('available updates expose direct download controls in the sidebar and settings', () => evaluate(`(() => { const bar = document.querySelector('[data-testid="sidebar-update-download"]'); const card = document.querySelector('[data-testid="settings-update-download"]'); const top = document.querySelector('[data-testid="settings-update-reminder-download"]'); return !!bar && !!card && !!top && !bar.disabled && !card.disabled && !top.disabled && bar.textContent.includes('下载更新') && document.querySelector('[data-testid="sidebar-update-download-status"]').dataset.state === 'idle' && document.querySelector('[data-testid="settings-update"]').dataset.installed === 'false'; })()`));
  await evaluate(`document.querySelector('[data-testid="sidebar-update-download"]').click()`);
  await waitFor('one click downloads, verifies, installs, and both surfaces show restart required', async () => {
    if (updateArchiveFetches !== 1) return false;
    return await evaluate(`(() => { const bar = document.querySelector('[data-testid="sidebar-update-available"]'); const card = document.querySelector('[data-testid="settings-update"]'); const top = document.querySelector('[data-testid="settings-update-reminder"]'); if (!bar || !card || !top) return false; const status = document.querySelector('[data-testid="sidebar-update-download-status"]'); return status.dataset.state === 'installed' && bar.textContent.includes('已下载并安装到本机') && !!document.querySelector('[data-testid="sidebar-update-installed"]') && !document.querySelector('[data-testid="sidebar-update-download"]') && !!document.querySelector('[data-testid="sidebar-update-download-path"]') && card.dataset.installed === 'true' && card.textContent.includes('已安装，待重启') && card.textContent.includes('请重启 DSH 使新版本生效') && !document.querySelector('[data-testid="settings-update-download"]') && !document.querySelector('[data-testid="settings-update-reminder-download"]') && document.querySelector('[data-testid="settings-update-download-path"]').textContent.includes('dsh-codrive-${SMOKE_LATEST}.tar.gz') && top.textContent.includes('已安装') && document.querySelector('[data-testid="settings-update-check"]').disabled === false; })()`);
  });
  assert.equal(updateArchiveFetches, 1, 'the UI downloaded the archive exactly once');
  assert.equal(updateChecks, 1, 'downloading reuses the current update check');
  assert.equal(readFileSync(join(updateInstallRoot, 'index.js'), 'utf8'), '// updated by the real download flow\n');
  assert.equal(readFileSync(join(updateInstallRoot, 'lib', 'update-added.txt'), 'utf8'), 'installed\n');
  const installedUpdate = (await rpc('update_check', {})).json.update.download;
  assert.equal(installedUpdate.ok, true);
  assert.equal(installedUpdate.installed, true);
  assert.equal(installedUpdate.restartRequired, true);
  assert.equal(existsSync(installedUpdate.archivePath), true);
  assert.equal(readFileSync(join(installedUpdate.backupDir, 'index.js'), 'utf8'), '// old version before the update\n');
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
  const pauseRequestsBefore = rpcRequestCounts.get('/codrive/api/set_session_paused') || 0;
  // Two clicks in one task can both run before React paints `disabled`.
  await evaluate(`(() => { const b=document.querySelector('[data-testid="codrive-quick-toggle"]'); b.click(); b.click(); })()`);
  await waitFor('composer quick pause coalesces a rapid double click into one request, then switches both entrances immediately', async () => { const r = await rpc('settings', { sessionId: 'sess-ui' }); return r.json.settings.paused === true && r.json.settings.enabled === true && await evaluate(`document.querySelector('[data-testid="codrive-quick-toggle"]').dataset.state === 'paused' && document.querySelector('[data-testid="sidebar-quick-toggle"]').dataset.state === 'paused' && !!document.querySelector('[data-testid="session-paused"]') && !!document.querySelector('[data-testid="session-paused-resume"]') && !document.querySelector('[data-testid="codrive-entry"]') && document.querySelector('[data-testid="codrive-quick-toggle"]').textContent.includes('恢复共驾台')`); });
  assert.equal(rpcRequestCounts.get('/codrive/api/set_session_paused') || 0, pauseRequestsBefore + 1, 'the second click joins the first action instead of posting again');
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

  // Native Enter preflights against the selected model. v0.23 treats ordinary
  // wording changes as automatic review; only a concrete plan-changing
  // ambiguity stops Enter and asks the human to choose an interpretation.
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

  // v0.23 — ordinary wording fixes are reviewed and submitted by the plugin;
  // only a concrete ambiguity that changes the execution plan may stop Enter.
  const v23RawTypo = '帮我把设置页面的按钮文案改一下，保存按钮改成“保存设置”，顺便看看布局有没有要改的。';
  const v23CorrectedTypo = '请帮我把设置页面的按钮文案改一下：把“保存”按钮改成“保存设置”，顺便看看布局有没有要改的。';
  modelQueue.push(JSON.stringify({
    summary: '普通措辞和标点整理，执行计划不变。',
    corrected: v23CorrectedTypo,
    confidence: 'high', needsChoice: false, ambiguity: null,
    corrections: [{ from: '帮我把', to: '请帮我把', kind: '礼貌措辞', reason: '更清楚礼貌，不改变操作。' }],
  }));
  const v23BeforeTypo = await apiState();
  const v23CallsBefore = modelCalls;
  const v23PromptsBefore = prompts.length;
  const v23SubmitsBefore = (await submittedTexts()).length;
  const v23Native = async () => evaluate(`window.__ui.nativeInputs.get('sess-ui').state`);
  const v23PromptText = (request) => (Array.isArray(request?.content) ? request.content.map((part) => part.text || '').join('') : '');
  assert.equal(await pressNativeEnter(v23RawTypo), false, 'plain typo: Enter stays with the native input handler');
  assert.equal(await evaluate(`!!document.querySelector('[data-testid="codrive-entry-preparing"]')`), false, 'a fast automatic correction must not flash a busy indicator on Enter');
  await waitFor('v0.23 ordinary typo is submitted once without confirmation', async () => {
    const s = await apiState();
    const native = await v23Native();
    const r = s.inputReviews.find((item) => item.raw === v23RawTypo);
    const delivered = (await submittedTexts()).filter((text) => text.startsWith('请帮我把设置页面的按钮文案'));
    return modelCalls === v23CallsBefore + 1 && prompts.length === v23PromptsBefore && delivered.length === 1
      && native.draft === '' && r && r.status === 'applied' && r.signoff.status === 'auto'
      && r.signoff.by.role === 'system' && r.appliedText === v23CorrectedTypo;
  });
  {
    const s = await apiState();
    const r = s.inputReviews.find((item) => item.raw === v23RawTypo);
    const native = await v23Native();
    assert.equal(r.signoff.text, v23CorrectedTypo, 'auto adoption applies the reviewed correction');
    assert.equal(r.signoff.by.name, '共驾台 · 自动采用');
    assert.equal(r.corrections[0].decision, 'accepted');
    assert.equal(r.signoffHistory.at(-1).action, 'auto_applied');
    assert.equal(r.signoffHistory.at(-1).by.role, 'system');
    assert.ok(!r.signoffHistory.some((event) => event.by && event.by.role === 'human'), 'auto adoption never fabricates a human confirmation');
    assert.ok(native.draftRev >= 1, 'native submit used the ordinary draft revision');
    assert.equal(s.utterances.filter((u) => u.text === v23RawTypo).length, 1, 'original wording remains in the ledger');
    assert.equal((await submittedTexts()).filter((text) => text === v23CorrectedTypo).length, 1, 'corrected text reaches the host exactly once');
    assert.equal((await submittedTexts()).filter((text) => text === v23RawTypo).length, 0, 'raw text is not submitted again');
    assert.equal(modelCalls, v23CallsBefore + 1, 'no confirmation-triggered extra model call');
    assert.equal(prompts.length, v23PromptsBefore, 'native submit does not fabricate an internal routing message');
  }
  await evaluate(`window.__ui.showTab('sess-ui')`);
  await evaluate(`document.querySelector('[data-testid="tab-flow"]').click()`);
  await evaluate(`window.dispatchEvent(new Event('focus'))`);
  await waitFor('v0.23 Flow shows an auto-adopted audit record, not an approval request', async () => evaluate(`(() => {
    const log = document.querySelector('[data-testid="input-review-auto-log"]');
    const entry = document.querySelector('[data-testid="codrive-entry"]');
    if (!log || !entry) return false;
    const card = log.querySelector('[data-testid="input-review"]');
    return log.textContent.includes('已自动处理 1 条输入')
      && document.querySelector('[data-testid="review-dictionary"]')
      && card && card.dataset.status === 'applied'
      && card.textContent.includes('已自动采用 · 无需确认')
      && card.textContent.includes('系统自动采用以下修改')
      && card.textContent.includes('系统已自动采用')
      && !log.querySelector('[data-testid="input-review-dismiss"]')
      && !log.querySelector('[data-testid="input-review-send-corrected"]')
      && !log.querySelector('[data-testid="input-review-conflict-alert"]')
      && entry.dataset.inputReviewCount === '0'
      && !document.querySelector('[data-testid="tab-flow-count"]')
      && !document.querySelector('[data-testid="codrive-entry-conflict"]');
  })()`));

  // The existing dictionary lives in Flow now, not only inside a blocking review.
  await waitFor('v0.23 dictionary input and add button are rendered in Flow', async () => evaluate(`(() => {
    const input = document.querySelector('[data-testid="review-dictionary-input"]');
    const button = document.querySelector('[data-testid="review-dictionary-add"]');
    return !!input && !!button;
  })()`));
  await evaluate(`(() => {
    const input = document.querySelector('[data-testid="review-dictionary-input"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'Ponytail');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor('v0.23 dictionary input accepted Ponytail', async () => evaluate(`(() => {
    const input = document.querySelector('[data-testid="review-dictionary-input"]');
    const button = document.querySelector('[data-testid="review-dictionary-add"]');
    return !!input && !!button && input.value === 'Ponytail' && !button.disabled;
  })()`));
  await evaluate(`document.querySelector('[data-testid="review-dictionary-add"]').click()`);
  await waitFor('v0.23 dictionary term saved and visible in Flow', async () => {
    const response = await rpc('settings', { sessionId: 'sess-ui' });
    return response.json.settings.userDictionary.includes('Ponytail')
      && await evaluate(`document.querySelector('[data-testid="review-dictionary"]').textContent.includes('Ponytail') && document.querySelector('[data-testid="review-dictionary-input"]').value === ''`);
  });

  // A model can still guess "needs choice". If it is only a wording preference
  // (and cannot change the plan), v0.23 does not ask the user: it adopts the
  // safer reviewed wording and records that the model was uncertain.
  const v23RawLow = '请把按钮文案写得更正式一点，用「保存」还是「保存一下」都行，你选一个。';
  const v23CorrectedLow = '请把按钮文案写得更正式一点：用「保存」还是「保存一下」都可以，你选一个。';
  modelQueue.push(JSON.stringify({
    summary: '只是措辞偏好；模型对用词不确定。',
    corrected: v23CorrectedLow,
    confidence: 'low', needsChoice: true,
    ambiguity: {
      question: '按钮措辞用「保存」还是「保存一下」？',
      detail: '两种措辞都是同一个保存动作，只是语气不同，不影响实现或验收。',
      planImpact: false, planDifference: '',
      options: [
        { label: '保存', description: '两个字，简洁直接的同一个保存动作' },
        { label: '保存一下', description: '三个字，语气更舒缓的同一个保存动作' },
      ], recommended: 0,
    },
    corrections: [{ from: '都行', to: '都可以', kind: '措辞', reason: '统一书面表达，意图相同。' }],
  }));
  const v23LowCallsBefore = modelCalls;
  assert.equal(await pressNativeEnter(v23RawLow), false, 'wording-only uncertainty still goes through the automatic path');
  await waitFor('v0.23 low-confidence wording is auto-submitted without a blocking choice', async () => {
    const s = await apiState();
    const native = await v23Native();
    const r = s.inputReviews.find((item) => item.raw === v23RawLow);
    return modelCalls === v23LowCallsBefore + 1 && r && r.status === 'applied'
      && r.signoff.status === 'auto' && r.needsChoice === false && r.ambiguity === null
      && native.draft === '' && (await submittedTexts()).filter((text) => text === v23CorrectedLow).length === 1;
  });
  {
    const s = await apiState();
    const r = s.inputReviews.find((item) => item.raw === v23RawLow);
    assert.equal(r.confidence, 'low', 'uncertainty is kept as provenance');
    assert.equal(r.corrections[0].decision, 'accepted');
    assert.equal(r.corrections[0].decidedBy, 'auto', 'small correction is visibly auto-accepted, not imputed to the human');
    assert.equal(r.signoff.by.role, 'system');
    assert.equal(r.signoff.choice, 'corrected');
    assert.equal(r.signoff.text, v23CorrectedLow);
    assert.equal(s.utterances.filter((u) => u.text === v23RawLow).length, 1);
    assert.equal(s.utterances.filter((u) => u.text === v23CorrectedLow).length, 0, 'no extra utterance from the auto-reviewed replacement');
    assert.equal((await submittedTexts()).filter((text) => text === v23RawLow).length, 0, 'the uncertain raw wording was not sent instead');
    assert.equal((await submittedTexts()).filter((text) => text === v23CorrectedLow).length, 1);
  }
  // Return focus to Flow to see the growing auto-audit list; no choice was needed.
  await evaluate(`window.dispatchEvent(new Event('focus')); T.click('任务台', T.panel())`);
  await waitFor('v0.23 auto log counts only actual corrections, not clean protected text', async () => evaluate(`(() => {
    const log = document.querySelector('[data-testid="input-review-auto-log"]');
    const entry = document.querySelector('[data-testid="codrive-entry"]');
    return !!log && log.textContent.includes('已自动处理 2 条输入')
      && log.querySelectorAll('[data-testid="input-review"]').length === 2
      && entry && entry.dataset.inputReviewCount === '0';
  })()`));

  // v0.23 E: auto-adopted corrections must not sneak past the dictionary.
  // The model proposes an edit to Ponytail; protection removes that hunk, and
  // the untouched original is submitted automatically rather than asking.
  const v23RawProtected = '按 Ponytail 的最小方案处理，完成后把结果放在导出目录。';
  modelQueue.push(JSON.stringify({
    summary: '把项目名换成中文说法。',
    corrected: '按“小马尾巴”的最小方案处理，完成后把结果放在导出目录。',
    confidence: 'medium', needsChoice: false, ambiguity: null,
    corrections: [{ from: 'Ponytail', to: '“小马尾巴”', kind: '用词', reason: '给出中文说法。' }],
  }));
  const v23ProtectedCallsBefore = modelCalls;
  const v23ProtectedState = await apiState();
  assert.equal(await pressNativeEnter(v23RawProtected), false, 'protected wording uses the ordinary automatic path');
  await waitFor('v0.23 dictionary-protected original is auto-signed and submitted unchanged', async () => {
    const s = await apiState();
    const native = await v23Native();
    const r = s.inputReviews.find((item) => item.raw === v23RawProtected);
    const newUtterances = s.utterances.filter((u) => u.text === v23RawProtected);
    return modelCalls === v23ProtectedCallsBefore + 1 && r && r.status === 'applied'
      && r.corrected === v23RawProtected && r.corrections.length === 0
      && r.signoff.status === 'auto' && r.signoff.choice === 'original'
      && native.draft === '' && newUtterances.length === v23ProtectedState.utterances.filter((u) => u.text === v23RawProtected).length + 1
      && (await submittedTexts()).filter((text) => text === v23RawProtected).length === 1;
  });
  {
    const s = await apiState();
    const r = s.inputReviews.find((item) => item.raw === v23RawProtected);
    assert.equal(r.appliedText, v23RawProtected, 'no model rewrite bypasses the dictionary');
    assert.equal(r.signoff.by.role, 'system');
    assert.equal(r.signoffHistory.at(-1).action, 'auto_applied');
    assert.equal((await submittedTexts()).filter((text) => text.includes('小马尾巴')).length, 0);
    assert.ok(modelSystems.at(-1).includes('Ponytail'), 'protected term reached the review model as context');
  }
  await evaluate(`window.dispatchEvent(new Event('focus')); T.click('任务台', T.panel())`);
  await waitFor('v0.23 clean dictionary-protected input does not inflate the visible auto-audit list', async () => evaluate(`(() => {
    const log = document.querySelector('[data-testid="input-review-auto-log"]');
    const entry = document.querySelector('[data-testid="codrive-entry"]');
    return !!log && log.textContent.includes('已自动处理 2 条输入')
      && log.querySelectorAll('[data-testid="input-review"]').length === 2
      && entry && entry.dataset.inputReviewCount === '0';
  })()`));

  // v0.23 D: a real plan-level ambiguity is the exception. It must be loud,
  // keep the raw draft with the user, and wait for an explicit choice before
  // either the raw wording or a corrected version is delivered.
  const v23RawConflict = '把旧的登录页清理一下，顺便把入口改到新的地方。';
  const v23CorrectedConflict = '把旧的登录页面清理一下，顺便把入口改到新的地方。';
  modelQueue.push(JSON.stringify({
    summary: '“旧的登录页”和“新的地方”都会改变要做的范围和交付位置。',
    corrected: v23CorrectedConflict,
    confidence: 'medium', needsChoice: true,
    ambiguity: {
      question: '“旧的登录页”和“新的地方”具体指哪套页面与哪个入口？',
      detail: '删除对象和入口位置不同会改变清理范围、改动文件和验收方式。',
      planImpact: true,
      planDifference: '清理范围会从旧页面变成全部登录页；入口会改到新首页或新的子页面；涉及的文件与验证步骤不同。',
      options: [
        { label: '只清理旧登录页并改到新首页', description: '只清理旧版登录页，入口改到新首页；不动其他登录页。' },
        { label: '清理全部旧登录页并改到新子页', description: '清理全部旧版登录页，入口改到新的子页；改动更多文件与测试。' },
      ], recommended: 0,
    },
    corrections: [{ from: '登录页', to: '登录页面', kind: '补字', reason: '统一称呼。' }],
  }));
  const v23BeforeConflict = await apiState();
  const v23ConflictPrompts = prompts.length;
  const v23ConflictSubmits = (await submittedTexts()).length;
  const v23ConflictCalls = modelCalls;
  assert.equal(await pressNativeEnter(v23RawConflict), false, 'Enter must not hand a plan conflict to the host before the choice');
  await waitFor('v0.23 plan ambiguity is saved as needs_choice and nothing is sent', async () => {
    const s = await apiState();
    const native = await v23Native();
    const r = s.inputReviews.find((item) => item.raw === v23RawConflict);
    return modelCalls === v23ConflictCalls + 1 && r && r.status === 'needs_choice'
      && r.needsChoice === true && r.ambiguity.planImpact === true
      && r.ambiguity.planDifference.length > 0 && r.signoff.status === 'pending'
      && native.draft === v23RawConflict && native.phase === 'plain'
      && s.utterances.filter((u) => u.text === v23RawConflict).length === v23BeforeConflict.utterances.filter((u) => u.text === v23RawConflict).length
      && prompts.length === v23ConflictPrompts && (await submittedTexts()).length === v23ConflictSubmits;
  });
  await waitFor('v0.23 Flow shows a high-contrast plan-change confirmation and no send shortcut', async () => evaluate(`(() => {
    const alert = document.querySelector('[data-testid="input-review-conflict-alert"]');
    const entry = document.querySelector('[data-testid="codrive-entry"]');
    const focused = document.querySelector('[data-testid="input-review-list"]');
    if (!alert || !entry || !focused) return false;
    const card = alert.closest('[data-testid="input-review"]');
    const style = getComputedStyle(alert);
    return card && card.dataset.status === 'needs_choice'
      && alert.getAttribute('role') === 'alert'
      && alert.textContent.includes('需要你确认：不同理解会改变执行计划')
      && alert.textContent.includes('普通错字等小问题已由插件自行处理')
      && alert.textContent.includes('计划会怎么变：')
      && card.textContent.includes('清理全部旧登录页并改到新子页')
      && style.borderWidth !== '0px' && style.borderColor !== 'rgba(0, 0, 0, 0)'
      && !card.querySelector('[data-testid="input-review-send-corrected"]')
      && !card.querySelector('[data-testid="input-review-send-original"]')
      && entry.dataset.inputReviewCount === '1'
      && entry.closest('.cdv-entry-group')?.dataset.state === 'on'
      && !!document.querySelector('[data-testid="codrive-entry-conflict"]')
      && document.querySelector('[data-testid="codrive-entry-conflict"]').textContent.includes('需要确认理解 · 1 条消息未发送');
  })()`));
  // The blocked message predates the decision; it must not appear as sent in
  // the host or append a second utterance if the user picks an interpretation.
  {
    const s = await apiState();
    const r = s.inputReviews.find((item) => item.raw === v23RawConflict);
    assert.equal(r.signoff.status, 'pending');
    assert.equal(r.corrected, v23CorrectedConflict);
    assert.deepEqual(r.ambiguity.options.map((option) => option.label), ['只清理旧登录页并改到新首页', '清理全部旧登录页并改到新子页']);
    assert.equal(prompts.length, v23ConflictPrompts);
    assert.equal((await submittedTexts()).length, v23ConflictSubmits);
    assert.ok(r.signoffHistory.every((event) => event.by == null || event.by.role !== 'human'));
  }
  // An explicit option click sends the chosen corrected copy and records the
  // human decision. It also tells the active main conversation what was chosen.
  const recordRequestsBefore = rpcRequestCounts.get('/codrive/api/intake_record') || 0;
  await evaluate(`(() => { const b=document.querySelector('[data-testid="input-review-option-0"]'); b.click(); b.click(); })()`);
  await waitFor('v0.23 chosen interpretation is sent, signed by the user, and the main session is clarified', async () => {
    const s = await apiState();
    const native = await v23Native();
    const r = s.inputReviews.find((item) => item.raw === v23RawConflict);
    return r && r.status === 'resolved' && r.signoff.status === 'signed'
      && r.signoff.choice === 'corrected' && r.signoff.text === v23CorrectedConflict
      && r.signoff.by.role === 'human' && r.decision.option === 0
      && native.draft === '' && (await submittedTexts()).filter((text) => text === v23CorrectedConflict).length === 1
      && prompts.some((request) => v23PromptText(request).includes('输入歧义澄清'));
  });
  {
    const s = await apiState();
    const r = s.inputReviews.find((item) => item.raw === v23RawConflict);
    assert.ok(r.signoffHistory.some((event) => event.action === 'signed'));
    assert.ok(r.signoffHistory.some((event) => event.by && event.by.role === 'human'));
    assert.equal(v23PromptText(prompts.at(-1)).includes('输入歧义澄清'), true);
    assert.ok(v23PromptText(prompts.at(-1)).includes('只清理旧登录页并改到新首页'));
    assert.equal((await submittedTexts()).filter((text) => text === v23CorrectedConflict).length, 1);
    assert.equal((await submittedTexts()).filter((text) => text === v23RawConflict).length, 0);
    assert.equal(s.utterances.filter((u) => u.text === v23RawConflict).length, v23BeforeConflict.utterances.filter((u) => u.text === v23RawConflict).length + 1);
  }
  assert.equal(rpcRequestCounts.get('/codrive/api/intake_record') || 0, recordRequestsBefore + 1, 'double-clicking an interpretation records and submits only once');
  await waitFor('v0.23 no attention badge remains after the user chooses', async () => evaluate(`(() => {
    const alert = document.querySelector('[data-testid="input-review-conflict-alert"]');
    const entry = document.querySelector('[data-testid="codrive-entry"]');
    return !alert && !!entry && entry.dataset.inputReviewCount === '0' && !document.querySelector('[data-testid="codrive-entry-conflict"]');
  })()`));

  // v0.23 E/F: the existing ownership rules still protect a delayed host
  // submission and stale model results after the user edits/clears the draft.
  const slowRaw = '帮我把“导出记录”按钮更名为“导出报表”，只调整这个按钮文字。';
  const slowCorrected = '请帮我把“导出记录”按钮更名为“导出报表”，只调整这个按钮文字。';
  let releaseSlow;
  const slowGate = new Promise((resolve) => { releaseSlow = resolve; });
  modelQueue.push({ reply: JSON.stringify({ summary: '只整理开头措辞。', corrected: slowCorrected, confidence: 'high', needsChoice: false, ambiguity: null, corrections: [{ from: '帮我把', to: '请帮我把', kind: '礼貌措辞', reason: '语气更明确。' }] }), gate: slowGate });
  const slowCallsBefore = modelCalls;
  const slowPromptsBefore = prompts.length;
  const slowSubmitsBefore = (await submittedTexts()).length;
  assert.equal(await pressNativeEnter(slowRaw), false, 'slow wording review starts from native Enter');
  assert.equal(await evaluate(`!!document.querySelector('[data-testid="codrive-entry-preparing"]')`), false, 'a slow review does not immediately label every Enter as busy');
  const slowEnteredAt = Date.now();
  await waitFor('v0.23 slow review shows a delayed, meaningful automatic-proofreading hint while it still has not sent', async () => evaluate(`(() => { const e = document.querySelector('[data-testid="codrive-entry-preparing"]'); return !!e && e.textContent.includes('正在自动校对') && e.title.includes('通常无需操作'); })()`));
  assert.ok(Date.now() - slowEnteredAt >= 1100, 'the busy hint waits about a second before appearing');
  const slowPending = await apiState();
  assert.equal(slowPending.inputReviews.find((item) => item.raw === slowRaw), undefined, 'the server has not stored a pending wording review yet');
  assert.equal(prompts.length, slowPromptsBefore);
  // User presses native Send while the plugin's review is still in flight.
  await evaluate(`(() => { const actions = window.__ui.nativeInputs.get('sess-ui').actions; return actions.submit(); })()`);
  await waitFor('v0.23 slow path: native Send sends the original exactly once', async () => {
    const native = await v23Native();
    return native.draft === '' && (await submittedTexts()).filter((text) => text === slowRaw).length === 1;
  });
  await waitFor('v0.23 taking over with native Send immediately hides the delayed hint', () => evaluate(`!document.querySelector('[data-testid="codrive-entry-preparing"]')`));
  releaseSlow();
  await waitFor('v0.23 late wording review is withdrawn instead of being sent a second time', async () => {
    const s = await apiState();
    const r = s.inputReviews.find((item) => item.raw === slowRaw);
    return modelCalls === slowCallsBefore + 1 && r && r.status === 'superseded'
      && r.signoff.status === 'superseded' && r.signoff.by.role === 'system'
      && r.signoffHistory.at(-1).action === 'withdrawn'
      && r.signoffHistory.at(-1).by.role === 'system'
      && r.signoffHistory.at(-1).reason.includes('直接发送')
      && (await submittedTexts()).filter((text) => text === slowRaw).length === 1
      && (await submittedTexts()).filter((text) => text === slowCorrected).length === 0;
  });
  assert.equal(prompts.length, slowPromptsBefore, 'late review does not re-send the message or ask again');

  const editedRaw = '把“日志级别”这一项的顺序调整一下，参考旧版说明。';
  const editedDraft = '把“日志级别”这一项与“导出”的顺序对调，参考旧版说明。';
  let releaseEdited;
  const editedGate = new Promise((resolve) => { releaseEdited = resolve; });
  modelQueue.push({ reply: JSON.stringify({ summary: '校订标点。', corrected: '请把“日志级别”这一项的顺序调整一下，参考旧版说明。', confidence: 'high', needsChoice: false, ambiguity: null, corrections: [{ from: '把', to: '请把', kind: '措辞', reason: '更明确。' }] }), gate: editedGate });
  const editedCallsBefore = modelCalls;
  assert.equal(await pressNativeEnter(editedRaw), false);
  assert.equal(await evaluate(`!!document.querySelector('[data-testid="codrive-entry-preparing"]')`), false, 'the edit-path review also delays its busy hint');
  await waitFor('v0.23 edit path explains only a noticeable wait and still has not sent', async () => evaluate(`(() => { const e = document.querySelector('[data-testid="codrive-entry-preparing"]'); return !!e && e.textContent.includes('正在自动校对'); })()`));
  await evaluate(`window.__ui.setNativeDraft('sess-ui', ${JSON.stringify(editedDraft)})`);
  await waitFor('v0.23 edited draft is visible and not overwritten', async () => {
    const native = await v23Native();
    return native.draft === editedDraft;
  });
  await waitFor('v0.23 editing immediately hides the delayed hint without touching the review', () => evaluate(`!document.querySelector('[data-testid="codrive-entry-preparing"]')`));
  releaseEdited();
  await waitFor('v0.23 late review for an edited draft is withdrawn with no duplicate or draft overwrite', async () => {
    const s = await apiState();
    const r = s.inputReviews.find((item) => item.raw === editedRaw);
    const native = await v23Native();
    return modelCalls === editedCallsBefore + 1 && r && r.status === 'superseded'
      && r.signoff.status === 'superseded' && r.signoff.by.role === 'system'
      && r.signoffHistory.at(-1).action === 'withdrawn'
      && r.signoffHistory.at(-1).reason.includes('修改')
      && native.draft === editedDraft && native.draftRev >= 2
      && (await submittedTexts()).filter((text) => text === editedRaw || text === editedDraft).length === 0;
  });
  modelQueue.length = 0;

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

  // v0.26 connectivity regression: a restored/inactive sidebar must read on
  // startup rather than wait for a click. A failed read keeps the last view
  // useful, announces automatic reconnection, retries without interaction,
  // and still lets the user trigger a retry immediately.
  stateUnavailable = true;
  const requestsBeforeSidebarOutage = stateRequests;
  await evaluate(`window.dispatchEvent(new Event('focus'))`);
  await waitFor('a failed visible refresh keeps the old progress view and announces automatic reconnection', async () => stateRequests > requestsBeforeSidebarOutage && await evaluate(`(() => {
    const b = document.querySelector('[data-testid="sidebar-retry"]');
    const alert = document.querySelector('[role="alert"][data-auto-reconnect="true"]');
    return !!b && b.dataset.retrying === 'false' && !b.disabled && b.textContent === '立即重试'
      && !!alert && alert.textContent.includes('正在自动重连') && alert.textContent.includes('模拟断线：共驾台暂时无法读取')
      && !!document.querySelector('[data-testid="progress-step-impl"][data-status="needs_review"]');
  })()`));
  stateUnavailable = false;
  stateDelayMs = 220;
  const attemptsBeforeManualSidebarRetry = stateRequests;
  await evaluate(`document.querySelector('[data-testid="sidebar-retry"]').click()`);
  await waitFor('manual sidebar retry still gives immediate busy feedback', () => evaluate(`(() => { const b = document.querySelector('[data-testid="sidebar-retry"]'); return !!b && b.dataset.retrying === 'true' && b.disabled && b.textContent === '正在重试…'; })()`));
  await waitFor('successful manual retry clears the error without losing the current progress view', async () => stateRequests > attemptsBeforeManualSidebarRetry && await evaluate(`!document.querySelector('[data-testid="sidebar-retry"]') && !document.querySelector('[data-testid="codrive-entry-error"]') && !!document.querySelector('[data-testid="progress-step-impl"][data-status="needs_review"]')`));
  stateDelayMs = 0;

  // No click in this second outage: the timer itself must probe again while
  // the service is still down, then restore both surfaces once it returns.
  stateUnavailable = true;
  await evaluate(`window.dispatchEvent(new Event('focus'))`);
  await waitFor('a second outage shows the same automatic reconnect banner', () => evaluate(`(() => { const b = document.querySelector('[data-testid="sidebar-retry"]'); return !!b && b.dataset.retrying === 'false' && b.textContent === '立即重试' && !!document.querySelector('[role="alert"][data-auto-reconnect="true"]'); })()`));
  const failedAutomaticRequests = stateRequests;
  await waitFor('automatic backoff issues another request while the service is still unavailable', async () => stateRequests > failedAutomaticRequests, 8_000);
  stateUnavailable = false;
  const requestsBeforeAutomaticRecovery = stateRequests;
  await waitFor('automatic retry alone restores the sidebar with no click and clears the error', async () => stateRequests > requestsBeforeAutomaticRecovery && await evaluate(`!document.querySelector('[data-testid="sidebar-retry"]') && !document.querySelector('[role="alert"][data-auto-reconnect="true"]') && !!document.querySelector('[data-testid="progress-step-impl"][data-status="needs_review"]')`));
  stateDelayMs = 0;

  // Reload while the endpoint is down, then restore a collapsed/native-inactive
  // sidebar in the same shape as DSH startup. The inactive page must still read
  // and recover on its own; the composer entry shows the same reconnect state.
  stateUnavailable = true;
  await cdp('Page.reload', { ignoreCache: true });
  await waitFor('initial state failure shows an automatically reconnecting composer entry with a still-usable retry button', () => evaluate(`window.__uiReady === true && (() => { const e = document.querySelector('[data-testid="codrive-entry-error"]'); const b = document.querySelector('[data-testid="codrive-entry-retry"]'); return !!e && e.dataset.state === 'error' && e.dataset.autoReconnect === 'true' && !!b && b.dataset.retrying === 'false' && !b.disabled && b.textContent.includes('共驾台 · 自动重连中') && b.title.includes('插件正在自动重连'); })()`), 20_000);
  await evaluate(`window.__ui.showTab('sess-ui'); window.__ui.setVisible(false)`);
  await waitFor('a restored inactive sidebar reads and reports automatic reconnection even though it was not opened or clicked', () => evaluate(`(() => {
    const p = document.querySelector('.cdv-page');
    const e = p && p.querySelector('[data-testid="codrive-entry-error"]');
    return !!p && p.dataset.visible === 'false' && !e && !!document.querySelector('[data-testid="codrive-entry-error"][data-auto-reconnect="true"]');
  })()`));
  const hiddenRetry = await waitFor('a native-inactive sidebar shows its own automatic reconnect notice with the last saved progress still present in state', async () => {
    return await evaluate(`(() => { const p = document.querySelector('.cdv-page[data-visible="false"]'); const empty = p && p.querySelector('.cdv-empty[data-auto-reconnect="true"]'); const banner = empty && empty.querySelector('[data-testid="sidebar-retry-empty"]'); return !!empty && empty.textContent.includes('正在自动重连共驾台') && empty.textContent.includes('插件会自动重试') && !!banner && !banner.disabled && banner.textContent === '立即重试' && !p.querySelector('[data-testid="progress-step-impl"]'); })()`);
  });
  assert.equal(hiddenRetry, true, 'hidden sidebar reported reconnecting');
  stateUnavailable = false;
  const requestsBeforeHiddenRecovery = stateRequests;
  await waitFor('the inactive sidebar and composer entry recover automatically from a startup outage without any click', async () => stateRequests > requestsBeforeHiddenRecovery && await evaluate(`(() => {
    const p = document.querySelector('.cdv-page[data-visible="false"]');
    const entry = document.querySelector('[data-testid="codrive-entry"]');
    return !document.querySelector('[data-testid="codrive-entry-error"]') && !!entry && entry.dataset.progressReviewCount === '1'
      && !!p && !p.querySelector('[data-auto-reconnect="true"]')
      && !!p.querySelector('[data-testid="progress-step-impl"][data-status="needs_review"]');
  })()`), 12_000);
  await evaluate(`window.__ui.setVisible(true)`);
  await waitFor('making the already recovered native sidebar visible shows real state immediately without another retry', () => evaluate(`(() => { const p = document.querySelector('.cdv-page[data-visible="true"]'); return !!p && !p.querySelector('[data-auto-reconnect="true"]') && !document.querySelector('[data-testid="sidebar-retry"]') && !!p.querySelector('[data-testid="progress-step-impl"][data-status="needs_review"]'); })()`));
  stateDelayMs = 0;

  progressOut = await tool('codrive_progress', { action: 'cancel', reason: '发布完成，关闭旧清单' }, 'sess-ui');
  assert.match(progressOut, /已取消进度/);
  assert.match(progressOut, /旧步骤仅留作历史记录，不再是待处理事项/);
  assert.doesNotMatch(progressOut, /待处理｜/);
  await evaluate(`window.dispatchEvent(new Event('focus'))`);
  await waitFor('closing a finished checklist archives cancelled steps instead of leaving an obsolete pending badge', () => evaluate(`(() => {
    const p = document.querySelector('[data-testid="progress-card"]');
    const note = document.querySelector('[data-testid="progress-cancelled-note"]');
    const entry = document.querySelector('[data-testid="codrive-entry"]');
    return !!p && p.dataset.planStatus === 'cancelled' && !!note && note.textContent.includes('发布完成，关闭旧清单')
      && note.textContent.includes('不再计入待处理') && !document.querySelector('[data-testid="progress-step-impl"]')
      && !document.querySelector('[data-testid="progress-verify-impl"]') && !document.querySelector('[data-testid="progress-reopen-impl"]')
      && !document.querySelector('[data-testid="tab-progress-count"]') && entry && entry.dataset.progressReviewCount === '0'
      && (() => {
        const expected = Number(entry.dataset.openCount) + Number(entry.dataset.inputReviewCount);
        const badge = document.querySelector('[data-testid="codrive-attention-badge"]');
        return expected === 0 ? !badge : !!badge && badge.getAttribute('aria-label') === expected + ' 项待处理';
      })();
  })()`));


  // v0.27 usability acceptance: one quiet task desk, with a real question
  // answerable in place. Opening the technical surfaces earlier in this test
  // deliberately leaves them open; 「回到任务台」 must close both the detail
  // body and the advanced tab strip, not leave a half-compact page.
  await evaluate(`document.querySelector('[data-testid="tab-flow"]').click()`);
  await evaluate(`document.querySelector('[data-testid="codrive-compact-toggle"]').click()`);
  await waitFor('回到任务台 collapses advanced tabs and detailed task records together', () => evaluate(`(() => {
    const page = document.querySelector('.cdv-page');
    const more = document.querySelector('[data-testid="tabs-more-toggle"]');
    const acceptance = document.querySelector('[data-testid="lane-acceptance-l-1"]');
    return page.dataset.compact === 'true' && more.getAttribute('aria-expanded') === 'false'
      && !document.querySelector('[data-testid="tab-progress"]') && !document.querySelector('[data-testid="tab-design"]')
      && !document.querySelector('[data-testid="utterance-input"]') && !document.querySelector('[data-testid="cost-card"]')
      && !!acceptance && getComputedStyle(acceptance).display === 'none'
      && !document.querySelector('[data-testid="policy-mode"]')
      && !!document.querySelector('[data-testid="lane-l-1"]')
      && document.querySelector('[data-testid="simple-flow-intro"]').textContent.includes('主会话会自己拆解、派活、验收');
  })()`));

  const deskQuestion = '任务台验收：这次先交付哪一版？';
  out = await tool('codrive_ask', { action: 'ask', question: deskQuestion, options: ['先交付蓝色版', '先交付绿色版'], risk: 'low', reversible: true }, 'sess-ui');
  assert.match(out, /已提交决策请求/);
  const deskQ = (await apiState()).questions.find((q) => q.question === deskQuestion);
  assert.ok(deskQ && deskQ.status === 'open', 'a low-risk reversible question reaches the compact desk without auto-answering');
  await evaluate(`window.dispatchEvent(new Event('focus'))`);
  await waitFor('an open question appears directly on the default task desk with working controls', () => evaluate(`(() => {
    const host = document.querySelector('[data-testid="flow-question-list"]');
    const card = host && [...host.querySelectorAll('.cdv-qcard')].find((c) => c.textContent.includes(${JSON.stringify(deskQuestion)}));
    return document.querySelector('.cdv-page').dataset.compact === 'true' && !!host && !!card
      && card.textContent.includes('低风险') && card.textContent.includes('可逆')
      && card.querySelectorAll('input[type="radio"]').length === 2
      && !!card.querySelector('textarea') && [...card.querySelectorAll('button')].some((b) => b.textContent.includes('发送答复'));
  })()`));
  await evaluate(`(() => {
    const card = [...document.querySelectorAll('[data-testid="flow-question-list"] .cdv-qcard')].find((c) => c.textContent.includes(${JSON.stringify(deskQuestion)}));
    if (!card) throw new Error('desk question card missing');
    const comment = card.querySelector('textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(comment, '就按这个优先交付');
    comment.dispatchEvent(new Event('input', { bubbles: true }));
    card.querySelector('input[type="radio"]').click();
  })()`);
  await waitFor('selecting an option enables direct send and preserves the human comment', () => evaluate(`(() => {
    const card = [...document.querySelectorAll('[data-testid="flow-question-list"] .cdv-qcard')].find((c) => c.textContent.includes(${JSON.stringify(deskQuestion)}));
    const send = card && [...card.querySelectorAll('button')].find((b) => b.textContent.includes('发送答复'));
    return !!card && card.querySelector('textarea').value === '就按这个优先交付'
      && card.querySelector('input[type="radio"]').checked && !!send && !send.disabled;
  })()`));
  await evaluate(`(() => { const card = [...document.querySelectorAll('[data-testid="flow-question-list"] .cdv-qcard')].find((c) => c.textContent.includes(${JSON.stringify(deskQuestion)})); const send = card && [...card.querySelectorAll('button')].find((b) => b.textContent.includes('发送答复')); if (!send || send.disabled) throw new Error('desk question send button unavailable'); send.click(); })()`);
  const deskDecisionText = deskQuestion + ' → 先交付蓝色版';
  await waitFor('answering directly on the task desk writes a human decision and removes the open card', async () => {
    const s = await apiState();
    const q = s.questions.find((item) => item.id === deskQ.id);
    const decision = s.entries.find((entry) => entry.sourceQuestionId === q?.id);
    return q?.status === 'answered' && q.answer?.optionId === 'a' && q.answer?.comment === '就按这个优先交付'
      && decision?.kind === 'decision' && decision?.by?.role === 'human' && decision?.text === deskDecisionText
      && await evaluate(`!([...document.querySelectorAll('[data-testid="flow-question-list"] .cdv-qcard')].some((c) => c.textContent.includes(${JSON.stringify(deskQuestion)})))`);
  });

  console.log(`UI smoke OK v0.28.0: sidebar and settings offer a one-click update download that installs the verified archive, shows the restart-required state, preserves backups and keeps manual checks available; task acceptance criteria keep stable ids and requirement bindings in worker and main context; checks carry item-specific evidence, reviewer, time, baseline version and fingerprint; a design change invalidates only affected evidence with reason and preserves old evidence, independent criteria keep their old evidence, and re-verifying one item cannot revive or overwrite unaffected results. superseded decisions, old versions, retired requirements, resolved questions, recent activity and unconfirmed drafts start folded but stay expandable; the server attention projection supplies the same live actionable counts to the sidebar and entry, with zero for read-only siblings; stale real edits are rejected and refreshed, while send/pause/review flow actions are not blocked by concurrent writes; rapid duplicate clicks make one RPC and one native submission. v0.23.2: unconfirmed automatic and agent drafts stay in a default-closed shelf and move live when confirmed; repeated ordinary messages no longer accumulate task-note drafts; ordinary typo and low-confidence wording fixes are auto-adopted and submitted with one native Enter, with system (not human) sign-off and a quiet audit log; the busy hint waits about a second and disappears on native take-over or edit; dictionary protection preserves the original fragment; only a concrete plan-changing ambiguity stops submission behind a high-contrast alert with explicit interpretations; choosing sends once with human sign-off; slow-review and edited-draft paths withdraw late results without duplicate sends or overwrites. Task progress keeps human-only verify/reopen, evidence/blockers and live attention routing; cancelling a finished checklist archives its steps without stale pending labels or a badge; failed refresh/entry retry remains actionable; startup and restored inactive sidebars read immediately and auto-retry with visible reconnect status, retaining the last view and clearing without a click once service returns; plus update reminder on both sidebar and settings, shared forced-check refresh, persisted auto-check interval choices and live reschedule; stable adaptive polling and persisted active tab; composer + sidebar quick pause/resume; fresh-session guidance; consistent policy colours; native settings with bounded persisted recent-activity count; on-demand clearly labelled machine translation preserving original; keyboard/toggle folding without data loss; real folder detection plus reversible override warning; semantic colour hierarchy; native-composer draft sync; native right-sidebar page; unique-main identity and explicit takeover; read-only sibling UI; untruncated raw words only to main; living design versions/tombstones/restore; scoped worker; checkpoint; quiet self-report vs main-verified acceptance; persistent revocable policy; cross-workspace isolation.`);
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
