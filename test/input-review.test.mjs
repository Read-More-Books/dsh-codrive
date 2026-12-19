import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyReviewDecisions,
  buildInputReviewPrompt,
  createInputReviews,
  normalizeInputReview,
  protectReviewDictionary,
  requestInputReview,
} from '../lib/input-review.js';

test('input review: ordinary corrections pass automatically; non-plan ambiguity does not interrupt', () => {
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
  assert.equal(review.ambiguity, null, 'without a concrete plan difference the model may not stop the user');
  assert.equal(review.confidence, 'medium');
  assert.equal(review.needsChoice, false);
  assert.equal(review.status, 'notice');
  assert.equal(review.raw, raw);
  assert.equal(review.reviewVersion, 2);
});

test('input review: low confidence and known wording options continue; only a concrete plan conflict asks', () => {
  const low = normalizeInputReview('把这个改一下', JSON.stringify({
    corrected: '把这个改一下', corrections: [], ambiguity: {
      question: '要改“这个”指的哪一项？', detail: '指代不清', options: ['标题', '颜色'], recommended: null,
    }, confidence: 'low', needsChoice: true, summary: '无法判断指代',
  }));
  assert.equal(low.needsChoice, false, 'an unconfirmed model flag cannot block a message');
  assert.equal(low.status, 'clean');
  assert.equal(low.ambiguity, null);
  const conflict = normalizeInputReview('把发布分支的那个开关关掉', JSON.stringify({
    corrected: '把发布分支的那个开关关掉', corrections: [], confidence: 'high', needsChoice: true, summary: '两种理解会改不同开关',
    ambiguity: {
      question: '你说的是哪个开关？', detail: '会暂停不同环境', planDifference: '一种会暂停发布流水线，另一种只关闭功能预览。',
      options: [{ label: '暂停发布流水线', description: '下一次发布需要人工恢复' }, { label: '关闭功能预览', description: '发布继续，只隐藏新功能' }],
      recommended: 0, planImpact: true,
    },
  }));
  assert.equal(conflict.needsChoice, true);
  assert.equal(conflict.status, 'needs_choice');
  assert.equal(conflict.ambiguity.planImpact, true);
  assert.match(conflict.ambiguity.planDifference, /发布流水线/);
  assert.equal(conflict.ambiguity.recommended, 0);
  const noConsequence = normalizeInputReview('把那个开关关掉', JSON.stringify({
    corrected: '把那个开关关掉', corrections: [], confidence: 'low', needsChoice: true, summary: '待确认',
    ambiguity: { question: '哪一个？', detail: '缺少主语', options: ['功能预览', '通知开关'], recommended: null, planImpact: true },
  }));
  assert.equal(noConsequence.needsChoice, false, 'planImpact without two concrete outcomes is not a reason to block');
  assert.equal(noConsequence.ambiguity, null);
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

test('input review ledger: auto adoption is audited, persists, and only unanswered plan conflicts are superseded', () => {
  const root = mkdtempSync(join(tmpdir(), 'codrive-input-review-'));
  const ledger = createInputReviews({ root, now: () => new Date('2026-12-18T12:00:00Z') });
  const a = { key: 'alpha', path: '/alpha' };
  const b = { key: 'beta', path: '/beta' };
  const first = ledger.add(a, { raw: 'a', corrected: 'a', corrections: [], ambiguity: null, needsChoice: false, status: 'notice' });
  assert.match(first.id, /^ir-/);
  const auto = ledger.adopt(a, first.id, { text: 'a' });
  assert.equal(auto.status, 'applied');
  assert.equal(auto.signoff.status, 'auto');
  assert.equal(auto.signoff.by.role, 'system');
  assert.equal(auto.signoffHistory.at(-1).action, 'auto_applied');
  assert.equal(auto.signoffHistory.at(-1).by.name, '共驾台 · 自动采用');
  assert.equal(ledger.adopt(a, first.id, { text: 'a' }).signoff.at, auto.signoff.at, 'repeated adoption is idempotent');
  assert.throws(() => ledger.adopt(a, first.id, { text: 'human-edited text' }), (e) => e.code === 'INVALID_FIELD');
  ledger.add(a, { raw: 'b', corrected: 'b', corrections: [], ambiguity: null, needsChoice: false, status: 'notice' });
  assert.equal(ledger.get(a, first.id).status, 'applied', 'ordinary new input never erases an automatic adoption trail');
  const ambiguous = ledger.add(a, {
    raw: 'c', corrected: 'c', corrections: [], needsChoice: true, status: 'needs_choice',
    ambiguity: { question: '取消哪个任务？', planImpact: true, planDifference: '一个删除索引，另一个取消执行。', options: [{ label: '删除索引' }, { label: '取消执行' }], recommended: 0 },
  });
  assert.equal(ambiguous.status, 'needs_choice');
  assert.throws(() => ledger.adopt(a, ambiguous.id, { text: 'c' }), (e) => e.code === 'REVIEW_NEEDS_CONFIRMATION');
  ledger.add(a, { raw: 'd', corrected: 'd', corrections: [], ambiguity: null, needsChoice: false, status: 'notice' });
  assert.equal(ledger.get(a, ambiguous.id).status, 'superseded', 'a newer attempt retires an unanswered plan conflict');
  assert.equal(ledger.update(a, 'missing', { status: 'dismissed' }), null);
  assert.equal(ledger.list(a).length, 4);
  assert.equal(ledger.list(b).length, 0);
  assert.equal(createInputReviews({ root }).list(a).length, 4, 'survives reload');
  assert.equal(ledger.get(a, first.id).signoff.status, 'auto', 'automatic signoff survives reload without becoming human');
  const closed = ledger.dismiss(a, first.id, { name: '我' });
  assert.equal(closed.status, 'dismissed');
  assert.equal(closed.signoff.status, 'auto', 'hiding an audit notice never rewrites its automatic author into a human choice');
  assert.equal(closed.signoffHistory.at(-1).action, 'dismissed_notice');
});

test('input review migration: old unsigned wording prompts retire; a genuinely human-signed applied record stays human', () => {
  const root = mkdtempSync(join(tmpdir(), 'codrive-input-migrate-'));
  const ws = { key: 'legacy', path: '/legacy' };
  createInputReviews({ root }).add(ws, { raw: 'seed', corrected: 'seed', corrections: [], ambiguity: null, needsChoice: false, status: 'clean' });
  const dir = join(root, 'input-reviews');
  const file = join(dir, readdirSync(dir)[0]);
  const old = {
    schema: 1,
    items: [
      { id: 'ir-old-notice', raw: '旧错字', corrected: '旧错字', corrections: [], status: 'notice', signoff: { status: 'pending' }, signoffHistory: [] },
      { id: 'ir-old-resolved', raw: '那个按钮', corrected: '那个按钮', corrections: [], status: 'resolved', decision: { label: '主按钮' }, signoff: { status: 'pending' }, signoffHistory: [] },
      { id: 'ir-old-signed', raw: '请检查', corrected: '请检查', corrections: [], status: 'applied', appliedAt: '2026-12-18T12:00:00.000Z', appliedText: '请检查', signoffHistory: [] },
    ],
  };
  writeFileSync(file, JSON.stringify(old), 'utf8');
  const ledger = createInputReviews({ root });
  const retired = ledger.get(ws, 'ir-old-notice');
  assert.equal(retired.status, 'superseded');
  assert.equal(retired.signoff.status, 'superseded');
  assert.equal(retired.signoff.by.role, 'system');
  assert.equal(retired.signoffHistory.at(-1).action, 'auto_retired');
  assert.match(retired.signoffHistory.at(-1).reason, /普通校订现在直接自动应用/);
  const resolved = ledger.get(ws, 'ir-old-resolved');
  assert.equal(resolved.status, 'superseded', 'an old unsigned resolved prompt cannot reappear as a blocking confirmation');
  assert.equal(resolved.signoff.status, 'superseded');
  const signed = ledger.get(ws, 'ir-old-signed');
  assert.equal(signed.status, 'applied');
  assert.equal(signed.signoff.status, 'signed', 'legacy signed records are not downgraded or relabelled automatic');
  assert.equal(signed.signoff.by, null, 'a legacy applied record with no recorded signer is not invented as a system auto-adoption');
  assert.equal(signed.signoff.text, '请检查');
  ledger.update(ws, 'ir-old-notice', {});
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).items[0].reviewVersion, 2);
});

