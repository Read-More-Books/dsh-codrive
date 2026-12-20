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
const HUMAN = { role: 'human', name: '用户' };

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
  // Agent proposals are drafts until the human confirms them. Only confirmed
  // entries enter prompts; notes remain out of the digest in either state.
  assert.equal(renderDigest(store.load(wsA)).includes('不改全局 profile'), false, 'an unconfirmed proposal is not an instruction');
  store.confirmEntry(wsA, c.id, HUMAN);
  store.confirmEntry(wsA, d.id, HUMAN);
  let digest = renderDigest(store.load(wsA));
  assert.match(digest, /共享简报（工作区：项目甲/);
  assert.match(digest, /目标：交付可用的共驾台/);
  assert.match(digest, /不改全局 profile/);
  assert.match(digest, /数据放 DSH_HOME/);
  assert.equal(digest.includes('不会进简报'), false, 'notes stay out of the prompt digest');
  // A confirmed entry is human-protected, so the human alone edits/retires it.
  store.updateEntry(wsA, c.id, { text: '只改 dsh-codrive', rationale: '隔离写域' }, HUMAN);
  store.retireEntry(wsA, d.id, HUMAN);
  digest = renderDigest(store.load(wsA));
  assert.match(digest, /只改 dsh-codrive（隔离写域）/);
  assert.equal(digest.includes('数据放 DSH_HOME'), false, 'retired decision leaves the digest');
  const brief = renderBrief(store.load(wsA), { includeDrafts: true });
  assert.match(brief, /已移除 1 条/);
  assert.match(brief, /未确认草稿/);
  assert.match(brief, new RegExp(`\\[${n.id}\\]（备注，执行者，未经用户确认）这是一条不会进简报的备注`));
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
  for (let i = 0; i < 9; i++) store.confirmEntry(wsA, store.addEntry(wsA, 'constraint', `约束 ${i} ` + '长'.repeat(300), '', AGENT_A).entry.id, HUMAN);
  for (let i = 0; i < 7; i++) store.confirmEntry(wsA, store.addEntry(wsA, 'decision', `决策 ${i}`, `理由 ${i}`, AGENT_A).entry.id, HUMAN);
  store.confirmEntry(wsA, store.addEntry(wsA, 'artifact', 'lib/core.js', '', AGENT_A).entry.id, HUMAN);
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

