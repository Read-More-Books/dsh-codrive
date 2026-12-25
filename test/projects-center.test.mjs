import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createStore, resolveWorkspace, workspaceFileName } from '../lib/core.js';
import { createJournal } from '../lib/journal.js';
import { createContinuity, projectDisplayName } from '../lib/continuity.js';
import { apply } from '../index.js';

const actor = { role: 'agent', name: '项目测试' };

function workspaceFixture() {
  const base = mkdtempSync(join(tmpdir(), 'codrive-projects-'));
  const dirs = Object.fromEntries(['alpha', 'beta', 'gamma'].map((name) => {
    const dir = join(base, name);
    mkdirSync(dir, { recursive: true });
    return [name, realpathSync.native(dir)];
  }));
  return { base, dirs, root: join(base, 'state') };
}

test('workspace display names are pure titles or basenames, never paths', () => {
  assert.equal(projectDisplayName('D:\\work\\alpha'), 'alpha');
  assert.equal(projectDisplayName('/srv/work/beta/'), 'beta');
  assert.equal(projectDisplayName('/srv/work///').includes('/'), false);
  assert.equal(projectDisplayName('D:\\work\\alpha', ['已命名项目']), '已命名项目');
  for (const pathLike of ['D:\\work\\alpha', 'D:/work/alpha', '/srv/work/alpha', 'C:', '..', 'alpha/beta']) {
    assert.equal(projectDisplayName('D:\\work\\alpha', [pathLike]), 'alpha', `rejects path-like title ${pathLike}`);
  }
  assert.equal(projectDisplayName('D:\\work\\alpha', ['  第一行\n第二行  ']), '第一行 第二行');
});

