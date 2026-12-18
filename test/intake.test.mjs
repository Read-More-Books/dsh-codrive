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

test('negative verb keeps its object: 先不动手 is never miswritten as 先改动手', () => {
  assert.equal(normalizeConstraint('先不动手，先向我确认'), '禁止：先动手；要求：先向你确认');
  assert.equal(normalizeConstraint('不要动这个文件'), '禁止：动这个文件');
  assert.equal(normalizeConstraint('不得改动'), '禁止：改动');
  const a = analyzeRequest('深化双引号识别的机制，可能是强调，可能是专业名词，可能是引用等等。另外，搜寻相关的项目，分析利弊，觉得有价值等等返回给我，先不动手，先向我确认。');
  assert.deepEqual(a.constraints, ['禁止：先动手；要求：先向你确认']);
  assert.equal(a.constraints.some((rule) => rule.includes('改动手')), false);
  assert.equal(normalizeConstraint(a.constraints[0]), a.constraints[0], 'normalization is idempotent');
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

test('u-2 regression: the exact request from dsh-optimizer is a fluent task, never the "我你" hard constraint', () => {
  const raw = '我需要你搜集相关的开源项目，分析利弊，制作出插件思路，总结给我';
  const a = analyzeRequest(raw);
  assert.deepEqual(a.constraints, []);
  assert.equal(a.goal, raw);
  assert.deepEqual(a.tasks, ['搜集相关的开源项目，分析利弊，制作出插件思路，总结给我']);
  assert.equal(a.tasks[0].includes('我你'), false);
  assert.equal([a.goal, ...a.constraints, ...a.tasks].join('\n').includes('我你'), false);
  assert.equal(a.raw, raw);

  // The same request inside a longer background sentence: only the imperative
  // clause becomes a task, the setup clause stays a goal.
  const longer = '我想编写一个dsh优化相关的插件，就是运行时的优化，主要对卡顿、加载等方面。我需要你搜集相关的开源项目，分析利弊，制作出插件思路，总结给我';
  const b = analyzeRequest(longer);
  assert.deepEqual(b.constraints, []);
  assert.equal(b.goal, '我想编写一个dsh优化相关的插件，就是运行时的优化，主要对卡顿、加载等方面');
  assert.deepEqual(b.tasks, ['搜集相关的开源项目，分析利弊，制作出插件思路，总结给我']);
});

test('u-2 regression: questions, quoted reviews and third-party reports create no new rules', () => {
  const review = '在dsh-optimizer会话中，我让ai帮我搜寻信息，原话：“我需要你搜集相关的开源项目，分析利弊，制作出插件思路，总结给我”，插件解析出来的结果：“要求：我你搜集相关的开源项目”。第一，这句话并不通顺。第二，为什么这个会成为硬约束？我觉得你应该将“共识”中的每一个板块细分一点，什么是决策？什么是约束？什么是备注？等等';
  const a = analyzeRequest(review);
  assert.deepEqual(a.constraints, []);
  assert.deepEqual(a.tasks, []);
  assert.equal(a.goal, '');
  assert.deepEqual(analyzeRequest('还是dsh-optimizer会话，任务已经结束，但是输入框的上方还在显示：“任务 1已完成 1进行中 2待处理”').constraints, []);

  for (const reported of ['同事说“你必须今天提交”，但那是他的要求。', '他说明天必须交付。', '原话是“不要直接发送”。', '解析出来的结果是“要求：我你搜集相关的开源项目”。']) {
    const r = analyzeRequest(reported);
    assert.deepEqual(r.constraints, [], `reported text is not a new rule: ${reported}`);
    assert.deepEqual(r.tasks, [], `reported text is not a new task: ${reported}`);
    assert.equal(r.goal, '', `reported text is not a new goal: ${reported}`);
  }
  // A quoted rule inside a direct request is also data, not an instruction.
  assert.deepEqual(analyzeRequest('把“你必须今天提交”这句话改成过去时。').constraints, []);
  assert.deepEqual(analyzeRequest('为什么必须保留原文？').constraints, []);
});

test('true explicit rules still parse, including a requirement that mentions 为什么', () => {
  assert.deepEqual(analyzeRequest('请实现导出功能，不要上传到服务器，最多 3 个文件。').constraints, ['禁止：上传到服务器；限额：≤ 3 个文件']);
  assert.deepEqual(analyzeRequest('我需要你修改这个，必须保持兼容。').constraints, ['要求：保持兼容']);
  assert.deepEqual(analyzeRequest('请你不要发送。').constraints, ['禁止：发送']);
  assert.deepEqual(analyzeRequest('必须保留“原文”，不要改写。').constraints, ['要求：保留“原文”；禁止：改写']);
  assert.deepEqual(analyzeRequest('你必须说明为什么保留原文。').constraints, ['要求：你说明为什么保留原文']);
  assert.deepEqual(analyzeRequest('请解释为什么必须保留原文。').constraints, []);
  assert.deepEqual(analyzeRequest('这个按钮应该显示为“保存”。').constraints, []);
});

test('u-4/u-5 regression: nested quotation marks are masked as a whole and reports never become constraints', () => {
  const raw = '还是那个会话，我发送：“插件名字：“dsh-optimizer”，并且仓库我已经建好。另外，我在使用时已经发现的问题：有时我想查看具体的思考过程，但是再次折叠，会话并不会往下降，也就是会自动往上升，但不会自动下降，这导致再次折叠之后，历史和输入框中间有一段空白。我希望这个插件是你深思熟虑之后的结果，最好包含千方白面，甚至可以包括放大缩小的流畅优化，要记得调用ponatail技能。”，结果插件分析之后的结果：“目标 插件名字：“dsh-optimizer”，并且仓库我已经建好 你手写 · 受保护 你 · 刚刚 更新”';
  const a = analyzeRequest(raw);
  assert.deepEqual(a.constraints, [], 'an instruction quoted inside a report is data, never a new hard constraint');
  assert.deepEqual(a.tasks, []);
  assert.equal(a.goal, '');
  assert.equal(a.quotes.length, 2, 'both outer quotations are returned for review');
  assert.equal(a.quotes.some((q) => q.includes('ponatail')), true);
  assert.equal(a.quotes.some((q) => q.includes('你手写 · 受保护')), true);
  for (const text of [a.goal, ...a.constraints, ...a.tasks]) {
    assert.equal(text.includes('ponatail'), false);
    assert.equal(text.includes('你手写'), false);
  }
  const followUp = analyzeRequest('我并没有在这个会话发送：“记得调用ponatail技能”，我上面只是引用，而插件却写入了硬约束，增加审核机制，确定用户的引用内容');
  assert.deepEqual(followUp.constraints, []);
  assert.deepEqual(followUp.tasks, ['增加审核机制，确定用户的引用内容']);
  assert.equal(followUp.goal, '增加审核机制，确定用户的引用内容');
  assert.deepEqual(followUp.quotes, ['“记得调用ponatail技能”']);
});

test('quotation masking covers mixed and nested marks and code spans while true rules outside them survive', () => {
  const a = analyzeRequest('请增加审核，因为界面显示“错误”。');
  assert.deepEqual(a.tasks, ['增加审核']);
  assert.deepEqual(a.constraints, []);
  assert.deepEqual(a.quotes, ['“错误”']);

  const mixed = analyzeRequest('他说“不要用‘旧接口’”，但你必须保留兼容。');
  assert.deepEqual(mixed.constraints, ['要求：你保留兼容']);
  assert.deepEqual(mixed.tasks, []);

  const reported = analyzeRequest('同事说“你必须使用「旧版」”，但那是他的要求。');
  assert.deepEqual(reported.constraints, []);
  assert.deepEqual(reported.tasks, []);
  assert.equal(reported.goal, '');

  const code = analyzeRequest('修复后，代码里的 `必须保留原文；不要删除` 只是示例。');
  assert.equal(code.quotes.some((q) => q.includes('必须保留原文')), true);
  assert.deepEqual(code.constraints, []);
  assert.equal(code.tasks.some((task) => task.startsWith('要求：') || task.startsWith('禁止：')), false, 'the code span stays quoted context, never a split-out rule');

  const trueRule = analyzeRequest('必须保留“原文”，不要改写。');
  assert.deepEqual(trueRule.constraints, ['要求：保留“原文”；禁止：改写']);
  assert.deepEqual(trueRule.quotes, ['“原文”']);
});