test('legacy auto-parsed entries are re-evaluated on load: misparses retired, valid rules kept as parser output, human content untouched', () => {
  const { wsA, base, store } = setup();
  const HUMAN = { role: 'human', name: '用户' };
  const AGENT = { role: 'agent', name: '别的 agent' };
  const raw = '必须保留原文，不要自动发送';
  const badRequest = '我需要你搜集相关的开源项目，分析利弊，制作出插件思路，总结给我';
  const taskRequest = '请实现导出功能，不要上传到服务器，最多 3 个文件。';
  const uBad = store.addUtterance(wsA, badRequest, HUMAN).utterance;
  const uGood = store.addUtterance(wsA, raw, HUMAN).utterance;
  const uTask = store.addUtterance(wsA, taskRequest, HUMAN).utterance;

  // Entries below mimic the rows written by 0.15.0: all claimed to be "human"
  // (the old parser's bug), identified only by the legacy rationale string.
  const sidebar = store.addEntry(wsA, 'constraint', raw, '', HUMAN).entry;
  const parsed = store.addEntry(wsA, 'constraint', raw, `来自 ${uGood.id} 的本地解析`, HUMAN).entry;
  const misparsed = store.addEntry(wsA, 'constraint', '要求：我你搜集相关的开源项目', `来自 ${uBad.id} 的本地解析`, HUMAN).entry;
  const badTask = store.addEntry(wsA, 'note', '请求任务：我你搜集相关的开源项目', `来自 ${uBad.id} 的本地解析`, HUMAN).entry;
  const goodTask = store.addEntry(wsA, 'note', '请求任务：实现导出功能，不要上传到服务器，最多 3 个文件', `来自 ${uTask.id} 的本地解析`, HUMAN).entry;
  const confirmed = store.addEntry(wsA, 'constraint', raw, `来自 ${uGood.id} 用户确认的解析`, HUMAN).entry;
  const edited = store.addEntry(wsA, 'constraint', raw, '', HUMAN).entry;
  store.updateEntry(wsA, edited.id, { text: '必须保留原文' }, HUMAN);
  store.updateEntry(wsA, edited.id, { text: raw }, HUMAN);
  const editedParsed = store.addEntry(wsA, 'constraint', raw, `来自 ${uGood.id} 的本地解析`, HUMAN).entry;
  store.updateEntry(wsA, editedParsed.id, { text: '必须保留原文' }, HUMAN);
  store.updateEntry(wsA, editedParsed.id, { text: raw }, HUMAN);
  const agentManual = store.addEntry(wsA, 'constraint', '必须保留原文', '', AGENT).entry;
  const fullTask = '实现导出功能，不要上传到服务器，最多 3 个文件';
  const file = join(base, 'state', workspaceFileName(wsA.key));
  const legacy = JSON.parse(readFileSync(file, 'utf8'));
  // Simulate the 0.15.0 row shapes directly in the state file.
  const legacyRow = (id) => legacy.entries.find((entry) => entry.id === id);
  // The setup calls above used the new store, which may already have migrated
  // rows as a side effect of loading. Rebuild the exact old on-disk shape:
  // attributed to the human, retired state absent, only the old marker present.
  const asLegacyAutoRow = (row, text, rationale) => {
    row.text = text;
    row.rationale = rationale;
    row.by = { ...HUMAN };
    row.status = 'active';
    delete row.autoParsed;
    delete row.sourceUtteranceId;
    delete row.retiredAt;
    delete row.retiredBy;
    delete row.retireReason;
    delete row.restoredAt;
    delete row.restoredBy;
  };
  asLegacyAutoRow(legacyRow(parsed.id), raw, `来自 ${uGood.id} 的本地解析`);
  asLegacyAutoRow(legacyRow(misparsed.id), '要求：我你搜集相关的开源项目', `来自 ${uBad.id} 的本地解析`);
  asLegacyAutoRow(legacyRow(badTask.id), '请求任务：我你搜集相关的开源项目', `来自 ${uBad.id} 的本地解析`);
  asLegacyAutoRow(legacyRow(goodTask.id), `请求任务：${fullTask}`, `来自 ${uTask.id} 的本地解析`);
  asLegacyAutoRow(legacyRow(editedParsed.id), raw, `来自 ${uGood.id} 的本地解析`);
  legacyRow(parsed.id).text = raw;
  legacyRow(confirmed.id).text = raw;
  legacyRow(confirmed.id).by = { role: 'agent', name: '请求解析器' };
  legacyRow(confirmed.id).protectedByHuman = true;
  legacyRow(goodTask.id).text = `请求任务：${fullTask}`;
  legacyRow(confirmed.id).rationale = `来自 ${uGood.id} 用户确认的解析`;
  legacyRow(badTask.id).text = '请求任务：我你搜集相关的开源项目';
  legacyRow(misparsed.id).text = '要求：我你搜集相关的开源项目';
  writeFileSync(file, JSON.stringify(legacy), 'utf8');
  const before = legacy.version;
  const legacyUtterances = JSON.stringify(legacy.utterances);

  const reopened = createStore({ root: join(base, 'state') });
  const migrated = reopened.load(wsA);
  const byId = (id) => migrated.entries.find((entry) => entry.id === id);
  assert.equal(byId(sidebar.id).text, raw, 'direct sidebar constraints are never parsed or rewritten');
  assert.equal(byId(parsed.id).text, '要求：保留原文；禁止：自动发送');
  assert.equal(byId(parsed.id).by.role, 'agent');
  assert.equal(byId(parsed.id).by.name, '请求解析器');
  assert.equal(byId(parsed.id).protectedByHuman, undefined, 'auto-extracted rules are not human-protected');
  assert.equal(byId(parsed.id).autoParsed, true);
  assert.equal(byId(parsed.id).sourceUtteranceId, uGood.id);
  assert.match(byId(parsed.id).rationale, /^自动提取（未经用户确认）/);
  assert.equal(byId(misparsed.id).status, 'retired', 'the "我你" misparse is withdrawn, not deleted');
  assert.match(byId(misparsed.id).retireReason, /自动解析误判/);
  assert.equal(byId(misparsed.id).retiredBy.name, '请求解析器');
  assert.equal(byId(badTask.id).status, 'retired', 'auto-created task notes from a misparse are withdrawn too');
  assert.equal(byId(goodTask.id).status, 'active');
  assert.equal(byId(goodTask.id).by.name, '请求解析器');
  assert.equal(byId(goodTask.id).text, `请求任务：${fullTask}`, 'valid auto task survives with its original wording');
  assert.equal(byId(confirmed.id).text, raw, 'user-confirmed rules are not rewritten and stay protected');
  assert.equal(byId(confirmed.id).protectedByHuman, true);
  assert.equal(byId(confirmed.id).by.role, 'agent');
  assert.equal(byId(confirmed.id).autoParsed, undefined);
  assert.equal(byId(sidebar.id).by.role, 'human');
  assert.equal(byId(sidebar.id).autoParsed, undefined, 'sidebar additions are not marked as auto output');
  assert.equal(byId(edited.id).text, raw, 'user-edited constraints stay verbatim');
  assert.equal(byId(editedParsed.id).text, raw, 'user-edited parsed constraints stay verbatim');
  assert.equal(byId(editedParsed.id).autoParsed, undefined);
  assert.equal(byId(editedParsed.id).protectedByHuman, true);
  assert.equal(byId(agentManual.id).text, '必须保留原文', 'manual agent entries without the legacy marker are untouched');
  assert.equal(byId(agentManual.id).autoParsed, undefined);
  assert.equal(migrated.version, before + 1, 'one migration commit records the re-evaluation');
  assert.match(migrated.events.at(-1).text, /历史自动解析已按新规则重评：.*撤回 2 条自动误判.*保留 2 条/);
  assert.equal(migrated.events.at(-1).type, 'entry_migrated');
  assert.equal(JSON.stringify(migrated.utterances), legacyUtterances, 'raw utterances stay byte-for-byte untouched');
  assert.ok(migrated.utterances.some((u) => u.text === badRequest));
  assert.match(renderBrief(migrated), /要求：保留原文；禁止：自动发送/);
  assert.match(renderDigest(migrated), /要求：保留原文；禁止：自动发送/);
  assert.equal(renderDigest(migrated).includes('我你'), false, 'withdrawn misparse no longer reaches prompts');
  assert.match(renderBrief(migrated), /自动提取（未经用户确认）/);

  assert.equal(reopened.load(wsA).version, before + 1, 'already re-evaluated entries are not committed again');
  const reloaded = createStore({ root: join(base, 'state') }).load(wsA);
  assert.equal(reloaded.version, before + 1, 'a fresh process does not retire valid entries or rewrite them twice');
  assert.equal(reloaded.entries.find((entry) => entry.id === parsed.id).text, '要求：保留原文；禁止：自动发送');

  // A withdrawn row can be restored explicitly; the explicit restore must not
  // be swept away again by the same migration on the next load.
  const restored = reopened.restoreEntry(wsA, misparsed.id, HUMAN).state;
  assert.equal(restored.entries.find((entry) => entry.id === misparsed.id).status, 'active');
  const afterRestore = createStore({ root: join(base, 'state') }).load(wsA);
  assert.equal(afterRestore.entries.find((entry) => entry.id === misparsed.id).status, 'active');
  assert.equal(afterRestore.entries.find((entry) => entry.id === misparsed.id).retireReason, undefined);
  const fresh = createStore({ root: join(base, 'state') }).addEntry(wsA, 'constraint', '必须实时生效', '', HUMAN).entry;
  assert.equal(fresh.text, '必须实时生效');
  assert.equal(reopened.load(wsA).entries.find((entry) => entry.id === fresh.id).text, '必须实时生效');
  const auto = store.addEntry(wsA, 'note', '请求任务：整理结果', '自动提取（未经用户确认）· 来自 u-99 的本地解析', { role: 'agent', name: '请求解析器' }, { autoParsed: true }).entry;
  assert.equal(auto.by.role, 'agent');
  assert.equal(auto.autoParsed, true);
  assert.equal(auto.protectedByHuman, undefined);
  assert.equal(reopened.load(wsA).entries.find((entry) => entry.id === fresh.id).protectedByHuman, undefined, 'direct addEntry without human confirmation is not automatically protected');
});

