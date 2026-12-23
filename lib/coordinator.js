// Pure prompt construction and deterministic fallback routing for co-drive.
// Runtime side effects (starting/steering/interrupting official DSH Agents)
// live in index.js; keeping wording and fallback here makes them testable.
import { basename } from 'node:path';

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

export function workerPrompt(lane, workspace, state) {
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
    '- 你是执行子会话：只依据本任务切片、验收条件和之后收到的修订推进；不要把局部推断当作用户总需求，不读取或改写全局简报，不替用户拍板，也不得修改放行策略。',
    '- 主会话负责理解用户原话并通知你受影响的任务。需要用户决定或需求可能越出本任务范围时，用 codrive_lane action=checkpoint 在 open 里写清并结束本轮，由主会话统一澄清。',
    '- 只用当前工作区内的文件与权限；不要操作其他工作区。',
    '- 不把常规实现问题抛给用户。只有用户的偏好/方向确实无法推导，或外部设置真正阻挡进程时，才用 codrive_ask 提出一个清晰选择并附推荐。',
    '- 如果任务因其他任务尚未产出而无法继续，请如实说明阻碍并结束本轮；共驾台会负责唤醒或调度。',
    '- 完成时用简短段落汇报：做了什么、对应哪个验收条件、实际验证结果、遗留风险或下一步。你的汇报先标记为“待验收”，不能自己宣布已通过。',
    '- 长任务请在阶段转换、重要发现或上下文开始变长时，用 codrive_lane action=checkpoint 保存有界交接点：summary 写已完成与当前状态；verified 只写实际跑过的检查及结果；open 写未决问题/风险；next 写下一步。原始用户话始终是权威，摘要不能改写它。',
    '- 如果当前上下文已经很长、继续硬撑会降低质量，先写最新交接点，再调用 codrive_lane action=relay。插件会真正中断你并由全新执行者从原始想法、交接点和之后的用户指示接着做；不要用 relay 冒充任务完成。',
  ].filter(Boolean).join('\n');
}

export function updateMessage(lane, rawText) {
  return [
    `【共驾台 · 用户最新指示｜原话，优先级高于先前说明】`,
    rawText,
    '',
    '这是用户对当前想法的补充、修改或覆盖。请立即以这条原话为准调整已有工作；如果与之前产出冲突，修正并重新验证受影响部分。继续自主推进，不要只回复收到。',
  ].join('\n');
}

export function resumeMessage(lane, pendingUpdates = []) {
  const latest = pendingUpdates.length
    ? ['', '尚未送达的更新：', ...pendingUpdates.map((u) => `- ${u.text}`)].join('\n')
    : '';
  return `【共驾台】用户已恢复任务「${lane.title}」${lane.id}。请从中断处继续推进并完成验证。${latest}`;
}

/**
 * The raw words go only to the one main session. It is the only model that
 * owns the whole-user-intent view and therefore the only one allowed to
 * decide which living-spec requirements must change and which workers hear it.
 */
