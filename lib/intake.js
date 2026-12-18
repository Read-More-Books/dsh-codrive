// Deterministic, local first-pass analysis of a user's raw request.
// It only proposes editable fields; nothing is sent to a model until confirmed.
const CONSTRAINT = /(必须|务必|应当|应该|须|一定要|不要|不得|禁止|不能|不可|不允许|严禁|请勿|只能|仅能|仅可|只允许|需要|要保证|保留|不删除|不动|不修改|不触碰|不发送|不上传|不依赖|至少|至多|最多|最少|预算|不超过|不得超过|不低于|最好|建议|支持|兼容|避免|防止)/;
const ACTION = /(增加|添加|实现|支持|修复|优化|改成|改为|接入|提供|显示|同步|删除|整理|检查|分析|设计|增加|创建|合并|拆分|提升|降低)/;
const DECISION = /(已经决定|已确定|选定|采用|统一为|改成|改为)/;
const CANONICAL = /^(?:例外|条件|要求|禁止|仅允许|限额|目的|偏好|兼容性|补充约束)：/;
const CONNECTIVE = /^(?:但是?|不过|并且|并|而且|同时|也|还|另外|此外|然后|且)\s*/;
const COMMENTARY = /^(?:这是|那是|以上是|如下|例如|比如|也就是说|换句话说|总之)/;
const clean = (s) => String(s || '').replace(/^[\s\-*•\d.、)）]+/, '').trim();

// Quoted passages are things the user is talking about (an earlier request,
// another person's words, a plugin's parsed output), not new rules for us.
// Use a stack instead of a flat regex: a quoted request can itself contain
// “…” / 「…」 / `…`; the whole outermost quotation must stay one masked span.
// Replace every character with a same-length placeholder (including newlines),
// so punctuation and line breaks inside a quote cannot leak out as rules.
const QUOTE_PAIRS = { '“': '”', '‘': '’', '「': '」', '『': '』', '"': '"', '`': '`' };
function maskQuotes(text, found) {
  const s = String(text || '');
  const out = [];
  const stack = [];
  let outerStart = -1;
  let i = 0;
  const maskRange = (from, to) => { for (let k = from; k < to; k++) out.push('▢'); };
  while (i < s.length) {
    if (!stack.length) {
      if (s.startsWith('```', i)) {
        const close = s.indexOf('```', i + 3);
        const end = close === -1 ? s.length : close + 3;
        if (found) found.push(s.slice(i, end));
        maskRange(i, end);
        i = end;
        continue;
      }
      const close = QUOTE_PAIRS[s[i]];
      if (close) { stack.push(close); outerStart = i; out.push('▢'); i += 1; continue; }
      out.push(s[i]); i += 1; continue;
    }
    // Inside an outermost quotation: nested openers of any supported style
    // only extend the masked passage; they never start a fresh directive.
    if (s[i] === stack[stack.length - 1]) {
      stack.pop(); out.push('▢'); i += 1;
      if (!stack.length && found) found.push(s.slice(outerStart, i));
      continue;
    }
    if (s.startsWith('```', i)) { out.push('▢', '▢', '▢'); i += 3; continue; }
    const nested = QUOTE_PAIRS[s[i]];
    if (nested) stack.push(nested);
    out.push('▢'); i += 1;
  }
  // Unclosed quotation: keep treating the rest as quoted background.
  if (stack.length && found) found.push(s.slice(outerStart));
  return out.join('');
}