test('0.16 automatic drafts are re-evaluated: quoted rules retire, misattributed goals clear, human edits stay', () => {
  const { wsA, base, store } = setup();
  const HUMAN = { role: 'human', name: '用户' };
  const PARSER = { role: 'agent', name: '请求解析器' };
  const raw = '还是那个会话，我发送：“插件名字：“dsh-optimizer”，并且仓库我已经建好。另外，我在使用时已经发现的问题：有时我想查看具体的思考过程，但是再次折叠，会话并不会往下降，也就是会自动往上升，但不会自动下降，这导致再次折叠之后，历史和输入框中间有一段空白。我希望这个插件是你深思熟虑之后的结果，最好包含千方白面，甚至可以包括放大缩小的流畅优化，要记得调用ponatail技能。”，结果插件分析之后的结果：“目标 插件名字：“dsh-optimizer”，并且仓库我已经建好 你手写 · 受保护 你 · 刚刚 更新”';
  const LEGACY_OLD_GOAL = '还是那个会话，我发送：“插件名字：“dsh-optimizer”，并且仓库我已经建好';
  const file = join(base, 'state', workspaceFileName(wsA.key));
  const autoRationale = (id) => `自动提取（未经用户确认）· 来自 ${id} 的本地解析`;
  const u = store.addUtterance(wsA, raw, HUMAN).utterance;
  const uValid = store.addUtterance(wsA, '请修复引用问题', HUMAN).utterance;
  const humanEntry = store.addEntry(wsA, 'constraint', '必须实时更新', '', HUMAN).entry;
  store.setGoal(wsA, LEGACY_OLD_GOAL, HUMAN);
  const goalWritten = JSON.parse(readFileSync(file, 'utf8')).goal;
  const editedValid = store.addEntry(wsA, 'note', '请求任务：修复引用问题', autoRationale(uValid.id), PARSER, { autoParsed: true, sourceUtteranceId: uValid.id }).entry;
  store.updateEntry(wsA, editedValid.id, { text: '用户改过的自动任务' }, HUMAN);
  const autoConstraint = store.addEntry(wsA, 'constraint', '偏好：包含千方白面；要求：记得调用ponatail技能', autoRationale(u.id), PARSER, { autoParsed: true, sourceUtteranceId: u.id }).entry;
  const autoTask = store.addEntry(wsA, 'note', '请求任务：引用里的要求也要执行', autoRationale(u.id), PARSER, { autoParsed: true, sourceUtteranceId: u.id }).entry;

  // Reconstruct the exact 0.16 on-disk shape. The API calls above commit as
  // they go, so some rows were already re-evaluated; put every automatic row
  // back to active and restore the auto-written goal at the same instant.
  const old = JSON.parse(readFileSync(file, 'utf8'));
  const goalAt = '2026-12-16T11:23:21.645Z';
  old.goal = { ...goalWritten, at: goalAt };
  for (const entry of old.entries) {
    if (!entry.autoParsed) continue;
    entry.at = '2026-12-16T11:23:21.646Z';
    entry.status = 'active';
    delete entry.retiredAt; delete entry.retiredBy; delete entry.retireReason;
  }
  writeFileSync(file, JSON.stringify(old), 'utf8');
  const before = old.version;
  const rawBefore = JSON.stringify(old.utterances);

  const migrated = createStore({ root: join(base, 'state') }).load(wsA);
  const byId = (id) => migrated.entries.find((entry) => entry.id === id);
  assert.equal(migrated.goal, null, 'the quoted instruction report must not stay as a goal');
  for (const id of [autoConstraint.id, autoTask.id]) {
    assert.equal(byId(id).status, 'retired');
    assert.equal(byId(id).retiredBy.name, PARSER.name);
    assert.match(byId(id).retireReason, /自动解析误判/);
    assert.equal(byId(id).protectedByHuman, undefined);
  }
  assert.equal(byId(humanEntry.id).text, '必须实时更新');
  assert.equal(byId(humanEntry.id).by.role, 'human');
  assert.equal(byId(humanEntry.id).status, 'active');
  assert.equal(byId(editedValid.id).text, '用户改过的自动任务', 'an edited automatic draft is owned by the human');
  assert.equal(byId(editedValid.id).protectedByHuman, true);
  assert.equal(byId(editedValid.id).status, 'active');
  assert.equal(migrated.version, before + 1);
  assert.equal(migrated.events.at(-1).type, 'entry_migrated');
  assert.match(migrated.events.at(-1).text, /历史自动解析已按新规则重评：撤回 2 条自动误判，清除 1 个未经用户确认的自动目标（原话仍保留）；原话完整保留/);
  assert.equal(JSON.stringify(migrated.utterances), rawBefore, 'raw utterances stay byte-for-byte untouched');
  assert.equal(createStore({ root: join(base, 'state') }).load(wsA).version, before + 1, 'migration is idempotent');
  assert.equal(renderDigest(migrated).includes('ponatail'), false);
});

