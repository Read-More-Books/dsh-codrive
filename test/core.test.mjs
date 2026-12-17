import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CoDriveError,
  KINDS,
  createStore,
  renderAnswerMessage,
  renderBrief,
  renderDigest,
  renderQuestionList,
  normalizeFsPath,
  resolveWorkspace,
  workspaceFileName,
} from '../lib/core.js';

const AGENT_A = { role: 'agent', name: '探索者', sessionId: 'sess-a' };
const AGENT_B = { role: 'agent', name: '执行者', sessionId: 'sess-b' };

function setup() {
  const base = mkdtempSync(join(tmpdir(), 'codrive-test-'));
  const dirA = join(base, '项目甲');
  const dirB = join(base, '项目乙');
  const nested = join(dirA, 'src', 'deep');
  const worktree = join(dirA, '.agents', 'worktrees', 'wt-1');
  for (const dir of [dirA, dirB, nested, worktree]) mkdirSync(dir, { recursive: true });
  const roots = [{ id: 'a', title: '项目甲', path: dirA }, { id: 'b', title: '项目乙', path: dirB }];
  const wsA = resolveWorkspace(nested, roots);
  const wsB = resolveWorkspace(dirB, roots);
  const store = createStore({ root: join(base, 'state') });
  return { base, dirA, dirB, nested, worktree, roots, wsA, wsB, store };
}
const throwsCode = (fn, code) => assert.throws(fn, (e) => e instanceof CoDriveError && e.code === code);

test('workspace resolution: longest registered ancestor, case-insensitive on Windows, worktrees share the repo', () => {
  const { dirA, dirB, worktree, roots, base } = setup();
  const top = join(dirA, 'packages');
  mkdirSync(top, { recursive: true });
  const nestedRoots = [{ path: top }, { path: dirA }, { path: dirB }];
  assert.equal(resolveWorkspace(join(top, 'x'), nestedRoots).path, normalizeFsPath(top), 'longest ancestor wins');
  assert.equal(resolveWorkspace(worktree, roots).path, normalizeFsPath(dirA), 'worktree belongs to its repo workspace');
  if (process.platform === 'win32') {
    assert.equal(resolveWorkspace(dirB.toUpperCase(), roots).path, normalizeFsPath(dirB), 'drive letter / case differences resolve to one workspace');
  }
  const loose = join(base, '未登记');
  mkdirSync(loose);
  assert.equal(resolveWorkspace(loose, roots).path, normalizeFsPath(loose), 'unregistered folder is its own workspace');
  assert.equal(resolveWorkspace('', roots), null);
});

test('different workspaces are stored in different files and never see each other', () => {
  const { wsA, wsB, store, base } = setup();
  store.setGoal(wsA, '甲的机密目标', AGENT_A);
  store.addEntry(wsA, 'constraint', '只允许甲看到', '内部', AGENT_A);
  const { question } = store.ask(wsA, { question: '甲要选哪个方案？', options: [{ label: '方案一' }, { label: '方案二' }], recommended: '方案一' }, AGENT_A);
  assert.equal(question.id, 'q-1');
  assert.equal(store.load(wsB).goal, null);
  assert.equal(store.load(wsB).entries.length, 0);
  assert.equal(store.load(wsB).questions.length, 0);
  assert.equal(renderDigest(store.load(wsB)), '', 'B gets no digest from A');
  const files = readdirSync(join(base, 'state'));
  assert.equal(files.length, 1, 'only A has a file so far');
  assert.equal(files[0], workspaceFileName(wsA.key));
  throwsCode(() => store.answerQuestion(wsB, 'q-1', 'a', '', { role: 'human' }), 'NOT_FOUND');
  throwsCode(() => store.retireEntry(wsB, 'e-1', { role: 'human' }), 'NOT_FOUND');
  store.setGoal(wsB, '乙自己的目标', AGENT_B);
  assert.equal(store.load(wsA).goal.text, '甲的机密目标');
  assert.equal(store.load(wsB).goal.text, '乙自己的目标');
  assert.equal(renderDigest(store.load(wsA)).includes('乙'), false);
  assert.equal(renderDigest(store.load(wsB)).includes('甲'), false);
  assert.equal(readdirSync(join(base, 'state')).length, 2);
});

