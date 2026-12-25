// Deterministic recognition of a human ending a piece of work.
// This is deliberately conservative: it proposes a referent, never calls a
// model, never touches the primary session and never guesses between workers.

const QUESTION = /(?:[?？]\s*$|(?:吗|呢|么|没|没有)[\s~～。.!！]*$|是否|是不是|要不要|该不该|有没有|怎么|为何|为什么|哪个|哪些|什么)/;
const CONDITIONAL = /(?:如果|假如|假设|假若|要是|若是|倘若|倘使|如若|万一|一旦|只要|除非|等到)/;
const UNCERTAIN = /(?:应该|大概|可能|也许|或许|好像|似乎|估计|说不定|不确定|不清楚|不知道|未必)/;
const GUESSED_REPORT = /(?:我(?:猜|觉得|怀疑|以为|认为|估计)|原以为|本以为|还以为|以为|猜想|猜测|怀疑|估计|觉得|感觉)/;
const UNCERTAIN_RETRACTION = /(?:不确定|不清楚|不知道|怀疑|没把握|说不好|无法确定|无法确认|不能确定|未(?:经|能|曾)?确认|尚未确认|还没有?确认|没有确认|未(?:经|能|曾)?确定|尚未确定|还没有?确定).{0,10}(?:是否|能否|有没有|是不是|到底|完全|彻底|真的|已经)?/;
// “无法解决” is a capability negation, not a completion report. Keep this
// separate from temporal negation so words such as 不能/难以/不算 cannot
// accidentally leave the final verb 解决 to the positive resolver below.
const RESULT = '(?:彻底|完全|最终|全部|真正)?(?:解决|修好|修好|修复好?|处理好?|处理完|搞定|完成|结束|做完|弄好)';
// “没有必要继续修复” / “没必要继续修复” are stop directives, not claims
// that repair failed. Exclude those modal forms from the capability negation.
const NEG_PREFIX = '(?:无法|没法|没有办法|没能|不能|不可|难以|很难|不容易|不易|不可能|不足以|不能算|不算|谈不上|还没有|还没|尚未|还未|并未|并没有|未曾|没有(?!必要)|没(?!必要|有)|并未被|未被|不是|并非|不代表|不意味着|不一定|不能说明|不能证明)';
// Only auxiliaries/adverbs may sit between the negator and the result verb.
// A bare wildcard here misread “无法连接的问题已解决 / 不能登录的问题已解决”:
// 无法/不能 modifies the problem's NAME, while 已解决 is the main predicate.
const NEG_ADVERB = '(?:被|得到|完全|彻底|真正|最终|有效|顺利|成功|根本|轻易|快速|及时|自行|自动|全部|已经|仍然|依然|算|说|认为|称|当作|作为|都|也|还|再|就|够|很好|很好地|从根本(?:上)?|在短时间内|马上|立即|直接|全部地|被彻底)';
const NEGATIVE = new RegExp(`${NEG_PREFIX}(?:${NEG_ADVERB}){0,5}${RESULT}`);
// A wider detector is used only to classify an unclear sentence as uncertain,
// never to turn it into an automatic cancellation.
const NEGATIVE_BROAD = new RegExp(`${NEG_PREFIX}.{0,18}${RESULT}`);
const DESCRIBED_PROBLEM = /^(?:无法|没法|不能|不可|难以|很难|不容易|不易|未能|没有|没|尚未|还未|不|未).{0,18}的(?:问题|故障|情况|错误|缺陷|异常|毛病|现象|需求)$/;
const RESOLVED = /^(.*?)(?:已经|已|都|全部)?(?:彻底)?(?:被)?(?:解决|修好|修复完成|修复好|修复|处理完|处理好|搞定|弄好|结束|完成|没有了|没了|不存在了|好了)(?:了|啦|喽|咯|吧)?$/u;
const RESULT_FAILED = /(?:解决|修复|处理|做|弄|改|完成|搞定)(?:不了|不完|不好|不成|不下来)/;
// Incomplete / still-in-progress descriptions are not terminal. These are
// deliberately conservative: a worker may be stopped manually or by a later
// explicit imperative, but an ambiguous status report never auto-cancels it.
const INCOMPLETE = /(?:基本|大致|大体|初步|部分|局部|暂时|暂且|临时|形式上|表面上|看似|看起来|即将|快要|接近|差不多|正在|还在|仍在|尚在|仍然在|依然在|继续在|有待).{0,6}(?:解决|修好|修复|完成|搞定|验证|测试|处理|进行|推进|检查|观察)|(?:解决|修复|处理|验证|测试|进行|推进|检查)(?:中|当中|阶段)/;
// A later “但还没验证 / 仍然没修好” retracts an earlier completion claim.
const NOT_YET_DONE = /(?:还(?:没有|没)?|仍(?:然)?没(?:有)?|尚(?:未|没有)|还未|暂时?(?:还)?(?:没|没有|未)).{0,10}(?:解决|修好|修复|完成|搞定|弄好|验证|确认|测试|检查|核对|复核|观察|通过|上线|发布|交付|可用)/;
// “已解决，但还有问题 / 还是不行” is an unresolved state, not an ending.
const STILL_PROBLEM = /(?:还是|还|仍然|依然|仍|仍旧|依旧)(?:有|存在|出现|留(?:着|下)?|残留|发现|能(?:看到|复现)|会(?:出现|复发))(?:一些|一点|个|些|点)?[^，,。；;！!？?\n]{0,14}(?:问题|故障|错误|异常|缺陷|毛病|风险|bug|issue)|(?:还是|仍然|依然|仍|依旧)(?:不行|不可以?|不能用|不好使|无法使用|没(?:有)?用|不工作|不生效|会?复现|重现|反复)/i;
// A still-broken symptom or recurrence after “已解决” retracts that claim.
const LINGERING_FAULT = /(?:问题|故障|错误|异常|缺陷|毛病|症状|bug|issue)(?:依旧|依然|还在|仍在|还存在|仍然存在|依然存在|没(?:有)?解决|未解决|未消失|没有消失|还在复现|仍然复现|反复出现)|(?:又|再次|再度|重新)(?:坏了?|出问题|出故障|出错|报错|崩溃|闪退|失败|复现|重现|出现.{0,4}(?:问题|故障|错误|异常))/i;
// A completion claim followed by an actual residual fault (“已解决，但现在打不开 /
// 仍然不能登录 / 还是报错”) is not a final resolution. These forms describe
// failed use or continuing symptoms rather than negating the completion verb,
// so NEGATIVE alone cannot see them. Only used to retract an implicit ending;
// explicit stop imperatives are still handled on their own below.
const RESIDUAL_FAULT = /(?:不能|无法|没法|不可以?|难以|未能|没能)(?:正常|完全|彻底|顺利|成功)?(?:使用|用|打开|运行|启动|登录|安装|连接|访问|加载|识别|播放|工作|生效|通过|启用|恢复|操作|卸载|更新|打印|发送|接收)|(?:打不开|不能用|用不了|不可用|没反应|无响应|不起作用|不生效|不工作)|(?:(?:还是|仍然|依然|仍|依旧|老是|总是|一直|又|再次|反复|还在|仍在)(?:会|在|能|可能|再次)?[^，,。；;！!？?\n]{0,14}(?:报错|出错|崩溃|闪退|失败|异常|卡住|卡死|中断|退出|死机|有问题|有故障|出现.{0,4}问题|存在.{0,8}问题|无法|不能|不可以?|不好使|没(?:有)?用))/;
// Explicitly asking to keep going overrides an implicit “已解决” report
// anywhere in the same human turn. Negated continuation (“不需要继续”,
// “不要继续”) is the opposite instruction and is removed before checking.
const withoutNegatedContinue = (text) => String(text || '').replace(/(?:无法|不能|难以|没法|不再|不要|不用|无需|不必|不需要|没必要|没有必要|停止|停掉|中止|终止|取消|请勿|别再).{0,3}(?:继续|接着)/gu, '');
// Only an instruction to keep going protects an implicit “resolved” report.
// A declarative side note such as “按钮颜色继续调整” describes other work and
// must not suppress cancelling the completed task.
const CONTINUE_GUARD = /^(?:(?:但(?:是)?|不过|可是|那(?:就)?|那么)[，,\s]*)*(?:(?:请(?:你|您)?|麻烦(?:你|您)?|务必|必须|先|还是|我们|咱们|你们|你|您|就|仍|仍然|仍要|依然|还得|还要|需要|可以|应该)\s*)*(?:继续|接着|照常|照旧|维持(?:运行|执行|推进|不变)?)/u;
const hasContinueDirective = (text) => String(text || '').split(/[，,。；;！!？?\n]+/u)
  .some((part) => CONTINUE_GUARD.test(withoutNegatedContinue(part.trim())));