test('old auto-written or unconfirmed parser goals are cleared instead of being shown as the workspace goal', () => {
  const { wsA, base, store } = setup();
  const HUMAN = { role: 'human', name: '用户' };
  const PARSER = { role: 'agent', name: '请求解析器' };
  const raw = '这个插件用于优化体验。它还支持深色。';
  const u = store.addUtterance(wsA, raw, HUMAN).utterance;
  const rationale = `自动提取（未经用户确认）· 来自 ${u.id} 的本地解析`;
  const meta = { autoParsed: true, sourceUtteranceId: u.id };
  const constraint = store.addEntry(wsA, 'constraint', '兼容性：它还深色', rationale, PARSER, meta).entry;
  const task = store.addEntry(wsA, 'note', '请求任务：这个插件用于优化体验', rationale, PARSER, meta).entry;
  store.setGoal(wsA, '它还支持深色', HUMAN);
  const file = join(base, 'state', workspaceFileName(wsA.key));
  const old = JSON.parse(readFileSync(file, 'utf8'));
  old.goal.at = '2026-12-16T11:23:21.645Z';
  for (const entry of old.entries) if (entry.autoParsed) entry.at = '2026-12-16T11:23:21.646Z';
  writeFileSync(file, JSON.stringify(old), 'utf8');
  const migrated = createStore({ root: join(base, 'state') }).load(wsA);
  assert.equal(migrated.goal, null, 'the legacy parser guess is not turned into another automatic goal');
  assert.equal(migrated.version, old.version + 1);
  assert.match(migrated.events.at(-1).text, /清除 1 个未经用户确认的自动目标（原话仍保留）/);
  assert.equal(migrated.entries.find((entry) => entry.id === constraint.id).status, 'active');
  assert.equal(migrated.entries.find((entry) => entry.id === task.id).status, 'active');
  assert.equal(createStore({ root: join(base, 'state') }).load(wsA).version, old.version + 1);

  // 0.21/0.22 stopped calling the goal human-owned but still persisted the
  // unconfirmed parser draft. That is a proposal about one message, not a goal.
  const { wsA: wsB, base: otherBase, store: otherStore } = setup();
  otherStore.addEntry(wsB, 'note', '请求任务：检查按钮为什么点不动', '自动提取（未经用户确认）· 来自 u-9 的本地解析', PARSER, { autoParsed: true, sourceUtteranceId: 'u-9' });
  const current = otherStore.setGoal(wsB, '本次先检查按钮为什么点不动', PARSER, { autoParsed: true, scope: 'turn', sourceUtteranceId: 'u-9' });
  assert.equal(current.goal.autoParsed, true);
  const reloaded = createStore({ root: join(otherBase, 'state') }).load(wsB);
  assert.equal(reloaded.goal, null);
  assert.equal(reloaded.entries.filter((entry) => entry.kind === 'constraint' || entry.kind === 'note').length, 1, 'parser task drafts remain available');
  assert.match(reloaded.events.at(-1).text, /清除 1 个未经用户确认的自动目标（原话仍保留）/);
  assert.equal(createStore({ root: join(otherBase, 'state') }).load(wsB).goal, null, 'cleanup is idempotent');
});

