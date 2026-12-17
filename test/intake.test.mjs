import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeRequest, normalizeConstraint } from '../lib/intake.js';

test('request analysis proposes editable goal, constraints and tasks without side effects', () => {
  const raw = '增加费用显示功能。必须保留原文，不要自动发送。实现请求预览，让用户可以修改。';
  const a = analyzeRequest(raw);
  assert.equal(a.raw, raw);
  assert.ok(a.goal.length > 0);
  assert.deepEqual(a.constraints, ['要求：保留原文；禁止：自动发送']);
  assert.ok(a.tasks.some((s) => s.includes('实现请求预览')));
  assert.deepEqual(a.editableFields, ['raw', 'goal', 'constraints', 'tasks']);
  assert.match(a.analysis, /确认前不会发送/);
});

test('parsed hard constraints use explicit rule wording while the raw request stays verbatim', () => {
  const raw = '增加自动检查更新，这是仓库：https://github.com/Read-More-Books/dsh-codrive。硬约束除了用户在侧边直接添加的话语以外，插件从用户请求中解析出来的约束要显示解析之后的话，不要直接显示用户的原话，以便用户观察插件的解析结果。';
  const a = analyzeRequest(raw);
  assert.equal(a.raw, raw, 'journaling keeps the exact original words');
  assert.deepEqual(a.constraints, ['例外：用户在侧边直接添加的话语；要求：插件从用户请求中解析出来的约束显示解析之后的话；禁止：直接显示用户的原话；目的：用户观察插件的解析结果']);
  assert.equal(normalizeConstraint(a.constraints[0]), a.constraints[0], 'normalization is idempotent');
});

test('constraint normalization drops narrative asides and keeps only explicit rules', () => {
  assert.equal(normalizeConstraint('必须保留原文，不要自动发送，实现请求预览，让用户可以修改'), '要求：保留原文；禁止：自动发送');
  assert.equal(normalizeConstraint('不能修改，且不要发送'), '禁止：修改；禁止：发送');
  assert.equal(normalizeConstraint('预算不超过 998 元，最好保留原文，这是仓库：https://example.com，必须记录。'), '限额：预算 ≤ 998 元；偏好：保留原文；要求：记录');
  assert.equal(normalizeConstraint('说明一下这个功能'), '补充约束：说明一下这个功能');
});