const KEEP_GUARD = /(?:保留|留着|先留|暂时留下)/;
// A prohibition of stopping is a global high-priority guard for implicit
// completion reports. It intentionally does not match “别继续” (that asks to stop).
const STOP_PROHIBITION = /(?:先别|千万别|别|不要|不用|无需|不必|请勿|勿|不可|不能|不准|不许|禁止|暂不|暂时不|暂且不).{0,3}(?:停(?:止|掉|下|手)?|取消|中止|终止|中断|关闭|结束)/;
const ACTIVE_PROGRESS = /(?:还在|仍在|仍然在|依然在|尚在|正在|继续在).{0,8}(?:验证|测试|处理|修复|解决|进行|推进|检查|观察|运行)/;
const REPORTED = /(?:刚刚|刚才|之前|已经明确|已经|再三).{0,8}(?:说|讲|告诉|提到|发)(?:了|过)|结果.{0,24}(?:还在|仍然|依然|转圈|运行|进行)|不知道为什么|不知道是否/;
// Natural reported speech is NOT the user ending their own work. Cover both
// “员工说问题已解决” (no colon) and “刚才员工报告问题已解决”; optional
// quotes are handled below. An explicit imperative in a separate clause is
// still evaluated on its own.
const RELAY_SUBJECT = '(?:执行者|员工|子任务|子任务员工|子会话|子智能体|Agent|智能体|助手|模型|负责人|执行方|上游|上级|下游|老板|经理|主管|领导|客服(?:人员)?|同事|商家|卖家|厂家|技术人员|测试人员|QA|开发人员|运维人员|医生|老师|朋友|用户|客户|甲方|乙方|某人|他们?|她们?|对方|大家|有人)';
const RELAY_VERB = '(?:汇报|报告|反馈|通知|回复|答复|发来|回[复报]|说|称|表示|写道|写|告诉|提到|讲)';
const REPORT_PREFIX = new RegExp(`^${RELAY_SUBJECT}(?:的)?(?:刚才|刚刚|之前)?${RELAY_VERB}(?:了|过)?(?:说|称|表示)?(?:问题|任务|情况)?[：:，,\\s]?`, 'i');
const RELAY_CLAUSE = new RegExp(`^(?:刚才|刚刚|之前)?${RELAY_SUBJECT}(?:的)?(?:刚才|刚刚|之前)?${RELAY_VERB}(?:了|过)?(?:说|称|表示)?`, 'i');
const RELAY_LABEL = new RegExp(`^(?:${RELAY_SUBJECT}(?:的)?|工单|记录|日志|通知|反馈|消息)[：:]`, 'i');
// Reports without an explicit grammatical subject (“刚才说/听说/通知说”)
// still describe somebody else's result, never a human stop instruction.
// “刚才说问题已解决” reports somebody else's result. In contrast,
// “刚才说/提到/反馈的问题已解决” uses the report verb in a relative clause
// (“the problem just mentioned”); that can still be the human closing it.
const IMPERSONAL_REPORT = /^(?:刚才|刚刚|刚|之前)?(?:听说|据说|据称|据反馈|(?:日志|记录|工单|系统|界面|页面|截图|报表|测试报告)(?:上|中|里)?(?:显示|表明|提示|写着|记录|说|称)|看到通知|收到(?:通知|消息|反馈)|(?:说|提到|通知|反馈|回复|表示|称)(?!的))/;
const QUOTED_RELAY = /^(?:[“"『「‘']|(?:刚才|刚刚|之前)?(?:有人|他们?|她们?|对方|员工|执行者)(?:说|称|表示|提到|写道)?[：:]?\s*[“"『「『《【])/u;
const RETOLD = /(?:转述|引述|转告|转发)/;
const PRIMARY_TARGET = /^(?:你|您|你们|你自己|您自己|主会话|项目经理|主智能体|助手|系统|宿主)(?:自己)?$/;
// Commands addressed to, or completion praise aimed at, the primary belong to
// the human↔project-manager channel. Check them across the whole turn before
// an earlier “已解决” clause can propose stopping a worker.
const PRIMARY_STOP_GUARD = /^(?:(?:请|麻烦)\s*)?(?:你|您|主会话|项目经理|主智能体|系统|宿主)(?:自己)?\s*(?:先|暂时|暂且|就|也|快|赶紧|请|还是)?\s*(?:停(?:止|掉|下|手)?(?:一下|下来)?|别(?:再)?继续(?:做|干|修|弄)?|(?:不要|不用|不需要|不必|无需|无须|不要再|不用再)继续(?:做|干|修|弄)?|别(?:再)?(?:做|干|修|弄)了?|暂停|歇(?:一?下|着)?|算了吧?)(?:一下|会|吧|了|啦|哈|谢谢|就行|就好)?(?:任务|工作)?(?:吧|了|啦)?[。.!！~～]*$/u;
const PRIMARY_OBJECT_GUARD = /(?:停止|停掉|停下|取消|终止|中止|别继续|不要继续|不用继续|无需继续|不必继续)\s*(?:掉|了)?\s*(?:你|您|主会话|项目经理|主智能体|助手|系统|宿主)(?:自己)?(?:的)?(?:任务|子任务|工作|运行|进程)?(?:吧|了|一下)?[。.!！~～]*$/u;
const PRIMARY_COMPLETION_GUARD = /^(?:你|您)(?:(?:终于|总算|到底|可算|终于是|总算是).*(?:解决|修好|修复|完成|搞定|弄好|处理|结束)(?:了|啦|喽|咯)?|(?:已经|已)?(?:彻底|完全|最终)?(?:解决|修好|修复|修复好|处理好|处理完|搞定|弄好|完成)(?:了|啦|喽|咯|吧)?)$/u;
const META_TARGET = /^(?:机制|功能|按钮|逻辑|流程|状态|原因|提示|路径|入口|代码|实现|问题|缺陷|bug(?![a-z])|任务卡|回执|消息|文案|界面|动画|接口|能力|操作|请求|方法|行为|事件|测试|函数|模块)/i;
const GENERIC_TARGET = /^(?:这个|那个|这|那|它|这些|那些|当前|现在|这边|那边|此|该|这件事|这件事情|这个问题|那个问题|问题|任务|子任务|工作|事情|事|项目|切片|方向|部分|东西|bug|这一轮|本轮|所有|全部|一切|它们)?$/i;
// English technical nouns need some evidence in the worker text before a
// deictic “这个 bug” may stop a single unrelated active task.
const TECHNICAL_DEICTIC = /^(?:这个|那个|该|此)?(?:bug|issue)$/i;
const TRAILING_SOFT = /(?:谢谢|多谢|辛苦了|麻烦了|好吧|就行|就可以|吧|哈|呀|啊)+$/u;