function sentenceSpans(raw) {
  // A Markdown quote line is also a quotation: keep it in the raw journal but
  // never promote its words into new constraints.
  const sourceLines = String(raw || '').replace(/\r/g, '').split('\n');
  const plainLines = sourceLines.map((line) => line.replace(/^\s*>\s?/, ''));
  const quotedLines = new Set(sourceLines.map((line, i) => (/^\s*>\s?/.test(line) ? i : -1)).filter((i) => i >= 0));
  const plain = plainLines.join('\n');
  const quotes = plainLines.filter((line, i) => quotedLines.has(i) && line.trim());
  // Block-quoted Markdown lines are masked as a whole before the stack scanner
  // runs; newlines between source lines must stay breaks for ordinary prose.
  const maskInput = plainLines.map((line, i) => (quotedLines.has(i) ? '▢'.repeat(line.length) : line)).join('\n');
  const masked = maskQuotes(maskInput, quotes);
  const out = [];
  const breaks = /[。；;！!？?]+|\n+/g;
  let start = 0;
  let match;
  while ((match = breaks.exec(masked))) {
    const text = clean(plain.slice(start, match.index));
    const mask = clean(masked.slice(start, match.index)).replace(/\n/g, ' ');
    if (text) out.push({ text, mask, terminator: match[0] });
    start = breaks.lastIndex;
  }
  const tail = clean(plain.slice(start));
  if (tail) out.push({ text: tail, mask: clean(masked.slice(start)).replace(/\n/g, ' '), terminator: '' });
  return { list: out, quotes: [...new Set(quotes.map((q) => q.trim()).filter(Boolean))] };
}

// Discourse filler that does not change what kind of sentence follows.
const LEAD = /^(?:(?:第[一二三四五六七八九十\d]+|首先|其次|最后|那么|所以|另外|此外|还有|然后|接着|并且|同时|而且|不过|但是?)[，,、.]?\s*)*/;
// A request addressed to the assistant is a task, not a boundary or a rule.
// "必须 / 不要 / 只能 / 限额" stay rules even when phrased politely.
const DIRECT_START = /^(?:请你们|请你|请您|请|麻烦你们|麻烦你|麻烦您|麻烦|劳驾|帮我|帮我们|帮忙|我需要你们|我需要你|我需要您|我要你|我要您|我希望你们|我希望你|我希望您|希望你|希望您|希望你们|想请你|想请您|想让你|想让您|有请你|邀请你|你能不能|您能不能|能否请你|能否请您|可否请你|可否请您|可以请你|可以请您|可以帮我|能不能帮我|能不能请你|我觉得你(?:们)?应该|我觉得你应该|我觉得你需要|我觉得您应该|我认为你应该|我认为你需要|建议你们|建议你|建议您|你帮我|您帮我|你得|您得|你应该|您应该|你们应该|你需要|您需要|你们需要)/;
const INTENT_START = /^(?:我想|我要|我希望|我打算|我准备|我计划|我打算要|我最近想)/;
const HARD_MODAL = /(必须|务必|一定要|不得|不要|禁止|不能|不可|不允许|严禁|请勿|只能|仅能|仅可|只允许|至少|至多|最多|最少|预算|不超过|不得超过|不低于|不得低于)/;
const NEGATIVE_IMPERATIVE = /^(?:请(?:你|您)?|麻烦(?:你|您)?|劳驾)?\s*(?:千万(?:不要|别)?|不要|勿|别(?!人)|不得|不能|禁止|不允许|严禁)/;
// Reporting someone else's words or a previous parse result: context, not an
// instruction to follow. Only matters when the sentence actually quotes text.
const REPORT_CONTEXT = /(?:原话|原句|原消息|原文|引文|转述|引用|复述|解析(?:出来)?的?结果|解析成|解析为|解析出|被解析|理解成|理解为|显示为|显示成|显示|输出为|输出成|识别为|判断为|当成|变成|转成|改成|写成|写着|标着|提示说|弹出|报错(?:说|为|成)?|内容(?:是|为)|我(?:刚才|之前|以前|刚刚|上面|前面)?(?:发送|发了|发过|发出|输入|说|讲|问|写|回复|告诉|发给|贴出|转发|引用|复述)(?:了|过)?|(?:结果|反馈|回复|回执)(?:是|为|显示|写着)?[：:])/;
// Unquoted reported speech: "他说必须…" describes somebody else's rule, while
// "你必须…" is a rule for us. Requiring a named third party avoids catching the
// ordinary first-person request "我需要你…".
const REPORTED_SPEECH = /(?:他|她|他们|她们|对方|别人|他人|同事|领导|老板|客户|用户|网友|有人|某人|对方|AI|助手|模型)(?:刚才|之前|昨天|今天|刚刚)?(?:说|讲|问|提到|表示|强调|认为|写道|回复|要求|命令|叫|让我|叫我|要求我)/;
const COMMENTARY_START = /^(?:第[一二三四五六七八九十\d]+[，,、.]?\s*)?(?:这句话|这句|这个|这|那|它|该|此)?(?:并)?(?:不|没有|没)?(?:通顺|合理|正确|对|是)/;
const QUESTION_START = /^(?:为什么|为何|怎么|怎样|如何|是否|是不是|能否|可否|能不能|可不可以|要不要|有没有|什么|哪个|哪些|哪里|哪儿|谁|何时|多少|几)/;
const isQuestion = (s) => /[?？]/.test(s.terminator) || /(?:吗|呢)\s*$/.test(s.text) || QUESTION_START.test(s.mask);
const ASKS_FOR_EXPLANATION = /(?:解释|说明|分析|回答|告诉我).{0,8}(?:为什么|为何|怎么|如何|是否|是不是|能否)/;
const FILLER = /^(?:等等|等|谢谢|多谢|麻烦了|好的|好|嗯|哦|行|可以|收到|明白了)[。.!！…\s]*$/;
const directiveCore = (text) => {
  let rest = text.replace(LEAD, '');
  for (let i = 0; i < 3; i += 1) {
    const matched = maskQuotes(rest).match(DIRECT_START);
    if (!matched) break;
    rest = rest.slice(matched[0].length).replace(/^[\s，,：:]+/, '');
  }
  return rest.trim() || text.trim();
};
/**
 * Turn the constraint-bearing parts of one sentence into explicit rule labels.
 * Raw wording stays in the journal; only this parsed view is shown as a hard constraint.
 */
