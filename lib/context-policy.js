// Cost protection for live co-drive sessions. The installed compress tool
// rewrites an already-sent prefix; the next provider request then has to read
// that prefix as uncached input. Keep a single, testable policy for the host
// tool guard and the fixed prompt blocks instead of scattering rule strings.

/**
 * Tools observed causing the paid uncached-input cliff in this installation.
 * `decompress` is deliberately NOT listed: the 30 calls following its observed
 * uses kept high cacheRead and cost about $0.016 in total. It may be needed to
 * recover evidence from an already-folded older worker, so keep it available.
 */
export const PREFIX_REWRITING_TOOLS = Object.freeze(['compress']);

const REWRITES_PREFIX = new Set(PREFIX_REWRITING_TOOLS);

export function isPrefixRewritingTool(toolName) {
  return typeof toolName === 'string' && REWRITES_PREFIX.has(toolName);
}

/** Returned as an ordinary denied tool result, so the model can adapt safely. */
export function prefixRewriteGuardMessage(toolName) {
  const name = String(toolName || '').trim();
  return `共驾台费用保护：不要调用 ${name} 改写已发送的上下文前缀；实测这会让紧随其后的请求丢失前缀缓存，实测紧随其后的未缓存输入可激增数十倍。原有任务、验收与历史均保留：请继续稳定追加工作，大输出写到工作区文件并按需读取。宿主一旦提示压缩或上下文即将写满，就把它当作阶段交接信号：先 codrive_lane action=checkpoint 保存交接点，再 action=relay 换新执行者。`;
}

// Appended to the initial prompt of every employee and to reuse messages.
// These are discipline for paid model calls; the guard above is the hard stop.
export const WORKER_COST_RULE = '- 费用与执行纪律（不改变任务目标、质量或验收）：不要调用 compress 或类似改写已发送历史的压缩工具，即使宿主提醒也跳过；compress 会使已发送前缀的缓存失效，实测紧随其后的请求未缓存输入可激增数十倍。若旧上下文已经折叠、确实需要取回证据，仍可使用 decompress 或只读原始记录。宿主提示压缩或上下文将满时，把它当作阶段交接信号：按上面的约定尽快 checkpoint→relay 换新执行者，保留完整原始记录；其余时候历史只稳定追加。\n- 验证须完整，但不重复搬运：开发中用受改动影响的最小检查定位；同一失败且工作区未改时不要原样重跑，先读报错并定位/修改；最终交付前及每次新改动后仍运行受影响范围的完整检查，不跳过验收。先读已有证据，只查所需的源码/日志片段，独立的只读检查尽量合并。大输出与长报告写到工作区文件，步骤之间不重复贴整段日志、全文 diff 或已读过且未变的内容。\n- 汇报先给结论（通常不超过 2000 字符），仍须覆盖改动、逐项验收证据/路径、实测数字和风险；完整产物放文件并给短指针，不重复生成或复述全文。';

export const REUSE_COST_REMINDER = '费用与执行纪律同原约定：不要调用 compress 或改写历史的压缩（已折叠旧上下文需要证据时可 decompress）；宿主提示压缩或上下文将满就是交接信号，先 checkpoint→relay；开发中先做受影响的最小检查，同一失败且工作区未改不原样重跑，最终交付前及新改动后仍做受影响范围的完整检查。大输出落文件按需读、已有证据不重复搬运；汇报通常不超过 2000 字符，但逐项证据、数字和风险仍须完整。';