test('syncProjects discovers every registered workspace read-only and reflects live changes', () => {
  const f = workspaceFixture();
  try {
    const store = createStore({ root: f.root });
    const journal = createJournal({ root: f.root });
    const wsA = resolveWorkspace(f.dirs.alpha, []);
    const wsB = resolveWorkspace(f.dirs.beta, []);
    const wsC = resolveWorkspace(f.dirs.gamma, []);

    store.setGoal(wsA, '甲的交付目标', actor);
    const a1 = store.addLane(wsA, { title: '甲正在推进', text: '实现甲的切片', rootSessionId: 'sess-a' }, actor).lane;
    store.patchLane(wsA, a1.id, { status: 'running' });
    journal.bindPrimary(wsA, 'sess-a', { role: 'human', name: '用户' });

    store.setGoal(wsB, '乙的交付目标', actor);
    const b1 = store.addLane(wsB, { title: '乙正在运行', text: '实现乙的切片', rootSessionId: 'sess-b' }, actor).lane;
    const b2 = store.addLane(wsB, { title: '乙已完成验收', text: '交付乙的产物', rootSessionId: 'sess-b' }, actor).lane;
    store.patchLane(wsB, b1.id, { status: 'running' });
    store.patchLane(wsB, b2.id, { status: 'done', verificationStatus: 'accepted' });
    journal.bindPrimary(wsB, 'sess-b', { role: 'human', name: '用户' });

    const continuity = createContinuity({ root: f.root });
    continuity.addArtifact(wsB, { title: '乙的报告', ref: 'report-b.md', kind: 'report' });
    const stateFileB = join(f.root, workspaceFileName(wsB.key));
    const journalFileB = join(f.root, 'collab-journal', workspaceFileName(wsB.key).replace(/\.json$/, '.jsonl'));
    const artifactFileB = join(f.root, 'artifacts', workspaceFileName(wsB.key));
    const beforeB = [stateFileB, journalFileB, artifactFileB].map((file) => readFileSync(file, 'utf8'));
    const filesBefore = readdirSync(f.root).sort();

    let registryRows = [
      { id: 'b', title: '后端平台', path: f.dirs.beta },
      { id: 'c', title: f.dirs.gamma, path: f.dirs.gamma }, // path-like title must degrade to basename
      { id: 'a', title: 'Alpha', path: f.dirs.alpha },
    ];
    const registry = { list: () => registryRows };
    const syncA = () => continuity.syncProjects({ registry, current: wsA, currentState: store.view(wsA), currentCollab: journal.load(wsA) });

    // The only action is a normal state poll for A. No touch/open/connect for B or C.
    const first = syncA();
    assert.deepEqual(first.map((p) => p.key).sort(), [wsA.key, wsB.key, wsC.key].sort());
    const rowA = first.find((p) => p.key === wsA.key);
    const rowB = first.find((p) => p.key === wsB.key);
    const rowC = first.find((p) => p.key === wsC.key);
    assert.equal(rowA.displayName, 'Alpha');
    assert.equal(rowA.path, f.dirs.alpha);
    assert.deepEqual(rowA.counts, { total: 1, running: 1, done: 0, cancelled: 0, attention: 0 });
    assert.equal(rowB.displayName, '后端平台');
    assert.equal(rowB.name, '后端平台');
    assert.equal(rowB.displayName.includes(f.dirs.beta), false);
    assert.equal(rowB.path, f.dirs.beta);
    assert.equal(rowB.goal, '乙的交付目标');
    assert.equal(rowB.primarySessionId, 'sess-b');
    assert.deepEqual(rowB.counts, { total: 2, running: 1, done: 1, cancelled: 0, attention: 0 });
    assert.deepEqual(rowB.lanes.map((l) => [l.id, l.status]), [[b1.id, 'running'], [b2.id, 'done']]);
    assert.equal(rowB.lanes[1].verificationStatus, 'accepted');
    assert.equal(rowB.artifacts[0].title, '乙的报告');
    assert.equal(rowC.displayName, 'gamma', 'path-like registry title falls back to basename');
    assert.equal(rowC.path, f.dirs.gamma);
    assert.deepEqual(rowC.counts, { total: 0, running: 0, done: 0, cancelled: 0, attention: 0 });
    assert.deepEqual(rowC.lanes, []);
    assert.equal(continuity.readProjects().length, 3, 'the persisted directory now contains all discovered workspaces');

    // Reading the other boards must not write their core state, journal or artifacts.
    assert.deepEqual([stateFileB, journalFileB, artifactFileB].map((file) => readFileSync(file, 'utf8')), beforeB);
    assert.deepEqual(readdirSync(f.root).sort(), [...filesBefore, 'projects.json'].sort());
    assert.equal(existsSync(join(f.root, 'post-reviews')), false);

    // A separate session changes B after the first poll. The next poll of A sees
    // the new task/goal/counts/title automatically, without touching B itself.
    const b3 = store.addLane(wsB, { title: '乙刚创建的第 3 个任务', text: '实时变更', rootSessionId: 'sess-b' }, actor).lane;
    store.patchLane(wsB, b2.id, { verificationStatus: 'rejected' });
    store.setGoal(wsB, '乙的新交付目标', actor);
    registryRows[0] = { ...registryRows[0], title: '后端平台新名' };
    const second = syncA();
    const freshB = second.find((p) => p.key === wsB.key);
    assert.equal(freshB.displayName, '后端平台新名');
    assert.equal(freshB.goal, '乙的新交付目标');
    assert.deepEqual(freshB.lanes.map((l) => l.id), [b1.id, b2.id, b3.id], 'expanded view gets every task, not only the last 12');
    assert.deepEqual(freshB.counts, { total: 3, running: 1, done: 1, cancelled: 0, attention: 1 });
    assert.equal(freshB.lanes.find((l) => l.id === b2.id).verificationStatus, 'rejected');

    // The registry is the access boundary: an unregistered workspace vanishes
    // from the directory instead of leaking forever through projects.json.
    registryRows = registryRows.filter((row) => row.id !== 'b');
    const afterRemoval = syncA();
    assert.deepEqual(afterRemoval.map((p) => p.key).sort(), [wsA.key, wsC.key].sort());
    assert.equal(continuity.readProjects().some((p) => p.key === wsB.key), false);
  } finally { rmSync(f.base, { recursive: true, force: true }); }
});

test('syncProjects keeps existing rows when no registry is available and ignores bad registry entries', () => {
  const f = workspaceFixture();
  try {
    const wsA = resolveWorkspace(f.dirs.alpha, []);
    const wsB = { key: 'legacy:b', path: 'C:/legacy/beta' };
    const continuity = createContinuity({ root: f.root });
    continuity.touchProject(wsB, { goal: { text: '旧数据' }, lanes: [{ id: 'l-1', title: '旧任务', status: 'ready', verificationStatus: 'pending' }] }, {}, { latest: '旧动态' });
    const rows = continuity.syncProjects({ registry: { list() { throw new Error('registry temporarily unavailable'); } }, current: wsA, currentState: { lanes: [] }, currentCollab: null });
    assert.deepEqual(rows.map((p) => p.key).sort(), [wsA.key, wsB.key].sort());
    const legacy = rows.find((p) => p.key === wsB.key);
    assert.equal(legacy.displayName, 'beta', 'legacy label is basename, never the path');
    assert.equal(legacy.goal, '旧数据');
    assert.equal(legacy.latest, '旧动态');
    assert.equal(rows.find((p) => p.key === wsA.key).displayName, 'alpha');

    // Invalid/duplicate registry rows do not crash discovery or invent a third workspace.
    const withBadRows = continuity.syncProjects({ registry: { list: () => [null, { title: 'bad' }, { title: 'a1', path: f.dirs.alpha }, { title: 'a2', path: f.dirs.alpha }] }, current: wsA, currentState: { lanes: [] } });
    assert.equal(withBadRows.length, 1);
    assert.equal(withBadRows[0].key, wsA.key);
  } finally { rmSync(f.base, { recursive: true, force: true }); }
});