test('brief entries: add, update, retire keep history but drop out of active views and digest', () => {
  const { wsA, store } = setup();
  store.setGoal(wsA, '交付可用的共驾台', AGENT_A);
  const { entry: c } = store.addEntry(wsA, 'constraint', '不改全局 profile', '只允许本地装载', AGENT_A);
  const { entry: d } = store.addEntry(wsA, 'decision', '数据放 DSH_HOME', '', AGENT_B);
  const { entry: n } = store.addEntry(wsA, 'note', '这是一条不会进简报的备注', '', AGENT_B);
  assert.match(c.id, /^e-\d+$/);
  let digest = renderDigest(store.load(wsA));
  assert.match(digest, /共享简报（工作区：项目甲/);
  assert.match(digest, /目标：交付可用的共驾台/);
  assert.match(digest, /不改全局 profile/);
  assert.match(digest, /数据放 DSH_HOME/);
  assert.equal(digest.includes('不会进简报'), false, 'notes stay out of the prompt digest');
  store.updateEntry(wsA, c.id, { text: '只改 dsh-codrive', rationale: '隔离写域' }, AGENT_B);
  store.retireEntry(wsA, d.id, AGENT_B);
  digest = renderDigest(store.load(wsA));
  assert.match(digest, /只改 dsh-codrive（隔离写域）/);
  assert.equal(digest.includes('数据放 DSH_HOME'), false, 'retired decision leaves the digest');
  const brief = renderBrief(store.load(wsA));
  assert.match(brief, /已移除 1 条/);
  assert.match(brief, new RegExp(`\\[${n.id}\\] 这是一条不会进简报的备注`));
  throwsCode(() => store.updateEntry(wsA, d.id, { text: 'x' }, AGENT_B), 'RETIRED');
  throwsCode(() => store.retireEntry(wsA, d.id, AGENT_B), 'RETIRED');
  throwsCode(() => store.retireEntry(wsA, 'e-999', AGENT_B), 'NOT_FOUND');
});

test('ask validates options/recommendation and deduplicates identical open questions', () => {
  const { wsA, store } = setup();
  throwsCode(() => store.ask(wsA, { question: '', options: [{ label: 'a' }, { label: 'b' }] }, AGENT_A), 'EMPTY_FIELD');
  throwsCode(() => store.ask(wsA, { question: '只有一项？', options: [{ label: 'a' }] }, AGENT_A), 'INVALID_OPTIONS');
  throwsCode(() => store.ask(wsA, { question: '重复选项', options: [{ label: 'a' }, { label: 'A' }] }, AGENT_A), 'INVALID_OPTIONS');
  throwsCode(() => store.ask(wsA, { question: '坏推荐', options: [{ label: 'a' }, { label: 'b' }], recommended: 'z' }, AGENT_A), 'INVALID_RECOMMENDATION');
  throwsCode(() => store.ask(wsA, { question: '坏风险', options: [{ label: 'a' }, { label: 'b' }], risk: 'extreme' }, AGENT_A), 'INVALID_RISK');
  const first = store.ask(wsA, {
    question: '选 A 还是 B？',
    context: '背景',
    options: [{ label: '先做隔离', description: '更稳' }, { label: '先做界面', description: '更快看到' }],
    recommended: '先做隔离',
    rationale: '数据安全优先',
    risk: 'low',
    reversible: true,
  }, AGENT_A);
  assert.equal(first.deduped, false);
  assert.equal(first.question.options[0].id, 'a');
  assert.equal(first.question.recommended, 'a', 'recommendation resolved from label');
  assert.equal(first.question.reversible, true);
  const again = store.ask(wsA, { question: '  选 A 还是 B？ ', options: [{ label: '先做隔离' }, { label: '先做界面' }] }, AGENT_B);
  assert.equal(again.deduped, true);
  assert.equal(again.question.id, first.question.id);
  assert.equal(again.question.by.sessionId, 'sess-a', 'first asker keeps ownership for reply delivery');
  assert.equal(store.load(wsA).questions.length, 1);
  assert.equal(store.load(wsA).version, 1, 'dedupe does not bump the version');
  const digest = renderDigest({ ...store.load(wsA), goal: { text: 'g' } });
  assert.match(digest, /\[q-1\] 选 A 还是 B？（推荐：先做隔离）/);
  // A different question reusing the same options is not merged.
  const other = store.ask(wsA, { question: '预算给多少？', options: [{ label: '先做隔离' }, { label: '先做界面' }] }, AGENT_A);
  assert.equal(other.deduped, false);
  assert.equal(other.question.id, 'q-2');
});