test('a genuine human goal written near automatic drafts is never mistaken for the old auto-written goal', () => {
  const { wsA, base, store } = setup();
  const HUMAN = { role: 'human', name: '用户' };
  const PARSER = { role: 'agent', name: '请求解析器' };
  const raw = '这个插件用于优化体验。它还支持深色。';
  const u = store.addUtterance(wsA, raw, HUMAN).utterance;
  const rationale = `自动提取（未经用户确认）· 来自 ${u.id} 的本地解析`;
  const meta = { autoParsed: true, sourceUtteranceId: u.id };
  store.addEntry(wsA, 'constraint', '兼容性：它还深色', rationale, PARSER, meta);
  store.addEntry(wsA, 'note', '请求任务：这个插件用于优化体验', rationale, PARSER, meta);
  store.setGoal(wsA, '人工写下的真实目标', { role: 'human', name: '我' });
  const file = join(base, 'state', workspaceFileName(wsA.key));
  const old = JSON.parse(readFileSync(file, 'utf8'));
  old.goal.at = '2026-12-16T11:23:21.645Z';
  for (const entry of old.entries) if (entry.autoParsed) entry.at = '2026-12-16T11:23:21.646Z';
  writeFileSync(file, JSON.stringify(old), 'utf8');
  const reloaded = createStore({ root: join(base, 'state') }).load(wsA);
  assert.equal(reloaded.goal.text, '人工写下的真实目标');
  assert.equal(reloaded.goal.by.role, 'human');
  assert.equal(reloaded.goal.autoParsed, undefined);
  assert.equal(reloaded.goal.protectedByHuman, undefined, 'the marker is reserved for user edits/confirmations, not inferred here');
  assert.equal(reloaded.version, old.version, 'no migration should be written');
});

