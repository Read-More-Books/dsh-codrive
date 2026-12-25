// End-to-end UI regression: actual client.js + actual React 19 from the
// installed DSH, driven through headless Edge. Backend is the real plugin
// route/store on a throwaway stateDir; real user state is never opened.
//
// Run: npm run ui-smoke
// Optional: DSH_REACT_LIB=<path to dsh-client-ui-react/lib>
//           UI_SMOKE_SCREENSHOT=<png output path>
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect as tcpConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { apply } from '../index.js';
import { createStore, resolveWorkspace } from '../lib/core.js';
import { archiveResponse, makeUpdateArchive } from '../test/update-fixture.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const project = dirname(here);
const pkg = JSON.parse(readFileSync(join(project, 'package.json'), 'utf8'));
const SMOKE_LATEST = '0.35.1'; // 模拟的远端新版必须严格新于本地 package.version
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
const dirC = join(base, 'gamma');
mkdirSync(dirA, { recursive: true });
mkdirSync(dirB, { recursive: true });
mkdirSync(dirC, { recursive: true });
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
    // DSH's session registry exposes the live agent's status (`running` or
    // `idle`); interrupt/end changes that status. Keep the double faithful so
    // the real cancellation code can verify settlement instead of guessing.
    entry.agent = { id: childId, status: 'running', session: { header: { cwd: options.parent.session.header.cwd, agentPreset: 'orch-executor', title: entry.label } } };
    sessions.set(childId, entry.agent);
    return { childId, name: entry.name };
  },
  activations: new Map(),
  async sendMessage(root, targetId, content, options) {
    const entry = this.activations.get(targetId);
    if (!entry) throw new Error(`unknown child ${targetId}`);
    options?.signal?.throwIfAborted();
    entry.status = 'running';
    entry.agent.status = 'running';
    entry.messages.push(content?.[0]?.text || '');
    subagentEvents.push({ type: 'message', id: targetId, parentId: root?.id, text: content?.[0]?.text || '' });
    return { accepted: true };
  },
  interrupt(targetId, options) {
    const entry = this.activations.get(targetId);
    subagentEvents.push({ type: 'interrupt', id: targetId, kind: options?.kind });
    if (entry) {
      if (entry.status === 'running') entry.status = 'stopped';
      entry.agent.status = 'idle';
      entry.interrupts = [...(entry.interrupts || []), options?.kind];
    }
    return true;
  },
  finish(targetId, stopReason = 'completed', text = '') {
    const entry = this.activations.get(targetId);
    if (!entry) throw new Error(`unknown child ${targetId}`);
    entry.status = 'done';
    entry.agent.status = 'idle';
    entry.stopReason = stopReason;
    const info = { id: targetId, parentSessionId: entry.parentId, stopReason, lastAssistantMessage: [{ type: 'text', text }] };
    for (const listener of listeners.get('subagent/end') || []) listener(info);
  },
};
let registryRows = [{ id: 'a', title: 'Alpha', path: dirA }, { id: 'b', title: 'Beta', path: dirB }];
const services = {
  agents: { get: (id) => sessions.get(id) },
  subagents: subagentRuntime,
  workspaceRegistry: { list: () => registryRows },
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
    // Native controls (summary/button) activate on the character produced by
    // Enter, not on a bare rawKeyDown. Supplying text generates the real
    // keypress/click sequence in Chromium rather than a synthetic DOM event.
    const text = name === 'Enter' ? '\r' : name === 'Space' ? ' ' : undefined;
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers, ...(text ? { text, unmodifiedText: text } : {}) });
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
  const moreClosed = await evaluate(`(() => {
    const more = document.querySelector('[data-testid="tabs-more-toggle"]');
    const style = getComputedStyle(more);
    return { text: more.textContent.trim(), color: style.color, background: style.backgroundColor };
  })()`);
  assert.deepEqual(moreClosed, { text: '更多', color: 'rgb(37, 99, 235)', background: 'rgba(59, 130, 246, 0.12)' }, 'the collapsed More control has the visible blue utility colour, not the neutral gray tab style');
  assert.equal(await evaluate(`!!document.querySelector('.cdv-layer,.cdv-panel,[role="dialog"]')`), false, 'no floating modal');
  assert.equal((await apiState()).identity.role, 'main');

  // The detailed surfaces remain available on demand. Open them explicitly
  // for the existing technical regression suite below; the compact-to-full
  // preference persists just like a returning user would expect.
  await evaluate(`document.querySelector('[data-testid="codrive-compact-toggle"]').click()`);
  await waitFor('完整详情 restores the composer and editing controls on demand', () => evaluate(`document.querySelector('.cdv-page').dataset.compact === 'false' && !!document.querySelector('[data-testid="utterance-input"]') && !!document.querySelector('[data-testid="policy-mode"]') && !!document.querySelector('[data-testid="column-folds"]') && !!document.querySelector('[data-testid="review-dictionary"]')`));
  await evaluate(`document.querySelector('[data-testid="tabs-more-toggle"]').click()`);
  await waitFor('更多 expands the advanced records tabs', () => evaluate(`document.querySelector('[data-testid="tabs-more-toggle"]').getAttribute('aria-expanded') === 'true' && ['progress','design','brief','inbox'].every((id) => !!document.querySelector('[data-testid="tab-'+id+'"]'))`));
  await waitFor('收起高级 visually settles on the filled blue-indigo state', () => evaluate(`(() => { const style = getComputedStyle(document.querySelector('[data-testid="tabs-more-toggle"]')); return style.color === 'rgb(255, 255, 255)' && /^linear-gradient\\(135deg, rgb\\(37, 99, 235\\), rgb\\(79, 70, 229\\)\\)$/.test(style.backgroundImage); })()`));
  const moreExpanded = await evaluate(`(() => {
    const more = document.querySelector('[data-testid="tabs-more-toggle"]');
    const style = getComputedStyle(more);
    return { text: more.textContent.trim(), color: style.color, backgroundImage: style.backgroundImage };
  })()`);
  assert.equal(moreExpanded.text, '收起高级');
  assert.equal(moreExpanded.color, 'rgb(255, 255, 255)', 'the expanded 收起高级 control switches to white text');
  assert.match(moreExpanded.backgroundImage, /^linear-gradient\(135deg, rgb\(37, 99, 235\), rgb\(79, 70, 229\)\)$/, 'the expanded 收起高级 control switches to the solid blue-indigo fill');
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

  // v0.31: real host events feed the row while the worker is still running.
  // The browser receives assistant deltas and a tool name, never hidden
  // reasoning or tool arguments, through the real plugin route and poll.
  const childId = st.lanes[0].ownerSessionId;
  const emitHost = (event, ...args) => { for (const listener of listeners.get(event) || []) listener(...args); };
  emitHost('agent/status', { agent: { id: childId }, status: 'running' });
  emitHost('session/event', { id: childId }, { type: 'turn/start' });
  const secretReasoning = 'SECRET-REASONING-DO-NOT-RENDER';
  const secretArgument = 'SECRET-TOOL-ARGUMENT-DO-NOT-RENDER';
  const streamHandler = (listeners.get('llm/stream') || [])[0];
  assert.equal(typeof streamHandler, 'function', 'the plugin observes the real model-stream waterfall');
  const observed = streamHandler({ sessionId: childId }, () => (async function* () {
    yield { type: 'reasoning-delta', index: 0, text: secretReasoning };
    yield { type: 'text-delta', index: 1, text: '正在检查登录配置' };
    yield { type: 'tool-call-delta', index: 2, name: 'read_file', argumentsDelta: secretArgument };
    yield { type: 'finish', reason: 'tool_use' };
  })());
  for await (const _chunk of observed) { /* consume the wrapped host stream */ }
  let liveState;
  await waitFor('lane live activity is served as read-only data while still running', async () => {
    liveState = (await apiState()).lanes[0].live;
    return liveState?.phase === 'tool' && liveState.tool === 'read_file' && liveState.text.includes('正在检查登录配置');
  });
  assert.doesNotMatch(JSON.stringify(liveState), /SECRET-REASONING|SECRET-TOOL-ARGUMENT/);
  await waitFor('running task card shows what the child is doing and hides internal details', () => evaluate(`(() => {
    const live = document.querySelector('[data-testid="lane-live-l-1"]');
    return !!live && live.dataset.phase === 'tool' && live.textContent.includes('正在检查登录配置')
      && live.textContent.includes('read_file') && live.textContent.includes('正在操作')
      && !live.textContent.includes('SECRET-REASONING') && !live.textContent.includes('SECRET-TOOL-ARGUMENT');
  })()`));

  // Worker can write its own bounded handoff; it cannot self-accept.
  out = await tool('codrive_lane', { action: 'checkpoint', summary: '按钮颜色已实现并补充截图脚本', verified: '组件测试 3/3 通过', open: '需主会话看真实截图', next: '等待主会话验收' }, childId);
  assert.match(out, /交接点 v1/);
  assert.match(await tool('codrive_verify', { laneId: 'l-1', verdict: 'accepted', summary: '子会话自称完成', evidence: '无' }, childId), /只由唯一主会话|主会话/);
  assert.equal((await apiState()).lanes[0].verificationStatus, 'pending', 'worker cannot accept itself');
  await waitFor('UI shows checkpoint while task still pending verification', async () => (await apiState()).lanes[0].checkpoint?.revision === 1 && await evaluate(`!!document.querySelector('[data-testid="lane-checkpoint-l-1"]') && T.text().includes('组件测试 3/3 通过') && T.text().includes('待主会话验收')`));

  // Completion is only a self report until the main verifies with evidence.
  subagentRuntime.finish(childId, 'completed', '实现完成：主按钮 #2563eb，附截图 screenshot.png。');
  await waitFor('finished worker becomes done but not accepted', async () => { const s = await apiState(); return s.lanes[0].status === 'done' && s.lanes[0].verificationStatus === 'pending' && s.lanes[0].lastOutput.includes('screenshot.png'); });
  assert.equal((await apiState()).lanes[0].live, null, 'the finished worker leaves no stale live progress behind');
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
  await waitFor('alpha returns with its own durable history while the project directory stays global', () => evaluate(`!!document.querySelector('[data-testid="lane-l-1"]') && T.text().includes('设置页按钮改蓝') && T.text().includes('998 元') && !!document.querySelector('[data-testid="projects-center"]') && T.text().includes('刚才颜色太冷了')`));

  // v0.34.1: read the outer disclosure itself (geometry, native semantics,
  // mounted descendants) before opening it or adding fixture tasks.
  const readCenter = () => evaluate(`(() => {
    const center = document.querySelector('[data-testid="projects-center"]');
    if (!center) return null;
    const summary = center.querySelector('[data-testid="projects-center-summary"]');
    const chevron = center.querySelector('[data-testid="projects-center-chevron"]');
    const title = center.querySelector('[data-testid="projects-center-title"]');
    const body = center.querySelector('[data-testid="projects-center-body"]');
    const marker = chevron && getComputedStyle(chevron, '::before');
    const box = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
    return {
      open: center.open, tag: center.tagName, summaryTag: summary && summary.tagName, summary: summary && box(summary),
      chevron: chevron && box(chevron), title: title && box(title), titleText: title && title.textContent, titleChildren: title && title.childElementCount,
      chevronText: chevron && chevron.textContent, chevronAria: chevron && chevron.getAttribute('aria-hidden'),
      marker: marker && { width: marker.width, height: marker.height, transform: marker.transform, leftColor: marker.borderLeftColor },
      display: getComputedStyle(summary).display, listStyle: getComputedStyle(summary).listStyleType,
      directChildren: [...center.children].map((el) => el.getAttribute('data-testid')),
      bodyPresent: !!body, projects: center.querySelectorAll('.cdv-project').length,
      artifactSpace: !!center.querySelector('[data-testid="artifact-space"]'),
      artifactSpaceOpen: center.querySelector('[data-testid="artifact-space"]')?.open ?? null,
      artifactForm: !!center.querySelector('[data-testid="artifact-form"]'),
      artifactTitle: center.querySelector('[data-testid="artifact-title"]')?.value ?? null,
      artifactRef: center.querySelector('[data-testid="artifact-ref"]')?.value ?? null,
      artifactEvidence: center.querySelector('[data-testid="artifact-evidence"]')?.value ?? null,
      text: center.textContent,
    };
  })()`);
  const assertCenterFolded = (center, expectedCount, why) => {
    assert.ok(center, `${why}: center exists`);
    assert.equal(center.tag, 'DETAILS', `${why}: uses a native details disclosure`);
    assert.equal(center.summaryTag, 'SUMMARY', `${why}: uses its native keyboard-accessible summary`);
    assert.equal(center.open, false, `${why}: the whole center starts folded`);
    assert.equal(center.titleText, `跨项目任务中心（${expectedCount}）`, `${why}: one compact title/count remains`);
    assert.equal(center.titleChildren, 0, `${why}: the title is plain text`);
    assert.equal(center.chevronText, '', `${why}: arrow glyph contributes no text`);
    assert.equal(center.chevronAria, 'true', `${why}: decorative arrow is hidden from assistive technology`);
    assert.deepEqual(center.directChildren, ['projects-center-summary'], `${why}: only the summary exists while folded`);
    assert.equal(center.bodyPresent, false, `${why}: center body is not mounted while folded`);
    assert.equal(center.projects, 0, `${why}: workspace rows are not mounted while folded`);
    assert.equal(center.artifactSpace, false, `${why}: artifact area is not mounted while folded`);
    assert.equal(center.artifactForm, false, `${why}: artifact registration form is not mounted while folded`);
    assert.equal(center.text, `跨项目任务中心（${expectedCount}）`, `${why}: no workspace or artifact content leaks into the folded copy`);
    assert.equal(center.display, 'flex', `${why}: marker and title share a compact flex row`);
    assert.equal(center.listStyle, 'none', `${why}: native marker is replaced by the controlled chevron`);
    assert.equal(center.marker.width, '5px', `${why}: painted chevron has a real width`);
    assert.equal(center.marker.height, '8px', `${why}: painted chevron has a real height`);
    assert.match(center.marker.leftColor, /^rgb\(/, `${why}: chevron is painted in the theme colour`);
    assert.ok(['none', 'matrix(1, 0, 0, 1, 0, 0)'].includes(center.marker.transform), `${why}: folded chevron points sideways`);
    assert.ok(center.summary.height <= 28, `${why}: folded summary stays one quiet line (${center.summary.height}px)`);
    assert.ok(center.title.height <= 24, `${why}: title itself stays one line (${center.title.height}px)`);
    assert.ok(Math.abs((center.chevron.top + center.chevron.bottom) / 2 - (center.title.top + center.title.bottom) / 2) <= 1, `${why}: chevron and label share one centre line`);
    assert.ok(center.chevron.right <= center.title.left + 0.5, `${why}: chevron precedes the title on the same row`);
  };
  const assertCenterExpanded = (center, expectedCount, why) => {
    assert.ok(center, `${why}: center exists`);
    assert.equal(center.open, true, `${why}: details is open`);
    assert.deepEqual(center.directChildren, ['projects-center-summary', 'projects-center-body'], `${why}: one summary and one body`);
    assert.equal(center.bodyPresent, true, `${why}: body mounts only after opening the center`);
    assert.equal(center.projects, expectedCount, `${why}: every automatically discovered workspace is present`);
    assert.equal(center.artifactSpace, true, `${why}: artifact area now lives inside the opened center`);
    assert.equal(center.titleText, `跨项目任务中心（${expectedCount}）`, `${why}: title keeps the discovered count`);
    assert.notEqual(center.marker.transform, 'none', `${why}: chevron rotates to show expanded state`);
    assert.equal(/^matrix\(1, 0, 0, 1,/.test(center.marker.transform), false, `${why}: expanded marker is visibly rotated`);
  };
  const centerChevronTurned = (center) => center?.open === true && center.marker.transform !== 'none' && !/^matrix\(1, 0, 0, 1,/.test(center.marker.transform);
  const centerChevronSideways = (center) => center?.open === false && ['none', 'matrix(1, 0, 0, 1, 0, 0)'].includes(center.marker.transform);
  assert.equal(await evaluate(`document.querySelector('.cdv-page').dataset.compact`), 'false', 'the detailed task desk is active when the default-fold regression begins');
  const initialDirectory = await apiState();
  assert.ok(initialDirectory.projects.length >= 2, 'the fixture has auto-discovered workspaces before the center is opened');
  const foldedCenter = await readCenter();
  assertCenterFolded(foldedCenter, initialDirectory.projects.length, 'initial detailed desktop');
  // The visible title itself is a click target: the click bubbles to summary.
  await evaluate(`document.querySelector('[data-testid="projects-center-title"]').click()`);
  await waitFor('clicking the compact center title reveals the auto-discovered directory and turns its chevron', async () => centerChevronTurned(await readCenter()));
  const openedCenter = await readCenter();
  assertCenterExpanded(openedCenter, initialDirectory.projects.length, 'opened by the title');
  assert.ok(Math.abs(openedCenter.summary.top - foldedCenter.summary.top) <= 1, 'opening in place does not jump the center heading around');
  assert.ok(openedCenter.summary.width <= foldedCenter.summary.width + 1, 'the opened heading keeps its compact width');
  assert.equal(openedCenter.artifactSpaceOpen, true, 'inside the opened center the artifact area retains its detailed-mode default');
  assert.equal(openedCenter.artifactForm, true, 'artifact controls are mounted in the opened center even while their own area is folded');
  const openedProjects = JSON.parse(await evaluate(`JSON.stringify([...document.querySelectorAll('.cdv-project')].map((el) => ({ name: el.querySelector('.cdv-project-name').textContent, open: el.open, taskRows: el.querySelector('.cdv-project-body').childElementCount })))`));
  assert.equal(openedProjects.length, initialDirectory.projects.length, 'no auto-discovered workspace is omitted by the outer fold');
  for (const row of openedProjects) {
    assert.equal(row.open, false, `${row.name}: opening the center alone never expands its workspaces`);
    assert.equal(row.taskRows, 0, `${row.name}: tasks stay unmounted until that workspace itself is opened`);
  }

  // v0.32: the project directory discovers every registered workspace on its
  // own. Rows are compact by default (name, path on its own line, counts),
  // expand to show real task progress, and update from ordinary polling.
  const projectStore = createStore({ root: stateDir });
  const wsB = resolveWorkspace(dirB, []);
  const projectActor = { role: 'agent', name: '跨项目集成测试' };
  const bRunning = projectStore.addLane(wsB, { title: '乙正在推进的任务', text: '实现乙的切片', rootSessionId: 'sess-b' }, projectActor).lane;
  projectStore.patchLane(wsB, bRunning.id, { status: 'running' });
  const bDone = projectStore.addLane(wsB, { title: '乙已完成验收的任务', text: '交付乙的产物', rootSessionId: 'sess-b' }, projectActor).lane;
  projectStore.patchLane(wsB, bDone.id, { status: 'done', verificationStatus: 'accepted' });
  const projectCard = (title) => `([...document.querySelectorAll('.cdv-project')].find((el) => el.querySelector('.cdv-project-name')?.textContent === ${JSON.stringify(title)}))`;
  const readProjectCard = (title) => evaluate(`(() => {
    const card = ${projectCard(title)};
    if (!card) return null;
    const summary = card.querySelector('.cdv-project-summary');
    const chevron = card.querySelector('.cdv-project-chevron');
    const name = card.querySelector('.cdv-project-name');
    const path = card.querySelector('.cdv-project-path');
    const counts = card.querySelector('.cdv-project-status');
    const box = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
    const marker = getComputedStyle(chevron, '::before');
    const nativeMarker = getComputedStyle(summary, '::marker');
    return {
      open: card.open, bodyChildren: card.querySelector('.cdv-project-body').childElementCount,
      name: name.textContent, nameChildren: name.childElementCount, path: path.textContent, pathTitle: path.title,
      counts: counts.textContent, summary: box(summary), chevron: box(chevron), title: box(name), pathBox: box(path), countsBox: box(counts),
      display: getComputedStyle(summary).display, columnGap: getComputedStyle(summary).columnGap,
      listStyle: getComputedStyle(summary).listStyleType, nativeMarker: nativeMarker.content,
      customMarker: { width: marker.width, height: marker.height, display: marker.display, transform: marker.transform,
        top: marker.borderTopWidth, bottom: marker.borderBottomWidth, left: marker.borderLeftWidth, right: marker.borderRightWidth,
        topColor: marker.borderTopColor, bottomColor: marker.borderBottomColor, leftColor: marker.borderLeftColor, style: marker.borderLeftStyle },
      chevronChildren: chevron.childElementCount, chevronText: chevron.textContent, ariaHidden: chevron.getAttribute('aria-hidden'),
      children: [...summary.children].map((el) => el.className), text: card.textContent,
    };
  })()`);
  const assertProjectLayout = (card, expectedName) => {
    assert.ok(card, `${expectedName}: workspace card is present`);
    assert.equal(card.open, false, `${expectedName}: starts folded`);
    assert.equal(card.bodyChildren, 0, `${expectedName}: folded tasks are not mounted`);
    assert.equal(card.name, expectedName, `${expectedName}: the title is the pure workspace name, never an arrow glyph`);
    assert.equal(card.nameChildren, 0, `${expectedName}: title contains only its text node`);
    assert.equal(card.pathTitle, card.path, `${expectedName}: complete path remains available`);
    assert.equal(card.path.length > 0, true, `${expectedName}: path is shown on its own row`);
    assert.equal(card.chevronText, '', `${expectedName}: custom marker contributes no text to the title or copy buffer`);
    assert.equal(card.chevronChildren, 0, `${expectedName}: custom marker is drawn by CSS`);
    assert.equal(card.ariaHidden, 'true', `${expectedName}: decorative marker is hidden from assistive technology`);
    assert.deepEqual(card.children, ['cdv-project-chevron', 'cdv-project-name', 'cdv-project-path', 'cdv-project-status'], `${expectedName}: inline marker precedes the pure name, then path and counts`);
    assert.equal(card.display, 'grid', `${expectedName}: summary uses the controlled two-column grid`);
    assert.equal(card.columnGap, '4px', `${expectedName}: marker and title have a compact gap, not a line break`);
    assert.equal(card.listStyle, 'none', `${expectedName}: native summary marker is disabled`);
    assert.deepEqual({ ...card.customMarker, transform: undefined, topColor: undefined, bottomColor: undefined, leftColor: undefined }, {
      width: '5px', height: '8px', display: 'block', transform: undefined, topColor: undefined, bottomColor: undefined, leftColor: undefined,
      top: '4px', bottom: '4px', left: '5px', right: '0px', style: 'solid',
    }, `${expectedName}: the inline triangle is a real CSS border glyph, not the native marker`);
    assert.equal(/rgba\(0, 0, 0, 0\)|transparent/.test(card.customMarker.topColor), true, `${expectedName}: transparent upper half of the triangle`);
    assert.equal(/rgba\(0, 0, 0, 0\)|transparent/.test(card.customMarker.bottomColor), true, `${expectedName}: transparent lower half of the triangle`);
    assert.equal(/rgba\(0, 0, 0, 0\)|transparent/.test(card.customMarker.leftColor), false, `${expectedName}: triangle is actually painted in the theme colour`);
    assert.ok(Math.abs((card.chevron.top + card.chevron.bottom) / 2 - (card.title.top + card.title.bottom) / 2) <= 1, `${expectedName}: marker and pure name share the same centre line (${card.chevron.top}/${card.title.top})`);
    assert.ok(card.chevron.left >= card.summary.left - 0.5 && card.chevron.right <= card.title.left + 0.5, `${expectedName}: marker sits before the name on the same row (${card.chevron.right} <= ${card.title.left})`);
    assert.ok(card.title.right <= card.summary.right + 0.5, `${expectedName}: title stays inside the summary`);
    assert.ok(card.pathBox.top >= card.title.bottom - 1, `${expectedName}: path is below the name`);
    assert.ok(card.countsBox.top >= card.pathBox.bottom - 1, `${expectedName}: counts are below the path`);
    assert.ok(Math.abs(card.pathBox.left - card.title.left) <= 0.5 && Math.abs(card.countsBox.left - card.title.left) <= 0.5, `${expectedName}: path and counts align under the title, clear of the marker column`);
    assert.match(card.counts.replace(/^当前项目 · /, ''), /^\d+\/\d+ 个子任务完成 · \d+ 个运行中$/, `${expectedName}: done/total and running counts stay compact on the final row`);
    assert.equal(card.text.includes('推进中') || card.text.includes('已完成 · 已验收'), false, `${expectedName}: folded card does not leak task rows`);
  };
  const initialProjects = JSON.parse(await evaluate(`JSON.stringify([...document.querySelectorAll('.cdv-project .cdv-project-name')].map((el) => el.textContent))`));
  assert.ok(initialProjects.includes('Alpha') && initialProjects.includes('Beta'), 'project center lists both registered workspaces');
  for (const title of initialProjects) assertProjectLayout(await readProjectCard(title), title);
  await waitFor('unopened beta workspace automatically shows its live task counts', () => evaluate(`(() => { const card = ${projectCard('Beta')}; return !!card && card.querySelector('.cdv-project-status').textContent.includes('1/2 个子任务完成') && card.querySelector('.cdv-project-status').textContent.includes('1 个运行中'); })()`));
  const compactBeta = await evaluate(`(() => { const card = ${projectCard('Beta')}; const title = card.querySelector('.cdv-project-name'); const path = card.querySelector('.cdv-project-path'); const body = card.querySelector('.cdv-project-body'); return { open: card.open, name: title.textContent, path: path.textContent, bodyChildren: body.childElementCount, text: card.textContent, titleBottom: title.getBoundingClientRect().bottom, pathTop: path.getBoundingClientRect().top }; })()`);
  assert.equal(compactBeta.open, false, 'other-workspace tasks are folded by default');
  assert.equal(compactBeta.name, 'Beta', 'the name line is only the workspace name');
  assert.equal(compactBeta.path, realpathSync.native(dirB), 'the complete path is shown separately');
  assert.ok(compactBeta.pathTop >= compactBeta.titleBottom - 1, 'the path has its own line below the name');
  assert.equal(compactBeta.bodyChildren, 0, 'task rows are not mounted while folded');
  assert.equal(compactBeta.text.includes('乙正在推进的任务'), false, 'unexpanded projects do not leak task details');
  await evaluate(`((${projectCard('Beta')}).querySelector('summary').click())`);
  await waitFor('expanding beta shows statuses of actual running and accepted subtasks', () => evaluate(`(() => { const card = ${projectCard('Beta')}; const text = card.textContent; return card.open && text.includes('乙正在推进的任务') && text.includes('推进中') && text.includes('乙已完成验收的任务') && text.includes('已完成 · 已验收'); })()`));
  const openedBeta = await waitFor('the controlled triangle rotates to show the expanded state', async () => {
    const card = await readProjectCard('Beta');
    return card?.open && card.customMarker.transform !== 'none' && !/^matrix\(1, 0, 0, 1,/.test(card.customMarker.transform) ? card : null;
  });
  assert.ok(Math.abs((openedBeta.chevron.top + openedBeta.chevron.bottom) / 2 - (openedBeta.title.top + openedBeta.title.bottom) / 2) <= 1, 'marker stays inline with the title while expanded');
  await evaluate(`((${projectCard('Beta')}).querySelector('summary').click())`);
  await waitFor('folding beta removes its expanded task rows again', () => evaluate(`(() => { const card = ${projectCard('Beta')}; return !card.open && card.querySelector('.cdv-project-body').childElementCount === 0; })()`));
  await waitFor('the triangle returns to its folded orientation', async () => { const card = await readProjectCard('Beta'); return card && !card.open && (card.customMarker.transform === 'none' || /^matrix\(1, 0, 0, 1,/.test(card.customMarker.transform)); });
  projectStore.addLane(wsB, { title: '乙实时新增的第三项', text: '无需刷新或重新连接', rootSessionId: 'sess-b' }, projectActor);
  registryRows = registryRows.map((row) => row.id === 'b' ? { ...row, title: 'Beta 已更名' } : row);
  registryRows = [...registryRows, { id: 'c', title: dirC, path: dirC }];
  await waitFor('ordinary polling reflects new beta work, its renamed title, and a newly registered gamma workspace', () => evaluate(`(() => { const cards = [...document.querySelectorAll('.cdv-project')]; const beta = cards.find((el) => el.querySelector('.cdv-project-name')?.textContent === 'Beta 已更名'); const gamma = cards.find((el) => el.querySelector('.cdv-project-name')?.textContent === 'gamma'); return !!beta && beta.textContent.includes('1/3 个子任务完成') && !!gamma && gamma.querySelector('.cdv-project-path').textContent === ${JSON.stringify(realpathSync.native(dirC))} && gamma.open === false; })()`));
  for (const title of ['Alpha', 'Beta 已更名', 'gamma']) assertProjectLayout(await readProjectCard(title), title);
  assertCenterExpanded(await readCenter(), 3, 'after directory polling');
  // Keep the outer center open while opening a workspace inside it. A new
  // task and its count must arrive through ordinary polling without folding
  // either layer or changing the sibling workspace.
  await evaluate(`((${projectCard('Beta 已更名')}).querySelector('summary')).click()`);
  await waitFor('opening a workspace inside the expanded center reveals its tasks without closing the center', () => evaluate(`(() => { const center = document.querySelector('[data-testid="projects-center"]'); const beta = ${projectCard('Beta 已更名')}; return center.open && beta.open && beta.textContent.includes('乙正在推进的任务') && beta.textContent.includes('乙实时新增的第三项') && beta.textContent.includes('1/3 个子任务完成') && ${projectCard('gamma')}.open === false; })()`));
  projectStore.addLane(wsB, { title: '乙实时追加的第四项', text: '展开着也能由普通轮询送达', rootSessionId: 'sess-b' }, projectActor);
  await waitFor('tasks and counts in the open workspace update by polling while both disclosures stay open', () => evaluate(`(() => { const center = document.querySelector('[data-testid="projects-center"]'); const beta = ${projectCard('Beta 已更名')}; return center.open && beta.open && beta.textContent.includes('乙实时追加的第四项') && beta.textContent.includes('1/4 个子任务完成') && ${projectCard('gamma')}.open === false; })()`));
  const liveOpenCenter = await readCenter();
  assertCenterExpanded(liveOpenCenter, 3, 'while an inner workspace receives live updates');
  assert.equal(liveOpenCenter.artifactSpaceOpen, true, 'live workspace updates leave the sibling artifact fold alone');
  assert.equal((await apiState()).artifacts.length, 0, 'the fixture starts with no registered artifacts');

  // Artifact registration remains available inside the opened center. Keep a
  // typed draft across folding and reopening the center to prove that only
  // the directory body is mounted conditionally, not the panel's form state.
  if (!(await readCenter()).artifactSpaceOpen) await evaluate(`document.querySelector('[data-testid="artifact-space"] > summary').click()`);
  await waitFor('the artifact area is open independently inside the center', () => evaluate(`(() => { const a = document.querySelector('[data-testid="artifact-space"]'); return a.open && !!a.querySelector('[data-testid="artifact-form"]'); })()`));
  await evaluate(`T.set(document.querySelector('[data-testid="artifact-title"]'), '跨项目折叠回归产物'); T.set(document.querySelector('[data-testid="artifact-ref"]'), 'commit: v0.34.1-center-fold'); T.set(document.querySelector('[data-testid="artifact-evidence"]'), '真实浏览器登记');`);
  await waitFor('typed artifact fields are controlled and visible', async () => { const c = await readCenter(); return c.artifactTitle === '跨项目折叠回归产物' && c.artifactRef === 'commit: v0.34.1-center-fold' && c.artifactEvidence === '真实浏览器登记'; });
  await evaluate(`document.querySelector('[data-testid="projects-center-summary"]').click()`);
  await waitFor('clicking the outer summary folds the whole center again and returns its chevron sideways', async () => centerChevronSideways(await readCenter()));
  assertCenterFolded(await readCenter(), 3, 'folded again after inner work');
  assert.equal((await apiState()).artifacts.length, 0, 'folding the center never submits the draft artifact');
  // A native keyboard activation on the chevron's summary reopens the same
  // disclosure. Focus is real, via DOM focus, and Enter is a real CDP key.
  await evaluate(`document.querySelector('[data-testid="projects-center-chevron"]').parentElement.focus()`);
  assert.equal(await evaluate(`document.activeElement?.getAttribute('data-testid') || ''`), 'projects-center-summary', 'native summary accepts keyboard focus');
  await key('Enter', 'Enter', 13);
  await waitFor('Enter on the focused center summary reopens it using native disclosure semantics', async () => (await readCenter())?.open === true);
  const reopenedCenter = await readCenter();
  assert.equal(reopenedCenter.artifactSpaceOpen, true, 'reopening the center remembers the artifact area’s open state during this view');
  assert.equal(reopenedCenter.artifactTitle, '跨项目折叠回归产物', 'center fold/unfold keeps the typed artifact title');
  assert.equal(reopenedCenter.artifactRef, 'commit: v0.34.1-center-fold', 'center fold/unfold keeps the typed artifact reference');
  assert.equal(reopenedCenter.artifactEvidence, '真实浏览器登记', 'center fold/unfold keeps the typed artifact evidence');
  assert.equal((await readProjectCard('Beta 已更名')).open, true, 'reopening the center restores the same view’s opened workspace');
  assert.equal(await evaluate(`!!(${projectCard('Alpha')}) && (${projectCard('Alpha')}).open`), false, 'a sibling workspace stays folded after reopening the center');
  await evaluate(`document.querySelector('[data-testid="artifact-space"] > summary').click()`);
  await waitFor('the artifact area can be folded without disturbing the open workspace', () => evaluate(`(() => { const a = document.querySelector('[data-testid="artifact-space"]'); return !a.open && (${projectCard('Beta 已更名')}).open && document.querySelector('[data-testid="projects-center"]').open; })()`));
  await evaluate(`document.querySelector('[data-testid="artifact-space"] > summary').click()`);
  await waitFor('reopening the artifact area keeps the draft intact', () => evaluate(`(() => { const a = document.querySelector('[data-testid="artifact-space"]'); return a.open && a.querySelector('[data-testid="artifact-title"]').value === '跨项目折叠回归产物' && a.querySelector('[data-testid="artifact-ref"]').value === 'commit: v0.34.1-center-fold' && a.querySelector('[data-testid="artifact-evidence"]').value === '真实浏览器登记'; })()`));
  await evaluate(`document.querySelector('[data-testid="artifact-form"]').requestSubmit()`);
  await waitFor('the real registration control still submits the artifact and syncs it into the directory', async () => {
    const state = await apiState();
    return state.artifacts.length === 1 && state.artifacts[0].title === '跨项目折叠回归产物' && await evaluate(`(() => { const a = document.querySelector('[data-testid="artifact-space"]'); return a.open && a.textContent.includes('跨项目折叠回归产物') && a.textContent.includes('commit: v0.34.1-center-fold') && a.textContent.includes('产物空间（1）') && document.querySelector('[data-testid="artifact-title"]').value === ''; })()`);
  });
  assert.equal((await readCenter()).open, true, 'registering an artifact leaves the center expanded');
  await evaluate(`document.querySelector('[data-testid="projects-center-chevron"]').click()`);
  await waitFor('the arrow itself folds the entire center and returns its chevron sideways', async () => centerChevronSideways(await readCenter()));
  assertCenterFolded(await readCenter(), 3, 'folded by the chevron after artifact registration');
  assert.equal((await apiState()).artifacts.length, 1, 'the registered artifact survives folding the center');
  await evaluate(`document.querySelector('[data-testid="projects-center-chevron"]').click()`);
  await waitFor('clicking the arrow reopens the center with the registered artifact and open workspace intact', async () => {
    const c = await readCenter();
    return c.open && c.artifactSpaceOpen && c.artifactTitle === '' && await evaluate(`(() => { const a = document.querySelector('[data-testid="artifact-space"]'); return !!a && a.textContent.includes('跨项目折叠回归产物') && !!(${projectCard('Beta 已更名')}) && (${projectCard('Beta 已更名')}).open && !(${projectCard('Alpha')}).open; })()`);
  });
  await waitFor('the reopened center chevron finishes turning', async () => centerChevronTurned(await readCenter()));
  assertCenterExpanded(await readCenter(), 3, 'reopened by the chevron');
  // Leave the workspace folded so the following independent-column regressions
  // start from their original layout and state.
  await evaluate(`((${projectCard('Beta 已更名')}).querySelector('summary')).click()`);
  await waitFor('the inner workspace still folds independently while the outer center remains open', () => evaluate(`(() => { const beta = ${projectCard('Beta 已更名')}; return !beta.open && beta.querySelector('.cdv-project-body').childElementCount === 0 && document.querySelector('[data-testid="projects-center"]').open; })()`));
  await evaluate(`document.querySelector('[data-testid="projects-center-summary"]').click()`);
  await waitFor('the center returns to its compact folded state', async () => (await readCenter())?.open === false);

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

  // v0.29: the composer never waits for or replaces a plan review. The
  // user's exact words go straight through the native input; review is an
  // asynchronous consequence of the host's inbox insertion.
  const modelQueue = [];
  let modelCalls = 0;
  services.agentDefaultModel = { currentSelection: () => ({ provider: 'ui-smoke-provider', model: 'ui-smoke-model' }) };
  services.llm = {
    stream(input) {
      assert.equal(input.provider, 'ui-smoke-provider');
      assert.equal(input.model, 'ui-smoke-model');
      assert.match(input.system, /计划/);
      modelCalls += 1;
      const reply = modelQueue.shift();
      if (typeof reply !== 'string') throw new Error('unexpected model review call');
      return (async function* () {
        yield { type: 'text-delta', text: reply.slice(0, Math.ceil(reply.length / 2)) };
        yield { type: 'text-delta', text: reply.slice(Math.ceil(reply.length / 2)) };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const submittedTexts = async () => JSON.parse(await evaluate(`JSON.stringify(window.__ui.openedCalls.filter((x) => x.submitted === 'sess-ui').map((x) => x.text))`));
  const raw = '帮我把设置页的按钮改成保存设置。';
  const callsBefore = modelCalls;
  const submitsBefore = (await submittedTexts()).length;
  const reviewPromptsBefore = prompts.length;
  await evaluate(`window.__ui.setNativeDraft('sess-ui', ${JSON.stringify(raw)})`);
  await waitFor('native draft is independent of any review gate', () => evaluate(`window.__ui.nativeInputs.get('sess-ui').state.draft === ${JSON.stringify(raw)}`));
  assert.equal(await evaluate(`document.getElementById('native-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`), true, 'plugin must not intercept native Enter');
  assert.equal(modelCalls, callsBefore, 'typing or pressing Enter must not start a model review');
  assert.equal((await submittedTexts()).length, submitsBefore, 'plugin does not submit on behalf of the host');
  await evaluate(`window.__ui.nativeInputs.get('sess-ui').actions.submit()`);
  await waitFor('host submits the exact raw text immediately without a plugin preflight', async () => {
    const texts = await submittedTexts();
    return texts.filter((t) => t === raw).length === 1
      && modelCalls === callsBefore && (await apiState()).inputReviews.every((r) => r.raw !== raw);
  });
  const conflictReply = JSON.stringify({
    summary: '新消息要求调整现有计划。',
    conflict: true,
    question: '这次是只改设置页的按钮，还是取消设置页的整体改版？',
    detail: '保留改版还是收缩范围，会影响正在执行的任务。',
    planDifference: '一条继续设置页改版，另一条取消改版，只保留按钮改动。',
  });
  modelQueue.push(conflictReply);
  for (const listener of listeners.get('agent/inbox/inserted') || []) listener({
    agent: sessions.get('sess-ui'),
    message: { id: 'ui-post-send-review', source: { kind: 'user' }, content: [{ type: 'text', text: raw }] },
  });
  let postReview;
  await waitFor('inbox insertion starts one background review without touching the sent message', async () => {
    const s = await apiState();
    postReview = s.postReviews.find((r) => r.messageId === 'ui-post-send-review');
    return modelCalls === callsBefore + 1 && postReview?.status === 'conflict' && !postReview.acknowledgedAt
      && prompts.length === reviewPromptsBefore;
  });
  assert.equal((await submittedTexts()).filter((t) => t === raw).length, 1, 'the original native submission stays single and unmodified');
  await waitFor('plan conflict appears prominently after sending with its difference and acknowledgement', () => evaluate(`(() => {
    const card = document.querySelector('[data-testid="post-review-conflict-${postReview.id}"]');
    return !!card && card.textContent.includes(${JSON.stringify(raw)}) && card.textContent.includes('和计划哪里不同')
      && card.textContent.includes('取消改版') && !!card.querySelector('[role="alert"], button');
  })()`));
  await evaluate(`document.querySelector('[data-testid="post-review-ack-${postReview.id}"]').click()`);
  await waitFor('acknowledging the warning preserves the original message and removes only the alert', async () => {
    const s = await apiState();
    const r = s.postReviews.find((x) => x.id === postReview.id);
    return !!r?.acknowledgedAt && r.raw === raw && r.status === 'conflict'
      && await evaluate(`!document.querySelector('[data-testid="post-review-conflict-${postReview.id}"]')`)
      && (await submittedTexts()).filter((t) => t === raw).length === 1;
  });
  modelQueue.length = 0;

  // v0.32 l-6: an unfinished background review is neither a failed send nor a
  // plan conflict. Both completions must be visible as quiet status notices,
  // never as alerts, and must stay out of the blocking attention badges.
  // Direct native delivery continues while the notice is on screen.
  const originalReviewLlm = services.llm;
  const originalReviewModel = services.agentDefaultModel;
  let reviewFault = null;
  services.llm = {
    stream(input) {
      if (reviewFault === 'abort') {
        modelCalls += 1;
        return (async function* () {
          yield { type: 'text-delta', text: '{"summary":"还没复审完' };
          const error = new Error('UI smoke injected stream abort');
          error.name = 'AbortError';
          throw error;
        })();
      }
      return originalReviewLlm.stream(input);
    },
  };
  const entryAttention = async () => JSON.parse(await evaluate(`JSON.stringify((() => {
    const entry = document.querySelector('[data-testid="codrive-entry"]');
    return entry ? {
      open: entry.dataset.openCount, input: entry.dataset.inputReviewCount, progress: entry.dataset.progressReviewCount,
      conflict: !!document.querySelector('[data-testid="codrive-entry-conflict"]'),
    } : null;
  })())`));
  const unfinishedNotice = async (id) => JSON.parse(await evaluate(`JSON.stringify((() => {
    const el = document.querySelector('[data-testid="post-review-unfinished-${id}"]');
    if (!el) return null;
    const cs = getComputedStyle(el);
    const box = el.getBoundingClientRect();
    const ack = el.querySelector('[data-testid="post-review-unfinished-ack-${id}"]');
    return {
      tag: el.tagName, role: el.getAttribute('role'), text: el.textContent, width: box.width, height: box.height,
      borderWidth: cs.borderLeftWidth, borderColor: cs.borderLeftColor,
      alert: !!el.closest('.cdv-conflict-alert,[role="alert"]'),
      conflictCard: !!document.querySelector('[data-testid="post-review-conflict-${id}"]'),
      ackEnabled: !!ack && !ack.disabled,
    };
  })())`));
  try {
    const attentionBeforeUnfinished = await entryAttention();
    const callsBeforeUnavailable = modelCalls;
    const rawUnavailable = '模型不可用时，这条新原话仍直接送达，不等后台复审。';
    services.agentDefaultModel = { currentSelection: () => null };
    await evaluate(`window.__ui.setNativeDraft('sess-ui', ${JSON.stringify(rawUnavailable)})`);
    await waitFor('a new draft stays native while no model is selected', () => evaluate(`window.__ui.nativeInputs.get('sess-ui').state.draft === ${JSON.stringify(rawUnavailable)}`));
    await evaluate(`window.__ui.nativeInputs.get('sess-ui').actions.submit()`);
    await waitFor('the host submits the raw words once even though the background model is unavailable', async () => {
      const texts = await submittedTexts();
      return texts.filter((text) => text === rawUnavailable).length === 1 && modelCalls === callsBeforeUnavailable;
    });
    emitHost('agent/inbox/inserted', {
      agent: sessions.get('sess-ui'),
      message: { id: 'ui-post-review-unavailable', source: { kind: 'user' }, content: [{ type: 'text', text: rawUnavailable }] },
    });
    let unavailableReview;
    await waitFor('the unavailable background review is persisted with reason and time', async () => {
      const s = await apiState();
      unavailableReview = s.postReviews.find((r) => r.messageId === 'ui-post-review-unavailable');
      return unavailableReview?.status === 'unavailable' && unavailableReview.errorCode === 'MODEL_UNAVAILABLE'
        && unavailableReview.error === '未选择当前对话模型' && Number.isFinite(Date.parse(unavailableReview.reviewedAt))
        && unavailableReview.raw === rawUnavailable && !s.attention.reviewIds.includes(unavailableReview.id);
    });
    assert.equal(modelCalls, callsBeforeUnavailable, 'no model stream is attempted without a selection');
    await waitFor('unavailable review renders as a low-key, dismissible status notice rather than a send failure or conflict', async () => {
      const notice = await unfinishedNotice(unavailableReview.id);
      return !!notice && notice.tag === 'DIV' && notice.role === 'status' && notice.width > 180 && notice.height > 24
        && notice.borderWidth === '3px' && notice.borderColor === 'rgb(148, 163, 184)'
        && notice.ackEnabled && !notice.alert && !notice.conflictCard
        && notice.text.includes('该条后台复审未完成') && notice.text.includes('后台复审暂时不可用')
        && notice.text.includes('原话已正常送达主会话') && notice.text.includes('无需重发、重新确认或调整计划')
        && notice.text.includes('原因：未选择当前对话模型')
        && !/发送失败|未发送|和计划哪里不同|需要确认方向|请重新确认|请重发/.test(notice.text);
    }, 15_000);
    assert.deepEqual(await entryAttention(), attentionBeforeUnfinished, 'an unavailable review does not enter the blocking attention badge');
    assert.equal((await submittedTexts()).filter((text) => text === rawUnavailable).length, 1);

    // A second real native submit while the first notice is visible is not
    // blocked by it. Its stream aborts mid-review; the handler's finally path
    // seals it interrupted and the sidebar renders the matching quiet notice.
    reviewFault = 'abort';
    services.agentDefaultModel = originalReviewModel;
    const rawInterrupted = '复审被中断时，这条原话也照常直发，不需要重新确认。';
    const callsBeforeInterrupted = modelCalls;
    await evaluate(`window.__ui.setNativeDraft('sess-ui', ${JSON.stringify(rawInterrupted)})`);
    await waitFor('typing remains available while the unfinished notice is visible', () => evaluate(`window.__ui.nativeInputs.get('sess-ui').state.draft === ${JSON.stringify(rawInterrupted)} && !!document.querySelector('[data-testid="post-review-unfinished-${unavailableReview.id}"]')`));
    await evaluate(`window.__ui.nativeInputs.get('sess-ui').actions.submit()`);
    await waitFor('native delivery is not blocked by the unfinished notice', async () => (await submittedTexts()).filter((text) => text === rawInterrupted).length === 1);
    emitHost('agent/inbox/inserted', {
      agent: sessions.get('sess-ui'),
      message: { id: 'ui-post-review-interrupted', source: { kind: 'user' }, content: [{ type: 'text', text: rawInterrupted }] },
    });
    let interruptedReview;
    await waitFor('an aborted stream is sealed interrupted with its reason and timestamp', async () => {
      const s = await apiState();
      interruptedReview = s.postReviews.find((r) => r.messageId === 'ui-post-review-interrupted');
      return interruptedReview?.status === 'interrupted' && interruptedReview.errorCode === 'MODEL_ABORTED'
        && interruptedReview.error === '模型审校取消' && Number.isFinite(Date.parse(interruptedReview.reviewedAt))
        && interruptedReview.raw === rawInterrupted && !s.attention.reviewIds.includes(interruptedReview.id);
    });
    assert.equal(modelCalls, callsBeforeInterrupted + 1, 'the interrupted stream is invoked once and never retried');
    assert.equal((await apiState()).postReviews.find((r) => r.id === unavailableReview.id).status, 'unavailable', 'the new direct send does not replace the earlier review');
    await waitFor('interrupted review renders its own quiet notice while the first notice stays visible', async () => {
      const notice = await unfinishedNotice(interruptedReview.id);
      return !!notice && notice.tag === 'DIV' && notice.role === 'status' && notice.width > 180 && notice.height > 24
        && notice.borderWidth === '3px' && notice.borderColor === 'rgb(148, 163, 184)'
        && notice.ackEnabled && !notice.alert && !notice.conflictCard
        && notice.text.includes('该条后台复审未完成') && notice.text.includes('后台复审被中断')
        && notice.text.includes('原话已正常送达主会话') && notice.text.includes('无需重发、重新确认或调整计划')
        && notice.text.includes('原因：模型审校取消')
        && !/发送失败|未发送|和计划哪里不同|需要确认方向|请重新确认|请重发/.test(notice.text)
        && !!(await unfinishedNotice(unavailableReview.id));
    }, 15_000);
    assert.deepEqual(await entryAttention(), attentionBeforeUnfinished, 'interrupted reviews never masquerade as plan conflicts or block the entry badge');
    await sleep(250);
    assert.equal(modelCalls, callsBeforeInterrupted + 1, 'no background retry follows either terminal state');
    const submittedBeforeAck = (await submittedTexts()).length;
    await evaluate(`document.querySelector('[data-testid="post-review-unfinished-ack-${unavailableReview.id}"]').click()`);
    await waitFor('acknowledging one notice hides only that notice and leaves the raw words and other notice intact', async () => {
      const s = await apiState();
      const r = s.postReviews.find((item) => item.id === unavailableReview.id);
      return !!r?.acknowledgedAt && r.status === 'unavailable' && r.raw === rawUnavailable
        && r.error === '未选择当前对话模型' && r.reviewedAt === unavailableReview.reviewedAt
        && !(await unfinishedNotice(unavailableReview.id)) && !!(await unfinishedNotice(interruptedReview.id))
        && (await submittedTexts()).length === submittedBeforeAck;
    });
    await evaluate(`document.querySelector('[data-testid="post-review-unfinished-ack-${interruptedReview.id}"]').click()`);
    await waitFor('acknowledging the interrupted notice only dismisses it, without rewriting audit or resending', async () => {
      const s = await apiState();
      const r = s.postReviews.find((item) => item.id === interruptedReview.id);
      return !!r?.acknowledgedAt && r.status === 'interrupted' && r.raw === rawInterrupted
        && r.error === '模型审校取消' && r.reviewedAt === interruptedReview.reviewedAt
        && !(await unfinishedNotice(interruptedReview.id)) && (await submittedTexts()).length === submittedBeforeAck;
    }, 15_000);
    assert.equal((await submittedTexts()).filter((text) => text === rawUnavailable).length, 1);
    assert.equal((await submittedTexts()).filter((text) => text === rawInterrupted).length, 1);
    assert.equal(modelCalls, callsBeforeInterrupted + 1);
  } finally {
    services.agentDefaultModel = originalReviewModel;
    services.llm = originalReviewLlm;
  }
  modelQueue.length = 0;

  // v0.34 project manager / no raise. The bound primary is still running when a
  // human sends another request. The real host owns ordinary delivery; Codrive
  // only observes the resulting event for a read-only after-send plan review.
  // Model the host's native queue append below, but make every reorder API a
  // trap: a regression that calls remove/append/prepend/steer/followup/cancel
  // fails this real React + Edge flow immediately.
  const primaryAgent = sessions.get('sess-ui');
  const deepFreeze = (value) => {
    if (value && typeof value === 'object') {
      for (const child of Object.values(value)) deepFreeze(child);
      Object.freeze(value);
    }
    return value;
  };
  const earlierStep = deepFreeze({
    id: 'ui-native-host-next-step', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: '宿主自己保留的下一步工作。' }],
  });
  const olderTurn = deepFreeze({
    id: 'ui-older-turn', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: '更早排队的下一轮任务。' }],
  });
  const followUp = deepFreeze({
    id: 'ui-human-follow-up', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: '新的独立任务：继续交给合适的员工处理。' }],
  });
  const followUpTwo = deepFreeze({
    id: 'ui-human-follow-up-2', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: '连续补充：请把进度告诉项目经理。' }],
  });
  primaryAgent.status = 'running';
  primaryAgent.abort = new AbortController();
  const forbiddenHostOps = [];
  const forbidden = (name) => (...args) => {
    forbiddenHostOps.push({ name, argCount: args.length });
    throw new Error(`v0.34 regression: plugin attempted ${name} on a human message`);
  };
  primaryAgent.inbox = {
    nextTurn: [olderTurn], nextStep: [earlierStep],
    remove: forbidden('inbox.remove'),
    append: forbidden('inbox.append'),
    prepend: forbidden('inbox.prepend'),
  };
  for (const name of ['cancel', 'steer', 'followup', 'followUp', 'interrupt']) primaryAgent[name] = forbidden(name);
  const nativeArrival = (message) => {
    // Native followup appends the original message to nextTurn and emits an
    // inserted event. Those are host actions, not calls made by the plugin.
    primaryAgent.inbox.nextTurn.push(message);
    emitHost('agent/inbox/inserted', { agent: primaryAgent, message });
  };
  const sameIdEcho = (message) => emitHost('agent/inbox/inserted', {
    agent: primaryAgent, message: deepFreeze(structuredClone(message)),
  });
  const exactQueue = (actual, expected) => actual.length === expected.length && expected.every((item, i) => item === actual[i]);
  const legacyCopy = /已插话|已优先排队|已捕获|当前模型步结束后优先处理|当前步结束后优先处理/;
  const noLegacyRaiseUI = () => evaluate(`(() => {
    const text = document.body.innerText || '';
    return !document.querySelector('[data-testid="codrive-entry-receipt"], .cdv-entry-receipt, [data-delivery="stepped"], [data-delivery="preempted"]')
      && !${legacyCopy}.test(text);
  })()`);
  const reviewsBeforeRaise = (await apiState()).postReviews.length;
  const receiptRpcBefore = rpcRequestCounts.get('/codrive/api/primary_receipt') || 0;
  try {
    assert.equal(await noLegacyRaiseUI(), true, 'running primary starts with no raised/handled receipt or obsolete copy in the real UI');

    // 1) First normal human request while the primary is still running.
    modelQueue.push(JSON.stringify({ needsChoice: false, summary: '补充任务，不与当前计划冲突。' }));
    const callsBeforeFollowUp = modelCalls;
    nativeArrival(followUp);
    await waitFor('first human follow-up stays in the native next-turn queue, is reviewed once, and never raises the running step', async () => {
      const s = await apiState();
      return forbiddenHostOps.length === 0 && primaryAgent.abort.signal.aborted === false
        && primaryAgent.inbox.nextTurn.length === 2 && exactQueue(primaryAgent.inbox.nextTurn, [olderTurn, followUp])
        && exactQueue(primaryAgent.inbox.nextStep, [earlierStep])
        && modelCalls === callsBeforeFollowUp + 1
        && s.postReviews.some((r) => r.messageId === followUp.id && r.status === 'passed' && r.raw === followUp.content[0].text);
    });
    assert.equal(await noLegacyRaiseUI(), true, 'real composer shows no blue raised/handled pill after a running human follow-up');

    // 2) A consecutive second request: ordinary FIFO append, no step insertion.
    modelQueue.push(JSON.stringify({ needsChoice: false, summary: '连续补充，仍不与当前计划冲突。' }));
    const callsBeforeSecond = modelCalls;
    nativeArrival(followUpTwo);
    const third = deepFreeze({
      id: 'ui-human-follow-up-3', role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: '第三条补充：仍按原计划执行。' }],
    });
    modelQueue.push(JSON.stringify({ needsChoice: false, summary: '第三条连续补充与当前计划一致。' }));
    nativeArrival(third);
    await waitFor('a consecutive human burst is appended once in arrival order beside older host-owned work', async () => {
      const s = await apiState();
      return forbiddenHostOps.length === 0 && primaryAgent.abort.signal.aborted === false
        && exactQueue(primaryAgent.inbox.nextTurn, [olderTurn, followUp, followUpTwo, third])
        && exactQueue(primaryAgent.inbox.nextStep, [earlierStep])
        && modelCalls === callsBeforeSecond + 2
        && [followUpTwo, third].every((message) => s.postReviews.some((r) => r.messageId === message.id && r.status === 'passed' && r.raw === message.content[0].text));
    });
    assert.equal(await noLegacyRaiseUI(), true, 'consecutive follow-ups still show no raised/handled receipt');

    // 3) Old v0.32 hazard: duplicate insert notices may carry same-id, deeply
    // frozen clones. They are already host-owned messages. Observe them without
    // requeueing, rewriting, scheduling another review or crashing.
    const callsBeforeEcho = modelCalls;
    for (let echo = 0; echo < 4; echo += 1) {
      sameIdEcho(followUp);
      sameIdEcho(followUpTwo);
      sameIdEcho(third);
    }
    assert.equal(forbiddenHostOps.length, 0);
    assert.equal(exactQueue(primaryAgent.inbox.nextTurn, [olderTurn, followUp, followUpTwo, third]), true, 'frozen same-id echoes never append or clone the message again');
    assert.equal(exactQueue(primaryAgent.inbox.nextStep, [earlierStep]), true, 'frozen same-id echoes never raise the running step');
    assert.equal(modelCalls, callsBeforeEcho, 'same-id event notices never cause another model review');
    assert.equal((await apiState()).postReviews.filter((r) => [followUp.id, followUpTwo.id, third.id].includes(r.messageId)).length, 3, 'one bounded review row per distinct accepted human message');

    // 4) Real React + Edge burst: every pushed original is deeply frozen. The
    // host replays duplicate same-id frozen clones; nothing is removed or sent
    // through steer/followup. Reviews remain one per message and finish passed.
    const burstFollowUps = Array.from({ length: 36 }, (_, i) => deepFreeze({
      id: `ui-human-burst-${String(i + 1).padStart(2, '0')}`,
      role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: `连续任务 ${i + 1}：保留当前方案，继续并汇报进度。` }],
    }));
    for (const message of burstFollowUps) {
      modelQueue.push(JSON.stringify({ needsChoice: false, summary: `连续任务 ${message.id} 与当前计划一致。` }));
    }
    const callsBeforeBurst = modelCalls;
    for (const message of burstFollowUps) {
      nativeArrival(message);
      sameIdEcho(message);
      sameIdEcho(message);
    }
    const expectedTurn = [olderTurn, followUp, followUpTwo, third, ...burstFollowUps];
    assert.deepEqual(forbiddenHostOps, [], 'a rapid burst never calls remove/append/prepend/steer/followup/cancel/interrupt');
    assert.equal(primaryAgent.abort.signal.aborted, false, 'the burst never aborts the host abort signal');
    assert.equal(primaryAgent.status, 'running', 'the burst leaves the live driver running');
    assert.equal(exactQueue(primaryAgent.inbox.nextTurn, expectedTurn), true, 'every burst original is adopted by the host exactly once, in order, with older work preserved');
    assert.equal(exactQueue(primaryAgent.inbox.nextStep, [earlierStep]), true, 'no burst message enters the running step');
    assert.equal(expectedTurn.every((message) => Object.isFrozen(message)), true, 'nothing attempted to mutate frozen original messages');
    await waitFor('the browser burst completes one review per original with no lost/duplicate delivery or raised receipt', async () => {
      const s = await apiState();
      const reviews = burstFollowUps.map((message) => s.postReviews.find((review) => review.messageId === message.id));
      return forbiddenHostOps.length === 0 && primaryAgent.abort.signal.aborted === false
        && primaryAgent.status === 'running' && exactQueue(primaryAgent.inbox.nextTurn, expectedTurn)
        && exactQueue(primaryAgent.inbox.nextStep, [earlierStep]) && modelCalls === callsBeforeBurst + burstFollowUps.length
        && reviews.every((review, i) => review?.status === 'passed' && review.raw === burstFollowUps[i].content[0].text)
        && s.postReviews.length === reviewsBeforeRaise + burstFollowUps.length + 3;
    });
    assert.equal((rpcRequestCounts.get('/codrive/api/primary_receipt') || 0), receiptRpcBefore, 'no primary priority receipt RPC is polled during or after the burst');
    assert.equal(await noLegacyRaiseUI(), true, 'final real composer has no raised/handled receipt after 36 follow-ups and 72 same-id echoes');

    // 5) Observe the real native composer while fully idle. Identical state
    // broadcasts must not mutate the entry DOM, remount it, or flash a banner;
    // unlike the withdrawn receipt, there is no priority polling at all.
    await waitFor('the native composer has settled with no running CSS animation', () => evaluate(`(() => {
      const group = document.querySelector('.cdv-entry-group');
      return !!group && group.getAnimations({ subtree: true }).every((animation) => animation.playState !== 'running');
    })()`));
    const observerReady = await evaluate(`(() => {
      const group = document.querySelector('.cdv-entry-group');
      if (!group) return false;
      window.__v34EntryGroup = group;
      window.__v34Observer?.disconnect();
      window.__v34Mutations = [];
      const observer = new MutationObserver((records) => {
        for (const record of records) window.__v34Mutations.push(record.type);
      });
      observer.observe(group, { subtree: true, childList: true, characterData: true, attributes: true });
      window.__v34Observer = observer;
      return true;
    })()`);
    assert.equal(observerReady, true, 'the real native composer entry group exists for stability observation');
    const stateSnapshot = JSON.stringify(await apiState());
    await evaluate(`(() => {
      for (let i = 0; i < 12; i += 1) window.dispatchEvent(new CustomEvent('codrive:state', { detail: { sessionId: 'sess-ui', state: JSON.parse(${JSON.stringify(stateSnapshot)}) } }));
    })()`);
    await sleep(750);
    const stability = await evaluate(`(() => {
      const group = document.querySelector('.cdv-entry-group');
      window.__v34Observer?.disconnect();
      return {
        mutations: window.__v34Mutations.slice(),
        sameEntryGroup: group === window.__v34EntryGroup,
        text: group?.innerText || '',
        runningAnimations: group ? group.getAnimations({ subtree: true }).filter((animation) => animation.playState === 'running').length : -1,
        legacyNodes: document.querySelectorAll('[data-testid="codrive-entry-receipt"], .cdv-entry-receipt, [data-delivery="stepped"], [data-delivery="preempted"]').length,
      };
    })()`);
    assert.deepEqual(stability.mutations, [], 'identical state broadcasts cause zero composer DOM mutations while idle');
    assert.equal(stability.sameEntryGroup, true, 'the native composer DOM is reused instead of remounted');
    assert.equal(stability.runningAnimations, 0, 'no sustained CSS animation keeps flashing the composer');
    assert.equal(stability.legacyNodes, 0, 'no raised/handled receipt node exists after the burst settles');
    assert.doesNotMatch(stability.text, legacyCopy, 'the stable native composer contains none of the obsolete raised/handled wording');
    assert.equal((rpcRequestCounts.get('/codrive/api/primary_receipt') || 0), receiptRpcBefore, 'idle composer never polls a priority receipt');
    assert.deepEqual(forbiddenHostOps, [], 'the settled burst still records zero reordering/cancel calls');
    assert.equal(primaryAgent.abort.signal.aborted, false, 'the host abort signal stays untouched after the burst settles');
    assert.equal(exactQueue(primaryAgent.inbox.nextTurn, expectedTurn), true, 'all original human messages remain available to the host for normal delivery');
  } finally {
    for (const name of ['status', 'abort', 'inbox', 'cancel', 'steer', 'followup', 'followUp', 'interrupt']) delete primaryAgent[name];
  }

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

  // v0.34.1 refresh contract: even while detailed mode (the user's saved
  // compact=false preference) is active and the center, artifact form and a
  // workspace were all explicitly opened with a live draft, a genuine browser
  // refresh must remount the whole center folded. Only the real server data
  // survives the refresh; the fold and the unsubmitted draft start clean.
  if (await evaluate(`document.querySelector('.cdv-page').dataset.compact === 'true'`)) {
    await evaluate(`document.querySelector('[data-testid="codrive-compact-toggle"]').click()`);
  }
  await waitFor('detailed mode is active before the refresh default-fold probe', () => evaluate(`document.querySelector('.cdv-page').dataset.compact === 'false'`));
  await waitFor('the center is mounted on the task desk for the refresh probe', async () => (await readCenter()) !== null);
  const beforeRefresh = await readCenter();
  assertCenterFolded(beforeRefresh, (await apiState()).projects.length, 'before deliberately reopening for refresh');
  await evaluate(`document.querySelector('[data-testid="projects-center-title"]').click()`);
  await waitFor('the center is explicitly open before refresh and its chevron has turned', async () => centerChevronTurned(await readCenter()));
  assertCenterExpanded(await readCenter(), (await apiState()).projects.length, 'deliberately opened before refresh');
  await waitFor('the workspace row for the refresh probe is available', () => evaluate(`(${projectCard('Beta 已更名')})?.open === false`));
  await evaluate(`(${projectCard('Beta 已更名')}).querySelector('summary').click()`);
  await waitFor('a workspace is explicitly open before refresh', () => evaluate(`(${projectCard('Beta 已更名')})?.open === true && (${projectCard('Beta 已更名')}).textContent.includes('乙实时追加的第四项')`));
  if (await evaluate(`!document.querySelector('[data-testid="artifact-space"]').open`)) {
    await evaluate(`document.querySelector('[data-testid="artifact-space"] > summary').click()`);
  }
  await waitFor('the artifact form is visible for an unsubmitted refresh draft', () => evaluate(`!!document.querySelector('[data-testid="artifact-title"]') && !!document.querySelector('[data-testid="artifact-ref"]')`));
  await evaluate(`(() => {
    const fill = (id, value) => { const el = document.querySelector('[data-testid="' + id + '"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); };
    fill('artifact-title', '刷新前尚未提交的产物草稿');
    fill('artifact-ref', 'draft: keep-only-until-refresh');
  })()`);
  await waitFor('the unsubmitted refresh draft is held in the live form', async () => (await readCenter()).artifactTitle === '刷新前尚未提交的产物草稿');
  const rememberedCount = (await apiState()).projects.length;
  const rememberedArtifacts = (await apiState()).artifacts.length;
  await cdp('Page.reload', { ignoreCache: true });
  await waitFor('the refreshed client bundle remounts without boot errors', () => evaluate(`window.__uiReady === true || !!window.__bootError`));
  assert.equal(await evaluate(`window.__bootError || ''`), '', 'boot errors after the default-fold refresh');
  await evaluate(`window.__ui.showTab('sess-ui')`);
  if (!(await readCenter())) await evaluate(`document.querySelector('[data-testid="tab-flow"]')?.click()`);
  await waitFor('the task desk and project center are mounted after a real browser refresh', async () => await evaluate(`document.querySelector('.cdv-page')?.dataset.compact === 'false' && !!document.querySelector('[data-testid="projects-center"]')`));
  const refreshedCenter = await readCenter();
  assertCenterFolded(refreshedCenter, rememberedCount, 'after a real browser refresh in detailed mode');
  assert.equal(refreshedCenter.artifactTitle, null, 'the unsubmitted draft did not survive as hidden mounted state');
  assert.equal((await apiState()).artifacts.length, rememberedArtifacts, 'refresh never submits the draft artifact');
  await evaluate(`document.querySelector('[data-testid="projects-center-title"]').click()`);
  await waitFor('after refresh the center can be opened again and ordinary polling leaves it open', async () => (await readCenter())?.open === true);
  await sleep(1300);
  const reopenedAfterRefresh = await readCenter();
  assertCenterExpanded(reopenedAfterRefresh, rememberedCount, 'opened again after refresh and held across polling');
  assert.equal(reopenedAfterRefresh.artifactSpaceOpen, true, 'the fresh detailed view opens with its artifact area ready behind the outer fold');
  assert.equal(reopenedAfterRefresh.artifactTitle, '', 'the fresh artifact draft is empty after refresh');
  assert.equal(await evaluate(`[...document.querySelectorAll('.cdv-project')].every((el) => el.open === false && el.querySelector('.cdv-project-body').childElementCount === 0)`), true, 'every workspace starts folded again after refresh, even though the outer center is explicitly reopened');
  assert.equal(await evaluate(`document.querySelector('[data-testid="artifact-space"]').textContent.includes('跨项目折叠回归产物')`), true, 'registered artifacts survive the refresh');

  // v0.34.2: the real task desk distinguishes an explicitly reused employee
  // from a newly created one, retains the archived round, and never pretends
  // the old accepted result belongs to the new assignment.
  const beforeReuse = await apiState();
  const originalRound = beforeReuse.lanes.find((lane) => lane.id === 'l-1');
  assert.equal(originalRound.status, 'done', 'the original worker is idle before reuse');
  assert.ok(originalRound.ownerSessionId && originalRound.ownerName);
  const oldTitle = originalRound.title;
  const oldRoundNo = originalRound.runCount;
  const activationsBeforeReuse = subagentRuntime.activations.size;
  out = await tool('codrive_dispatch', {
    utteranceId: 'u-2', action: 'reuse', targetLaneId: 'l-1', title: '设置页回归复验', priority: 2,
    brief: '沿用原员工上下文，只复验设置页边界并提交本次证据。', acceptance: '本次复验通过',
    requirementIds: ['r-1'], acceptanceItems: [{ id: 'reuse-color', requirementId: 'r-1', text: '复用后以本次截图验收暖蓝主按钮' }],
  }, 'sess-ui');
  assert.match(out, /已复用原员工/);
  assert.match(out, /没有新建员工/);
  const afterReuse = await apiState();
  const reusedLane = afterReuse.lanes.find((lane) => lane.id === 'l-1');
  assert.equal(subagentRuntime.activations.size, activationsBeforeReuse, 'reuse created no new subagent activation');
  assert.equal(reusedLane.ownerSessionId, originalRound.ownerSessionId);
  assert.equal(reusedLane.reuseCount, (originalRound.reuseCount || 0) + 1);
  assert.equal(reusedLane.runCount, oldRoundNo + 1);
  assert.equal(reusedLane.verification, null, 'the previous verdict is not carried into the new round');
  assert.equal(reusedLane.verificationStatus, 'pending');
  assert.equal(reusedLane.assignmentHistory.at(-1).title, oldTitle);
  assert.equal(reusedLane.assignmentHistory.at(-1).verificationStatus, originalRound.verificationStatus);
  assert.equal(reusedLane.assignmentHistory.at(-1).verification.summary, originalRound.verification.summary);
  assert.equal(reusedLane.assignmentHistory.at(-1).verification.checks.length, originalRound.verification.checks.length);
  assert.match(subagentRuntime.activations.get(reusedLane.ownerSessionId).messages.at(-1), /复用原员工承接新任务切片/);
  await evaluate(`document.querySelector('[data-testid="tab-flow"]')?.click()`);
  await waitFor('reused employee card mounts in the task desk', () => evaluate(`!!document.querySelector('[data-testid="lane-l-1"]') || [...document.querySelectorAll('.cdv-project-summary')].some((s) => { const c = s.closest('.cdv-project'); if (c.open) return false; s.click(); return true; })`));
  await waitFor('reuse shows the same worker ownership, new round badge, and archived previous verdict and evidence', async () => (await apiState()).lanes.find((lane) => lane.id === 'l-1')?.reuseCount === reusedLane.reuseCount && evaluate(`(() => {
    const card = document.querySelector('[data-testid="lane-l-1"]');
    const badge = card?.querySelector('[data-testid="lane-reused-l-1"]');
    const owner = card?.querySelector('[data-testid="lane-reuse-owner-l-1"]');
    const history = card?.querySelector('[data-testid="lane-reuse-history-l-1"]');
    const old = card?.querySelector('[data-testid="lane-reuse-round-l-1-${oldRoundNo}"]');
    return !!card && badge?.textContent.includes('复用原员工 · 第${reusedLane.reuseCount}次')
      && owner?.textContent.includes(${JSON.stringify(originalRound.ownerName)}) && owner.textContent.includes('未新建员工')
      && history?.tagName === 'DETAILS' && history.open === false && !history.textContent.includes('新验收')
      && history.querySelector('summary')?.textContent.includes('已归档的此前任务（1）')
      && !!old && old.textContent.includes(${JSON.stringify(oldTitle)}) && old.textContent.includes(${JSON.stringify(`原结果：${originalRound.resultStatus || '未报告'} · 原验收：${originalRound.verificationStatus}`)})
      && card.dataset.status === 'running' && !card.querySelector('[data-testid="lane-verified-l-1"]');
  })()`));
  await evaluate(`document.querySelector('[data-testid="lane-reuse-history-l-1"] summary').click()`);
  await waitFor('opening archived rounds reveals the previous accepted result only as history', () => evaluate(`(() => {
    const history = document.querySelector('[data-testid="lane-reuse-history-l-1"]');
    const old = history?.querySelector('[data-testid="lane-reuse-round-l-1-${oldRoundNo}"]');
    return history?.open === true && old?.textContent.includes(${JSON.stringify('原验收证据：' + originalRound.verification.evidence)}) && old.textContent.includes(${JSON.stringify('原验收总结：' + originalRound.verification.summary)}) && old.textContent.includes('原验收说明：真实截图确认主按钮为蓝色');
  })()`));
  assert.equal(await evaluate(`window.getComputedStyle(document.querySelector('[data-testid="lane-reuse-history-l-1"]')).display !== 'none'`), true, 'archived rounds are visible when expanded on the detailed desk');
  assert.equal(afterReuse.lanes.find((lane) => lane.id === 'l-1').lastOutput, '', 'no stale current-round output is shown after reuse');

  // v0.35.0: a live reused employee is cancelled from the real React task
  // card. The request reaches the host runtime's interrupt primitive; the
  // status block, spinner removal, idempotency, late-report safety, refresh
  // durability and other-project view are all checked against real DOM/state.
  const promptsBeforeCancel = prompts.length;
  const cancelledReason = '安装包已损坏的问题已解决';
  await waitFor('the active employee card offers a clear cancel action', () => evaluate(`!!document.querySelector('[data-testid="cancel-l-1"]') && !document.querySelector('[data-testid="lane-cancel-l-1"]')`));
  await evaluate(`document.querySelector('[data-testid="cancel-l-1"]').click()`);
  await waitFor('opening cancel asks for an optional reason without immediately stopping anything', () => evaluate(`!!document.querySelector('[data-testid="cancel-reason-l-1"]') && !!document.querySelector('[data-testid="confirm-cancel-l-1"]')`));
  await evaluate(`(() => {
    const el = document.querySelector('[data-testid="cancel-reason-l-1"]');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, ${JSON.stringify(cancelledReason)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor('the typed cancellation reason is held in the controlled field', () => evaluate(`document.querySelector('[data-testid="cancel-reason-l-1"]')?.value === ${JSON.stringify(cancelledReason)}`));
  await evaluate(`document.querySelector('[data-testid="confirm-cancel-l-1"]').click()`);
  await waitFor('cancel reaches the host primitive and the real card becomes cancelled', async () => {
    const s = await apiState();
    const lane = s.lanes.find((item) => item.id === 'l-1');
    return lane?.status === 'cancelled' && lane.cancellation?.state === 'confirmed' && lane.cancelReason === cancelledReason
      && await evaluate(`(() => { const card = document.querySelector('[data-testid="lane-l-1"]'); return card?.dataset.status === 'cancelled' && card.dataset.cancelState === 'confirmed' && card.querySelector('[data-testid="lane-cancel-l-1"]')?.dataset.cancelState === 'confirmed'; })()`);
  });
  const cancelledView = JSON.parse(await evaluate(`JSON.stringify((() => {
    const card = document.querySelector('[data-testid="lane-l-1"]');
    const state = card.querySelector('[data-testid="lane-cancel-l-1"]');
    const people = [card, ...card.querySelectorAll('*')];
    return {
      status: card.dataset.status, cancelState: card.dataset.cancelState,
      chip: card.querySelector('.cdv-lane-status')?.textContent,
      stateHeading: state?.querySelector('b')?.textContent,
      stateText: state?.textContent, reason: card.querySelector('[data-testid="lane-cancel-reason-l-1"]')?.textContent,
      owner: card.querySelector('[data-testid="lane-cancel-owner-l-1"]')?.textContent,
      hasLive: !!card.querySelector('.cdv-live, .cdv-live-dot, [data-testid^="lane-live-"]'),
      animated: people.filter((el) => getComputedStyle(el).animationName !== 'none').map((el) => el.className || el.tagName),
      transformed: people.filter((el) => getComputedStyle(el).transform !== 'none').map((el) => el.className || el.tagName),
      controls: [...card.querySelectorAll('button')].map((el) => el.dataset.testid).filter(Boolean),
      text: card.textContent,
    };
  })())`));
  assert.equal(cancelledView.status, 'cancelled');
  assert.equal(cancelledView.cancelState, 'confirmed');
  assert.equal(cancelledView.chip, '已取消 · 已停止');
  assert.equal(cancelledView.stateHeading, '已取消 · 已停止');
  assert.match(cancelledView.stateText, /已取消 · 已停止/);
  assert.equal(cancelledView.reason, `取消原因：${cancelledReason}`);
  assert.ok(cancelledView.owner.includes('已停止员工：') && cancelledView.owner.includes(originalRound.ownerName) && cancelledView.owner.includes(originalRound.ownerSessionId), 'the confirmed card names the stopped worker');
  assert.equal(cancelledView.hasLive, false, 'no running/live/spinner element remains after confirmed cancellation');
  assert.deepEqual(cancelledView.animated, [], 'no descendant keeps a CSS animation after cancellation');
  assert.deepEqual(cancelledView.transformed, [], 'no descendant keeps a spinning transform after cancellation');
  for (const absent of ['cancel-l-1', 'confirm-cancel-l-1', 'retry-cancel-l-1', 'pause-l-1', 'resume-l-1', 'veto-l-1']) assert.equal(cancelledView.controls.includes(absent), false, `terminal cancelled card has no ${absent} action`);
  assert.ok(!cancelledView.text.includes('推进中') && !cancelledView.text.includes('已完成 · 已验收'), 'terminal card is not shown as running or completed');
  assert.equal(await evaluate(`document.body.innerText.includes('已取消并停止') && document.body.innerText.includes('任务不会算完成')`), true, 'the user sees a final cancellation result, not merely a queued intent');
  const afterUiCancel = await apiState();
  const cancelledLane = afterUiCancel.lanes.find((item) => item.id === 'l-1');
  assert.equal(cancelledLane.status, 'cancelled');
  assert.equal(cancelledLane.resultStatus, 'cancelled');
  assert.equal(cancelledLane.lastOutput, '', 'no output is fabricated for the cancelled round');
  assert.equal(cancelledLane.cancelReason, cancelledReason);
  assert.equal(cancelledLane.cancellation.state, 'confirmed');
  assert.equal(cancelledLane.cancellation.confirmedBy, 'host_idle');
  assert.equal(cancelledLane.cancellation.ownerSessionId, originalRound.ownerSessionId);
  assert.equal(cancelledLane.cancellation.ownerName, originalRound.ownerName);
  const targetInterrupts = subagentEvents.filter((item) => item.type === 'interrupt' && item.id === originalRound.ownerSessionId);
  assert.equal(targetInterrupts.length, 1, 'exactly one real host interrupt reached the selected worker');
  assert.equal(targetInterrupts[0].kind, 'user');
  assert.equal(subagentRuntime.activations.get(originalRound.ownerSessionId).status, 'stopped');
  assert.equal(sessions.get(originalRound.ownerSessionId).status, 'idle');
  assert.equal(sessions.get('sess-ui').status, undefined, 'the primary session was not interrupted or changed by cancellation');
  assert.equal(prompts.length, promptsBeforeCancel, 'cancelling queued no message to the primary model');

  // A repeated cancellation is an idempotent read: no second interrupt, no
  // rewritten reason, no resurrection as completed.
  const repeatCancel = await rpc('lane_cancel', { sessionId: 'sess-ui', id: 'l-1', reason: '重复点击不应覆盖首次原因' });
  assert.deepEqual({ ok: repeatCancel.json.cancel.ok, queued: repeatCancel.json.cancel.queued, already: repeatCancel.json.cancel.already }, { ok: true, queued: false, already: true });
  const repeatedLane = repeatCancel.json.state.lanes.find((item) => item.id === 'l-1');
  assert.equal(repeatedLane.status, 'cancelled');
  assert.equal(repeatedLane.cancelReason, cancelledReason);
  assert.equal(subagentEvents.filter((item) => item.type === 'interrupt' && item.id === originalRound.ownerSessionId).length, 1, 'an idempotent repeat does not interrupt the employee again');

  // A late host end event with a completed-looking message is ignored as a
  // result. It can release scheduling capacity, but cannot revive the lane.
  subagentRuntime.finish(originalRound.ownerSessionId, 'completed', '迟到结果：已经完成所有修改，请验收。');
  await sleep(180);
  const afterLate = await apiState();
  const lateLane = afterLate.lanes.find((item) => item.id === 'l-1');
  assert.equal(lateLane.status, 'cancelled', 'late completed report cannot revive a cancelled lane');
  assert.equal(lateLane.resultStatus, 'cancelled');
  assert.equal(lateLane.lastOutput, '', 'late text is not stored as this round output');
  assert.equal(lateLane.verificationStatus, 'pending');
  assert.equal(lateLane.cancellation.state, 'confirmed');
  assert.equal(prompts.length, promptsBeforeCancel, 'confirmed cancellation prevents a late report from prompting the primary');
  assert.equal(await evaluate(`(() => { const card = document.querySelector('[data-testid="lane-l-1"]'); return card?.dataset.status === 'cancelled' && !card.textContent.includes('迟到结果') && !card.textContent.includes('自报结果'); })()`), true, 'late report does not appear in the cancelled card');

  // Real browser refresh: the terminal status, reason and stopped employee
  // are rebuilt from persisted state, and no spinner has restarted.
  await cdp('Page.reload', { ignoreCache: true });
  await waitFor('client remounts after the cancellation refresh', () => evaluate(`window.__uiReady === true || !!window.__bootError`));
  assert.equal(await evaluate(`window.__bootError || ''`), '', 'no boot errors after cancellation refresh');
  await evaluate(`window.__ui.showTab('sess-ui')`);
  if (!(await readCenter())) await evaluate(`document.querySelector('[data-testid="tab-flow"]')?.click()`);
  await waitFor('cancelled card reloads from durable state with reason, owner and no running indicator', () => evaluate(`(() => {
    const card = document.querySelector('[data-testid="lane-l-1"]');
    const state = card?.querySelector('[data-testid="lane-cancel-l-1"]');
    if (!card || card.dataset.status !== 'cancelled' || card.dataset.cancelState !== 'confirmed') return false;
    return state?.querySelector('b')?.textContent === '已取消 · 已停止'
      && card.textContent.includes(${JSON.stringify(cancelledReason)})
      && card.textContent.includes(${JSON.stringify(originalRound.ownerName)})
      && card.textContent.includes(${JSON.stringify(originalRound.ownerSessionId)})
      && !card.querySelector('.cdv-live, .cdv-live-dot, [data-testid^="lane-live-"]')
      && !card.querySelector('[data-testid^="cancel-"], [data-testid^="retry-cancel-"], [data-testid^="confirm-cancel-"]')
      && [...card.querySelectorAll('*')].every((el) => getComputedStyle(el).animationName === 'none' && getComputedStyle(el).transform === 'none');
  })()`));
  assert.equal((await apiState()).lanes.find((item) => item.id === 'l-1').status, 'cancelled', 'durable state stays cancelled after refresh');

  // Cross-project view: from another bound project, Alpha's row is terminal,
  // names the stopped employee and explains why. It is not merely a grey chip.
  const projectsAfterCancel = (await apiStateFor('sess-b')).projects || [];
  const alphaProjection = projectsAfterCancel.find((item) => realpathSync.native(item.path) === realpathSync.native(dirA));
  assert.ok(alphaProjection, `another workspace receives Alpha in its cross-project projection: ${projectsAfterCancel.map((item) => JSON.stringify({ key: item.key, path: item.path })).join(', ')}; expected ${JSON.stringify(realpathSync.native(dirA))}`);
  const projectedLane = alphaProjection.lanes.find((item) => item.id === 'l-1');
  assert.equal(projectedLane.status, 'cancelled');
  assert.equal(projectedLane.cancelReason, cancelledReason);
  assert.equal(projectedLane.cancellation.state, 'confirmed');
  assert.equal(projectedLane.cancellation.ownerName, originalRound.ownerName);
  assert.equal(projectedLane.cancellation.ownerSessionId, originalRound.ownerSessionId);
  assert.ok(alphaProjection.counts.cancelled >= 1);
  await evaluate(`window.__ui.showTab('sess-b')`);
  if (!(await readCenter())) await evaluate(`document.querySelector('[data-testid="tab-flow"]')?.click()`);
  await waitFor('the cross-project center is mounted while another bound session is viewed', async () => (await readCenter()) !== null);
  if (!(await readCenter()).open) await evaluate(`document.querySelector('[data-testid="projects-center-title"]').click()`);
  await waitFor('cross-project center opens with Alpha listed as another, folded project', async () => (await readCenter())?.open === true && await evaluate(`(() => { const row = ${projectCard('Alpha')}; return !!row?.querySelector('.cdv-project-summary') && row.open === false; })()`));
  await evaluate(`(() => { const row = ${projectCard('Alpha')}; if (row && !row.open) row.querySelector('.cdv-project-summary').click(); })()`);
  const crossProjectCancel = await waitFor('Alpha project row shows the persisted cancellation, reason and stopped employee', async () => await evaluate(`(() => {
    const row = ${projectCard('Alpha')};
    const task = row?.querySelector('.cdv-project-task[data-status="cancelled"]');
    const cancel = task?.querySelector('.cdv-project-task-cancel');
    if (!row?.open || !task || task.dataset.cancelState !== 'confirmed' || !cancel) return null;
    const text = task.textContent;
    if (!text.includes('已取消 · 已停止') || !text.includes(${JSON.stringify(cancelledReason)}) || !text.includes(${JSON.stringify(originalRound.ownerName)}) || !text.includes(${JSON.stringify(originalRound.ownerSessionId)}) || !text.includes('已停止：')) return null;
    return { text, counts: row.querySelector('.cdv-project-status')?.textContent, cancelText: cancel.textContent, status: task.dataset.status };
  })()`));
  assert.match(crossProjectCancel.counts, /已取消/);
  assert.match(crossProjectCancel.cancelText, /已停止：/);
  assert.match(crossProjectCancel.cancelText, /原因：安装包已损坏的问题已解决/);
  assert.equal(await evaluate(`window.__bootError || ''`), '', 'cross-project cancellation view has no boot error');
  await evaluate(`window.__ui.showTab('sess-ui')`);

  console.log('UI smoke OK v0.35.0: real React/Edge cancellation and no-steer, direct send, plan recheck, reuse/archived rounds, task desk, cross-project and update regressions pass.');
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