test('cancel only touches open questions', () => {
  const { wsA, store } = setup();
  const { question } = store.ask(wsA, { question: '取消测试', options: [{ label: '是' }, { label: '否' }] }, AGENT_A);
  store.cancelQuestion(wsA, question.id, AGENT_A);
  assert.equal(store.load(wsA).questions[0].status, 'cancelled');
  throwsCode(() => store.cancelQuestion(wsA, question.id, AGENT_A), 'NOT_OPEN');
  throwsCode(() => store.answerQuestion(wsA, question.id, 'a', '', { role: 'human' }), 'NOT_OPEN');
  const digestState = { ...store.load(wsA), goal: { text: 'g' } };
  assert.equal(renderDigest(digestState).includes('q-1'), false, 'cancelled questions leave the digest');
  assert.match(renderQuestionList(store.load(wsA)), /状态：已撤回/);
});

test('answering writes a decision back to the brief and renders the message for the asker', () => {
  const { wsA, wsB, store } = setup();
  store.setGoal(wsA, '目标', AGENT_A);
  const { question } = store.ask(wsA, {
    question: '采用哪个存储位置？',
    context: '需要你定',
    options: [{ label: '仓库内', description: '方便共享' }, { label: 'DSH_HOME', description: '不污染仓库' }],
    recommended: '仓库内',
    rationale: '团队可见性最好',
  }, AGENT_A);
  throwsCode(() => store.answerQuestion(wsA, question.id, 'z', ''), 'INVALID_OPTION');
  const { state, entry, question: answered } = store.answerQuestion(wsA, question.id, 'b', '别提交到 git', { role: 'human', name: '我' });
  assert.equal(answered.status, 'answered');
  assert.equal(answered.answer.optionId, 'b');
  assert.equal(answered.answer.delivered, false);
  assert.equal(entry.kind, 'decision');
  assert.equal(entry.by.role, 'human');
  assert.equal(entry.sourceQuestionId, question.id);
  assert.match(entry.text, /采用哪个存储位置？ → DSH_HOME/);
  assert.equal(entry.rationale, '别提交到 git');
  const digest = renderDigest(store.load(wsA));
  assert.equal(digest.includes('待用户拍板'), false, 'answered question leaves the open list');
  assert.match(digest, /采用哪个存储位置？ → DSH_HOME（别提交到 git）/);
  assert.equal(renderDigest(store.load(wsB)), '');
  throwsCode(() => store.answerQuestion(wsA, question.id, 'a', ''), 'NOT_OPEN');
  const message = renderAnswerMessage(answered, entry);
  assert.match(message, /【共驾台 · 用户已答复】你在 q-1 提交的决策请求已有结论/);
  assert.match(message, /用户选择：b\. DSH_HOME/);
  assert.match(message, /补充说明：别提交到 git/);
  assert.match(message, /用户选择了另一项/);
  assert.ok(state.version >= 2);
  const delivered = store.markDelivered(wsA, question.id, false, '会话已结束');
  assert.equal(delivered.questions[0].answer.delivered, false);
  assert.equal(delivered.questions[0].answer.deliveryError, '会话已结束');
  store.markDelivered(wsA, question.id, true);
  const ok = store.load(wsA).questions[0].answer;
  assert.equal(ok.delivered, true);
  assert.equal('deliveryError' in ok, false);
});

test('digest is bounded and brief lists everything active', () => {
  const { wsA, store } = setup();
  store.setGoal(wsA, '目标'.repeat(200), AGENT_A);
  for (let i = 0; i < 9; i++) store.addEntry(wsA, 'constraint', `约束 ${i} ` + '长'.repeat(300), '', AGENT_A);
  for (let i = 0; i < 7; i++) store.addEntry(wsA, 'decision', `决策 ${i}`, `理由 ${i}`, AGENT_A);
  store.addEntry(wsA, 'artifact', 'lib/core.js', '', AGENT_A);
  const state = store.load(wsA);
  const digest = renderDigest(state);
  assert.ok(digest.length < 1800, `digest should stay compact, was ${digest.length}`);
  assert.match(digest, /硬约束（9）/);
  assert.match(digest, /…另有 3 条/);
  assert.match(digest, /已定决策（最新在前）（7）/);
  assert.match(digest, /约束 0/);
  assert.equal(digest.includes('约束 8 '), false, 'extra constraints are clipped from the digest');
  const brief = renderBrief(state);
  assert.match(brief, /【硬约束】9 条/);
  assert.match(brief, /约束 8/);
  assert.match(brief, /决策 0/);
  assert.match(brief, /lib\/core\.js/);
});

