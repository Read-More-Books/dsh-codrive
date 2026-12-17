// Deterministic, local first-pass analysis of a user's raw request.
// It only proposes editable fields; nothing is sent to a model until confirmed.
const CONSTRAINT = /(必须|务必|应当|应该|须|一定要|不要|不得|禁止|不能|不可|不允许|严禁|请勿|只能|仅能|仅可|只允许|需要|要保证|保留|不删除|不动|不修改|不触碰|不发送|不上传|不依赖|至少|至多|最多|最少|预算|不超过|不得超过|不低于|最好|建议|支持|兼容|避免|防止)/;
const ACTION = /(增加|添加|实现|支持|修复|优化|改成|改为|接入|提供|显示|同步|删除|整理|检查|分析|设计|增加|创建|合并|拆分|提升|降低)/;
const DECISION = /(已经决定|已确定|选定|采用|统一为|改成|改为)/;
const CANONICAL = /^(?:例外|条件|要求|禁止|仅允许|限额|目的|偏好|兼容性|补充约束)：/;
const CONNECTIVE = /^(?:但是?|不过|并且|并|而且|同时|也|还|另外|此外|然后|且)\s*/;
const COMMENTARY = /^(?:这是|那是|以上是|如下|例如|比如|也就是说|换句话说|总之)/;
const clean = (s) => String(s || '').replace(/^[\s\-*•\d.、)）]+/, '').trim();
function sentences(raw) {
  return String(raw || '').replace(/\r/g, '').split(/[\n。；;！!？?]+/).map(clean).filter(Boolean);
}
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
      const verb = negativeVerb[2] === '改' || negativeVerb[2] === '动' ? '改动' : negativeVerb[2];
      rules.push(`禁止：${negativeVerb[1]}${verb}${negativeVerb[3]}`.trim());
      continue;
    }
    const obligation = clause.match(/^(.*?)(必须|务必|应当|应该|需要|须|一定要|要保证|保证)(.*)$/);
    if (obligation) { rules.push(`要求：${obligation[1]}${obligation[3]}`.trim()); continue; }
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

export function analyzeRequest(raw) {
  // Quoted lines are the exact passages the user wants changed, so they take
  // part in analysis. Strip only the Markdown quote marker; keep the words.
  const plain = String(raw || '').replace(/\r/g, '').split('\n').map((line) => line.replace(/^\s*>\s?/, '')).join('\n');
  const list = sentences(plain);
  const goalParts = [], constraints = [], tasks = [], decisions = [], assumptions = [];
  for (const s of list) {
    if (s.length < 2) continue;
    if (/如果.*(?:可以|能)|可能|大概|估计/.test(s)) assumptions.push(s);
    if (DECISION.test(s) && !CONSTRAINT.test(s)) { decisions.push(s); continue; }
    if (CONSTRAINT.test(s) && !/^(请|帮我|麻烦)/.test(s)) constraints.push(normalizeConstraint(s));
    else if (ACTION.test(s) || /^(请|帮我|麻烦|需要)/.test(s)) tasks.push(s);
    else if (!CONSTRAINT.test(s) && !/[?？]|为什么|怎么|是否|吗$/.test(s)) goalParts.push(s);
    if (CONSTRAINT.test(s) && ACTION.test(s) && (goalParts.length === 0 || tasks.length === 0)) {
      if (goalParts.length === 0) goalParts.push(s); else if (tasks.length === 0) tasks.push(s);
    }
  }
  if (!goalParts.length) goalParts.push(list.find((s) => !/[?？]|为什么|怎么|是否|吗$/.test(s)) || list[0] || '');
  const uniq = (a) => [...new Set(a)];
  const goal = goalParts[0] || '';
  return { raw: String(raw || '').trim(), goal, constraints: uniq(constraints), tasks: uniq(tasks), decisions: uniq(decisions), assumptions: uniq(assumptions), editableFields: ['raw', 'goal', 'constraints', 'tasks'], analysis: '规则化本地预解析，仅作为可编辑草案；确认前不会发送给模型或改动任务。' };
}