export function normalizeConstraint(sentence) {
  const input = clean(sentence).replace(/[。；;]+$/, '').trim();
  if (!input) return '';
  if (CANONICAL.test(input)) return input;
  const rules = [];
  for (const rawClause of input.split(/[，,]+/)) {
    let clause = rawClause.replace(CONNECTIVE, '').trim();
    if (!clause) continue;
    if (CANONICAL.test(clause)) { rules.push(clause); continue; }
    if (COMMENTARY.test(clause)) continue;
    // "请你不要发送" / "请务必保留" are still rules; remove the polite wrapper
    // so it never ends up inside the prohibited action.
    clause = clause.replace(/^(?:请(?:你|您)?|麻烦(?:你|您)?|劳驾)(?=[^求示教假愿])/, '').trim();
    if (!clause) continue;
    const purpose = clause.match(/^(?:以便|为了|便于|从而)(.+)$/);
    if (purpose) { rules.push(`目的：${purpose[1].trim()}`); continue; }
    const exception = clause.match(/^(.*?)(?:除了|除)(.+?)(?:以外|之外|外)$/);
    if (exception) { rules.push(`例外：${exception[2].trim()}`); continue; }
    if (/(最多|至多|不超过|不能超过|不得超过|至少|最少|不低于|不得低于|不少于|预算)/.test(clause)) {
      const limit = clause
        .replace(/不能超过|不得超过|不超过/g, '≤')
        .replace(/不低于|不得低于|不少于/g, '≥')
        .replace(/最多|至多/g, '≤')
        .replace(/至少|最少/g, '≥')
        .replace(/\s*([≤≥])\s*/g, ' $1 ')
        .replace(/\s+/g, ' ').trim();
      rules.push(`限额：${limit}`);
      continue;
    }
    const soft = clause.match(/^(?:最好|建议|推荐)(.+)$/);
    if (soft) {
      rules.push(`偏好：${soft[1].trim().replace(/^不要/, '不').replace(/^不得/, '不')}`);
      continue;
    }
    const permission = clause.match(/^(.*?)(?:只能|仅能|仅可|只允许)(.+)$/);
    if (permission) { rules.push(`仅允许：${permission[1]}${permission[2]}`.trim()); continue; }
    const prohibition = clause.match(/^(.*?)(不要|不得|禁止|不能|不可以|不可|不允许|不应|不应该|严禁|请勿|勿)(.+)$/);
    if (prohibition) { rules.push(`禁止：${prohibition[1]}${prohibition[3]}`.trim()); continue; }
    const negativeVerb = clause.match(/^(.*?)不(删除|改动|改|动|触碰|发送|上传|泄露|暴露|绕过|覆盖|清空|依赖)(.*)$/);
    if (negativeVerb && !/^[进善变]/.test(negativeVerb[3])) {
      // "不要动这个文件" may be normalized to "禁止：改动这个文件", but
      // "先不动手" must keep 手 as the object: turning 动 into 改动 would
      // produce the malformed rule "禁止：先改动手".
      const verb = negativeVerb[2] === '改' || (negativeVerb[2] === '动' && !negativeVerb[3]) ? '改动' : negativeVerb[2];
      rules.push(`禁止：${negativeVerb[1]}${verb}${negativeVerb[3]}`.trim());
      continue;
    }
    // "先不动手，先向我确认" is one real boundary expressed as a request to
    // the assistant. Keep both halves instead of dropping the confirmation.
    const confirmFirst = clause.match(/^(?:先|请先|务必先|一定要先)(?:向我|跟我|和我|与我)(确认|核实|说明|报告)(.*)$/);
    if (confirmFirst) { rules.push(`要求：先向你${confirmFirst[1]}${confirmFirst[2]}`.trim()); continue; }
    const obligation = clause.match(/^(.*?)(必须|务必|应当|应该|需要|须|一定要|要保证|保证)(.*)$/);
    if (obligation) {
      const subject = obligation[1].trim();
      const tail = obligation[3].trim();
      // "我需要你搜集" → "要求：你搜集…"，绝不拼成病句"我你搜集…"。
      const body = /^(?:我|我们)$/.test(subject) && /^(?:你|您)/.test(tail) ? tail : `${subject}${tail}`;
      rules.push(`要求：${body}`.trim());
      continue;
    }
    const subjectRequirement = clause.match(/^(.*(?:约束|规则|需求|功能|界面|插件|系统|结果|程序|页面|工具|代码|测试|流程|消息|任务))要(.+)$/);
    if (subjectRequirement) { rules.push(`要求：${subjectRequirement[1]}${subjectRequirement[2]}`); continue; }
    const plainRequirement = clause.match(/^要(?![求好])(.+)$/);
    if (plainRequirement) { rules.push(`要求：${plainRequirement[1]}`); continue; }
    if (/^(?:保留|保持|确保|遵循|只改|只修改|只动|仅改|仅修改|仅动)/.test(clause)) { rules.push(`要求：${clause}`); continue; }
    const compatibility = clause.match(/^(.*?)(?:支持|兼容)(.+)$/);
    if (compatibility) { rules.push(`兼容性：${compatibility[1]}${compatibility[2]}`.trim()); continue; }
    const prevention = clause.match(/^(.*?)(?:避免|防止)(.+)$/);
    if (prevention) { rules.push(`禁止：${prevention[1]}${prevention[2]}`.trim()); continue; }
    // Narrative asides are not rules; keep them out of the displayed constraint.
  }
  if (rules.length === 0) return `补充约束：${input.replace(/\s+/g, ' ')}`;
  return rules.join('；');
}