function cleanClause(value) {
  return String(value || '')
    .replace(/^[\s\-*•\d.、)）]+/, '')
    .replace(/^(?:嗯+|好的|好(?![像似])|行|可以|另外|还有|那个|就是|那么|所以)[，,、\s]*/u, '')
    .replace(/[\s。.!！~～？?；;]+$/g, '')
    .replace(TRAILING_SOFT, '')
    .trim();
}

function stripReference(value) {
  return String(value || '')
    .replace(/^[：:，,\s“”"'‘’「」『』《》【】]+/, '')
    .replace(/[：:，,\s“”"'‘’「」『』《》【】]+$/, '')
    .replace(/(?:这个|那个|该|此)?(?:问题|事情|事|任务|子任务|工作|项目|故障|情况|需求|功能|东西|部分)$/u, '')
    .replace(/(?:已经|已|都|也|就|还|先|再|的|了|吧|呢|啊|呀|嘛)/gu, '')
    .trim();
}

/** Normalize the referent and produce compact semantic tokens for lane matching. */
export function referenceTokens(reference) {
  const normalized = stripReference(reference).toLowerCase().replace(/[\s_\-./\\:：，,]+/gu, '');
  const tokens = [];
  const ascii = String(reference || '').toLowerCase().match(/[a-z][a-z0-9_-]{1,}/g) || [];
  for (const word of ascii) if (!['bug', 'task', 'the', 'this', 'issue'].includes(word)) tokens.push(word);
  for (const span of normalized.match(/[\u4e00-\u9fff]{2,}/gu) || []) {
    for (let i = 0; i < span.length - 1; i += 1) tokens.push(span.slice(i, i + 2));
  }
  return [...new Set(tokens)].filter((token) => !['问题', '任务', '子任', '这个', '那个', '已经', '解决', '修复', '不用', '继续'].includes(token));
}

/**
 * @returns {{kind:'cancel'|'uncertain', reason:string, reference?:string, generic?:boolean, tokens?:string[], explicit?:boolean, blockedPrimary?:boolean}|null}
 */
export function detectCancelIntent(raw) {
  const source = String(raw ?? '').replace(/\r/g, '').trim();
  if (!source || source.length > 6000) return null;
  // A conditional governs the WHOLE sentence, including later comma clauses.
  // Splitting on commas before evaluating “如果…，请停止…” lost that scope and
  // turned the consequent into an unconditional stop. Keep sentence boundaries
  // only, then inspect each comma clause under its sentence's guards.
  const sentences = source.match(/[^。\n；;！!？?]+(?:[。\n；;！!？?]+|$)/gu) || [source];
  const sourceWithoutReports = sentences.filter((s) => !/^(?:执行者|员工|子任务|子会话|子智能体|Agent|助手|模型)(?:汇报|报告|通知|说|反馈)?[：:]/i.test(s.trim())).join('\n');
  const continued = hasContinueDirective(sourceWithoutReports);
  const keep = KEEP_GUARD.test(sourceWithoutReports);
  const prohibitStop = STOP_PROHIBITION.test(sourceWithoutReports);
  const stillWorking = ACTIVE_PROGRESS.test(sourceWithoutReports);
  // Negation / unfinished status can follow the apparent “已解决” clause.
  // Pre-scan the whole turn for such a retraction. Reported results and
  // hypothetical clauses are not the human's own current status.
  const isReportClause = (clause) => REPORT_PREFIX.test(clause) || RELAY_CLAUSE.test(clause) || RELAY_LABEL.test(clause) || IMPERSONAL_REPORT.test(clause) || QUOTED_RELAY.test(clause) || RETOLD.test(clause) || /^[“"『「《【]/u.test(clause);
  // Never let a later clause (“你停一下吧 / 主会话别继续了”) or a compliment
  // aimed at the primary (“你终于修好了”) be consumed as a worker completion.
  for (const sentence of sentences) {
    for (const rawClause of sentence.split(/[，,]+/u)) {
      const clause = cleanClause(rawClause);
      if (!clause || isReportClause(clause)) continue;
      if (PRIMARY_STOP_GUARD.test(clause) || PRIMARY_OBJECT_GUARD.test(clause) || PRIMARY_COMPLETION_GUARD.test(clause)) {
        return { kind: 'cancel', reason: clause, reference: '主会话', blockedPrimary: true, explicit: true, tokens: [] };
      }
    }
  }
  const retractedOrUnfinished = sentences.some((sentence) => {
    if (CONDITIONAL.test(sentence)) return false;
    return sentence.split(/[，,]+/u).some((rawClause) => {
      const clause = cleanClause(rawClause);
      if (!clause || isReportClause(clause)) return false;
      // “不确定是否彻底” is a retraction even though 是否 also marks a question.
      if (UNCERTAIN_RETRACTION.test(clause)) return true;
      if (QUESTION.test(rawClause) || QUESTION.test(clause)) return false;
      // “无法连接的问题已解决 / 不能登录的问题已修复” names the defect as the
      // grammatical subject; it is not a residual symptom after completion.
      // Strip that noun phrase before looking for post-completion failures.
      const afterSubject = clause.replace(/^[^，,]{1,50}?的(?:问题|故障|情况|错误|缺陷|异常|毛病|现象|需求|功能)/u, '');
      return NEGATIVE.test(clause) || RESULT_FAILED.test(clause) || NOT_YET_DONE.test(clause)
        || STILL_PROBLEM.test(clause) || LINGERING_FAULT.test(afterSubject) || RESIDUAL_FAULT.test(afterSubject) || INCOMPLETE.test(clause) || UNCERTAIN.test(clause) || GUESSED_REPORT.test(clause);
    });
  });
  const implicitStopGuarded = continued || keep || prohibitStop || stillWorking || retractedOrUnfinished;
  let sawUncertain = null;
  for (const sentence of sentences) {
    const conditional = CONDITIONAL.test(sentence);
    const rawClauses = sentence.split(/[，,]+/u).map((part) => part.trim()).filter(Boolean);
    for (const rawClause of rawClauses) {
      const clause = cleanClause(rawClause);
    if (!clause || clause.length > 180) continue;
    if (QUESTION.test(rawClause) || QUESTION.test(clause) || /[?？]\s*$/.test(rawClause)) continue;
    // Agent settlements and reports are not human stop instructions. The host
    // already labels their source; this also ignores a forwarded report quote.
    if (isReportClause(clause)) continue;
    if (REPORTED.test(clause) && !/(?:请|帮我|麻烦|立即|马上|现在|直接|赶紧).{0,8}(?:停止|停掉|取消|终止|中止)/.test(clause)) continue;
    const cancelLike = /(?:解决|修好|修复|处理好?|搞定|弄好|完成|好了|没有了|没了|不存在了|不用|不需要|无需|不必|没必要|没有必要|停止|停掉|取消|终止|中止|别再|不要继续)/.test(clause);
    if (!cancelLike) continue;
    // A conditional scope never yields an automatic stop, even if its later
    // clause contains an imperative such as “请停止…”. It only becomes an
    // uncertainty notice, leaving all employees and the primary untouched.
    if (conditional) {
      if (!NEGATIVE.test(clause)) sawUncertain ??= sentence;
      continue;
    }
    const resolvedNow = clause.match(RESOLVED);
    const describedProblem = Boolean(resolvedNow && DESCRIBED_PROBLEM.test(resolvedNow[1].trim()));
    const hardNegative = NEGATIVE.test(clause) || RESULT_FAILED.test(clause);
    const broadNegative = !hardNegative && !describedProblem && NEGATIVE_BROAD.test(clause);
    const guessedCompletion = GUESSED_REPORT.test(clause) && new RegExp(`${RESULT}|好了|没有了|没了`).test(clause);
    if (UNCERTAIN.test(clause) || INCOMPLETE.test(clause) || hardNegative || broadNegative || guessedCompletion) {
      if (!hardNegative && !broadNegative) sawUncertain ??= clause;
      continue;
    }
    // Never parse “请不要停止/先别停/保留/继续” as a stop command. Even an
    // imperative-looking substring is suppressed inside a guarded clause.
    if (STOP_PROHIBITION.test(clause) || KEEP_GUARD.test(clause) || CONTINUE_GUARD.test(withoutNegatedContinue(clause))) {
      sawUncertain ??= clause;
      continue;
    }

    // Word-order variants for a direct instruction: “停止修复…”,
    // “把修复任务停掉”, “这个不用继续了”.
    const ba = clause.match(/^(?:请(?:你)?(?:务必|必须|立刻|马上)?|帮我|帮忙|麻烦(?:你)?(?:务必)?|立即|马上|现在|直接|先|务必|必须|立刻|赶紧|尽快)?\s*把(.{1,80}?)(?:停止|停掉|中止|终止|取消|停下)(?:掉|了|吧|一下)?$/u);
    const direct = ba ? { target: ba[1] } : clause.match(/^(?:(?:请(?:你)?(?:务必|必须|立刻|马上)?|帮我|帮忙|麻烦(?:你)?|你|立即|马上|现在|直接|先|赶紧|快|务必|必须|立刻|尽快)\s*)?(?:全部|全都|都|统统|一起)?\s*(?:停止|停掉|停下|中止|终止|取消|别做|别修|别弄|别再继续|别继续)(?:一下|掉)?[\s：:]*([\s\S]{0,100})$/u)?.[1];
    if (ba || direct !== undefined) {
      let reference = String(ba ? ba[1] : direct || '').replace(/^(?:掉|了|吧|一下)+/u, '').trim();
      if (META_TARGET.test(reference)) continue;
      reference = reference.replace(/(?:这个|那个)?(?:任务|子任务|工作|事情|事|项目|切片|方向|进度|员工)$/u, '').trim() || reference;
      if (PRIMARY_TARGET.test(reference)) return { kind: 'cancel', reason: clause, reference, blockedPrimary: true, explicit: true, tokens: [] };
      const generic = GENERIC_TARGET.test(reference);
      const cleaned = stripReference(reference);
      return { kind: 'cancel', reason: clause, reference, generic: generic || !cleaned, tokens: referenceTokens(reference), explicit: true };
    }
    const soft = clause.match(/^(?:请(?:你)?|帮我|麻烦(?:你)?|先|现在|暂时)?\s*(.{0,80}?)(?:已经|已)?(?:不需要|不用|无需|不必|没必要|没有必要)(?:再)?(?:继续|做下去|做了|做|干|处理|修复|修|跟进|推进|管|弄|改|动|运行|测试|执行)(.*)$/u);
    if (soft && !/(?:不用你管|不关你事|不用麻烦|不用客气|不必了谢谢)/u.test(clause)) {
      let reference = soft[1].replace(/^(?:我们|咱们)?/u, '').trim();
      // “没必要继续修复登录” has an empty prefix; its worker referent is the
      // object after the verb (“登录”), not a generic deictic.
      let trailing = String(soft[2] || '').replace(/^(?:这个|那个|一下|相关|该)?(?:任务|子任务|工作|事情)?/u, '').replace(/^(?:请)?(?:继续|接着|去|再)?(?:修复|修|处理|做|干|跟进|推进|管|弄|改|动|运行|测试|执行)(?:一下|掉)?/u, '').replace(/(?:吧|谢谢|多谢|辛苦了|了|啦|哈|呀|啊)+$/u, '').trim();
      if (!stripReference(reference) && stripReference(trailing)) reference = trailing;
      // Also cover the short “这个任务不用了 / 安装包任务不需要了” form.
      const directReference = stripReference(reference);
      if (PRIMARY_TARGET.test(reference) || PRIMARY_TARGET.test(directReference)) return { kind: 'cancel', reason: clause, reference, blockedPrimary: true, explicit: true, tokens: [] };
      const generic = GENERIC_TARGET.test(reference);
      const cleaned = directReference;
      return { kind: 'cancel', reason: clause, reference, generic: generic || !cleaned, tokens: referenceTokens(reference), explicit: true };
    }
    const idleTask = clause.match(/^(?:请(?:你)?|先|现在|暂时)?\s*(.{1,80}?)(?:已经|已)?(?:不用|不需要|无需|不必|没必要|没有必要)了(?:吧|谢谢|啦|呀)?$/u);
    if (idleTask && !/^(?:谢谢|算了|好的|行)$/u.test(idleTask[1].trim())) {
      let reference = idleTask[1].replace(/^(?:我们|咱们)?/u, '').trim();
      const normalized = stripReference(reference);
      if (PRIMARY_TARGET.test(reference) || PRIMARY_TARGET.test(normalized)) return { kind: 'cancel', reason: clause, reference, blockedPrimary: true, explicit: true, tokens: [] };
      const generic = GENERIC_TARGET.test(reference);
      if (generic || !normalized) return { kind: 'cancel', reason: clause, reference, generic: true, tokens: referenceTokens(reference), explicit: true };
    }
    if (resolvedNow) {
      // “已解决，请继续验证 / 先别停 / 还在验证” is not permission to cancel.
      // This is intentionally message-global for implicit reports. A separate
      // explicit imperative (“停止安装包任务”) was handled above on its own.
      if (implicitStopGuarded) {
        sawUncertain ??= clause;
        continue;
      }
      let reference = resolvedNow[1].trim();
      if (!/解决|修好|修复|完成|搞定|弄好|结束|处理好|处理完|好了|没有了|没了|不存在了/.test(clause)) continue;
      // Strip a time-deictic relative clause before classifying the referent:
      // “刚才反馈的问题” is “this problem”, not a report that it was fixed.
      reference = reference.replace(/^(?:你|您)?(?:刚才|刚刚|刚|之前|前面|上面)(?:说(?:过)?|提到(?:过)?|提(?:过)?|反馈(?:过)?|讲(?:过)?|问(?:过)?)的/u, '').trim();
      // In “问题已经处理完成 / 已经处理好了”, 处理 is part of the completion
      // predicate rather than the object being repaired.
      reference = reference.replace(/(?:已经|已)?(?:被)?(?:处理|排查|修复|验证|测试|检查)$/u, '').trim()
        .replace(/(?:已经|已)+$/u, '').trim();
      // “好了” / “解决了” with no explicit referent is deictic: only safe
      // when there is exactly one active worker.
      reference = reference.replace(/^(?:现在|目前|这边|那个|这个)?(?:都|也|就)?(?:好了|行了|可以了)?$/u, '').trim();
      // Deictic or possessed references to the primary/project-manager itself
      // must never fall through to a worker whose title contains “主会话”.
      const normalizedReference = stripReference(reference);
      if (PRIMARY_TARGET.test(reference) || PRIMARY_TARGET.test(normalizedReference)) {
        return { kind: 'cancel', reason: clause, reference, blockedPrimary: true, explicit: false, tokens: [] };
      }
      const generic = GENERIC_TARGET.test(reference);
      const cleaned = stripReference(reference);
      return { kind: 'cancel', reason: clause, reference, generic: generic || !cleaned || TECHNICAL_DEICTIC.test(reference), tokens: referenceTokens(reference), explicit: false, needsMention: TECHNICAL_DEICTIC.test(reference) };
    }
    }
  }
  return sawUncertain ? { kind: 'uncertain', reason: sawUncertain } : null;
}

/**
 * Match a recognized intent against durable lanes. Returns a target only for
 * one unambiguous live lane; otherwise returns a reason and no target.
 */
export function matchCancelTarget(intent, lanes = []) {
  // Automatic language matching is for accountable work employees only.
  // Integration/acceptance lanes are owned by the main workflow, not by a
  // stop instruction about an older work item; they can still be cancelled
  // explicitly by id through the task card/manual RPC.
  const active = (lanes || []).filter((lane) => (lane.kind || 'work') === 'work' && ['running', 'ready', 'parked'].includes(lane.status));
  if (!intent || intent.kind !== 'cancel') return { action: 'none', intent, candidates: [] };
  if (intent.blockedPrimary) return { action: 'blocked', intent, candidates: [], reason: '只停止共驾台员工，不能停止或取消主会话' };
  if (!active.length) return { action: 'none', intent, candidates: [], reason: '没有正在推进或等待推进的相关员工' };
  const haystack = (lane) => [lane.id, lane.title, lane.brief, lane.text, ...(lane.updates || []).map((u) => u.text)]
    .filter(Boolean).join('\n').toLowerCase().replace(/[\s_\-./\\:：，,]+/gu, '');
  const tokens = intent.tokens || [];
  if (intent.generic || !tokens.length) {
    if (intent.needsMention) {
      const mentioned = active.filter((lane) => /(?:bug|issue)/i.test(haystack(lane)));
      if (mentioned.length === 1) return { action: 'cancel', intent, lane: mentioned[0], candidates: [mentioned[0].id], score: 1 };
      if (mentioned.length > 1) return { action: 'ambiguous', intent, candidates: mentioned.map((lane) => lane.id), reason: `有 ${mentioned.length} 个活跃任务提到“${intent.reference}”，无法确定指哪一个；请说明任务标题或编号` };
      return { action: 'no_match', intent, candidates: [], reason: `“${intent.reference}”过于宽泛，没有活跃员工的标题或说明提到它；请说明任务标题或编号` };
    }
    if (active.length === 1) return { action: 'cancel', intent, lane: active[0], candidates: [active[0].id], score: 1 };
    return { action: 'ambiguous', intent, candidates: active.map((l) => l.id), reason: `有 ${active.length} 个活跃任务，无法确定“${intent.reference || '这个'}”指哪一个；请说明任务标题或编号` };
  }
  const scored = active.map((lane) => {
    const text = haystack(lane);
    const matched = tokens.filter((token) => text.includes(token));
    return { lane, matched, score: matched.length / tokens.length, hits: matched.length };
  });
  const normalizedReference = stripReference(intent.reference || '').toLowerCase().replace(/[\s_\-./\\:：，,]+/gu, '');
  // A short bare noun (“安装包 / 登录”) names a shared object, not a unique
  // worker. An implicit “问题已解决/好了” or a repair instruction must also
  // match a repair-like task; otherwise an installer guide or signing task
  // would be stopped just for mentioning the same noun.
  const repairHint = /(?:解决|修复|修好|修了|修完|修掉|不用继续修|别再修|处理完成|处理好了?|已处理|问题.{0,6}好了)/u.test(intent.reason || '');
  // Only an explicit repair verb in the task title is enough for a short bare
  // noun. Generic “排查/处理/失败” also describes signing checks or prose
  // layout, and must not turn a shared noun into permission to stop them.
  const repairTask = (row) => /(?:修复|修好|修理|修正|维修|解决|fix)/i.test(String(row.lane.title || '').toLowerCase().replace(/[\s_\-./\\:：，,]+/gu, ''));
  const shortReference = normalizedReference.length > 0 && normalizedReference.length <= 3;
  // Even with only one running worker, a short referent must actually occur
  // in its run input. “修复任务” in a title is not lexical evidence that a
  // human saying “登录已修复 / 停止支付任务” meant that unrelated worker.
  const eligible = shortReference
    ? (repairHint ? scored.filter((row) => row.hits > 0 && repairTask(row)) : (intent.explicit ? scored.filter((row) => row.hits > 0) : []))
    : scored.filter((row) => row.hits > 0 && (
      row.score >= 0.75
      || (normalizedReference.length >= 4 && haystack(row.lane).includes(normalizedReference))
    ));
  if (!eligible.length) {
    return { action: 'no_match', intent, candidates: [], reason: `没有活跃员工足够明确地匹配“${intent.reference || intent.reason}”；为免泛词误停，请说明任务标题或编号` };
  }
  const scored_ = eligible;
  const best = Math.max(...scored_.map((row) => row.score));
  // A precise candidate must not be blocked by weaker generic mentions.
  const strong = scored_.filter((row) => row.score === best);
  if (strong.length === 1) return { action: 'cancel', intent, lane: strong[0].lane, candidates: [strong[0].lane.id], score: strong[0].score };
  return { action: 'ambiguous', intent, candidates: strong.map((row) => row.lane.id), reason: `“${intent.reference || intent.reason}”同时匹配 ${strong.map((row) => row.lane.title || row.lane.id).join('、')}，为免误停未取消` };
}