test('empty brief is friendly; state persists and survives reload; corrupt files are quarantined', () => {
  const { wsA, store, base } = setup();
  assert.match(renderBrief(store.load(wsA)), /当前为空/);
  assert.equal(renderDigest(store.load(wsA)), '');
  store.setGoal(wsA, '持久化目标', AGENT_A);
  const reopened = createStore({ root: join(base, 'state') });
  assert.equal(reopened.load(wsA).goal.text, '持久化目标');
  assert.equal(reopened.load(wsA).version, 1);
  const file = join(base, 'state', workspaceFileName(wsA.key));
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).schema, 1);
  writeFileSync(file, '{not json', 'utf8');
  assert.equal(reopened.load(wsA).goal, null, 'falls back to an empty board');
  assert.ok(readdirSync(join(base, 'state')).some((name) => name.includes('.corrupt-')), 'bad file is renamed, not destroyed');
  assert.equal(Object.keys(KINDS).length, 5);
});

test('human-authored goals and entries resist agent writes; revisions are recorded and confirmations protect agent entries', () => {
  const { wsA, store } = setup();
  const HUMAN = { role: 'human', name: '我' };
  store.setGoal(wsA, '用户目标', HUMAN);
  throwsCode(() => store.setGoal(wsA, 'agent 偷偷改目标', AGENT_A), 'HUMAN_PROTECTED');
  assert.equal(store.load(wsA).goal.text, '用户目标');

  const first = store.addEntry(wsA, 'constraint', 'agent 加的约束', '原始理由', AGENT_A).entry;
  store.updateEntry(wsA, first.id, { text: 'agent 修订版', rationale: '新理由' }, AGENT_B);
  let entry = store.load(wsA).entries.find((e) => e.id === first.id);
  assert.equal(entry.by.role, 'agent', 'agent edits do not turn an entry into human content');
  assert.equal(entry.revisions.length, 1);
  assert.deepEqual(entry.revisions[0].previous, { text: 'agent 加的约束', rationale: '原始理由' });
  throwsCode(() => store.updateEntry(wsA, first.id, { text: 'agent 修订版' }, AGENT_A), 'NOTHING_TO_UPDATE');
  assert.equal(store.load(wsA).entries.find((e) => e.id === first.id).revisions.length, 1, 'no-op does not append a revision');

  // A human revising an agent entry confirms it: it stays attributed to the agent
  // but becomes protected from further agent edits, retirement or restoration.
  store.updateEntry(wsA, first.id, { text: '用户确认后的文字', rationale: '' }, HUMAN);
  entry = store.load(wsA).entries.find((e) => e.id === first.id);
  assert.equal(entry.protectedByHuman, true);
  assert.equal(entry.by.role, 'agent');
  assert.equal(entry.revisions.length, 2);
  assert.deepEqual(entry.revisions[1].previous, { text: 'agent 修订版', rationale: '新理由' });
  assert.equal(entry.revisions[1].by.role, 'human');
  assert.ok(entry.editedAt);
  throwsCode(() => store.updateEntry(wsA, first.id, { text: 'agent 覆盖确认内容' }, AGENT_A), 'HUMAN_PROTECTED');
  throwsCode(() => store.retireEntry(wsA, first.id, AGENT_B), 'HUMAN_PROTECTED');
  store.retireEntry(wsA, first.id, HUMAN);
  throwsCode(() => store.restoreEntry(wsA, first.id, AGENT_A), 'HUMAN_PROTECTED');
  store.restoreEntry(wsA, first.id, HUMAN);
  entry = store.load(wsA).entries.find((e) => e.id === first.id);
  assert.equal(entry.status, 'active');
  assert.ok(entry.restoredAt);
  assert.equal(entry.revisions.length, 2, 'retire/restore preserve revision history');

  const second = store.addEntry(wsA, 'decision', '用户亲手记下', '', HUMAN).entry;
  throwsCode(() => store.updateEntry(wsA, second.id, { text: 'agent 改写' }, AGENT_A), 'HUMAN_PROTECTED');
  throwsCode(() => store.retireEntry(wsA, second.id, AGENT_A), 'HUMAN_PROTECTED');
  store.updateEntry(wsA, second.id, { text: '用户亲手改过' }, HUMAN);
  assert.equal(store.load(wsA).entries.find((e) => e.id === second.id).revisions[0].previous.text, '用户亲手记下');
  store.retireEntry(wsA, second.id, HUMAN);
  throwsCode(() => store.restoreEntry(wsA, second.id, AGENT_A), 'HUMAN_PROTECTED');
  store.restoreEntry(wsA, second.id, HUMAN);
  throwsCode(() => store.restoreEntry(wsA, second.id, HUMAN), 'ALREADY_ACTIVE');

  // Humans may replace their own goal and may clear it; agents can set a goal only when none is human-owned.
  store.setGoal(wsA, '用户修订后的目标', HUMAN);
  assert.equal(store.load(wsA).goal.text, '用户修订后的目标');
  store.clearGoal(wsA, HUMAN);
  assert.equal(store.load(wsA).goal, null);
  throwsCode(() => store.clearGoal(wsA, HUMAN), 'NOTHING_TO_UPDATE');
  store.setGoal(wsA, 'agent 可写的新目标', AGENT_A);
  assert.equal(store.load(wsA).goal.by.role, 'agent');
  store.setGoal(wsA, '用户接管目标', HUMAN);
  throwsCode(() => store.setGoal(wsA, 'agent 再覆盖', AGENT_B), 'HUMAN_PROTECTED');
});

