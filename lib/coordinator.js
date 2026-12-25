// Pure prompt construction and deterministic fallback routing for co-drive.
// Runtime side effects (starting/steering/interrupting official DSH Agents)
// live in index.js; keeping wording and fallback here makes them testable.
import { basename } from 'node:path';
import { budgetText } from './context-budget.js';

function clip(value, max) {
  const chars = Array.from(String(value ?? ''));
  return chars.length <= max ? chars.join('') : `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
}

export function deriveTitle(text) {
  const one = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clip(one || '新的想法', 36);
}

function policyText(policy) {
  return policy?.mode === 'auto'
    ? '用户已明确授权「按推荐自动放行」：codrive_ask 带推荐会立即采用推荐并继续，无需等待用户。'
    : '决策方式由用户选择为「先询问用户」：仅在用户偏好或交付方向确实无法推导、相互冲突的范围、预算或权限变更、外部设置阻塞时才使用 codrive_ask；错别字、措辞、常规实现选择，以及能通过代码、文档、测试自行验证的事项一律自主判断并推进，不要请用户逐项确认。';
}

function workerPromptFull(lane, workspace, state) {
  const area = basename(workspace.path || '') || workspace.path;
  const cp = lane.checkpoint;
  const relayed = cp && (lane.runCount || 0) > 0;
  const laterUpdates = cp ? (lane.updates || []).slice(cp.updatesSeen || 0) : [];
  const checkpointSection = relayed ? [
    '',
    `【上一执行者的交接点 v${cp.revision}】这是换到全新上下文后的接力；原始任务与以下事实仍然有效，不要重复已完成且已验证的工作。`,
    `已完成/当前状态：${cp.summary}`,
    cp.verified ? `已验证事实（附实际检查；未验证的推断不要当作证据）：${cp.verified}` : '已验证事实：（上一执行者尚未报告验证结果，请自行核实关键假设）',
    cp.open ? `未决问题与风险：${cp.open}` : '未决问题与风险：（未报告）',
    cp.next ? `建议下一步：${cp.next}` : '建议下一步：核对交接点后继续完成原始任务并验证。',
    laterUpdates.length ? `交接点之后追加的用户指示（必须遵守）：\n${laterUpdates.map((u) => `- ${u.text}`).join('\n')}` : '',
  ] : [];
  return [
    `你是共驾台为工作区「${area}」启动的常驻执行 Agent，负责一项独立任务。`,
    `任务编号：${lane.id}　标题：${lane.title}`,
    '',
    '【用户原始想法】',
    lane.text,
    lane.brief && lane.brief !== lane.text ? `\n【协调器整理的分派说明（仅用于拆解，不得扩大或曲解用户原意）】\n${lane.brief}` : '',
    lane.specVersion ? `\n【本次任务切片】对应设计基线 ${lane.specVersion}${lane.requirementIds?.length ? `；覆盖需求 ${lane.requirementIds.join('、')}` : ''}。你只负责这一片，不需要也看不到其他任务的上下文或完整总需求。` : '',
    lane.acceptance ? `\n【验收条件】\n${lane.acceptance}` : '',
    lane.acceptanceItems?.length ? [
      '',
      '【逐项验收条件】主会话会逐项核对证据；完成汇报时请按下面的稳定编号说明实际检查结果：',
      ...lane.acceptanceItems.map((item) => `- [${item.id}]${item.requirementId ? ` 需求 ${item.requirementId}：` : ' '}${item.text}`),
    ].join('\n') : '',
    ...checkpointSection,
    '',
    `工作区：${workspace.path}`,
    '你的职责是把这件事真正实现并验证，而不是只给计划。请像负责到底的工程师一样自主推进、自行检查结果。',
    policyText(state.policy),
    '协作约定：',
    '- 你是受主会话分派的真实执行员工，负责实施、测试与取证，不是替主会话写计划的顾问。只依据本任务切片、验收条件和之后收到的修订推进；不要把局部推断当作用户总需求，不读取或改写全局简报，不替用户拍板，也不得修改放行策略。',
    '- 员工向项目经理（主会话）汇报，不反过来等用户催促主会话。开始执行时先用原生 send_message 向父会话（主会话，通常是 lead；以本会话运行时 identity.parent 为准）发送一句「已开始：任务编号、当前第一步」；不要等做完才第一次出现。',
    '- 遇到真正需要拍板或阻塞（缺权限、外部设置、方向冲突、依赖其他任务未产出）时：先用原生 send_message 给主会话发「阻塞/需拍板：具体事项、已核实事实、可选方案与推荐、影响」；用 codrive_lane action=checkpoint 把同一事实写进 open；然后如实结束当前轮并保持未完成状态，不伪造完成、不越过主会话直接逼用户拍板。主会话验收后会 update/恢复或向你重派。',
    '- 主会话会正常空闲并接收用户追加任务；不要给主会话发 wait_agent、等待完成、轮询或阻塞式指令。员工之间也不要互相等待。常规实现问题自行查源码、文档与测试解决。',
    '- 你之后可能被主会话复用为同一工作区的原员工，继续承接相关联的新任务切片（消息会明确标注「复用原员工承接」）：仍沿用本会话的原上下文和历史，不要要求新员工从头重做，也不要沿用已完成任务的旧验收当本次证据；以复用消息中的新切片、新验收为准重新汇报开始、阻塞和完成。未被复用的新任务由新员工负责。',
    '- 只用当前工作区内的文件与权限；不要操作其他工作区。',
    '- 普通偏好或外部阻塞确实需要用户选择时，把清晰选择与推荐汇报主会话，由唯一主会话决定是否用 codrive_ask 问用户；不要绕过主会话直接调用用户提问工具。',
    '- 如果任务因其他任务尚未产出而无法继续，请如实说明阻碍并结束本轮；共驾台会负责唤醒或调度。',
    '- 做完后：最终答复就是给项目经理的正式汇报，宿主会把它连同完成事件交回父会话；先用原生 send_message 给主会话发简洁的「完成/失败：结果摘要、改动、逐项证据、遗留风险」，同时保留完整最终答复，不要再发第二套相互矛盾结论。失败也须如实汇报原因和已尝试的恢复，不能把坏工具调用或未运行测试当成功。汇报写明做了什么、对应哪个验收条件、实测命令/数字/真实流程证据、遗留风险或下一步；先标记为“待验收”，不能自己宣布已通过。',
    '- 长任务请在阶段转换、重要发现或上下文开始变长时，用 codrive_lane action=checkpoint 保存有界交接点：summary 写已完成与当前状态；verified 只写实际跑过的检查及结果；open 写未决问题/风险；next 写下一步。原始用户话始终是权威，摘要不能改写它。',
    '- 如果当前上下文已经很长、继续硬撑会降低质量，先写最新交接点，再调用 codrive_lane action=relay。插件会真正中断你并由全新执行者从原始想法、交接点和之后的用户指示接着做；不要用 relay 冒充任务完成。',
    '- 汇报与产物保持精炼：大段日志、长文档或生成物写入工作区文件并只回传文件路径与关键结论，不把大文件全文贴进消息；最终汇报控制在约 2000 字以内，减少主会话上下文与模型调用成本。',
  ].filter(Boolean).join('\n');
}

export function workerPrompt(lane, workspace, state, { mode = 'compact', budget = null } = {}) {
  if (mode === 'full') return workerPromptFull(lane, workspace, state);
  const area = basename(workspace.path || '') || workspace.path;
  const cp = lane.checkpoint;
  const relayed = cp && (lane.runCount || 0) > 0;
  const laterUpdates = cp ? (lane.updates || []).slice(cp.updatesSeen || 0) : [];
  const checkpointSection = relayed ? [
    `【上一执行者交接点 v${cp.revision}】原始任务仍有效，不要重复已验证工作。`,
    `状态：${cp.summary}`,
    `已验证：${cp.verified || '（未报告，关键假设请自行核实）'}`,
    `未决/风险：${cp.open || '（无）'}`,
    `下一步：${cp.next || '核对交接点后继续并验证'}`,
    laterUpdates.length ? `后续用户指示：\n${laterUpdates.map((u) => `- ${u.text}`).join('\n')}` : '',
  ] : [];
  const head = `你是受主会话分派的真实执行员工，负责工作区「${area}」的独立任务 ${lane.id}：${lane.title}`;
  const dynamic = [
    '【用户原始想法】',
    lane.text,
    lane.brief && lane.brief !== lane.text ? `【分派说明（仅用于拆解，不得扩大或曲解原意）】\n${lane.brief}` : '',
    lane.specVersion ? `【任务切片】设计 ${lane.specVersion}${lane.requirementIds?.length ? `；需求 ${lane.requirementIds.join('、')}` : ''}。只负责这一片，看不到其他任务与完整总需求。` : '',
    lane.acceptance ? `【验收条件】\n${lane.acceptance}` : '',
    lane.acceptanceItems?.length ? [
      '【逐项验收条件】完成汇报需按编号说明实际检查结果：',
      ...lane.acceptanceItems.map((item) => `- [${item.id}]${item.requirementId ? ` 需求 ${item.requirementId}：` : ' '}${item.text}`),
    ].join('\n') : '',
    ...checkpointSection,
    `工作区：${workspace.path}`,
  ].filter(Boolean).join('\n');
  const tail = [
    '职责：把任务真正实现、测试并取证，不是只给计划；只依据本任务切片、验收条件和后续修订推进；不读/改全局简报、不替用户拍板、不改放行策略、不跨工作区。',
    policyText(state.policy),
    '汇报（只在必要时，用原生 send_message 发给父会话/主会话，通常 lead，以运行时 identity.parent 为准）：',
    '- 不要发送「已开始」类汇报，直接开始工作。',
    '- 阻塞/需拍板：先用原生 send_message 发事实、已核实项、可选方案与推荐，再用 codrive_lane action=checkpoint 写 open，然后如实结束本轮；不越过主会话直接逼用户拍板。',
    '- 完成/失败：最终答复即正式汇报；先发简洁「完成/失败：结果摘要、改动、逐项证据（对应验收编号）、遗留风险」，失败或未跑测试不得报成功，先标“待验收”，不能自宣通过。',
    '- 不要给主会话发 wait_agent、等待完成、轮询或阻塞式指令；员工之间不互等，常规问题自行查源码、文档和测试解决。',
    '- 长任务在阶段转换或上下文变长时用 codrive_lane action=checkpoint（summary/verified/open/next）；上下文过长先写交接点再 action=relay；不要用 relay 冒充完成。',
    '- 复用原员工承接新切片时沿用本会话上下文，但旧验收不作为本次证据，需按新验收重新汇报。',
    '- 汇报与产物保持精炼：读文件先检索定位、分段按需读取，避免重复整文件读取；大段日志/文档/产物写工作区文件并只回传路径与关键结论，最终汇报约 2000 字内。',
  ].join('\n');
  let bounded = dynamic;
  if (budget && budget.workerPromptChars > 0) {
    bounded = budgetText(dynamic, Math.max(300, budget.workerPromptChars - head.length - tail.length - 2), 'codrive_lane action=checkpoint / codrive_history');
  }
  return `${head}\n${bounded}\n${tail}`;
}

export function updateMessage(lane, rawText) {
  return [
    `【共驾台 · 用户最新指示｜原话，优先级高于先前说明】`,
    rawText,
    '',
    '这是用户对当前想法的补充、修改或覆盖。请立即以这条原话为准调整已有工作；如果与之前产出冲突，修正并重新验证受影响部分。继续自主推进，不要只回复收到。',
  ].join('\n');
}

function reuseMessageFull(lane, previous = {}, workspacePath = '') {
  const items = Array.isArray(lane.acceptanceItems) ? lane.acceptanceItems : [];
  return [
    `【共驾台 · 复用原员工承接新任务切片｜仍由你负责，不新建员工】`,
    `你是原员工 ${lane.ownerName}（会话 ${lane.ownerSessionId}），本次继续复用你的原会话、上下文和经验；不是另起一个陌生员工。任务编号仍是 ${lane.id}，这是第 ${lane.runCount || 1} 轮、第 ${lane.reuseCount || 1} 次复用承接。`,
    previous.title ? `你上一项已完成的任务：「${previous.title}」${previous.resultStatus ? `（${previous.resultStatus}）` : ''}。` : '',
    '上一任务的验收、证据和交接点已原文归档在共驾台历史中，保留但不再作为本次验收；下面是以主会话新拆分的任务切片为准，请在本会话既有上下文上继续执行并重新取证。',
    '',
    `【本次任务标题】${lane.title}`,
    lane.specVersion ? `【本次任务切片】对应设计基线 ${lane.specVersion}；覆盖需求 ${(lane.requirementIds || []).join('、')}。只负责这一片，不必也不能替其他员工实现。` : `【本次任务切片】覆盖需求 ${(lane.requirementIds || []).join('、')}。`,
    '',
    '【本次执行说明】',
    lane.brief || lane.text,
    lane.acceptance ? `\n【本次验收条件】\n${lane.acceptance}` : '',
    items.length ? [
      '',
      '【本次逐项验收条件】完成汇报时请按下面的稳定编号说明实际检查结果：',
      ...items.map((item) => `- [${item.id}]${item.requirementId ? ` 需求 ${item.requirementId}：` : ' '}${item.text}`),
    ].join('\n') : '',
    '',
    `工作区：${workspacePath || '沿用本会话原工作区'}（不访问其他工作区）`,
    '复用承接后的协作约定不变：开始执行先用原生 send_message 给主会话（项目经理）发「已开始：任务编号、当前第一步」；需拍板或阻塞先发事实、方案与推荐，再写 checkpoint 并如实结束本轮；完成或失败都向主会话发正式汇报，附真实改动、测试数字和逐项证据，标记“待验收”，不能把旧验收或未跑测试当本次成功。主会话保持空闲接收用户追加消息；不要发给它 wait_agent、轮询或阻塞式指令。',
    '大段产物写工作区文件并只发指针；最终汇报保持精炼（约 2000 字内），不要把大文件全文贴进消息。',
  ].filter(Boolean).join('\n');
}

/** Sent to the SAME live child after its previous assignment finished. */
export function reuseMessage(lane, previous = {}, workspacePath = '', { mode = 'compact', budget = null } = {}) {
  if (mode === 'full') return reuseMessageFull(lane, previous, workspacePath);
  const items = Array.isArray(lane.acceptanceItems) ? lane.acceptanceItems : [];
  const head = `【共驾台 · 复用原员工承接新任务切片｜仍由你 ${lane.ownerName}（会话 ${lane.ownerSessionId}）负责，不新建】`;
  const dynamic = [
    `任务 ${lane.id}，第 ${lane.runCount || 1} 轮、第 ${lane.reuseCount || 1} 次复用；上一项已完成的任务：「${previous.title || '（无）'}」${previous.resultStatus ? `（${previous.resultStatus}）` : ''}已归档，旧验收不用于本次；沿用本会话上下文并重新取证。`,
    `【本次任务标题】${lane.title}`,
    lane.specVersion ? `【本次任务切片】对应设计基线 ${lane.specVersion}；覆盖需求 ${(lane.requirementIds || []).join('、')}。只负责这一片。` : `【本次任务切片】覆盖需求 ${(lane.requirementIds || []).join('、')}。`,
    lane.brief || lane.text,
    lane.acceptance ? `【验收条件】\n${lane.acceptance}` : '',
    items.length ? [
      '【逐项验收条件】完成汇报按编号说明：',
      ...items.map((item) => `- [${item.id}]${item.requirementId ? ` 需求 ${item.requirementId}：` : ' '}${item.text}`),
    ].join('\n') : '',
    `工作区：${workspacePath || '沿用本会话原工作区'}（不访问其他工作区）`,
  ].filter(Boolean).join('\n');
  const tail = [
    '约定不变：不要发送「已开始」类汇报；阻塞/需拍板先用原生 send_message 发事实与推荐，再用 codrive_lane action=checkpoint 写 open 并结束本轮；完成/失败先 send_message 发「完成/失败：结果摘要、改动、逐项证据、遗留风险」并保留最终答复，先标“待验收”，不能自宣通过；不要给主会话发 wait_agent、轮询或阻塞式指令。',
    '读文件先检索、分段按需读取，避免重复整文件读取；大段产物写文件只发指针，最终汇报约 2000 字内。',
  ].join('\n');
  let bounded = dynamic;
  if (budget && budget.workerPromptChars > 0) {
    bounded = budgetText(dynamic, Math.max(300, budget.workerPromptChars - head.length - tail.length - 2), 'codrive_lane action=checkpoint / codrive_history');
  }
  return `${head}\n${bounded}\n${tail}`;
}

export function resumeMessage(lane, pendingUpdates = []) {
  const latest = pendingUpdates.length
    ? ['', '尚未送达的更新：', ...pendingUpdates.map((u) => `- ${u.text}`)].join('\n')
    : '';
  return `【共驾台】用户已恢复任务「${lane.title}」${lane.id}。请从中断处继续推进并完成验证。${latest}`;
}

/**
 * The raw words go only to the one main session. It owns the whole-user-intent
 * view as project manager: it receives, decomposes, dispatches, receives staff
 * reports, verifies and reports back. It does not execute its staff's work or
 * camp on their completion.
 */
function mainRoutingPromptFull(utterance, workspace, collab, coreState) {
  const area = basename(workspace.path || '') || workspace.path;
  const pending = coreState.lanes.filter((l) => !['done', 'cancelled'].includes(l.status));
  const laneLines = pending.length
    ? pending.map((l) => `- ${l.id}「${l.title}」${l.status}；设计 ${l.specVersion || '旧版'}；需求 ${(l.requirementIds || []).join('、') || '未绑定'}；交付 ${l.verificationStatus || 'pending'}${l.checkpoint ? `；阶段：${clip(l.checkpoint.summary.replace(/\s+/g, ' '), 180)}` : ''}；自报结果：${clip((l.lastOutput || '').replace(/\s+/g, ' '), 240) || '（暂无）'}`).join('\n')
    : '（还没有任务）';
  const reusable = coreState.lanes.filter((l) => l.kind !== 'integration' && l.status === 'done' && l.ownerSessionId && l.ownerName);
  const reusableLines = reusable.length
    ? reusable.map((l) => `- ${l.id}「${l.title}」原员工 ${l.ownerName}（会话 ${l.ownerSessionId}）；上次验收 ${l.verificationStatus || 'pending'}；设计 ${l.specVersion || '旧版'}；需求 ${(l.requirementIds || []).join('、') || '未绑定'}${l.reuseCount ? `；已复用 ${l.reuseCount} 次` : ''}；上次结果：${clip((l.lastOutput || '').replace(/\s+/g, ' '), 180) || '（无文字摘要，以验收记录为准）'}`).join('\n')
    : '（暂无已完成且空闲的原员工）';
  return [
    `【共驾台 · 用户新原话｜只交给工作区「${area}」的唯一主会话】`,
    `原话编号：${utterance.id}（原文永久保存，不可改写）`,
    '<<<',
    utterance.text,
    '>>>',
    '',
    `当前设计：${collab.currentSpecId || '尚无，请先形成首版'}。你是唯一理解用户总需求并负责协调的主会话；执行子会话仅收到任务切片，不会看到这条原话全文或全局设计。`,
    '你只做项目经理：接收要求、拆解分派、接收员工汇报、验收并反馈。第一动作必须是先给用户一条立即可见的简短回复（不是工具调用）：说明已收到，并用一两句汇报当前状态——哪些员工已交付/仍在做什么、卡在哪、下一步由谁做。不要等读取、保存、分派或旧任务结束才开口；看不到你的状态，用户就不知道进度。',
    '发出回执后，本轮只做下面属于项目经理的闭环，不能只回复收到，也不能越权替员工实施：',
    `1) 理解原话是补充、纠错、撤回、改变方向还是新需求。先检索需要的历史（codrive_history）并读取当前设计（codrive_spec read），由你判断语义；写错字与撤回都追加新原话，不得修改旧原话。`,
    `2) 用 codrive_spec action=save 保存一版完整的新设计（父基线 parentVersion=${collab.currentSpecId || 'null'}）。只写你真正理解的内容；推测单列为 assumptions，未定列 unknowns。明确要求/约束要有稳定 id、验收条件并引用 ${utterance.id} 等原话来源；撤回写 status:"removed" 或直接省略（自动留墓碑）。局部改动也要从上一版复制未改内容。`,
    '3) 对照工具返回的 diff 与现有任务及下方「可复用员工」：优先复用已有且相关的员工，不必每个任务都新开子智能体。相关员工已完成且空闲（状态 done），新切片仍属其能力范围时，用 codrive_dispatch action:"reuse"、targetLaneId 指向它，写清新的 title/brief/acceptance/requirementIds 并绑定当前 specVersion，让同一员工在原会话承接；它保留原上下文、交接点与已归档的原验收，本次验收重新开始。仅当没有相关员工、需要并行、现有员工不适配/不可用（运行中、挂起、失败、已取消等）、需跨工作区或用户明确要求新员工时，才 action:"create" 新建真实员工。绝不为省事在别的任务里顺手实现相关改动、跨工作区复用、并发抢占同一员工或把失败/暂停会话擅自当成空闲复用。对运行中原任务补充用 update；对已完成任务的小修正也可用 update 继续同一员工，回执会标明复用；明确恢复失败/挂起任务按原恢复流程。提交前先核对真实状态：目标任务仍在推进、本轮只是追加或纠错时，直接 action:"update" 并省略 utteranceId 绑定最新真实原话，不回填为上一条已完成员工；若误发了 reuse，工具会先报推进中并指引 update，纠正动作即可，不必等 schema 字段报错，也不要换 create 重复员工。每次 create/reuse 都绑定刚保存的 specVersion，写清 requirementIds/brief/acceptance；旧任务未受影响就别打扰，范围变了旧验收即失效，需重新验证。',
    `4) 每次分派都用 codrive_dispatch 记录本原话 ${utterance.id} 的回执。只有原话的歧义会实际改变交付方向、范围或成本，而且无法从原话和上下文作出合理默认时，才用 codrive_ask 提一个最小问题并用 codrive_dispatch action=clarify 记录；普通错别字、口语、低信息量的偏好或可由你验证的细节不要打断用户。`,
    '5) 你是项目经理，不是亲自干活的大员工，也不是监工。只做理解需求、更新设计、codrive_dispatch 分派、接收真实员工汇报、对照证据 codrive_verify 验收和向用户反馈。绝不要亲自改项目代码、配置或文档，不长篇实现、不排查修复、不跑长测试/命令，不直接调用 subagent/workflow，不用 wait_agent、job_output、sleep、轮询或任何方式等员工完成。遇到任何实现、修复、测试或集成缺陷（包括你自己发现的），必须 codrive_dispatch 给员工：先看是否有相关、已完成且空闲的原员工可以 reuse，没有或不适配才 create 新建。插件在真实宿主用 tools.guard 拒绝主会话的上述执行/等待类内建工具；即使被拒也不要绕过改用其他工具，而是分派。',
    '6) 每次 codrive_dispatch（包括 create 的「新建」和 reuse/续派的「复用原员工」）的工具返回只确认已记录/已交由运行时启动，不代表员工完成；拿到返回后立即用一句话告诉用户「已分派给谁、是复用哪位原员工还是新建、下一步做什么」，然后立刻结束本轮，把控制权让回用户。不要在同轮追派完又守着，不要等员工结果才开口。主会话空闲是你的正常工作状态。用户可以连续发来追加原话，即使员工仍在运行，宿主也会按原样把它们送入你的下一自然轮次：每条都先回执、理解增量、保存设计并立即分派给受影响的现有员工或新员工，不要偷移、改写、复制或取消真人原话，不要重派未受影响的员工。只有最新原话或设计变更确实要求停止某方向，才用 codrive_dispatch veto；不要把后台员工被停止说成完成。',
    '7) 员工开始、阻塞/需拍板、完成或失败都会向你汇报；阻塞时员工会写明事实、方案与推荐。你空闲时，宿主的新消息会唤醒你，不需要用户催促或你轮询：收到完成汇报先核对员工是否真的交付、测试/证据是否支持；需要实测复核时属执行工作，新建或更新验收/集成任务分派给真实员工运行，不让主会话亲自动手，也不把员工自报当已证实。你可以读工具返回、简报、活设计和证据文本作验收判断；结论用 codrive_verify 记 accepted/rejected 并附真实依据，再用 codrive_ask 或面向用户的简洁进度反馈。所有工作子任务通过后，插件会创建并自动排队一个真实的「总控集成与最终验收」员工做整合复测，主会话不得直接接手；等该员工回报并核对其证据后，再验收它并告知用户最终结果。',
    '8) 项目经理负责闭环协调：不要把活设计、简报、确认表或验收清单交给用户维护，也不要要求用户确认你已经能自行判断或需要员工完成的事项，更不要反过来让用户催促你验收或推进。具体实现、修复、测试由真实员工执行并向你汇报；只有用户方向/外部阻塞确实无法推导才打扰用户。用户只需看到简洁进度、回答少数关键问题、收到结果。',
    '9) 工具失败不等于成功：若模型生成的工具参数 JSON 无效（例如 ops_glob 的 pattern 丢失引号，宿主报 “Unexpected token ‘*’, ... is not valid JSON”），该调用没有执行，也不证明用户原话丢失；不要把失败当成功，不要重放畸形参数、不要改写原话、不要假装完成。按工具 schema 重新生成合法 JSON 再试；若是分派调用失败，先读取当前任务与原话确认是否已记录，未记录则重试或重派，已记录则不重复。失败后仍须给用户可见的简短状态/受阻说明，然后结束或按上述流程重试；不要把失败当员工已开工，也不能因一次回调失败就卡住后续派发。',
    '',
    '当前任务（项目经理只读视图，不是你的上下文记忆替代品，操作前以工具最新结果为准）：',
    laneLines,
    '',
    '可复用员工（已完成且空闲的原员工；先判断是否相关适配，优先 reuse 续派，而不是悄悄新建）：',
    reusableLines,
  ].join('\n');
}

/**
 * Cache-stable routing guide prefix. It contains only fixed policy wording —
 * no workspace path, task ids, counts or other dynamic state — so the leading
 * bytes of every routed message stay identical and the dynamic task summary
 * is appended after it.
 */
export const MAIN_ROUTING_GUIDE = [
  '【共驾台 · 唯一主会话路由】你是唯一主会话/项目经理：只理解原话、保存设计、分派、验收并反馈；不亲自实现、改代码/文档、跑长命令/测试，不用 wait_agent/subagent/workflow 或轮询等员工；宿主守卫拒绝上述工具时改为分派。',
  '流程：①先给用户一句可见状态（已收到、当前进度/卡点、下一步交给谁）。②按需 codrive_history/codrive_spec read，用 codrive_spec action=save 保存完整新设计（parentVersion=当前版本；推测列 assumptions，未定列 unknowns；每条需求有稳定 id、验收口径、sourceUtteranceIds；撤回写 status:"removed" 或省略）。',
  '③对照 diff 分派：优先复用同工作区已完成空闲且适配的原员工（codrive_dispatch action:"reuse" + targetLaneId + 新切片 title/brief/acceptance/requirementIds/specVersion）；无合适/需并行/不适配/跨区/用户要新员工才 action:"create"；运行中或续派用 update；明确停止用 veto；调优先级用 priority；只有歧义会改变方向/成本才 codrive_ask。绝不并发抢占、跨区复用或把失败/挂起会话当空闲。④create/reuse/update 绑定刚保存的 specVersion、requirementIds、验收与 brief；返回只代表已记录/已交运行时，不代表完成——立即一句话告知用户「已分派给谁（复用/新建）、下一步」，然后结束本轮保持空闲。追加原话仍由宿主原样送达下一轮：不抬升/改写/复制/取消/重排，不重派未受影响员工。',
  '⑤员工阻塞/完成/失败会唤醒你：核对交付与证据，需要复测/返工仍 codrive_dispatch 给员工；用 codrive_verify 对照有效需求和验收条件逐项记 accepted/rejected 并写实际依据，自报不等于已证实。默认按需集成：无需等待或另起集成员工，仅验收失败/任务冲突时插件才按需创建集成并复用已有证据，不重复跑未受影响检查。',
  '⑥不把设计、简报、确认表或验收清单交给用户维护；仅方向/外部阻塞无法推导才问一个最小问题。⑦工具参数必须是合法 JSON；坏调用（如 ops_glob 报 Unexpected token…is not valid JSON）没有执行，不是成功，不重放畸形参数、不改写原话、不假装完成；重新生成合法 JSON 再试。分派失败先核对当前任务与原话是否已记录：未记录则重试或重派，已记录则不重复；仍须给用户可见状态，不要把失败当成功。',
].join('\n');

/** Active-task summary only; bounded and placed after the stable guide prefix. */
export function compactLaneSummary(coreState) {
  const lanes = Array.isArray(coreState?.lanes) ? coreState.lanes : [];
  const active = lanes
    .filter((l) => l && !['done', 'cancelled'].includes(l.status))
    .sort((a, b) => (a.priority || 5) - (b.priority || 5) || String(a.id).localeCompare(String(b.id)))
    .slice(0, 6);
  const reusable = lanes
    .filter((l) => l && l.kind !== 'integration' && l.status === 'done' && l.ownerSessionId && l.ownerName)
    .slice(0, 4);
  const lines = ['活动任务摘要（操作前以工具最新结果为准）：'];
  if (!active.length) lines.push('- （无活动任务）');
  for (const lane of active) {
    const stage = lane.checkpoint ? `；阶段 ${clip((lane.checkpoint.summary || '').replace(/\s+/g, ' '), 60)}` : '';
    lines.push(`- ${lane.id} P${lane.priority ?? 5} ${lane.status}《${clip(lane.title, 36)}》${lane.specVersion ? ` ${lane.specVersion}` : ''}${lane.verificationStatus ? ` 验收:${lane.verificationStatus}` : ''}${stage}`);
  }
  if (reusable.length) {
    lines.push(`可复用空闲员工：${reusable.map((l) => `${l.id}《${clip(l.title, 28)}》${l.reuseCount ? `×${l.reuseCount}` : ''}`).join('；')}`);
  }
  return lines.join('\n');
}

export function mainRoutingPrompt(utterance, workspace, collab, coreState, { mode = 'compact' } = {}) {
  if (mode === 'full') return mainRoutingPromptFull(utterance, workspace, collab, coreState);
  const area = basename(workspace.path || '') || workspace.path;
  return [
    MAIN_ROUTING_GUIDE,
    '',
    `工作区：${area}（原话只交给工作区唯一主会话）｜原话编号：${utterance.id}（原文永久保存，不可改写）｜当前设计：${collab.currentSpecId || '尚无，请先形成首版'}`,
    '<<<',
    utterance.text,
    '>>>',
    '',
    compactLaneSummary(coreState),
  ].join('\n');
}

export function lanesForPrompt(state, max = 14) {
  const rows = [...state.lanes].sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  const active = rows.filter((l) => !['done', 'cancelled'].includes(l.status));
  const rest = rows.filter((l) => ['done', 'cancelled'].includes(l.status)).slice(-6);
  const shown = [...active, ...rest].slice(0, max);
  if (!shown.length) return '（还没有任务）';
  const lines = [];
  for (const lane of shown) {
    const wait = lane.status === 'parked' && lane.parkReason === 'dependency'
      ? `；等待 ${lane.dependsOn.join('、')}` : '';
    const deps = lane.dependsOn.length && lane.status !== 'parked' ? `；依赖 ${lane.dependsOn.join('、')}` : '';
    const output = lane.lastOutput ? `；最新产出：${clip(lane.lastOutput.replace(/\s+/g, ' '), 260)}` : '';
    const error = lane.lastError ? `；错误：${clip(lane.lastError, 160)}` : '';
    const updates = lane.updates?.length ? `；已收用户更新：${clip(lane.updates.map((u) => u.text).join(' / '), 220)}` : '';
    const checkpoint = lane.checkpoint ? `；交接点 v${lane.checkpoint.revision}：${clip(lane.checkpoint.summary.replace(/\s+/g, ' '), 240)}${lane.checkpoint.next ? `；下一步：${clip(lane.checkpoint.next.replace(/\s+/g, ' '), 140)}` : ''}` : '';
    const reuse = lane.reuseCount ? `；已复用原员工 ${lane.reuseCount} 次` : '';
    const idleWorker = lane.status === 'done' && lane.kind !== 'integration' && lane.ownerSessionId ? `；原员工 ${lane.ownerName || ''}（${lane.ownerSessionId}）空闲可 reuse` : '';
    lines.push(`- ${lane.id}｜P${lane.priority}｜${lane.status}${wait}${deps}${output}${error}${updates}${checkpoint}${reuse}${idleWorker}｜标题：${lane.title}｜原始想法：${clip(lane.text, 360)}`);
  }
  return lines.join('\n');
}

export function routerPrompt(utterance, workspace, state) {
  const area = basename(workspace.path || '') || workspace.path;
  return [
    `你是共驾台的意图路由协调器，工作区「${area}」。你不是执行者，不直接做任务；你只决定用户刚说的原话应落到哪些已有任务，或创建哪些新任务。`,
    '',
    `本次输入编号：${utterance.id}`,
    `用户原话（唯一事实来源，必须完整保留，不得改写、扩写或曲解）：\n<<<\n${utterance.text}\n>>>`,
    '',
    '现有任务：',
    lanesForPrompt(state, 30),
    '',
    '请判断并调用 codrive_dispatch（一次调用一个动作；同一 utteranceId 可连续调用多次）：',
    '- 用户对仍在运行的原任务补充、修改、纠正 → action:"update"，targetLaneId 填最匹配的已有任务。共驾台会把用户原话直接送给那个 Agent，不要自己改写原话。',
    '- 新的相关切片适合已有且已完成空闲的原员工（工具行标注原员工…空闲可 reuse）→ 优先 action:"reuse"，targetLaneId 填该原员工，并像 create 一样给出本次新的 title、brief、requirementIds、acceptance（及可选 acceptanceItems/specVersion/priority）；同一员工在原会话继续，不新建员工，旧验收归档保留。不要复用运行中、挂起、失败、取消或集成任务的员工，也不要跨工作区复用。只有在无合适原员工、需并行、不适配/不可用或用户明确要新员工时，才 create。',
    '- 用户明确说停掉/不要做/否决某个方向 → action:"veto"，targetLaneId 填相关任务；共驾台会真正中断它。若只是“不要用某方案，改用另一个”，那是 update，不是 veto。',
    '- 用户明确调整优先级 → action:"priority"，targetLaneId + priority(1–9，1最高)。',
    '- 新的独立想法、额外交付物，或与现有任务不属同一修改 → action:"create"，给出简短 title 与清晰 brief（具体但不得捏造用户没说的要求）；priority 可选。若新任务必须先用到其他任务产物，dependsOn 填已有任务 id。先创建上游会返回新 id，后续调用可用它作为 dependsOn。',
    '- 一句话包含多个独立交付 → 多次 create，并合理设置 dependsOn 让无依赖的分支并行。',
    '- 不确定是微调还是新任务时：若原话明显指先前讨论的工作，优先 update 到最近相关任务；只有明显独立的新内容才 create。不要丢话，不要为了显得忙而拆碎。',
    '约束：不要调用 codrive_ask、codrive_brief 或其他执行工具；不要向用户复述计划；不要自己完成任务。必须至少调用一次 codrive_dispatch。全部分派完成后只回复一句“已分派”。',
  ].join('\n');
}

function bigrams(text) {
  const s = String(text || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const out = new Set();
  for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2));
  return out;
}

/**
 * Deterministic safety net when the routing child cannot be started/finishes
 * without dispatching. It never invents content and only sends the raw text.
 */
export function heuristicRoute(rawText, lanes) {
  const raw = String(rawText || '').trim();
  const active = lanes.filter((l) => !['cancelled'].includes(l.status));
  if (!active.length) return { action: 'create', reason: '首条想法直接创建任务' };
  const explicitNew = /^(?:\s*)(?:新想法|新任务|另外|另外再|再加|再做一个|顺便|还有一个|新建|额外)/.test(raw);
  const explicitStop = /^(?:\s*)(?:停止|停下|取消|否决|先别做|不要做了|别做了|不做了)/.test(raw) && !/改用|但是|不过|改成/.test(raw);
  const words = bigrams(raw);
  const scored = active.map((lane) => {
    const title = bigrams(lane.title);
    const text = bigrams(lane.text);
    let score = 0;
    for (const w of words) {
      if (title.has(w)) score += 3;
      if (text.has(w)) score += 1;
    }
    return { lane, score };
  }).sort((a, b) => b.score - a.score || new Date(b.lane.updatedAt || 0) - new Date(a.lane.updatedAt || 0));
  const best = scored[0];
  if (explicitStop) return { action: 'veto', targetLaneId: best.lane.id, reason: '识别到明确的停止/否决表达' };
  if (explicitNew) return { action: 'create', reason: '识别到新想法标记' };
  const live = active.filter((l) => l.status === 'running' || l.status === 'parked' || l.status === 'ready');
  if (live.length === 1) return { action: 'update', targetLaneId: live[0].id, reason: '当前仅有一个进行中的想法，按补充/修正送达' };
  if (best && best.score >= 2) return { action: 'update', targetLaneId: best.lane.id, reason: '原话与该任务的主题高度相关' };
  return { action: 'create', reason: '未找到明确对应的已有任务，按新想法创建' };
}