export function mainRoutingPrompt(utterance, workspace, collab, coreState) {
  const area = basename(workspace.path || '') || workspace.path;
  const pending = coreState.lanes.filter((l) => !['done', 'cancelled'].includes(l.status));
  const laneLines = pending.length
    ? pending.map((l) => `- ${l.id}「${l.title}」${l.status}；设计 ${l.specVersion || '旧版'}；需求 ${(l.requirementIds || []).join('、') || '未绑定'}；交付 ${l.verificationStatus || 'pending'}${l.checkpoint ? `；阶段：${clip(l.checkpoint.summary.replace(/\s+/g, ' '), 180)}` : ''}；自报结果：${clip((l.lastOutput || '').replace(/\s+/g, ' '), 240) || '（暂无）'}`).join('\n')
    : '（还没有任务）';
  return [
    `【共驾台 · 用户新原话｜只交给工作区「${area}」的唯一主会话】`,
    `原话编号：${utterance.id}（原文永久保存，不可改写）`,
    '<<<',
    utterance.text,
    '>>>',
    '',
    `当前设计：${collab.currentSpecId || '尚无，请先形成首版'}。你是唯一理解用户总需求并负责协调的主会话；执行子会话仅收到任务切片，不会看到这条原话全文或全局设计。`,
    '第一动作必须是先给用户一条立即可见的简短回复（不是工具调用）：说明已收到，并用一两句汇报当前状态——已完成什么、正在做什么、卡在哪，以及下一步由谁做（例如「已收到。我先核对旧任务状态，随后分派修复」，若任务已分派则直接说已分派给谁）。不要等读取、保存、分派或旧任务结束才开口；看不到你的状态，用户就不知道你在修什么。',
    '发出回执后，请继续自主完成下面闭环，不能只回复收到：',
    `1) 理解原话是补充、纠错、撤回、改变方向还是新需求。先检索需要的历史（codrive_history）并读取当前设计（codrive_spec read），由你判断语义；写错字与撤回都追加新原话，不得修改旧原话。`,
    `2) 用 codrive_spec action=save 保存一版完整的新设计（父基线 parentVersion=${collab.currentSpecId || 'null'}）。只写你真正理解的内容；推测单列为 assumptions，未定列 unknowns。明确要求/约束要有稳定 id、验收条件并引用 ${utterance.id} 等原话来源；撤回写 status:"removed" 或直接省略（自动留墓碑）。局部改动也要从上一版复制未改内容。`,
    '3) 对照工具返回的 diff 与现有任务：只把受影响的新任务切片发给对应执行者（codrive_dispatch create/update/veto/priority），每个 create 必须绑定刚保存的 specVersion，写清 requirementIds/brief/acceptance。旧任务未受影响就别打扰；范围变了旧验收即失效，需重新验证。',
    `4) 每次分派都用 codrive_dispatch 记录本原话 ${utterance.id} 的回执。只有原话的歧义会实际改变交付方向、范围或成本，而且无法从原话和上下文作出合理默认时，才用 codrive_ask 提一个最小问题并用 codrive_dispatch action=clarify 记录；普通错别字、口语、低信息量的偏好或可由你验证的细节不要打断用户。`,
    '5) 你是管家，不是亲自干活的大员工：只做理解需求、更新设计、codrive_dispatch 分派和验收。绝不要亲自修改项目代码、配置或文档，也不要亲自做配色、排查、长实现等子任务或运行长时间命令。遇到任何实现或修复（包括你发现的子任务缺陷），必须 codrive_dispatch 给执行者；没有合适任务就新建修复任务。收到原话后只做回执、理解、保存设计、分派；派完立即结束本轮，不等子任务完成、不轮询、不调用长时间命令或 sleep。用户可以连续发来新原话，每条都先回执再立即增量分派，不要让他们等执行者。新原话到来时主会话上一轮协调会被停止，由你根据最新目标自行判断复用现有未完成任务还是新建；不要把先前被取消的协调当成完成，也不要取消仍在独立工作的后台子任务，除非最新原话或设计变更确实需要停下它。按最新活设计重新核对依赖、范围和验收后再分派。子任务运行进度由宿主事件实时展示，不需要你守着。',
    '6) 子任务完成时宿主会单独唤醒你做验收。只有到了最终集成这一步，才可由你亲自动手；未到该步不得以“验收”或“顺手修”为理由亲自实现。凡所有子任务都通过，宿主会直接把最终集成验证交给你在主会话处理，不再创建「总控集成」执行任务，也不占任何并发名额。你应直接对照原始需求实际检查、验收并交付，不要把验收再派给另一个子任务；最终集成中实际运行检查、修复集成缺陷时，同样先报当前状态和进度，并提交真实证据。',
    '7) 默认由你自行闭环：不要把活设计、简报、确认表或验收清单交给用户维护，也不要要求用户确认你已经能自行判断的细节。具体内部实现由子 Agent 决策；只有用户方向/外部阻塞确实无法推导才打扰。用户只需看到简洁进度、回答少数关键问题、收到结果。',
    '',
    '当前任务（不是你的上下文记忆替代品，操作前以工具最新结果为准）：',
    laneLines,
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
    lines.push(`- ${lane.id}｜P${lane.priority}｜${lane.status}${wait}${deps}${output}${error}${updates}${checkpoint}｜标题：${lane.title}｜原始想法：${clip(lane.text, 360)}`);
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
    '- 用户在补充、修改、纠正原想法 → action:"update"，targetLaneId 填最匹配的已有任务。共驾台会把用户原话直接送给那个 Agent，不要自己改写原话。',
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