test('capacity limits count only active entries and open questions, not archived history', () => {
  const { wsA, base, store } = setup();
  const at = '2026-01-01T00:00:00.000Z';
  mkdirSync(join(base, 'state'), { recursive: true });
  const file = join(base, 'state', workspaceFileName(wsA.key));
  const seed = {
    schema: 1,
    workspace: wsA.path,
    version: 1,
    createdAt: at,
    updatedAt: at,
    goal: { text: '容量测试', by: AGENT_A, at },
    entries: Array.from({ length: 600 }, (_, i) => ({ id: `e-${i + 1}`, kind: 'note', text: `归档 ${i + 1}`, rationale: '', by: AGENT_A, at, status: 'retired' })),
    questions: Array.from({ length: 400 }, (_, i) => ({ id: `q-${i + 1}`, question: `归档问题 ${i + 1}`, context: '', options: [{ id: 'a', label: '是', description: '' }, { id: 'b', label: '否', description: '' }], recommended: null, rationale: '', risk: 'low', reversible: true, status: 'cancelled', by: AGENT_A, createdAt: at })),
    events: [],
    counters: { q: 400, e: 600 },
  };
  writeFileSync(file, JSON.stringify(seed), 'utf8');
  const added = store.addEntry(wsA, 'note', '归档很多之后仍可新增', '', AGENT_A);
  assert.equal(added.entry.id, 'e-601');
  const asked = store.ask(wsA, { question: '归档很多之后仍可提问？', options: [{ label: '可以' }, { label: '不可以' }] }, AGENT_A);
  assert.equal(asked.question.id, 'q-401');

  // Once every stored record is active/open again, the real limits apply.
  seed.entries.push(added.entry);
  seed.questions.push(asked.question);
  const full = { ...seed, entries: seed.entries.map((e) => ({ ...e, status: 'active' })), questions: seed.questions.map((q) => ({ ...q, status: 'open' })) };
  writeFileSync(file, JSON.stringify(full), 'utf8');
  throwsCode(() => store.addEntry(wsA, 'note', '第 601 条生效备注', '', AGENT_A), 'LIMIT_REACHED');
  throwsCode(() => store.ask(wsA, { question: '第 401 个开放问题？', options: [{ label: '可以' }, { label: '不可以' }] }, AGENT_A), 'LIMIT_REACHED');
  // Restoring counts against the active-entry budget too.
  full.entries[0].status = 'retired';
  writeFileSync(file, JSON.stringify(full), 'utf8');
  throwsCode(() => store.restoreEntry(wsA, 'e-1', AGENT_A), 'LIMIT_REACHED');
});