test('input review: only accepted per-hunk edits are applied, and decisions cannot change after sign-off', () => {
  const root = mkdtempSync(join(tmpdir(), 'codrive-input-decisions-'));
  let clock = 0;
  const ledger = createInputReviews({ root, now: () => new Date(Date.UTC(2026, 11, 18, 12, 0, clock++)) });
  const ws = { key: 'alpha', path: '/alpha' };
  const raw = '请把 tailscale 和 ponatail 改好';
  const reply = JSON.stringify({
    corrected: '请把 Tailscale 和 Ponytail 改好',
    corrections: [
      { from: 'tailscale', to: 'Tailscale', reason: '产品名大小写' },
      { from: 'ponatail', to: 'Ponytail', reason: '产品名拼写' },
    ],
    ambiguity: null, confidence: 'high', needsChoice: false, summary: '校正产品名',
  });
  let review = normalizeInputReview(raw, reply);
  assert.ok(review.corrections.length >= 3);
  // Split the character-level model diff into two independently decidable edits
  // to exercise reject/accept/pending without relying on a specific diff size.
  review = { ...review, corrections: review.corrections.map((c, i) => ({ ...c, id: `c-${i + 1}`,
    decision: i === 0 ? 'ignored' : (i === 1 ? 'pending' : 'accepted') })) };
  assert.equal(applyReviewDecisions(raw, review.corrections.map((c) => ({ ...c, decision: 'ignored' }))), raw);
  assert.equal(applyReviewDecisions(raw, review.corrections.map((c) => ({ ...c, decision: 'pending' }))), raw, 'pending must not alter the draft');
  review.decisions = [];
  const item = ledger.add(ws, review);
  assert.ok(item.corrections[0].id);
  let result = ledger.decideCorrection(ws, item.id, item.corrections[0].id, 'accepted');
  assert.equal(result.changed, true);
  assert.equal(result.review.corrections[0].decision, 'accepted');
  assert.equal(result.review.correctionTrail.at(-1).before, 'ignored');
  assert.equal(result.review.correctionTrail.at(-1).by.role, 'human');
  result = ledger.decideCorrection(ws, item.id, item.corrections[1].id, 'ignored');
  assert.equal(result.review.corrections[1].decision, 'ignored');
  // Nothing remains pending: all hunks are now accepted and the draft is complete.
  assert.equal(result.review.corrected, '请把 Tailscale 和 ponytail 改好', 'an ignored hunk stays at its original spelling');
  const signed = ledger.sign(ws, item.id, { text: result.review.corrected, rawBy: { name: '我' } });
  assert.equal(signed.status, 'applied');
  assert.equal(signed.signoff.status, 'signed');
  assert.equal(signed.signoff.by.role, 'human');
  assert.equal(signed.signoff.text, result.review.corrected);
  assert.deepEqual(signed.signoffHistory.at(-1).corrections.map((c) => c.decision), signed.corrections.map((_, i) => i === 1 ? 'ignored' : 'accepted'));
  assert.throws(() => ledger.decideCorrection(ws, item.id, signed.corrections[0].id, 'pending'), (e) => e.code === 'REVIEW_CLOSED');
  assert.equal(ledger.get(ws, item.id).signoff.text, result.review.corrected, 'signed text survives reload');
});

