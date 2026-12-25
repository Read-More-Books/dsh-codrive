import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { budgetText, DEFAULT_CONTEXT_BUDGETS, normalizeContextBudget, isDefaultContextBudget } from '../lib/context-budget.js';
import { createPrefs } from '../lib/prefs.js';
import { renderBrief, renderBriefCompact } from '../lib/core.js';
import { renderSpec as renderJournalSpec } from '../lib/journal.js';
import { createRequestDiagnostics, analyzeRequestOptions } from '../lib/request-diagnostics.js';
import { readTextFileBounded, clearFileBudgetCache, fileBudgetStats } from '../lib/file-budget.js';
import { workerPrompt } from '../lib/coordinator.js';

test('context budget defaults normalize, stay reversible, and presets toggle them', () => {
  assert.deepEqual(normalizeContextBudget(undefined), DEFAULT_CONTEXT_BUDGETS);
  assert.equal(normalizeContextBudget(null), null);
  assert.equal(isDefaultContextBudget(DEFAULT_CONTEXT_BUDGETS), true);
  assert.equal(isDefaultContextBudget({ ...DEFAULT_CONTEXT_BUDGETS, briefChars: 4501 }), false);
  assert.throws(() => normalizeContextBudget({ briefChars: 10 }), /CONTEXT_BUDGET_BRIEFCHARS_INVALID/);
  const part = normalizeContextBudget({ briefChars: 3000 });
  assert.equal(part.briefChars, 3000);
  assert.equal(part.specChars, DEFAULT_CONTEXT_BUDGETS.specChars, 'unspecified fields fill from defaults');
  const dir = mkdtempSync(join(tmpdir(), 'codrive-budget-prefs-'));
  try {
    const prefs = createPrefs({ root: dir });
    assert.deepEqual(prefs.contextBudget, DEFAULT_CONTEXT_BUDGETS);
    assert.equal(prefs.isEconomyPreset(), true);
    prefs.applyPreset('full');
    assert.equal(prefs.contextBudget, null);
    assert.equal(prefs.isEconomyPreset(), false);
    prefs.applyPreset('economy');
    assert.deepEqual(prefs.contextBudget, DEFAULT_CONTEXT_BUDGETS);
    assert.equal(prefs.isEconomyPreset(), true);
    prefs.setContextBudget({ ...DEFAULT_CONTEXT_BUDGETS, briefChars: 3000 });
    assert.equal(prefs.contextBudget.briefChars, 3000);
    assert.equal(prefs.isEconomyPreset(), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('budgetText bounds output with a pointer while preserving a short tail', () => {
  const text = `HEAD-${'中'.repeat(2000)}-TAIL`;
  const out = budgetText(text, 500, 'codrive_history');
  assert.ok(out.length <= 500);
  assert.match(out, /^HEAD-/);
  assert.match(out, /codrive_history/);
  assert.match(out, /-TAIL$/);
  assert.equal(budgetText('short', 500), 'short');
  assert.equal(budgetText(text, 0), text);
});

test('compact brief and spec exclude retired/removed detail and stay within configurable windows', () => {
  const state = {
    workspace: '/repo/demo',
    version: 9,
    goal: { text: '交付登录页', by: { role: 'human', name: '用户' }, at: '2026-01-01T00:00:00.000Z' },
    policy: { mode: 'ask' },
    entries: [
      { id: 'e-1', kind: 'constraint', status: 'active', text: '只改当前仓库', by: { role: 'human', name: '用户' }, at: '2026-01-01T00:00:00.000Z' },
      { id: 'e-2', kind: 'decision', status: 'retired', text: '已废弃的旧决策标记-9f3', by: { role: 'human', name: '用户' }, at: '2026-01-01T00:00:00.000Z' },
    ],
    questions: [],
    lanes: [
      { id: 'l-1', title: '实现登录页', text: '实现登录页', priority: 2, status: 'running', dependsOn: [], requirementIds: ['r-1'], updates: [], acceptanceItems: [] },
    ],
    utterances: [
      { id: 'u-1', text: '实现登录页', status: 'routed' },
      { id: 'u-2', text: '补充错误提示', status: 'received' },
    ],
  };
  const compact = renderBriefCompact(state, { maxChars: 900, historyItems: 1, evidenceChars: 200 });
  assert.ok(compact.length <= 900, `compact brief bounded, got ${compact.length}`);
  assert.match(compact, /交付登录页/);
  assert.match(compact, /只改当前仓库/);
  assert.match(compact, /已移除 1 条/);
  assert.doesNotMatch(compact, /已废弃的旧决策标记-9f3/);
  assert.match(compact, /实现登录页/);
  assert.equal(renderBrief(state, { compact: true }).includes('已废弃的旧决策标记-9f3'), false);
  assert.ok(renderBrief(state).length > renderBrief(state, { compact: true }).length, 'full renderer remains available');

  const spec = {
    id: 'spec-v2', title: '设计', parent: 'spec-v1', createdAt: '2026-01-01T00:00:00.000Z',
    change: { kind: 'amend', summary: '调整' }, goals: ['目标'], constraints: [],
    requirements: [
      { id: 'r-1', status: 'active', kind: 'requirement', text: '有效需求正文', acceptance: '验收', sources: ['u-1'] },
      { id: 'r-2', status: 'removed', kind: 'requirement', text: '旧正文', tombstoneText: '墓碑文本-7c1', sources: ['u-1'] },
    ],
    assumptions: [], unknowns: [],
  };
  const compactSpec = renderJournalSpec(spec, { compact: true, maxChars: 800 });
  assert.ok(compactSpec.length <= 800);
  assert.match(compactSpec, /有效需求正文/);
  assert.match(compactSpec, /已撤回 1 条需求/);
  assert.doesNotMatch(compactSpec, /墓碑文本-7c1/);
  assert.equal(renderJournalSpec(spec).includes('墓碑文本-7c1'), true, 'durable full spec renderer unchanged');
});

test('worker prompt budget truncates dynamic slice content but keeps the fixed collaboration tail', () => {
  const lane = {
    id: 'l-1', title: '大任务', text: `原始想法：${'细节'.repeat(3000)}`, brief: `分派说明：${'要求'.repeat(3000)}`,
    specVersion: 'spec-v1', requirementIds: ['r-1'], acceptance: '测试通过', runCount: 1,
  };
  const prompt = workerPrompt(lane, { path: '/repo' }, { policy: { mode: 'ask' } }, { budget: { workerPromptChars: 2500 } });
  assert.ok(prompt.length <= 2500 + 40, `worker prompt bounded near budget, got ${prompt.length}`);
  assert.match(prompt, /按上下文预算截断/);
  assert.match(prompt, /不要给主会话发 wait_agent、等待完成、轮询/);
  assert.match(prompt, /汇报与产物保持精炼/);
});

test('diagnostics records per-request tokens and context composition, including estimated fallback', async () => {
  const diag = createRequestDiagnostics();
  const options = {
    provider: 'p', model: 'm', sessionId: 'sess-1', maxTokens: 512,
    system: 'SYSTEM-PROMPT',
    tools: [{ name: 'read_file', description: 'read', parameters: {} }],
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '用户历史消息' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'assistant text' }, { type: 'tool-call', id: 'c1', name: 'read_file', arguments: '{"path":"a.js"}' }] },
      { role: 'tool', toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text: `FILE-CONTENT-${'x'.repeat(200)}` }] },
      { role: 'tool', toolCallId: 'c2', source: { kind: 'tool', callId: 'c2' }, content: [{ type: 'text', text: '共驾台 · 共享简报 活设计文档 '.repeat(6) }] },
    ],
  };
  const composition = analyzeRequestOptions(options);
  assert.ok(composition.chars.fixed > 0);
  assert.ok(composition.chars.history > 0);
  assert.ok(composition.chars.files > 100);
  assert.ok(composition.chars.ledger > 0);
  assert.equal(composition.totalChars, composition.chars.fixed + composition.chars.history + composition.chars.files + composition.chars.ledger);
  const chunks = [
    { type: 'usage', usage: { inputTokens: 300, cacheReadTokens: 700, cacheWriteTokens: 0, outputTokens: 80, totalTokens: 1080 } },
    { type: 'text-delta', text: 'done' },
    { type: 'finish', reason: { kind: 'stop' } },
  ];
  const stream = diag.observe(options, (async function* () { for (const chunk of chunks) yield chunk; })());
  for await (const _ of stream) { /* consume */ }
  const view = diag.view({ limit: 10 });
  assert.equal(view.summary.requests, 1);
  assert.equal(view.summary.promptTokens, 1000);
  assert.equal(view.summary.outputTokens, 80);
  assert.equal(view.summary.cacheReadShare, 0.7);
  assert.equal(view.entries[0].estimated, false);
  assert.equal(view.entries[0].status, 'ok');
  assert.ok(view.entries[0].composition.shares.files > 0);
  // Missing usage falls back to a clearly flagged estimate.
  const stream2 = diag.observe({ provider: 'p', model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] }, (async function* () {
    yield { type: 'text-delta', text: 'world' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })());
  for await (const _ of stream2) { /* consume */ }
  const view2 = diag.view({ limit: 10 });
  assert.equal(view2.summary.estimatedCount, 1);
  assert.equal(view2.entries[0].estimated, true);
  assert.ok(view2.entries[0].promptTokens > 0);
});

test('bounded file reads cache repeats, tail-segment large files, and report file budget stats', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codrive-file-budget-'));
  clearFileBudgetCache();
  try {
    const file = join(dir, 'session.jsonl');
    const lines = Array.from({ length: 200 }, (_, i) => JSON.stringify({ seq: i + 1, type: 'user/message', text: `line-${i + 1}` })).join('\n') + '\n';
    writeFileSync(file, lines, 'utf8');
    const first = readTextFileBounded(file, { maxBytes: 400, tail: true });
    assert.equal(first.truncated, true);
    assert.ok(first.bytesRead <= 400);
    assert.equal(first.partialLineDropped, true);
    assert.match(first.text, /line-200/);
    const second = readTextFileBounded(file, { maxBytes: 400, tail: true });
    assert.equal(second.cached, true);
    const stats = fileBudgetStats();
    assert.ok(stats.cacheHits >= 1);
    assert.ok(stats.totalBytesRead <= 400, 'cache hit did not reread the file');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