test('corruption warning persists across polling reads and clears only after a successful commit', () => {
  const { wsA, base, store } = setup();
  store.setGoal(wsA, '即将损坏', AGENT_A);
  const file = join(base, 'state', workspaceFileName(wsA.key));
  writeFileSync(file, '{broken', 'utf8');
  const first = store.view(wsA);
  assert.match(first.warning, /已隔离备份为 .*\.corrupt-/);
  assert.equal(first.goal, null);
  const polled = store.view(wsA);
  assert.equal(polled.warning, first.warning, 'warning survives the next poll after the file was quarantined');
  assert.match(renderDigest(store.load(wsA)), /数据无法读取/);
  assert.match(renderBrief(store.load(wsA)), /已隔离备份/);
  const committed = store.setGoal(wsA, '用户确认后写的新目标', { role: 'human', name: '我' });
  assert.equal(store.view(wsA).warning, null);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).goal.text, '用户确认后写的新目标');
  assert.equal(renderDigest(committed).includes('无法读取'), false);
});

test('legacy request-parsed constraints are normalized on load, while sidebar additions stay verbatim', () => {
  const { wsA, base, store } = setup();
  const HUMAN = { role: 'human', name: '用户' };
  const raw = '必须保留原文，不要自动发送';
  const sidebar = store.addEntry(wsA, 'constraint', raw, '', HUMAN).entry;
  const parsed = store.addEntry(wsA, 'constraint', raw, '来自 u-1 的本地解析', HUMAN).entry;
  const confirmed = store.addEntry(wsA, 'constraint', raw, '来自 u-2 用户确认的解析', HUMAN).entry;
  const edited = store.addEntry(wsA, 'constraint', raw, '', HUMAN).entry;
  store.updateEntry(wsA, edited.id, { text: '必须保留原文' }, HUMAN);
  store.updateEntry(wsA, edited.id, { text: raw }, HUMAN);
  const editedParsed = store.addEntry(wsA, 'constraint', raw, '来自 u-3 的本地解析', HUMAN).entry;
  store.updateEntry(wsA, editedParsed.id, { text: '必须保留原文' }, HUMAN);
  store.updateEntry(wsA, editedParsed.id, { text: raw }, HUMAN);
  const file = join(base, 'state', workspaceFileName(wsA.key));
  const legacy = JSON.parse(readFileSync(file, 'utf8'));
  for (const id of [parsed.id, confirmed.id]) legacy.entries.find((entry) => entry.id === id).text = raw;
  writeFileSync(file, JSON.stringify(legacy), 'utf8');
  const before = legacy.version;

  const reopened = createStore({ root: join(base, 'state') });
  const migrated = reopened.load(wsA);
  const byId = (id) => migrated.entries.find((entry) => entry.id === id);
  assert.equal(byId(sidebar.id).text, raw, 'direct sidebar constraints are never parsed or rewritten');
  assert.equal(byId(parsed.id).text, '要求：保留原文；禁止：自动发送');
  assert.equal(byId(confirmed.id).text, '要求：保留原文；禁止：自动发送');
  assert.equal(byId(edited.id).text, raw, 'user-edited constraints stay verbatim');
  assert.equal(byId(editedParsed.id).text, raw, 'user-edited parsed constraints stay verbatim');
  assert.equal(migrated.version, before + 1, 'one migration commit records the normalized entries');
  assert.match(migrated.events.at(-1).text, /历史请求解析的硬约束已转换为规范化表述/);
  assert.match(renderBrief(migrated), /要求：保留原文；禁止：自动发送/);
  assert.match(renderDigest(migrated), /要求：保留原文；禁止：自动发送/);

  assert.equal(reopened.load(wsA).version, before + 1, 'already normalized entries are not committed again');
  const fresh = createStore({ root: join(base, 'state') }).addEntry(wsA, 'constraint', '必须实时生效', '', HUMAN).entry;
  assert.equal(fresh.text, '必须实时生效');
  assert.equal(reopened.load(wsA).entries.find((entry) => entry.id === fresh.id).text, '必须实时生效');
});