test('kind metadata served to the UI is the single authority and explains what belongs in each board', () => {
  const { wsA, store } = setup();
  const view = store.view(wsA);
  assert.deepEqual(Object.keys(view.kinds), ['constraint', 'decision', 'contract', 'artifact', 'note']);
  for (const [key, meta] of Object.entries(view.kinds)) {
    for (const field of ['label', 'hint', 'definition', 'useFor', 'notFor', 'placeholder']) {
      assert.equal(typeof meta[field], 'string', `${key}.${field} must be served to the client`);
      assert.ok(meta[field].trim().length > 0, `${key}.${field} must not be empty`);
    }
    assert.equal(meta.definition, KINDS[key].definition);
    assert.equal(meta.useFor, KINDS[key].useFor);
    assert.equal(meta.notFor, KINDS[key].notFor);
  }
  assert.match(view.kinds.constraint.definition, /不能自由取舍/);
  assert.match(view.kinds.decision.useFor, /已经确定/);
  assert.match(view.kinds.contract.definition, /接口/);
  assert.match(view.kinds.artifact.definition, /交付物/);
  assert.match(view.kinds.note.hint, /不具备约束力/);
  assert.equal(view.kinds.note.hint.includes('不进入'), false, 'note is shown to the team, only without binding force');
  const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.equal(/KIND_COPY|KIND_FALLBACK/.test(clientSource), false, 'client must not keep an outdated copy of kind copy');
  assert.match(clientSource, /kindMeta\(kind\)\.definition/);
  assert.match(clientSource, /kindMeta\(kind\)\.useFor/);
  assert.match(clientSource, /kindMeta\(kind\)\.notFor/);
  assert.match(clientSource, /cdv-chip-auto/);
});

test('consensus evidence: parser drafts keep provenance and await human confirmation; edits and scopes are visible', () => {
  const { wsA, store } = setup();
  const HUMAN = { role: 'human', name: '用户' };
  const PARSER = { role: 'agent', name: '请求解析器', sessionId: 'sess-a' };
  const quote = '以后所有成员都先备份，本次我就先改这里';
  const added = store.addEntry(wsA, 'constraint', '所有成员先备份', '来自请求', PARSER, {
    autoParsed: true, sourceUtteranceId: 'u-7', scope: 'shared',
    provenance: { parser: '显式解析器', quote, utteranceId: 'u-7', reviewId: 'ir-demo' },
  });
  let entry = added.entry;
  assert.equal(entry.scope, 'shared');
  assert.equal(entry.provenance.origin, 'parser');
  assert.equal(entry.provenance.parser, '显式解析器');
  assert.equal(entry.provenance.quote, quote);
  assert.equal(entry.provenance.reviewId, 'ir-demo');
  assert.equal(entry.confirmation.status, 'unconfirmed');
  assert.equal(entry.editState, 'original');
  assert.throws(() => store.confirmEntry(wsA, entry.id, PARSER), (e) => e.code === 'HUMAN_ONLY');
  let confirmed = store.confirmEntry(wsA, entry.id, HUMAN);
  assert.equal(confirmed.changed, true);
  assert.equal(confirmed.entry.confirmation.status, 'confirmed');
  assert.equal(confirmed.entry.provenance.origin, 'parser', 'confirming never relabels the original parser as author');
  assert.deepEqual(confirmed.entry.confirmationTrace.map((x) => x.action), ['confirmed']);
  assert.equal(store.confirmEntry(wsA, entry.id, HUMAN).changed, false, 'double confirmation does not invent a new decision');
  assert.throws(() => store.updateEntry(wsA, entry.id, { text: '改写已确认内容' }, PARSER), (e) => e.code === 'HUMAN_PROTECTED');
  const edited = store.updateEntry(wsA, entry.id, { text: '所有成员先备份，再改动', rationale: '用户改写' }, HUMAN);
  assert.equal(edited.entry.editState, 'human_edited');
  assert.equal(edited.entry.confirmation.status, 'confirmed');
  assert.match(edited.entry.confirmationTrace.at(-1).action, /edited/);
  assert.equal(edited.entry.revisions.at(-1).previous.text, '所有成员先备份');
  assert.equal(edited.entry.revisions.at(-1).by.role, 'human');
  // Turn-only wording defaults to turn; the same text can instead be shared.
  const turn = store.addEntry(wsA, 'constraint', '仅本轮先不要提交', '', PARSER, { autoParsed: true }).entry;
  assert.equal(turn.scope, 'turn');
  const shared = store.addEntry(wsA, 'constraint', '所有成员都要提交前测试', '', HUMAN).entry;
  assert.equal(shared.scope, 'shared');
  assert.match(renderBrief(store.load(wsA)), /来源引文|以后所有成员都先备份/);
  const view = store.view(wsA);
  assert.equal(view.scopes.turn.label, '本次');
  assert.equal(view.scopes.session.label, '本会话');
  assert.equal(view.scopes.shared.label, '共享库');
  assert.equal(view.provenanceOrigins.parser, '自动提取');
  assert.ok(view.limits.sourceQuote > 0);
  assert.ok(view.limits.parserName > 0);
});