// Split at commas that are outside quotations: in `mask` every quoted comma
// has already become ▢, so regex offsets stay aligned with the raw sentence.
function clauseParts(text, mask) {
  const out = [];
  const breaks = /[，,]+/g;
  let start = 0;
  let match;
  while ((match = breaks.exec(mask))) {
    if (match.index > start) out.push({ text: text.slice(start, match.index), mask: mask.slice(start, match.index) });
    start = breaks.lastIndex;
  }
  if (start < text.length) out.push({ text: text.slice(start), mask: mask.slice(start) });
  return out;
}

export function analyzeRequest(raw) {
  const { list, quotes } = sentenceSpans(raw);
  const goalParts = [], constraints = [], tasks = [], decisions = [], assumptions = [];
  const isReport = (s) => (s.mask.includes('▢') && REPORT_CONTEXT.test(s.mask)) || REPORTED_SPEECH.test(s.mask);
  for (const s of list) {
    if (s.text.length < 2) continue;
    if (/如果.*(?:可以|能)|可能|大概|估计/.test(s.mask)) assumptions.push(s.text);
    // A question asks about a rule; it does not establish one. In particular,
    // never turn quoted "应该 / 需要" inside a bug report into a constraint.
    if (isQuestion(s)) continue;
    const sentenceReport = isReport(s);
    let workText = s.text;
    let workMask = s.mask;
    if (sentenceReport) {
      // Reporting may share a comma-separated sentence with a real request:
      // "我发送：……，而插件却写入了硬约束，增加审核机制，确定引用内容".
      // Drop quoted / reported clauses, then keep the first actionable clause
      // together with the clauses that depend on it. A pure report (all quoted
      // text) has no actionable clause and disappears completely.
      const clauses = clauseParts(s.text, s.mask).filter((c) => {
        if (c.mask.includes('▢')) return false;
        if (REPORTED_SPEECH.test(c.mask)) return false;
        return true;
      });
      const firstActionable = clauses.findIndex((c) => ACTION.test(c.mask)
        || DIRECT_START.test(c.mask.replace(LEAD, '')) || INTENT_START.test(c.mask.replace(LEAD, ''))
        || DECISION.test(c.mask) || HARD_MODAL.test(c.mask) || /^保留|^保持|^确保/.test(c.mask.trim()));
      if (firstActionable < 0) continue;
      const kept = clauses.slice(firstActionable);
      workText = kept.map((c) => c.text).join('，').trim();
      workMask = kept.map((c) => c.mask).join('，').trim();
      if (!workText) continue;
    }
    const led = workMask.replace(LEAD, '');
    const direct = DIRECT_START.test(led);
    const intent = !direct && INTENT_START.test(led);
    const asksForExplanation = direct && ASKS_FOR_EXPLANATION.test(led);
    const explicitRule = CONSTRAINT.test(workMask) && !asksForExplanation;
    const prohibited = NEGATIVE_IMPERATIVE.test(led);
    const hard = HARD_MODAL.test(workMask);
    const taskText = direct ? directiveCore(workText) : workText;
    if (direct && !prohibited && !hard) {
      tasks.push(taskText);
      continue;
    }
    // Keep the full request in the goal even when one of its sentences also
    // carries a real rule (e.g. "我希望…，最好…，要记得…"). The rule is still
    // extracted below; it must not truncate the goal to a metadata sentence.
    if (intent) {
      goalParts.push(workText);
      if (!explicitRule) continue;
    }
    if (DECISION.test(workMask) && !explicitRule) { decisions.push(workText); continue; }
    if (explicitRule) {
      // Strip "请 / 帮我 / 我需要你" first so a polite request is not rewritten
      // into a fake requirement such as "要求：我你搜集…" or "要求：你修改…".
      const normalized = normalizeConstraint(direct ? taskText : workText);
      if (normalized) constraints.push(normalized);
      // A mixed sentence such as "请实现 X，不要用 Y" is also a real request.
      // A bare prohibition ("请你不要发送") is only a constraint, never a task.
      if (direct && hard && !prohibited) tasks.push(taskText);
      continue;
    }
    // Questions and commentary are not goals or tasks.
    if (COMMENTARY_START.test(led) || FILLER.test(workText.replace(LEAD, ''))) continue;
    if (ACTION.test(workMask) || /^(?:请|帮我|麻烦|需要)/.test(workMask)) tasks.push(workText);
    else goalParts.push(workText);
  }
  if (!goalParts.length) {
    const fallback = list.find((s) => tasks.includes(directiveCore(s.text)) || tasks.includes(s.text))?.text
      || list.find((s) => !isQuestion(s) && !isReport(s) && !COMMENTARY_START.test(s.mask.replace(LEAD, '')) && !FILLER.test(s.text.replace(LEAD, '')))?.text || tasks[0] || '';
    if (fallback) goalParts.push(fallback);
  }
  const uniq = (a) => [...new Set(a)];
  const goal = goalParts.join('；').trim();
  return { raw: String(raw || '').trim(), goal, constraints: uniq(constraints), tasks: uniq(tasks), decisions: uniq(decisions), assumptions: uniq(assumptions), quotes: uniq(quotes), editableFields: ['raw', 'goal', 'constraints', 'tasks'], analysis: '规则化本地预解析，仅作为可编辑草案；引用仅作背景，不会生成目标、约束或任务。确认前不会发送给模型或改动任务。' };
}