test('input review: choosing an interpretation label is not sign-off; signing closes the resolved notice', () => {
  const root = mkdtempSync(join(tmpdir(), 'codrive-input-ambiguity-sign-'));
  const ledger = createInputReviews({ root });
  const ws = { key: 'alpha', path: '/alpha' };
  const item = ledger.add(ws, {
    raw: '把那个按钮改一下', corrected: '把那个按钮改一下', corrections: [], needsChoice: false,
    ambiguity: { question: '“那个”指什么？', options: [{ label: '按钮文字' }, { label: '按钮颜色' }], recommended: null },
    decision: { label: '按钮文字' }, confidence: 'medium', status: 'resolved',
  });
  assert.equal(item.status, 'resolved');
  assert.equal(item.signoff.status, 'pending');
  assert.equal(item.signoffHistory.length, 0);
  const signed = ledger.sign(ws, item.id, { rawBy: { name: '我' } });
  assert.equal(signed.status, 'applied');
  assert.equal(signed.signoff.status, 'signed');
  assert.equal(signed.signoff.choice, 'original');
  assert.equal(signed.signoff.by.role, 'human');
  assert.equal(ledger.get(ws, item.id).status, 'applied', 'a signed clarification draft is closed');
});

test('input review: user dictionary deterministically protects terms from model edits', async () => {
  const raw = '请把 Ponytail 和 tailscale 配置好';
  const reply = JSON.stringify({
    corrected: '请把 Ponytale 和 Tailscale 配置好',
    corrections: [
      { from: 'Ponytail', to: 'Ponytale', reason: '猜测用户拼写' },
      { from: 'tailscale', to: 'Tailscale', reason: '产品名大小写' },
    ],
    ambiguity: null, confidence: 'high', needsChoice: false, summary: '尝试校订',
  });
  let prompt = '';
  const review = await requestInputReview({ raw, dictionary: ['Ponytail'], callModel: async (text) => { prompt += text; return reply; } });
  assert.match(prompt, /用户词典（必须原样保留/);
  assert.match(prompt, /Ponytail/);
  assert.equal(review.corrected, '请把 Ponytail 和 Tailscale 配置好');
  assert.ok(review.corrections.length >= 1);
  assert.ok(review.corrections.length < normalizeInputReview(raw, reply).corrections.length, 'protected-term hunks are removed, other hunks remain');
  const protectedAgain = protectReviewDictionary(raw, normalizeInputReview(raw, reply), ['Ponytail']);
  assert.equal(protectedAgain.corrected, '请把 Ponytail 和 Tailscale 配置好');
  assert.equal(protectReviewDictionary(raw, normalizeInputReview(raw, reply), ['不存在的词']).corrected, '请把 Ponytale 和 Tailscale 配置好');
});