test('legacy agent edits and protected human edits migrate without a helper ReferenceError', () => {
  const { wsA, base, store } = setup();
  const AGENT = { role: 'agent', name: 'standard', sessionId: 'sess-a' };
  const agentRow = store.addEntry(wsA, 'artifact', 'Agent 改过的旧产物', '', AGENT).entry;
  const protectedRow = store.addEntry(wsA, 'constraint', '用户保护后由 Agent 整理的旧约束', '', AGENT).entry;
  const file = join(base, 'state', workspaceFileName(wsA.key));
  const legacy = JSON.parse(readFileSync(file, 'utf8'));
  const stripEvidence = (row) => {
    for (const key of ['provenance', 'confirmation', 'confirmationTrace', 'editState', 'scope', 'revisions']) delete row[key];
  };
  const oldAgent = legacy.entries.find((entry) => entry.id === agentRow.id);
  const oldProtected = legacy.entries.find((entry) => entry.id === protectedRow.id);
  stripEvidence(oldAgent);
  oldAgent.editedAt = '2026-12-18T10:19:46.261Z';
  oldAgent.editedBy = { ...AGENT };
  stripEvidence(oldProtected);
  oldProtected.protectedByHuman = true;
  oldProtected.editedAt = '2026-12-18T10:21:45.738Z';
  writeFileSync(file, JSON.stringify(legacy), 'utf8');

  const migrated = createStore({ root: join(base, 'state') }).load(wsA);
  const byId = (id) => migrated.entries.find((entry) => entry.id === id);
  assert.equal(byId(agentRow.id).editState, 'agent_edited');
  assert.equal(byId(agentRow.id).provenance.origin, 'agent');
  assert.equal(byId(agentRow.id).confirmation.status, 'unconfirmed');
  assert.equal(byId(protectedRow.id).editState, 'human_edited');
  assert.equal(byId(protectedRow.id).confirmation.status, 'confirmed', 'protecting an agent row keeps its agent origin');
  assert.equal(byId(protectedRow.id).provenance.origin, 'agent');
  assert.match(migrated.events.at(-1).text, /已为 2 项补全来源、确认状态与作用域/);
  assert.equal(createStore({ root: join(base, 'state') }).load(wsA).version, migrated.version, 'migration is idempotent');
});

