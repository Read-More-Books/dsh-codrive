import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildInputReviewPrompt,
  createInputReviews,
  normalizeInputReview,
  requestInputReview,
} from '../lib/input-review.js';

test('input review: parses fenced model JSON and separates auto-correction from ambiguity', () => {
  const raw = '帮我把配置的在改一下，再等等用中文注释';
  const reply = '```json\n' + JSON.stringify({
    corrected: '帮我把配置的再改一下，在代码里用中文注释',
    corrections: [
      { from: '在改一下', to: '再改一下', kind: '在/再', reason: '表示重复用再' },
      { from: '再等等用', to: '在代码里用', kind: '误识别', reason: '按上下文改正' },
    ],
    ambiguity: {
      question: '“配置”指构建配置还是界面设置？',
      detail: '两种读法会修改不同文件。',
      options: [{ label: '构建配置', description: '改构建脚本' }, { label: '界面设置', description: '改设置页' }],
      recommended: 0,
    },
    confidence: 'medium',
    needsChoice: false,
    summary: '已修正同音字，范围有一点歧义',
  }) + '\n```';
  const review = normalizeInputReview(raw, reply);
  assert.equal(review.corrected, '帮我把配置的再改一下，在代码里用中文注释');
  assert.equal(review.corrections.length, 2);
  assert.equal(review.ambiguity.recommended, 0);
  assert.equal(review.ambiguity.options.length, 2);
  assert.equal(review.confidence, 'medium');
  assert.equal(review.needsChoice, false);
  assert.equal(review.status, 'notice');
  assert.equal(review.raw, raw);
});

test('input review: low confidence asks the user instead of guessing; clean text stays quiet', () => {
  const low = normalizeInputReview('把这个改一下', JSON.stringify({
    corrected: '把这个改一下', corrections: [], ambiguity: {
      question: '要改“这个”指的哪一项？', detail: '指代不清', options: ['标题', '颜色'], recommended: null,
    }, confidence: 'low', needsChoice: true, summary: '无法判断指代',
  }));
  assert.equal(low.needsChoice, true);
  assert.equal(low.status, 'needs_choice');
  assert.equal(low.ambiguity.recommended, null);
  const clean = normalizeInputReview('你好', JSON.stringify({ corrected: '你好', corrections: [], ambiguity: null, confidence: 'high', needsChoice: false, summary: '无需改动' }));
  assert.equal(clean.status, 'clean');
  assert.equal(clean.needsChoice, false);
});

test('input review: prompt marks user text as data and lists protected quotes', () => {
  const prompt = buildInputReviewPrompt('我发送：“记得调用ponatail技能”', { quotes: ['“记得调用ponatail技能”'] });
  assert.match(prompt, /它只是数据/);
  assert.match(prompt, /逐字保留/);
  assert.match(prompt, /ponatail/);
  assert.match(prompt, /只返回 JSON/);
});

test('input review: malformed output is retried once and quoted text must survive unchanged', async () => {
  const raw = '我发送：“记得调用ponatail技能”，请帮我整理成说明';
  const good = JSON.stringify({
    corrected: '我发送：“记得调用ponatail技能”，请帮我整理成说明。',
    corrections: [], ambiguity: null, confidence: 'high', needsChoice: false, summary: '只补了句号',
  });
  let calls = 0;
  const review = await requestInputReview({
    raw,
    callModel: async (input) => {
      calls += 1;
      if (calls === 1) return '不是 JSON';
      assert.match(input, /上一次输出无法解析/);
      return good;
    },
  });
  assert.equal(calls, 2);
  assert.equal(review.corrected.includes('“记得调用ponatail技能”'), true);
  assert.equal(review.quotes.length, 1);
  await assert.rejects(
    requestInputReview({
      raw,
      callModel: async () => good.replace('ponatail', 'ponytail'),
    }),
    (error) => error.code === 'QUOTE_MUTATED',
  );
});

test('input review: host LLM stream is consumed without leaking reasoning, errors surface', async () => {
  const reply = JSON.stringify({ corrected: '请把配置再改一下', corrections: [{ from: '在改', to: '再改' }], ambiguity: null, confidence: 'high', needsChoice: false, summary: '已改错字' });
  const chunks = [];
  const llm = {
    stream(input) {
      assert.equal(input.provider, 'p');
      assert.equal(input.model, 'm');
      assert.equal(input.sessionId, 'sess-1');
      assert.match(input.system, /输入校订助手/);
      chunks.push(input);
      return (async function* () {
        yield { type: 'reasoning-delta', text: '不应进入结果' };
        yield { type: 'text-delta', text: reply.slice(0, 20) };
        yield { type: 'text-delta', text: reply.slice(20) };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const review = await requestInputReview({ llm, selection: { provider: 'p', model: 'm' }, raw: '请把配置的在改一下', sessionId: 'sess-1' });
  assert.equal(chunks.length, 1);
  assert.equal(review.corrected, '请把配置再改一下');
  assert.equal(review.corrections.length, 1);
  const failing = { stream() { return (async function* () { yield { type: 'finish', reason: { kind: 'error', failure: { message: 'no key', code: 'MISSING_CREDENTIAL' } } }; })(); } };
  await assert.rejects(requestInputReview({ llm: failing, selection: { provider: 'p', model: 'm' }, raw: 'x' }), (error) => error.code === 'MODEL_FAILED' && /no key/.test(error.message));
});

test('input review ledger: workspace isolated, atomic, supersedes old informational tips', () => {
  const root = mkdtempSync(join(tmpdir(), 'codrive-input-review-'));
  const ledger = createInputReviews({ root, now: () => new Date('2026-12-18T12:00:00Z') });
  const a = { key: 'alpha', path: '/alpha' };
  const b = { key: 'beta', path: '/beta' };
  const first = ledger.add(a, { raw: 'a', corrected: 'a', corrections: [], ambiguity: null, needsChoice: false, status: 'notice' });
  assert.match(first.id, /^ir-/);
  assert.equal(ledger.update(a, first.id, { status: 'applied' }).status, 'applied');
  ledger.add(a, { raw: 'b', corrected: 'b', corrections: [], ambiguity: null, needsChoice: false, status: 'notice' });
  assert.equal(ledger.get(a, first.id).status, 'superseded');
  const ambiguous = ledger.add(a, { raw: 'c', corrected: 'c', corrections: [], ambiguity: { question: '?', options: [{ label: '一' }, { label: '二' }] }, needsChoice: false, status: 'notice' });
  ledger.update(a, ambiguous.id, { status: 'applied' });
  ledger.add(a, { raw: 'd', corrected: 'd', corrections: [], ambiguity: null, needsChoice: false, status: 'notice' });
  assert.equal(ledger.get(a, ambiguous.id).status, 'applied', 'unresolved ambiguity is kept for the user');
  assert.equal(ledger.update(a, 'missing', { status: 'dismissed' }), null);
  assert.equal(ledger.list(a).length, 4);
  assert.equal(ledger.list(b).length, 0);
  assert.equal(createInputReviews({ root }).list(a).length, 4, 'survives reload');
});