test('host state RPC automatically discovers other workspace tasks and returns updates on the next poll', async () => {
  const f = workspaceFixture();
  try {
    const sessions = new Map([
      ['sess-a', { id: 'sess-a', session: { header: { cwd: f.dirs.alpha, title: '甲的协调者' } } }],
      ['sess-b', { id: 'sess-b', session: { header: { cwd: f.dirs.beta, title: '乙的协调者' } } }],
    ]);
    let roots = [{ id: 'a', title: 'Alpha', path: f.dirs.alpha }, { id: 'b', title: 'Beta', path: f.dirs.beta }];
    const route = { handler: null };
    const services = {
      agents: { get: (id) => sessions.get(id) },
      workspaceRegistry: { list: () => roots },
      sessionController: { async prompt() { return { accepted: true }; } },
    };
    const ctx = {
      logger: { warn() {} },
      tools: { register() { return () => {}; } },
      systemPrompt: { context() { return () => {}; } },
      webServer: { register(r) { route.handler = r.handler; return () => {}; } },
      effect(fn) { return fn(); },
      get: (key) => services[key],
    };
    const seeded = createStore({ root: f.root });
    const journal = createJournal({ root: f.root });
    const wsB = resolveWorkspace(f.dirs.beta, []);
    const b1 = seeded.addLane(wsB, { title: '乙后台自动读取的任务', text: '不点连接也能看到', rootSessionId: 'sess-b' }, actor).lane;
    seeded.patchLane(wsB, b1.id, { status: 'running' });
    journal.bindPrimary(wsB, 'sess-b', { role: 'human', name: '用户' });
    const bFile = join(f.root, workspaceFileName(wsB.key));
    const beforeB = readFileSync(bFile, 'utf8');
    apply(ctx, { stateDir: f.root, updateAutoCheck: false });
    const post = async (method, body) => {
      const req = Readable.from([Buffer.from(JSON.stringify(body))]);
      req.method = 'POST'; req.url = `/codrive/api/${method}`;
      let status = 0; let text = '';
      const res = { writeHead(code) { status = code; }, end(chunk = '') { text += chunk; } };
      await route.handler(req, res);
      return { status, json: text ? JSON.parse(text) : null };
    };

    const first = await post('state', { sessionId: 'sess-a' });
    assert.equal(first.status, 200);
    let projects = first.json.state.projects;
    assert.deepEqual(projects.map((p) => p.path).sort(), [f.dirs.alpha, f.dirs.beta].sort());
    const projectB = projects.find((p) => p.key === wsB.key);
    assert.equal(projectB.displayName, 'Beta');
    assert.equal(projectB.path, f.dirs.beta);
    assert.deepEqual(projectB.counts, { total: 1, running: 1, done: 0, cancelled: 0, attention: 0 });
    assert.equal(projectB.lanes[0].title, '乙后台自动读取的任务');
    assert.equal(projectB.primarySessionId, 'sess-b');
    assert.equal(readFileSync(bFile, 'utf8'), beforeB, 'state RPC reads B without modifying B');

    // No request was sent for sess-b; an external commit to B is visible on A's next ordinary poll.
    const b2 = seeded.addLane(wsB, { title: '乙实时新增的任务', text: '实时更新', rootSessionId: 'sess-b' }, actor).lane;
    seeded.patchLane(wsB, b1.id, { status: 'done' });
    const second = await post('state', { sessionId: 'sess-a' });
    assert.equal(second.status, 200);
    projects = second.json.state.projects;
    const freshB = projects.find((p) => p.key === wsB.key);
    assert.deepEqual(freshB.counts, { total: 2, running: 0, done: 1, cancelled: 0, attention: 1 });
    assert.deepEqual(freshB.lanes.map((l) => l.id), [b1.id, b2.id]);

    // A newly registered workspace is picked up by the very next poll.
    const wsC = resolveWorkspace(f.dirs.gamma, []);
    const c1 = seeded.addLane(wsC, { title: '伽马新登记工作区的任务', text: '自动加入', rootSessionId: 'sess-c' }, actor).lane;
    roots = [...roots, { id: 'c', title: 'Gamma', path: f.dirs.gamma }];
    const third = await post('state', { sessionId: 'sess-a' });
    const projectC = third.json.state.projects.find((p) => p.key === wsC.key);
    assert.ok(projectC);
    assert.equal(projectC.displayName, 'Gamma');
    assert.equal(projectC.counts.total, 1);
    assert.equal(projectC.lanes[0].id, c1.id);
  } finally { rmSync(f.base, { recursive: true, force: true }); }
});