test('goals: an agent-written suggestion may become a protected goal when the user explicitly confirms it', () => {
  const { wsA, store } = setup();
  const HUMAN = { role: 'human', name: '我' };
  const AGENT = { role: 'agent', name: '执行助手' };
  store.setGoal(wsA, '结合 0.22.0 的反馈完善共驾台', AGENT, { scope: 'shared', sourceUtteranceId: 'u-3' });
  let state = store.load(wsA);
  assert.equal(state.goal.confirmation.status, 'unconfirmed');
  assert.equal(state.goal.provenance.origin, 'agent');
  assert.equal(state.goal.scope, 'shared');
  assert.throws(() => store.confirmGoal(wsA, AGENT), (e) => e.code === 'HUMAN_ONLY');
  const result = store.confirmGoal(wsA, HUMAN);
  assert.equal(result.changed, true);
  assert.equal(result.goal.confirmation.status, 'confirmed');
  assert.equal(result.goal.confirmation.by.role, 'human');
  assert.equal(result.goal.provenance.origin, 'agent');
  assert.equal(result.goal.by.role, 'agent');
  assert.equal(result.goal.confirmationTrace.length, 1);
  assert.equal(store.confirmGoal(wsA, HUMAN).changed, false);
  state = store.load(wsA);
  assert.equal(state.goal.confirmation.status, 'confirmed');
  assert.throws(() => store.setGoal(wsA, 'agent 想覆盖', AGENT), (e) => e.code === 'HUMAN_PROTECTED');
});

test('decisions: structured rationale is persisted and supersession keeps an invalidated, auditable chain', () => {
  const { wsA, store } = setup();
  const HUMAN = { role: 'human', name: '用户' };
  const AGENT = AGENT_A;
  const old = store.addEntry(wsA, 'decision', '运行数据用 JSON 文件保存', '初版', AGENT, {
    scope: 'shared', decision: {
      background: '单人本地使用，尚无并发写入。',
      alternatives: ['SQLite', 'PostgreSQL'],
      cost: '大量事件时不方便查询。',
      boundary: '仅适用于低写入量。',
    },
  }).entry;
  assert.deepEqual(old.decision.alternatives, ['SQLite', 'PostgreSQL']);
  assert.equal(old.decision.background, '单人本地使用，尚无并发写入。');
  assert.equal(old.decision.cost, '大量事件时不方便查询。');
  assert.equal(old.decision.boundary, '仅适用于低写入量。');
  assert.equal(old.confirmation.status, 'unconfirmed');
  store.confirmEntry(wsA, old.id, HUMAN);
  const next = store.addEntry(wsA, 'decision', '改为事件账本加索引', '量级改变', AGENT, {
    scope: 'shared', decision: { background: '事件写入变多。', alternatives: ['保留旧版'], boundary: '仅适用于本工作区。' },
  }).entry;
  assert.throws(() => store.supersedeDecision(wsA, old.id, next.id, AGENT, '技术债'), (e) => e.code === 'HUMAN_PROTECTED');
  assert.equal(store.load(wsA).entries.find((e) => e.id === old.id).status, 'active', 'a refused supersession changes nothing');
  const result = store.supersedeDecision(wsA, old.id, next.id, HUMAN, '写入量已超出旧决策的边界');
  assert.equal(result.entry.status, 'superseded');
  assert.equal(result.entry.supersededBy, next.id);
  assert.equal(result.entry.supersededReason, '写入量已超出旧决策的边界');
  assert.deepEqual(result.replacement.decision.supersedes, [old.id]);
  assert.equal(result.replacement.confirmation.status, 'confirmed', 'the user superseding with a replacement confirms it');
  assert.equal(result.replacement.confirmationTrace.at(-1).via, 'supersede');
  const latest = store.load(wsA);
  assert.equal(latest.entries.find((e) => e.id === old.id).status, 'superseded', 'old decision is retained in history, not erased');
  const brief = renderBrief(latest);
  assert.match(brief, /改为事件账本加索引/);
  assert.match(brief, /【已定决策】1 条/);
  assert.match(brief, /【已失效的决策】1 条/);
  assert.match(brief, /运行数据用 JSON 文件保存 → 已被 e-2 取代/);
  assert.throws(() => store.supersedeDecision(wsA, old.id, next.id, HUMAN), (e) => e.code === 'RETIRED');
});

test('scope vocabulary stays aligned with the parser and internal kinds carry definitions', () => {
  const { wsA, store } = setup();
  const view = store.view(wsA);
  assert.deepEqual(Object.keys(view.scopes), ['turn', 'session', 'shared']);
  assert.deepEqual(Object.keys(view.provenanceOrigins), ['human', 'parser', 'agent', 'policy']);
  assert.deepEqual(Object.keys(view.confirmationStates), ['unconfirmed', 'confirmed', 'policy', 'ignored']);
  assert.ok(view.limits.supersedeReason > 0);
  assert.ok(view.limits.decisionAlternatives > 0);
});
