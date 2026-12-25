
# dsh-codrive 修改地图（v0.35.0）

> v0.35.0 增量（2026-12-24）：`package.json` 升为 **0.35.0**；先读下方「v0.35.0：子任务真正取消」的取消状态机、意图匹配、宿主原语、界面与验证地图。v0.34.3 的原话入账/分派、v0.34.2 的复用归档、v0.34.0 的主会话项目经理制与不抬升契约继续有效。下文旧版本的测试数、版本号与行号是历史记录，不作当前基线。

## 费用治理第七批：受管员工成功外层 run_code 的大输出先存后投影（2026-12-25，本地确定性验证通过；尚未重载）

- **为什么做（原始日志，不是发票）。** l-13/l-14 各 36 次调用；前 35 条成功工具结果都是单文本块，分别合计 248,694 / 178,980 字符，单条最大 22,094 / 18,144。大结果直接变成下一步 uncached 新增，再作为后续每步的 cached 前缀；已有软纪律仍各跑了 36 步。离线模拟显示只压回显可能明显降绝对费用，但不保证综合单价达标。
- **纯函数与存档（`lib/tool-output.js`）。** `DEFAULT_TOOL_OUTPUT_INLINE_CHARS=8000`，范围 `MIN_INLINE_CHARS=256` 至 `MAX_INLINE_CHARS=20000`。`normalizeToolOutputInlineChars(value)` 对 undefined/null 取默认，非法抛 RangeError。`projectToolOutputText(text,{path,maxInlineChars})` 不超限或非字符串返回 null；超限必须有 path，头取 `ceil(limit*.6)`、尾取剩余额度，`headSlice/tailSlice` 不拆 UTF-16 代理对，返回 `{text,path,totalChars,inlineChars,omittedChars}`；纯文本省略数加内联数（可能少一个高代理位边界字符）守恒。`formatToolOutputNotice` 是带全文路径、总数、省略数、成功执行/按需读/不要重跑的中文提示；长路径夹具通知 233 字符。`createToolOutputArchive({root,maxInlineChars})` 的 `store(text)` 对不超限返回 null（不建目录）；超限先 `mkdirSync(root,{recursive:true})`，再用 `writeFileSync(join(root,randomUUID()+'.txt'),text,{encoding:'utf8',flag:'wx'})` 完整落盘，后返回预览。无自动清理、无脱敏、无去重；不要把 `.txt` 当 git 产物。写/建目录抛错由接线捕获保原结果，fail-open。
- **宿主接线（`index.js:attachWorkerToolOutputProjection`）。** 宿主安装包 `@deepseek-ai/dsh-tools` 的公开契约：`ctx.on('tools/post-execute', async (exec,result,next)=>PostToolDecision)`，可 await next 后改模型内容。注册与既有 live 钩子同在 `typeof ctx.on==='function'` 分支，`apply` 的 `costStateRoot=configRoot||defaultStateRoot()`；默认 archive 根 `join(costStateRoot,'cost-control','tool-outputs')`，由 `normalizeToolOutputInlineChars(config.toolOutputInlineChars)` 定阈值。`config.toolOutputProjection===false` 不安装；非法配置 catch 后 warn『大输出投影未安装，保留原工具结果』并保持原能力。钩子 `{prepend:true}` 先 await next，只有 `decision.kind==='accept'` 且 `!Object.hasOwn(decision,'value')` 才可能换 `content`；保留 additionalContexts/metadata 等用对象展开，不修改原 decision/result/参数。仅 `prefs.enabled===true`、`exec.parent===undefined`、`exec.name==='run_code'`、`result.isError!==true`、调用者非暂停、`identifyIn(ctx,store,journal,workspaceForAgent(ctx,exec.agent),sessionId,{bind:false})` 为 worker 且 `lane.status==='running'`，且 `!isSessionPaused(ctx,ident.lane.rootSessionId)` 才处理（暂停以根会话为准，不能只查员工自己的 id）。sessionId 从 `exec.agent.id`，无则 `agent.session.header.id`。取 `decision.content??result.content`，非空且每块 `type==='text'` 且 text 为字符串，合并全文 `archive.store(...)`；命中则 `{...decision,content:[{type:'text',text:archived.text}]}`，未命中/异常返回原 decision。失败/取消反馈、嵌套 PTC、主会话、其他工具、结构化 value、混合图片、未绑定/空闲/暂停均不碰；没有改状态机、预算、模型、effort、UI 或宿主源码。
- **经济性（模型估算，不能说已省到）。** `.research/cost-phase7-prefix-study.py` / `cost-phase7-cap-check.py` 用真实原始 usage 的前缀增量守恒模拟，新增回显 token 按保留字符比例近似，通知按 100/180/233/250 tokens 做敏感性区间，未模拟额外取回中段的轮次。基线本地非峰估算 l-13 ¥0.288900 / 3,081,647 tokens ≈ ¥9.375/亿，l-14 ¥0.251744 / 3,009,358 ≈ ¥8.365/亿。默认 8,000：命中13/11次，通知233 tokens 时新估约 ¥0.253165/¥0.220292，单价约 ¥8.830/¥7.851，绝对降约12.4%/12.5%；区间绝对约12.3–13.4%。6,000命中19/14次，绝对降约16.7–18.2%，单价约8.89–8.91/8.02–8.06；3,000绝对省更多但 l-14 单价可能略高于基线，不做默认。默认取8,000是为保留更多原始证据、预测单价略优；真实效果以重载后启用员工的任务和供应商后续账单为准，仍不宣称¥5–6/亿或到极限。
- **验证地图与边界。** `package.json` check 已纳入新模块。`test/tool-output.test.mjs` 四项：默认8000及阈值验证；小文本和不超限返回 null、超限首尾/省略/通知/缺path；UTF-16 代理对边界；archive 嵌套懒建、原文 UTF-8 精确、独立 UUID、坏根抛错。`test/orchestration.test.mjs` 的 `large successful worker run_code result is archived...` 通过真实 plugin apply/首次激活/宿主钩子决定链，8807 字符含 emoji 的输出被投影一次、全文逐字节读回、模型只见首尾+通知、result及附加 contexts原样、状态仍 running；随后逐项断言小结果/主会话/其他工具/嵌套/错误/结构化value/混合图片/未绑定/根会话暂停全部原样且不多存文件。`large-output projection can be rolled back...` 验证关闭无钩子、非法阈值 fail-open、合法自定义阈值可装。最终 `npm run check` exit0；定向 `node --test test/tool-output.test.mjs test/orchestration.test.mjs` **42 pass**；全量 `npm test` **217 pass / 0 fail / 0 skip**（`.research/cost-phase7-check.log`、`cost-phase7-targeted.log`、`cost-phase7-all-test.log`）；无 UI 改动，未跑 ui-smoke。全部是本地确定性验证，无付费模型/供应商接口/重载/commit/push；运行宿主仍只含第五批。未实测官方 spill 叠加顺序、其他工具输出、真实模型为读回存档增加多少调用，因此这只是减热历史昂贵回显的候选，不是达标记功。明文存档在状态目录持久存在，回滚开关不删除已写文件；部署前要考虑本机磁盘占用和日志隐私。


## 费用治理第六批：本轮用量 75% 的单飞收敛提醒（2026-12-25，本地确定性验证通过；尚未重载）

- **为什么是这个点。** 只读真实账本 l-13/l-14 各 36 行：第 30 次分别累计 2,283,461 / 2,294,365 tokens 达本轮 3,000,000 的 75%，但此后各有 6 次调用，分别再计 798,186 / 714,993 tokens，按本地估算约 ¥0.064506 / ¥0.042683。是可能的尾部节省空间，不是已实现金额；二者是探索型审计、未交付，不是正常功能单价样本。
- **纯函数（`lib/cost-control.js`）。** `BUDGET_CONVERGE_RATIO=0.75`；`budgetRunway({policy,lane,run,grants,now,ratio})` 不读写磁盘、不调用模型：用 `effectiveBudget` 取本轮 runTokens/steps/toolCalls/wallMs 上限，`used>=ratio*limit && used<=limit` 的项中选 `used/limit` 最大者，返回 `{kind,used,limit,runCount,at,ratio}`；未启用、低于窗口或越界返回 null。只做提醒判定，不得替代 `evaluateBudget` 的硬裁决；未改变 `DEFAULT_COST_POLICY`。任务级上限仍由原 `checkLane/evaluateBudget` 处理；`grants` 必须传当前 lane 的 `state.grants[lane.id]`，否则会拿旧上限误提醒。
- **插件接线（`index.js`）。** `COST_BUDGET_NOTICES` 为每 ctx 的进程内 Set。`observeSessionEvent` 把真实事件 `sessionId` 传给 `checkWorkerBudget(ctx,info,sessionId)`（运行身份对象本身没有 sessionId，不能用 `info.sessionId` 找 liveAgent）。原 `checkLane` 越界直接走 `stopLaneForBudget` 返回；未越界才 `maybeNoticeWorkerBudget(ctx,rt,info,lane,sessionId)`：暂停检查→`budgetRunway(policy, grants, runStats)`→按 `lane.id:runCount` 去重→`liveAgent` 真实 running 且可 steer→`coordinationMessage(text,'codrive-budget-notice',...)`。不回退到 followup、不唤醒/激活/新增模型调用、不写状态/预算/完成；steer 同步抛错只记 warn 且不标记已提醒。重载会清空进程内去重集合，可能再投递一次，持久去重/零投递成本未做。
- **提醒契约。** role=user 的冻结 notice，内容为本地已观测用量百分比、未到硬边界/不是完成、停止新增探索和整段输出、优先必要验证、`codrive_lane action:"checkpoint"`、安全则收尾、资料留文件与质量证据不降。约 250 字符，发送本身占后续输入；没有改写工具输出、没有禁模型思考、没有关自动复审或削减上下文/资源/验收，所以不能据此宣称费用目标达标。
- **验证地图。** `test/cost-governance.test.mjs` 的 `budget runway warns once...` 覆盖关闭/低于75%/等于上限/越界返回 null/最高比例/工具步骤墙钟/授权抬高上限/默认未变。`test/orchestration.test.mjs` 的 `cost governance runtime: a running worker gets one 75% convergence steer...` 是真实 apply+RPC+事件流离线夹具：2,250,000/3,000,000 单次 steer 且 running、下一次小用量不重复、主会话及 idle 不收、3,050,002 硬停、追加 2,000,000 后新轮 3,000,000/5,000,000 不提醒，3,800,000/5,000,000 才第二次；无额外 activation。定向 `node --test test/cost-governance.test.mjs test/orchestration.test.mjs` 50 pass；全量 `npm test` **211 pass/0 fail/0 skip**，`npm run check` exit0（`.research/cost-phase6-*.log`）。`.research/cost-phase6-runway-analysis.mjs` 只读真实账本计算尾段暴露，不是发票；未调用付费模型、未重载、未 commit/push。

## 费用治理第五批：常驻提示不再带易变版本号/状态（2026-12-25，确定性测试通过；已重载，启用共驾台后的会话与真实账单待复核）

- **因果证据（只读原始日志，不是供应商发票）。** 当前主会话 raw 的 `user/message`、`source.kind==="runtime-context"` 共 35 条 / 51,811 字符，其中 30 条旧修订号变化各追入 1,588 字符，共 47,640 字符；数对仅隔 3–4 秒，之后每步重放。另有 4 条 840 字符为宿主环境/GUI 地址变化，1 条 811 为初始提示；不要把宿主变化也算作本插件缺陷。旧主会话 174 条 / 299,128 字符、161 条含共驾台内容 / 287,328 字符属于历史，旧版提示体积不同，只能说明同源重复，不能直接折现。
- **主会话常驻文本。** `index.js` 的 `renderMainContext(workspace)` 只依赖工作区路径和固定四条职责，不含 `core.version`/`c.version`/计数/时间/状态；`apply` 的 `ctx.systemPrompt.context` 直接调用它，启用期间必须 byte-stable。新增动态状态不要塞回此处；应走持久 state、工具回执、实时 UI/RPC。旧版“短修订号指向器”已被证伪并移除。
- **员工常驻文本。** `index.js` 的 `scopedWorkerAnchor(lane)` 只含稳定 lane 编号/标题与定位说明；`ident.role==="worker"` 的常驻上下文只调用它，不随 `running/done` 改写。`scopedWorkerStatus(lane)` 只供 `codrive_lane action:"list"` 工具按需读取动态状态；启动/复用 `workerPrompt` 仍含完整任务切片和自己的证据。不得为了缓存删掉用户原话、验收、工具 schema 或员工权限。
- **验证地图与边界。** `test/host.test.mjs` 的 byte-stable 回归锁：无修订号、初始/重复读取 `===`、真实 set_goal/add/spec save 后系统提示与重读仍全等、资料仍可读。`test/orchestration.test.mjs` 锁员工 running→done 常驻提示全等而动态工具结果反映状态。`npm run check` 通过；`npm test` **209 通过 / 0 失败 / 0 跳过**（`.research/cost-phase5-all-test.log`），定向 `.research/cost-phase5-host-test.log`。没有新增付费调用。发布后 20:30 已成功重载（新主进程 29252 / 宿主进程 20448 / GUI 端口 63635）；但当前开发会话共驾台关闭，后续 raw 只见宿主环境快照，不能据此确认启用会话里的插件常驻文本已稳定，最终是否省到目标仍须启用后 raw 与供应商后续实付、功能/质量回归验证。旧日志副本不删不改。

## 费用治理第四批：模型可见负载索引化（2026-12-25，账单待复测）

- **实际停因与证据。** l-13/l-14 的终态是 `parked + parkReason:"budget" + budgetStop.kind:"runTokens"`，各约 36 次调用、没有源码交付；不是用户停止。本地账本只可作估算，不能把 worker 烧掉预算写成成果。
- **实现（`index.js`）。** `scopedWorkerStatus(lane)` 是运行期员工的短指针；`briefToolText(state,{full,includeDrafts,includeRetired})` 对超过 `BRIEF_AUTO_DIGEST_CHARS=12000` 的只读简报用 `renderDigest` 索引，显式 `full:true`/草稿/已移除审计保留全文；`codrive_brief read` 与主会话 `codrive_lane list` 使用它，队列报告不变。workers 的 `codrive_lane list` 返回状态指针；显式 `codrive_brief read` 仍返回 `scopedWorkerText`。`briefParameters.full` 是唯一新增字段，schema 总字符预算 `<8600` 保持。
- **验证与边界。** `test/host.test.mjs` 的 'large brief reads default to compact index; explicit full returns complete details' 用9条已确认长笔记/摘要测默认索引与 `full:true` 无损全文；既有 orchestration 真实 apply 验证 workers 只获切片。当前状态实测 39,462→2,430 字符，worker 自动注入 l-13 1,857→119 / l-14 2,010→118；初始 workerPrompt 仍完整 4,733/4,360。`npm run check`、`npm test` **209/0/0**（`.research/cost-phase4-test.log`）。无新增付费基准调用、无供应商测量结论；绝对费用/综合单价及“极限”仍须真实账单继续验证。

## 费用保护第一批（2026-12-25，待真实账单验证；保留 v0.35.0 r-38 在途修改）

- **实账与边界。** 供应商截图口径见 README/CHANGELOG：12/24 约 ¥9.1855/亿、12/16 约 ¥5.3184/亿，属于整账号，不是单插件发票。本地账本和原始 usage 只用于归因。12/24 共驾台四会话估算约 USD 2.7572；高成本份额是未缓存 input（约 42.4% 费用）与 output（32.7%），cacheRead 占 token 95% 以上但费用 24.9%。`compress` 后紧随下一调用的额外估算约 USD 0.068/日，是已量化的小止损，不代表 ¥5–6/亿目标完成。
- **策略与守卫（`lib/context-policy.js`、`lib/primary-policy.js`、`index.js`）。** `PREFIX_REWRITING_TOOLS` 仅含 `compress`；`prefixRewriteGuardMessage(name)` 返回具体中文拒绝，`WORKER_COST_RULE` / `REUSE_COST_REMINDER` 是固定执行纪律。`createPrimaryToolGuard({prefs,locate,paused,protectPromptCache})` 在旧主会话协调工具拒绝对 `compress` 也拒：只对 prefs.enabled、未暂停且 role main/worker 的调用者生效，readonly/unbound 放行，其它工具不变，查角色异常 fail-open。`decompress` 不在名单：原始记录紧随其后的 30 调用 cacheRead 2,531,840、output 8,240、估算 USD 0.0164，没有未缓存激增，旧折叠上下文可取回证据。`apply` 默认 `protectPromptCache:config.protectPromptCache!==false`；显式 false 只回滚新硬守卫，固定提示仍在，完整回滚恢复备份文件。
- **提示与验证纪律（`lib/coordinator.js`）。** `workerPrompt` 固定尾追加 `WORKER_COST_RULE`，`reuseMessage` 追加 `REUSE_COST_REMINDER`；不改变原任务/验收/原模型/effort。完整产物落文件按需读、精炼短指针但保留逐项证据和数字；开发阶段最小定向检查，同一失败且工作区未改不原样重跑，最终交付前/新改动后仍完整验证受影响范围；宿主建议压缩时 checkpoint→relay。未改 `renderMainContext`，未启用 `lib/cost-guard.js` l-11 半成品。
- **验证地图。** `package.json` check 纳入新模块；`test/context-policy.test.mjs` 覆盖只硬禁 compress、保留 decompress、主/员工、只读/未绑定/停用/暂停、回滚、角色异常 fail-open、官方注册、固定提示与旧验收保留。`test/orchestration.test.mjs` 末尾用真实 `apply` guard 验证主与员工 compress 被拒、工作工具/decompress/只读与显式回滚保留。聚焦 34/34（见 `.research/cost-phase1-integration-test.log`）；最终全量 `npm test` **189 通过 / 0 失败 / 0 跳过**，日志 `.research/cost-phase1-final-test.log`。无 UI 改动，本轮未跑 ui-smoke；未重载线上、未调用付费模型、无 commit/push。详细实测与节省下界见 `.research/cost-phase1-report.md`，其中 `.research` 不提交。

## 费用治理第二批：分账、硬边界、受控路由、验证门（2026-12-25，保留 r-38 在途改动）

- **入口/接线（`index.js`）。** 顶部 COST_CONTROLS/COST_RUNTIME WeakMap；`apply` 创建 `createCostControl({root:configRoot||defaultStateRoot()})` 与 verify gate，订阅 `session/event`→`observeSessionEvent`；`noteRuntimeSession` 把 worker/auxiliary 的 child session 绑定到 workspace/lane/runCount/trigger。`startLane` 校验显式 route 的提供方能力并传 `agentOptions`，成功后记观测归属；`deliverLaneUpdate`/`resumeLaneWork`/dispatch warm reuse 递增 runCount 后同步更新归属，避免新轮用量误记旧轮。`auxiliaryHooks` 交给 `requestInputReview/requestPlanReview` 的 beforeCall/afterCall；`onInboxInserted` 后台计划审校经 `cost.once(auxKey)`。`stopLaneForBudget` 每次自动写 guard checkpoint、park budgetStop、interrupt；`newLaneInput` 取 role/route/contextMode；dispatch create/reuse 与 RPC lane_budget 是入口。
- **成本/路由/角色/验证模块。** `lib/cost-control.js`：DEFAULT_COST_POLICY、normalizeUsage、normalizeGrant/addBudgetGrant、effectiveBudget/evaluateBudget、createCostControl（持久分账、grant、reserveAux/settleAux/releaseAux、once/auxKey、setPreset、summary）。`lib/task-routing.js`：resolveRoute/validatePresetName/agentOptionsForRoute/chooseContextMode。`lib/worker-roles.js`：ROLE_TEMPLATES v1。`lib/verify-gate.js`：fingerprintSource/dependencyFingerprint/environmentFingerprint/createVerifyGate/formatGateResult。`lib/coordinator.js`：workerPrompt 先角色+固定协作规则再动态切片；resumeMessage 带 checkpoint；main/router 提示 role/route/contextMode。`lib/core.js`：lane 默认 role/route/contextMode/budgetStop，claim/archival/patch/resume 约束。
- **RPC/工具/界面。** `state.costGovernance` 含本机 totals/byRole/byLane/auxiliary/routePresets；RPC `cost_trace`（认证 sessionId 不能作员工过滤，用 agentSessionId）、`set_cost_policy`、`lane_budget`、`set_route_preset`、`delete_route_preset`；`lane_resume` 对 budget park 返回 `BUDGET_EXHAUSTED`。`codrive_dispatch` schema 加 role/contextMode/route；`codrive_verify` schema 加 command/cwd/force，执行失败不发验收。`client.js` FlowTab：`cost-governance` 摘要、lane-governance 信息、`lane-budget-stop-*` 警示、`budget-resume-*` 按钮调用 lane_budget。
- **验证地图。** `test/cost-governance.test.mjs` 纯模块：usage、边界、grant、aux 预留/settle/并发 singleflight/失败不缓存、路由/preset/角色、稳定前缀、verify 真命令缓存/失效/失败仍失败。`test/orchestration.test.mjs` 末尾 6 项集成：真实插件 usage 归因→runTokens 熔断→grant 保留旧用量与新轮归属/重复工具熔断；显式路由/provider options/preset；不支持能力可见失败；warm 冲突/fresh 有界交接；verify 失败不验收/成功缓存；native inbox 辅助审校一次运行、同键 saved、日预算挡住新调用但原话保留且失败不缓存。宿主注册测试同步扩展参数字段、schema 预算仍低于 8600。最终 `npm run check` 通过、`npm test` **205/0/0**（`.research/cost-phase2-final-test.log`）；`npm run ui-smoke` 通过但未注入新预算控件专门夹具，不冒称新按钮浏览器点击实测。未付费调用/未重载/未在线验供应商 ¥5–6/亿；事件观测熔断可能让当前正在生成的回复越界，墙钟也是下一次观测才判，不代替供应商账户硬限。详见 `.research/cost-phase2-report.md`。


## v0.35.0：子任务真正取消（r-38，兼容 r-27/r-33/r-35/r-37）

- **可核对的真实宿主原语（`index.js:cancelLaneNow`）。** 只把目标任务自己的 `ownerSessionId` 交给宿主 `ctx.subagents.interrupt(ownerSessionId, { kind: 'user' })`；不按标题猜会话 id，不对主会话、已完成或无关任务调用。核对安装态 `@deepseek-ai/dsh-subagent/lib/types/manager.js:154` 的 `interrupt(targetSessionId, authority)`：本地激活走 `activation.handle.agent.cancel({kind}, {keepInbox:true})`，远端控制走 `activation.controller.abort({kind})`；`user` 是公开的 authority。原语返回 `void` 且对不存在/关闭中的激活可能无操作，所以「调用未抛错」不等于员工已停。插件随后观察真实 `agents.get(ownerId).status` 的 `idle`／注销并保留 `subagent/end` 兜底；只有观察到结算才确认。宿主拒绝或等待超时记录真实 `lastError`，保持可重试，不假报成功。
- **取消状态机（`lib/core.js`）。** 新 `requestLaneCancel` 只允许活跃/暂停/已失败任务进入 `cancelling`，保存 `cancelReason` 与 `cancellation:{state:'pending'|'failed'|'confirmed',reason,source,requestedAt,attempts,ownerName,ownerSessionId,error,...}`；`failLaneCancel` 只更新同一尝试的错误且保留重试入口；`confirmLaneCancel` 只从 `cancelling` 一次性落 `status:'cancelled'`、`resultStatus:'cancelled'`、确认人/时间/宿主 stopReason。`running/done` 的成功或迟到汇报不能覆盖 `cancelling/cancelled`；`cancelled` 是独立终态，不是 completed/failed 的标签。`veto` 仅作兼容入口，同样请求取消；主会话没有任何自动取消调用。
- **两条触发路径共用 `cancelLaneNow`。** 自动：`index.js:onInboxInserted` 在原始人类消息已由宿主收下、入账之后只读解释它并尝试结束唯一匹配员工；不 remove/steer/followup/cancel/改写主会话消息，暂停时不触发。手动：`POST /codrive/api/lane_cancel`（兼容 `lane_veto`）带任务 id 与可选原因；任务卡有取消按钮、原因输入、确认、失败重试。`codrive_dispatch action:'veto'` 也走真实取消。返回的 RPC `cancel:{ok,queued,already,error}` 是请求结果，`ok+queued` 仅表示已调用宿主、仍等确认；失败时 `ok:false`。
- **保守识别与匹配（`lib/cancel-intent.js`）。** `detectCancelIntent(raw)` 只识别明确的结束/已解决语义；疑问、否定（尚未解决/没解决）、假设、转述、元讨论不触发。`matchCancelTarget(intent, lanes)` 只考虑 `work` 且 `running/ready/parked` 的活跃任务；按标题/说明/原话/更新中的相关词与标识打分，唯一命中才自动取消。泛称只有唯一活跃任务时才有确定指代；多个候选即歧义，不猜最像的。指向主会话、停止所有、无相关匹配或模糊建议确认时仅 `noteCancelNotice` 记可追溯事件，不调用中断。`test/cancel-intent.test.mjs` 覆盖这些边界。没有实时模型推理，使用的是确定性词义与任务匹配。
- **返工后的识别顺序与作用域（`detectCancelIntent`／`matchCancelTarget`）。** `sentences` 按句末标点保留完整句子，`CONDITIONAL` 检出的条件作用域覆盖该句后续所有逗号分句，条件里的假设不会被后句停止动词提升为自动取消；继续守卫（继续／保留／先别停／不要停等）优先于已解决字面。每个非条件分句先屏蔽明确转述或带主语的报告（员工／执行者／客服／第三方的结论），再判能力否定、失败、未完成、未验证、不确定、猜测等撤回信号；`无法解决／不能解决／还不能算解决／但有问题／请继续验证` 等都不能由末字“解决”误配。`日志显示／据说` 属非用户结论不触发；`已经好了／已经没有了／处理完成` 仍是正例。`PRIMARY_TARGET` 在清理时间指代前检查整个引用和规范化引用，`主会话的问题` 不会因为残留“问题”匹配员工；泛称英文 `bug/issue` 需要候选确有该证据。匹配只取有引用覆盖的候选：短泛称有修复含义时，标题须有明确修复动词（含 `解决`）；长引用须分数够或完整规范化引用出现，任意单个英文 token 不能代替缺失的中文主题覆盖；弱泛词候选不参与“最高分并列”，不能阻塞更精确的真实修复。`test/cancel-intent.test.mjs` 以回归原句表与正反例锁定这些边界。
- **不复活与回收名额。** `onSubagentFinished` 对 `cancelling` 优先结算为取消，即使宿主给的是完成也不落 done；其它迟到事件、`patchLane`/追加更新、恢复与调度泵遇到 `cancelling/cancelled` 拒绝启动或续派；取消释放名额后仍调用调度泵接纳其它排队任务。`reuse`/新分派不把取消 lane 变回可用员工；`verify` 不会把已取消任务验收通过；对取消中/已取消的退回请求也直接答复无需验收。已取消任务的旧输出只作取消前历史，不成为交付证据。`lib/queue.js:explainLanes` 的 cancelled 分支读取 `lane.cancellation?.reason || lane.cancelReason`，不再读取无人写入的旧 `cancelRequest`。
- **界面与投影（`client.js`、`lib/continuity.js`、`index.js:state`）。** 活跃卡「取消任务」→填写可选原因→确认；请求中/失败/确认各自显示，不把失败称已取消。确认后卡、任务台摘要、进度、跨项目任务都显示「已取消 · 已停止」、原因、已停止员工名称与宿主会话 id、确认信息；取消中与终态无 `.cdv-live` 及旋转/脉冲动画。`state.lanes[].live` 仅对 `running` 计算，取消后即使旧活动快照仍在也不下发 live。`continuity.projectRow` 计数新增 `cancelled`，行保留安全取消明细；queue 解释/回执与 UI 标签统一取消/停止（不再用否决或叫停）。全部来自磁盘投影，刷新/重开保持。
- **验证地图（2026-12-24，最终返工版）。** `package.json` scripts.check 加入 `lib/cancel-intent.js`；全量 `npm test` **181 项通过 / 0 失败 / 0 跳过**。`test/cancel-intent.test.mjs` 共 8 项覆盖识别、否定／未完成／条件／继续守卫、猜测、转述、主会话属格、唯一匹配与歧义、弱泛词与中英混排。`test/orchestration.test.mjs` 的 6 项 v0.35.0 回归覆盖逐字原话经 native `agent/inbox/inserted` → `interrupt` → 等确认 → 迟到汇报不复活、27 条防护原句零中断且原对象仍在正常收件箱、文档／签名／真实修复并存只停真实修复员工、延迟 `startActivation` 返回的 child 被取消捕获并真实中断、手动拒绝两次→第三次成功→重复取消幂等→真实结算、歧义／无关／主会话不误停与不抬升；防护用例断言运行中两条 lane 没有 `cancellation`，不再检查不存在的 `cancelRequestedAt`。`test/queue.test.mjs` 新增 1 项断言规范取消原因进入队列说明。`test/projects-center.test.mjs` 的显式统计含 `cancelled:0`。`scripts/ui-smoke.mjs` 在真实 React 19 + 无头 Edge 验证点击取消、原因输入、真实 DOM 终态/无动画、幂等、刷新保持、跨项目投影与明细，同时保留 v0.34/v0.35 既有 no-steer、计划复审、复用归档、任务台、跨项目、更新回归；远端模拟版 `SMOKE_LATEST='0.35.1'`。详细数字与边界见 README/CHANGELOG。
- **证据等级与限制。** 宿主中断入口与安装态实现已读核；自动化用真实插件 `apply`、HTTP RPC、真实 React/Edge 和忠实记录调用的确定性运行时替身，未冒称真实模型员工在线点停。真实主会话/员工端到端能力及热重载上线状态由主会话另行核对；本片段不修改 DSH 核心、不提交或重启宿主。

> 基线：2026-12-24，`package.json` 0.34.3，Node v26.15.0。当前行为只以本文件顶部「v0.34.3」及仍有效的「v0.34.2／v0.34.1／v0.34.0」为准；下方 v0.33.0、v0.32.0、v0.31.0、v0.30.0 及更早都是历史地图，行号与测试数字会漂移。**自动取消（v0.31.0）与优先抬升／插话／送达回执（v0.30–v0.33）均已被 v0.34.0 彻底移除，不能按旧地图恢复。**旧「发送前预审拦截、自动校订、选项签收」整条路径也早已退出 Enter 流程，旧数据只留追溯。

> v0.34.1 增量（2026-12-24）：`package.json` 已升为 **0.34.1**；最新 UI 交互地图是下方「v0.34.1：跨项目任务中心整体默认折叠」。v0.34.0 的主会话、员工与更新行为仍有效，历史小节中“当前版本 0.34.0／smoke 最新值 0.34.1／测试 144 项”等数字仅保留为那一版的记录。

> v0.34.2 增量（2026-12-24）：`package.json` 升为 **0.34.2**；顶部新增「v0.34.2：优先复用已有员工」是复用 API 与数据地图，也是 `PRIMARY_BLOCKED_TOOLS`／PTC 例外的当前口径。v0.34.1 的整中心折叠地图与 v0.34.0 的 no-steer、员工汇报、坏工具边界仍有效；历史小节的旧测试数字不作当前基线。

> v0.34.3 增量（2026-12-24）：`package.json` 升为 **0.34.3**；顶部新增「v0.34.3：真实原话自动入账，分派后员工自动启动」是原话采集、恢复、首次分派与调度恢复的当前地图。v0.34.2 的复用、归档和守卫口径仍有效；旧条目中的测试数字、smoke 远端版本号不作当前基线。

## v0.34.3：真实原话自动入账，分派后员工自动启动

- **实时入口与来源边界（`index.js`）。** 旧版 `onInboxInserted` 只登记计划复审，真实用户消息未进入 canonical journal。现在仍只在 `agent/inbox/inserted` 之后观察；若启用且来源是已绑定主会话的普通人类消息，先由 `captureNativeHuman` 调 `journal.addUtterance` 按宿主 `message.id` 幂等落盘，再镜像任务台。全新工作区只有尚无 primary 时才绑第一个真实顶层发话者；不会从别的会话或员工抢账。暂停只跳过复审，不跳过原话保存。`rawUserText` 只取文本块，不把 `source.kind=agent/tool/system` 归为用户。
- **只读补账（`lib/human-ledger.js`）。** `readHumanTranscript` 仅按绑定的 `primary.sessionId` 找宿主会话流（zstd 或明文，`sessionsRoot` 从 `apply` 的内部配置或 `DSH_HOME/sessions` 推导，也接受测试用的显式 `transcriptFile`，不是普通工具参数）。`humanTranscriptRows` 只接受 `type=user/message`、`role=user`、`source.kind=user` 且有非空文本的行；畸形行和超限行跳过。`planRecovery` 永不修改旧 raw 文本：只给无 `messageId` 的旧行按顺序与文本相似度至少 0.62 关联真实宿主 id，其余缺失行原样按序追加 `origin=transcript-backfill`、`hostSeq` 和宿主时间。`recoverHumanLedger` 用幂等 `linkUtterance/addUtterance` 写 journal，再 `store.syncUtterances` 镜像。`recoverLedger` 缓存 3 秒、调用方可 `force:true`；调用点是启动 30ms 后一次全量、带 `sourceUtteranceIds` 的 spec 保存、历史读取、状态查询和派发等工具入口，不是后台高频轮询。已有账本无需先存在；无宿主流或尚未写入时只让实时入口负责，不伪造记录。
- **写入字段与消费（`lib/journal.js`、`lib/core.js`）。** journal `utterance` 事件保留 `id/text/by/sessionId` 及可选来源元数据；`utterance_link` 仅补/修来源元数据且不改原文，同一 `messageId` 不同文本报冲突。`claimRpc` 仅在 `rpc-intake` 待成账的相同文本、相同会话上认领回执，不把一般历史或非人类行混入。`store.syncUtterances` 以 id 或消息 id 对齐镜像，保留既有 routing/状态。`codrive_dispatch` 成功后 `markRouted` 更新任务台状态、真实回执再在 journal 归约 `routed`；失败保留保持可重试。`create/reuse` 不再复用已消费原话，`update/veto/priority` 可在 `routed` 上原位追加管理动作，`clarify` 保持待用户澄清。`dispatchParameters`、工具说明与 coordinator 提示同步要求首次分派不再猜旧 id。
- **首次分派宽限（`index.js:codrive_dispatch`）。** `DISPATCH_LEDGER_GRACE_MS=350`、每 20ms 的 `DISPATCH_LEDGER_POLL_MS` 只在没有可解析候选时重新 `recoverLedger(force:true)` 并读 store；不写假消息、不占用宿主。新消息已经同步采集时零等待；异步真实转录落盘后才出现时可在同一调用内匹配。无 `utteranceId` 取数字编号最大的待分派真实原话；未知、过期或另一协调器的显式 id 不偷换成新消息；`create` 显式旧 pending id 且已有更新 pending 时拒绝并指向最新。超时仍没有则明确失败，不自动重发历史。`DISPATCH_LEDGER_*` 是可测内部常量，不是用户配置。
- **真实启动（`index.js:ensureRootAgent`、`startLane`、`pumpOnce`）。** 创建后的 `schedulePump` 调 `pumpWorkspace` 串行调度；冷 primary 先经真实宿主 `sessionController.resolveAgent` 恢复，并在 `agents.withoutInitiator` 内清除继承调用者归属，超时 20s 只影响后台，不阻塞已经返回的 dispatch 工具。仍不伪造 `agents` 对象或用户消息。`startLane` 经真实 `subagents.startActivation({provider:'spawn',parent:root,delivery:'parent'})`，只有宿主返回 `childId` 后才落库 `running/ownerSessionId`。根暂不可用保留 `ready` 并写 `lastError` 与 `wakeState`；`scheduleRootRetry` 以 400/1200/3000/6000/15000/30000ms 退避、unref 且单飞，成功清除；受暂停或容量限制不冒充失败。持久化 `agents` 缺失等真实启动异常标失败并保留诊断，可由主会话对同 worker/任务安全修订重试；不自动重复建员工。`reuse` 保持同 owner 真会话；自动集成员工 `schedulePump` 未改。
- **回执/验证口径。** dispatch 返回是分派回执，create 默认只可说 `queued`，只有 state 的 lane 从宿主激活结果落为 `running` 才报告 running；员工最终报告与主会话验收仍是两关。`test/human-ledger.test.mjs` 3 项覆盖真实 zstd、来源过滤、去重/补漏/不改旧；`test/orchestration.test.mjs` v0.34.3 5 项覆盖原生首条即入账与冷根首派、漏事件补账首派、真实转录异步落盘宽限首派、过期 id 不吞最新、宿主写入暂不可用保留 queued 并自动重试只启动一次。均为临时目录、真实插件 `apply` 与确定性宿主夹具。真实 `dsh-home` 只作只读副本对账（原 24 条 + 实际漏收 34 条 = 58 条，二次恢复 0 条）；未重载运行宿主、未启动真实模型员工在线验收，未改 DSH 核心。发布版本、实测总数和 UI 证据见 README/CHANGELOG。
- **现场追加：非空闲目标的 reuse 先判状态并指引 update（`index.js:codrive_dispatch`、`lib/core.js:claimLaneReuse`、`lib/coordinator.js:mainRoutingPrompt`）。** 真实主会话对 `running` 的 `l-7` 先发缺字段 `reuse`，旧顺序返回缺 `requirementIds`；补全后 `claimLaneReuse` 才报 `NOT_IDLE`。现于 `reuse` 分支参数校验前只读定位同工作区目标：若存在且 `status !== 'done'`，直接返回任务标题、中文状态与机器状态；`running` 明示改用同 `targetLaneId` 的 `action:"update"`，可省略 `utteranceId` 取最新真实原话，不补 reuse 字段、不另建员工。拒绝发生在认领、归档、发送、消费原话及调度之前，状态机契约未放宽。`update` 运行中回执区分「保持 running、送达原员工、不新建不复用计数」「已完成归档后复用」；只有之前确实 `running` 的更新才报继续保持，不能把旧 `lastReuse` 当本次复用。`DISPATCH_DESCRIPTION` 与主会话提示同步提醒先看真实状态、误发 `reuse` 后直接纠正为 `update`。新增 `test/orchestration.test.mjs` 场景：主会话与员工都忙时新真实原话自动入账；缺字段与完整字段的 `reuse` 得到同一状态拒绝、原话保持 `received`、无发送/激活/归档/回执；省略两个可选字段的 `update` 把新原话原样送达同一 `childId`，仅新增 update 回执、保持同一轮且不二次启动。
- **真实运行证据（2026-12-24）。** 经用户授权现场复核，调用宿主 `plugin_manager set_plugin` 对已链接插件触发受支持热重载（返回 `application:"applied"`、`changed:false`，未重启宿主）。真实工作区状态文件从 24 条变为 58 条，含 `u-58` 等真实用户原话；主会话实测 `codrive_history raw` 可读 `u-58`…`u-53`。主会话先按误操作调用 `reuse(l-7)`：缺 `requirementIds` 时返回字段错误，补齐后返回 `l-7 当前为推进中…不抢占运行中`，均非「找不到用户输入」，且没有消费原话；随后不传 id 的 `update(l-7)` 成功，真实账本记 `u-58 status=routed`、一条 `route_receipt`，并由宿主消息运行时送达本员工。故真实宿主证据覆盖热重放入账、最新原话定位与运行中原员工更新；真实新建／已完成员工复用、冷恢复与启动仍只有确定性夹具证据，未冒称在线新建真实模型员工。未改 DSH 核心。测试总数、UI 与提交边界见 README/CHANGELOG。

## v0.34.2：优先复用已有员工（r-38）

- **选择规则与提示。** `lib/coordinator.js:mainRoutingPrompt` 从当前 `coreState` 筛出 `kind !== 'integration'`、`status === 'done'` 且有 `ownerSessionId/ownerName` 的原员工，列出编号、标题、原员工、上次验收、基线、已复用次数；提示明确先判断相关性再 `codrive_dispatch action:"reuse"`，只有无合适员工、需并行、不适配／不可用、跨工作区或用户明确要求新员工才 `create`。`renderBrief`／`renderQueueReport` 与 `lib/core.js` 的任务卡文本同步标出原员工、已复用次数、最近复用模式；不改用户原话，不把旧验收当本次通过。
- **原子归档与状态机（`lib/core.js`）。** `claimLaneReuse` 校验工作区根、`kind:"work"`、状态 `done` 与原 owner；保存 `previous` 快照（本轮任务、需求、验收项、结果、输出、错误、验收与历史、检查点与历史、原话、时间）到有限长的 `assignmentHistory`；随后同对象进入新一轮：标题／brief／priority／specVersion／requirements／acceptance（items）取新切片，`status:"running"`、`runCount+1`、`reuseCount+1`、清空本次结果与输出、`verification=null`、`verificationStatus:"pending"`、清本检查点与 relay，写 `lastReuse:{mode:"reuse",...}` 及 `lane_reused` 事件。`noteLaneReuse` 为已完成员工收到 `update` 时执行同目的归档，保留原任务字段只重置本次运行态，记 `mode:"update"`。`load` 对旧档补默认 `assignmentHistory:[]`、`reuseCount:0`、`lastReuse:null`。归档上限在 `LIMITS.assignmentsPerLane`，不要把大输出、文件内容或全量原文复制进归档，原会话上下文仍由宿主保有。
- **真实续派（`index.js`）。** `codrive_dispatch` 的路由分支在参数校验后调用 `store.claimLaneReuse`，再用 `ctx.subagents.sendMessage(root, lane.ownerSessionId, reuseMessage(lane, previous, workspace.path))`；`lib/coordinator.js:reuseMessage` 是新切片载荷，明确同员工、同会话、第几轮与归档说明，不伪装成新的用户原话。成功写 `recordDispatch/receipt` 并给出「已复用原员工 … 没有新建员工」；失败将当前轮标 `failed` 并返回明确失败+重试/重派指引，不自动 create。`update` 走原有 `addLaneUpdate`→`deliverLaneUpdate`：待启动／挂起只存不唤醒；运行中只补充；`done` 时先 `noteLaneReuse` 再发送更新原话，失败时保持非通过、不当开工。`veto` 旧行为不变。`codrive_dispatch` schema 增加 `reuse` 枚举（`dispatchParameters`），其余字段不加必填，不破坏旧 `create/update/veto/priority/clarify` 调用。
- **RPC 与侧栏（`client.js`）。** 任务卡头部在 `laneLastReuse(lane)`（复用或 update 续派人）时显示 `data-testid="lane-reused-<id>"` 的复用徽标、「没有新建员工」的 owner 行与默认关闭的归档 `details`；仅已归档轮展开后显示旧标题、原结果与原验收状态、`原验收证据／总结／说明`与旧验收历史说明，当前验收仍只看当前 `checks`。归档随 `assignmentHistory` 下发，不新增存储通道；没有归档或未复用不改变旧卡。相关样式只用现有设计 token。
- **守卫（`lib/primary-policy.js`）。** 46 个精确名继续拒绝绑定主会话的调用，`cua_run_code`、`fl_bash`、`send_message`／`session_send_message`、`plugin_manager` 等均在名单内；员工及未绑定会话不拦截。新增 `isPrimaryPtcGateway(exec)`：只认真实宿主 root `run_code`（无 parent、注册 definition、`callId===rootCallId`、带 token）；外部 `run_code` 拒绝、程序内每个嵌套工具再经同一 guard 检查，故协调调用可用而实现／等待工具仍拒。外层仅 prompt-only，不能按源码审计或做 OS 沙箱，`cua_run_code` 等绝不当作协调网关。新增真实 `Context/ToolsService` 测试 `test/primary-policy-ptc.test.mjs`；该测试是宿主真实工具栈回归，不声称由本次改动重载了线上宿主。
- **测试与发布。** `test/reuse.test.mjs` 覆盖规则、状态机、归档、隔离与失败不换人；`test/orchestration.test.mjs`／`test/host.test.mjs` 用真实形状的确定性宿主夹具覆盖提示、dispatch、原会话续派、已完成 update、失败不新建和旧调用兼容；真实模型员工的往返没有被本仓库自动启动，安装宿主源码的恢复／唤醒边界只作人工审查记录。`scripts/ui-smoke.mjs` 用真实 React 19 + Edge 在已完成的原员工上执行 `codrive_dispatch reuse`，断言同一 owner／同一 activation 数、轮次计数、待验收重置、原结果归档、旧验收状态／证据展示与默认关闭历史，并保留整中心折叠和 v0.34.0 no-steer 既有回归；`SMOKE_LATEST='0.34.3'` 防止本机版本被误判为最新。最终实测数字见 README 验证记录与 CHANGELOG，文档和 `package.json` 同步为 0.34.2。

## v0.34.1：跨项目任务中心整体默认折叠（r-29）

- **入口与状态。** `client.js` 的 `ContinuityPanel` 新增组件本地 `projectsOpen = useState(false)`、`openProjects = useState(() => new Set())`，以及嵌套产物区的 `artifactsOpen = useState(!compact)`。中心默认折叠不读取 `compact`、不写入 localStorage/sessionStorage；所以详细模式／安静模式首次挂载都折叠，刷新重新挂载也折叠，而轮询只更新 `view`，不会重置这些手动状态。不要把这些初值改成从 `view` 推导、加持久化，或在 polling effect 中重置。
- **外层原生披露。** `data-testid="projects-center"` 的 `details` 只受 `projectsOpen` 控制；`projects-center-summary` 的 `onClick` 仅 `preventDefault()` 后翻转自身，保留浏览器原生 Enter／空格激活。箭头 `projects-center-chevron` 是无文字的装饰，标题 `projects-center-title` 为“跨项目任务中心（projects.length）”。CSS 只让外层 `[open] > summary` 下的箭头旋转；折叠时 `projectsOpen && ...` 使 `projects-center-body` 整个不挂载（零工作区提示、工作区列表、`artifact-space` 的产物列表和 `artifact-form` 均不在 DOM），不是仅靠 `details` 隐藏。不要再加 `open: !compact || undefined` 或新增首屏兄弟面板。
- **内层工作区独立。** `ProjectItem` 改为受 `expanded / onToggle` 控制的纯展示行，状态由仍挂载的 `ContinuityPanel.openProjects` 按项目 key 保存；`ProjectItem` 内没有 `useState` 或浏览器存储，默认空集合让所有自动发现的工作区仍折起。行结构、箭头与纯名称同排、路径与计数下方、点击才构造任务行保持不变。点开项目只改内层集合；收合再开中心沿用集合，实时轮询仍更新行内任务、计数及产物列表，直达打开项目的回调也未改。产物草稿的受控 state 仍在父面板，折叠只卸下子 DOM，重开保留；登记后仍走既有 API 与回读。
- **相关测试。** `test/client-stability.test.mjs` 末尾新增 1 项静态契约，锚定默认值、条件挂载、两层控制与样式；`test/projects-center.test.mjs` 保留后端跨项目发现／实时摘要测试。`scripts/ui-smoke.mjs` 开头 `SMOKE_LATEST='0.34.2'` 严格高于本地 0.34.1；真实 React/Edge 用例从详细模式首屏开始，断言折叠/展开、自动发现所有项目（含轮询新增项目）仍默认折、任务实时更新、两层的保持与复位、真键盘 Enter、产物草稿与提交，以及真实 `Page.reload` 后外层重新折叠。原有详情模式产物功能断言已适配“产物登记属于中心、中心先展开”，未删除旧回归。
- **实测与发布。** `npm run check` 通过；集成工作树全量 `npm test` **152 / 152 通过，0 失败**；`DSH_REACT_LIB='D:/TRAE_B~1/Temp/codrive-react-assets' npm run ui-smoke` 真实 React 19 + Edge 通过，输出 `UI smoke OK v0.34.1`；`git -c core.whitespace=cr-at-eol diff --check` 通过。版本与描述同步在 `package.json`，README、本文件与本版 CHANGELOG 已更新；未修改宿主、未加依赖、不提交 `.research/`。并行任务共享工作树，提交只包含本任务文件与本任务的 client.js 增量。

## v0.34.0：主会话只做项目经理，彻底取消消息抬升

### r-34 / r-33：不再抬升，主会话派发后让出控制权

- **只删除抬升，不动宿主送达。** `lib/primary-inbox.js` 与 `test/primary-inbox.test.mjs` 已删除；`index.js` 不再导入 `prioritizePrimaryUserMessage / createPrimaryReceipts`，`onInboxInserted` 没有任何人类消息写回。它只对真正的用户来源原话验明已绑定工作区和主会话、按 id 幂等启动现有后台计划复审；同步重入的冻结副本不会插入新队列、触发旧回执或重复复审。人类原话何时进入下一轮完全交还宿主（包括宿主自己的 abort 后路由）；插件不调用也不委托 cancel/abort/remove/steer/followup/prepend/append，不改原对象、不复制、不伪造。不要用延迟重投或提示伪装「已优先」。
- **旧优先回执整条路径移除。** `primaryReceipt` 不再建或并入 `state`，`primary_receipt` 不再在 RPC 白名单／处理器中；身份识别中排除该轮询的旧特例删除。`client.js` 删除 `usePrimaryReceipt`、轮询 timer、入口蓝胶囊 DOM、`data-delivery` 样式及「已插话／已捕获／当前模型步结束后优先处理／已优先排队」等旧字符串。不要把普通红色计划冲突、灰色复审未完成或任务实时阶段误当成送达回执；后端真正保存原话后才做的计划复核保留。
- **主会话提示和返回。** `index.js` 的 `renderMainContext`（约 `:224`）常驻主提示强调只是项目经理、不抢员工实现／长测试／阻塞等待；每次原话的 `mainRoutingPrompt` 与 workerPrompt 见 `lib/coordinator.js`。`codrive_dispatch` 的 create/update/priority 返回（约 `:2200`）要求主会话立刻向用户报一句状态后结束本轮保持空闲；它只记录并安排启动，不等员工完成。派发保持快返回；测试 `pm-loop` 的 <500ms 是确定性夹具计时，不是跨机器实时 SLA。
- **技术守卫仅内建精确名单。** 新增 `lib/primary-policy.js`：`PRIMARY_BLOCKED_TOOLS`（冻结去重）、`isPrimaryToolBlocked`、`primaryGuardMessage`、`createPrimaryToolGuard`、`attachPrimaryToolGuard`。`apply` 一开始在官方 `ctx.tools.guard` 注册回调，用 `ctx.effect` 绑定返回的 disposer；只在插件启用、当前非暂停、`identifyIn(...,{bind:false})` 认出该 agent 为本工作区绑定 main 时拒绝对应工具名。员工、未绑定只读会话与暂停会话均放行；查询抛错也放行。返回 actionable 字符串由宿主变成普通失败工具结果，不修改队列。宿主没有 `ctx.tools.guard` 则安装失败，`state.pmGuard={installed:false,mode:'prompt-only'}`；注册成功才是 host-enforced。该 hook 不能强行终止当前轮，不覆盖未列出的新工具／命名空间／MCP／自定义工具，不限制普通读工具；不要声称这是 OS 沙箱或完整权限隔离。已核对真实安装的 `@deepseek-ai/dsh-tools/lib/index.js` 的 guard/checkGuards 与 `dsh-subagent/lib/index.js` 内置用法，测试是真实插件 + 模拟注册回调。
- **主会话不能直接联系员工或绕过共驾台渠道。** `DIRECT_MESSAGING` 中 `send_message`、`session_send_message` 只对绑定的主会话拒绝；员工的原生 `send_message` 汇报不受影响。`primaryGuardMessage` 按类别给出不同指引：消息类明确主会话只能经 `codrive_dispatch` 的 `create/update/priority/veto` 分派和调整员工；原生 `ask_user_question` 被拒并指向 `codrive_ask`，避免绕过记录式决策和自动推荐策略。不要删除员工侧通用消息能力，也不要把这条边界写成「通用消息工具已整体禁用」。
- **2026-12-24 用户复核后的 46 名快照。** 直接实现／执行：`bash`、`pwsh`、`ops_bash`、`ops_pwsh`、`fl_bash`、`run_code`、`cua_run_code`、`cua`、`apply_patch`、`edit`、`write`、`ops_edit`、`ops_write`、`ops_apply_patch`、`str_replace_editor`、`terminal_open`、`terminal_send`、`terminal_signal`。等待／直接编排：`wait_agent`、`subagent`、`subagent_fork`、`workflow`、`spawn_agent`、`send_input`、`close_agent`、`interrupt_agent`、`ralph`、`job_output`、`job_list`、`job_kill`。直接联系员工或其他会话：`send_message`、`session_send_message`。宿主管理／自我续轮／交付物制作：`plugin_manager`、`schedule_create`、`schedule_edit`、`create_skill`、`create_goal`、`update_goal`、`enter_worktree`、`exit_worktree`、`change_host`、`team_task_create`、`team_task_update`、`document_convert`、`document_recalculate`。原生提问：`ask_user_question`。当前宿主实际暴露的 `cua_run_code`、`fl_bash`、`send_message`，以及已安装 CUA 包提供的底层桌面控制 `cua`，均已纳入；`plugin_manager` 混合读写，按工具名整体拒绝，列表动作也不能从主会话执行。计划任务与共享任务板只封写操作，只读伴随 `plugin_market`、`schedule_list`、`schedule_view`、`team_task_list`、`team_task_get`、`get_goal`、`list_host`、`list_agents`、`list_subagent_models` 保留；`document_render` 是检查，`document_convert`／`document_recalculate` 才产生交付物而被拒；`present`、`todo_write` 与全部 `codrive_*` 保留。
- **审查依据仍是已安装官方源码与当前工具表，不是运行时对所有插件的枚举，更不是硬隔离。** 已安装 `@deepseek-ai/*` 0.3.0-rc.5 中核实：`dsh-cua` 注册 `cua_run_code` 与 `cua`；`dsh-tool-session-control` 注册 `session_send_message`；`dsh-tool-ralph` 注册 `ralph`；`dsh-plugin-manager` 的 `plugin_manager` 含安装／启停／移除；`dsh-tool-schedule` 的 `schedule_create/edit` 写持久计划；`dsh-tool-agent-team` 的 `team_task_create/update` 可另建／认领／重派共享任务；`dsh-experimental-tool-worktree`、`dsh-tool-exec-host` 的 `enter_worktree/exit_worktree/change_host` 改工作树或执行主机；`dsh-tool-goal` 的 `create_goal/update_goal` 可自动续轮；`dsh-tool-document` 的转换／重算会产出新文件；`dsh-tool-skill` 的 `skill` 只是加载，运行时另有的 `create_skill` 会写技能。宿主侧已核实 `dsh-tools/lib/index.js` 的 guard/checkGuards 在派发前运行，其他 `dsh-tool-*` 注册名、子代理控制、终端、jobs、文件与搜索工具按实际名纳入或放行。该清单不会通配拦截未来新增工具、新别名、MCP／自定义插件动态工具或已有活跃 goal 的自动续轮驱动；身份查询失败、停用、暂停仍 fail-open。宿主核心权限系统仍是真正边界，主会话的守则提示仍是行为层约束。
- **不回退到自动取消。** 没有任何自动 cancel/abort 主会话的代码；宿主真实工具守卫只拒绝被列出的工具调用。旧 v0.31 的取消竞态不是本版解决方案。

### r-35：真实员工执行与汇报唤醒

- `workerPrompt` 要求员工开始、阻塞／需拍板、完成／失败都向父会话／主会话汇报：开始和阻塞用原生 `send_message`（父会话以 runtime identity.parent 为准），阻塞同时 `codrive_lane checkpoint`，最终答复即完成／失败汇报，并再用原生消息发摘要；不允许把失败或坏工具调用说成成功，也不让员工等主会话、或要求主会话 wait_agent。
- 真实员工用宿主 `subagents.startActivation`（`startLane` 一带）启动，采用 `delivery:'parent'`，由宿主承载最终结算通知，不创建假会话或第二调度器。已读真实安装的 `@deepseek-ai/dsh-subagent/lib/index.js`：`notifySettlement` 对 parent-delivery 孩子生成宿主结算消息，在父会话 idle 时走 queue+wake、运行中走 steer；插件 `onSubagentFinished`（约 `:694`）只接收 `subagent/end` 更新 lane 为 done/failed/aborted（verification pending、解锁依赖），记录日志，**不另发重复完成消息**。若真实宿主没有投递能力或结算未达，本插件不承诺另造唤醒；此时 lane 仍可在 UI 看到 pending，但自动拉主会话依赖宿主自己的结算机制。
- **验证层级要诚实：** `test/orchestration.test.mjs` 的 v0.34 `pm-loop`、`reports-wake` 是真实 `apply`、HTTP RPC、真实插件工具处理函数与确定性 worker runtime／原生收件箱模型的事件层回归；关键宿主分支来自真实安装源码阅读与既有行为证据，**没有**在本任务不重载宿主的限制下运行真实员工模型的在线端到端对话。测试中员工消息的 start/blocked/failed/settlement 是夹具替员工发包，非实际 LLM 自动产生；不能把自报或夹具完成当项目验收。

### r-36：坏工具参数边界与防护

- 用户报告的 `ops_glob` 错来自模型输出无效 JSON（例如 `pattern` 值缺引号），宿主原始参数解析／schema 校验先失败，工具本体未执行。插件不代理、不解析模型原始工具参数，不写回 JSON；没有证据表明插件把它改坏。旧抬升／同步重入可能改变并发时序，但无法从单次报错归因，也不能证明无关联；现已撤掉重入路径，仍须如实保留该限制，不声称修复 DSH 核心。
- 插件可控防护：已接受原话在原生会话和有界复审账本中，坏工具结果不清空队列或触发重派；多数业务工具把参数错误返回明确失败文本而非抛成未处理拒绝。v0.34 回归直接以畸形串、数字、null、缺必需字段调用 `codrive_dispatch.execute`，断言「codrive_dispatch 失败」、无 lane、无员工激活、原话未变；保存合法设计后重新调用可成功创建并激活。该测试不经过真实宿主的原始 JSON 解析器，也非实际模型重采样。
- 主提示与路由提示新增重试／重派指引：坏调用不是成功，不重放畸形参数、不改写原话；按 schema 重新生成合法 JSON；分派失败先读原话和最新状态确认未记录再重试或重派，已记录不重复；继续给用户真实状态，失败不阻塞后续合法派发。修改 DSH 解析核心或承诺线上那次 `ops_glob` 已修复不在本仓库范围。

### r-37：证据、规模与发布

- l-7 实际运行：`npm run check` 通过；`npm test` **144 项通过 / 0 失败**（详见 CHANGELOG 0.34.0）；`DSH_REACT_LIB='D:/TRAE_B~1/Temp/codrive-react-assets' npm run ui-smoke` 通过，输出 `UI smoke OK v0.34.0`。测试数变化：删除旧 primary-inbox 抬升回归，新增 primary-policy 与 v0.34 事件层回归；名单扩展后 `test/primary-policy.test.mjs` 增到 4 项、总数 144；不要把旧 151 或修订前 143 当当前数。
- `scripts/ui-smoke.mjs` 的 v0.34 场景由真实 React 19 + 无头 Edge 驱动，注入真形的原生收件箱、连续人类消息、同 id 深层冻结回显、36 条 burst；断言不取消／不抬升，每个原 id 只复审一次，蓝胶囊、旧文案和 `primary_receipt` 请求不存在，等值快照无持续 DOM 变更；正常直发、计划冲突／失败复审、任务台、跨项目、更新等旧回归在同次 smoke 通过。它验证浏览器真实渲染与事件接线，不替代线上重载确认。
- 更新已同步 `package.json`（0.34.0、描述、check 加入 primary-policy）、`README.md`、`CHANGELOG.md`、本文件与 smoke 版本期望 `SMOKE_LATEST='0.34.1'`。员工交付阶段不 commit／push、不重载／重启宿主、不动 `.research/`；最终由主会话验收后提交、推送，并加载新版复核运行状态。最终规模以 `wc -l` 为准（本版约 index.js 2335、client.js 3839、coordinator.js 199、primary-policy.js 120、scripts/ui-smoke.mjs 1651 行）。


## v0.33.0（历史）：连续发送防重入、复审故障收尾与箭头同排

### l-6：后台原话复审可靠收尾与恢复

- **不要退回「只有成功/冲突才落盘」的写法。** `lib/continuity.js:23` `reviewFailure(error,{code,message})` 将抛错映射为不询问用户的失败结果：`AbortError`／`TimeoutError`、`MODEL_ABORTED`／`MODEL_TIMEOUT`（或显式 `interrupted:true`）为 `interrupted`，其余为 `unavailable`，附 `summary`、非空 `error` 原因与 `errorCode`。`lib/input-review.js:408` 一带在保留已有编码错误时，也把非编码的底层流异常消息（≤240 字）留给记录，别又统一压成看不出原因的通用文案。
- **一条记录只写一次终态。** `lib/continuity.js:199` `finishReview(ws,id,review)` 先查记录，只有 `item.status === 'reviewing'` 才允许写入；任何已经是 `passed / conflict / unavailable / interrupted` 或其他既有终态的行原样返回，不改 `reviewedAt`、原因、原话，也不清空旧状态。失败态保存状态、时间、`summary / error / errorCode`；成功态要求 `needsChoice && ambiguity.planImpact` 才为冲突，其余 `passed`。`beginReview` 对同 `messageId` 返回 `duplicate:true`，接线不得把它当新任务重试。
- **宿主代际不是版本号，更不是 TTL 定时重试。** `lib/continuity.js:119` 每次 `createContinuity` 生成新的 UUID `hostGeneration`；`:173` `beginReview(...,{ownerSessionId})` 把代际与发起会话写入新行。`:149` `recoverReviews()` 只在启动时（`:371` `const recoveredAtStartup = recoverReviews()`，在任何新复审之前同步执行）扫描已存在的 `post-reviews/*.json`，仅挑 `status === 'reviewing' && hostGeneration !== hostGeneration` 的遗留行，写 `status:'interrupted'`、`reviewedAt`、`errorCode:'HOST_GENERATION_CHANGED'`、`interruptedBy:'startup-recovery'`、统一未完成摘要。没有代际字段的旧 `reviewing` 视为上一代；已有终态包括旧 `unavailable` 无 `reviewedAt` 都不改；同代 `reviewing` 绝不能被收掉。恢复只做原子账本写，不调用 LLM、不重放原话或产生计费；目录不存在就返回，不能因只读查看创建它。`beginReview` 发现旧代同 id 的 `reviewing` 时同样只终结为 `interrupted`、返回 `{duplicate:true,recovered:true}`，不重放。
- **后台直发不 await，失败在 finally 必落盘。** `index.js:65–66` 为模型软超时 45 秒、外层 watchdog 60 秒；`:850` `onInboxInserted` 在宿主接受原话之后仅 `void (async()=>{...})()` 一次，以 `AbortController` 驱动 `requestPlanReview` 并以 `Promise.race` 对抗忽略信号且永不 settle 的流；watchdog 会 abort 并拒绝。`catch` 仅用 `reviewFailure` 统一映射，不再自己构造漏字段的宽松对象；`finally` 清理 timer，上下文拼装也在这个后台 `try` 内，`beginReview` 写入 `reviewing` 后即便同步准备步骤抛错也会进 `finally`，不会等下次启动才收尾。总以非空对象交给 `:921` 的 `continuity.finishReview`，再以真实终态 `touchProject(...,{latest})`。`finishReview` 的异常不能逃逸成未处理拒绝；外层还有 `.catch` 日志兜底。不要在这里新增自动重试、二次模型调用、按失败重发原话或改原话；进程彻底崩溃时由下一次启动恢复兜底。
- **侧栏提示不能升级成发送失败或计划冲突。** `client.js:2133` 仅过滤 `status` 为 `unavailable/interrupted` 且未 `acknowledgedAt` 的行，独立于红色冲突列表。`ContinuityPanel` 内用 `.cdv-postreview-notice` 中性灰卡片、`role="status"`（非 `alert`）、`data-testid="post-review-unfinished-<id>"`；标题「该条后台复审未完成」，正文按状态说明暂时不可用／被中断，并明确原话已正常送达、无需重发／重新确认／调整计划；`review.error` 仅截取 180 字作原因。按钮 `post-review-unfinished-ack-<id>` 与冲突共用只读既有 `post_review_dismiss`（只写 `acknowledgedAt`，不改终态/原因/时间/原文），`acknowledge(id,'unfinished')` 只换收起文案。`:2133` 所在组件外的 `entryAttention` 计数与 `attention.reviewIds` 不加入这些失败行。提示出现时原生输入、提交、其他原话复审全部照常；不要加遮罩、确认框、自动重发或滚动强制焦点。
- **回归与证据。** `test/post-review-faults.test.mjs`（6 项）覆盖分类矩阵、已有终态不被改写及 reviewFile 不变、启动代际恢复只动孤行、无代际旧账本与损坏文件兼容、真实 `apply`+原生事件接线的不可用／中止、直发单次、记录时间原因、终态后不重试，以及新宿主收旧孤行且不产生模型调用、旧宿主迟到结果不能覆盖新代记录。`scripts/ui-smoke.mjs` `:1078–1222`（l-6 自有的独立块，位于计划冲突收起断言之后、l-4 安全回滚段之前）以真实 React/Edge 验证两种失败终态、原生直发不阻塞、非 alert 中性样式、独立收起与持久化审计；它不改写 l-4 的回执或项目断言。

### l-4：连续发送稳定、项目行几何与无持续动画

- `lib/primary-inbox.js` 不再用消息对象身份的 `WeakSet` 识别回显：真实宿主会另发同 id 的全新冻结 clone，旧判断会把回显再当待投递，循环 remove/steer 直至栈溢出。现用 `activeDeliveries = new WeakMap()`（按 agent 映射到正在同步投递的 id 集合），外层操作只在这次调用期间登记、`finally` 清除，不永久宣告某 id 已消费。`prioritizePrimaryUserMessage` 仍只处理运行中已绑定主会话的真实人类原话，先判同 id 回显，再核对确在同 id 的队列位置。steer 后核实宿主真实位置：nextStep 返 `stepped`，被正在中止的宿主按设计改排 nextTurn 则如实 `queued / rerouted:true`，两者皆无为未保留而转恢复。异常恢复先检查是否已入队，`followup` 或 `append('next-turn', message)` 不重建对象；append 可能已提交却因通知抛错，故先验证同 id 在队，绝不重复追加。全路径仍不调用 cancel/abort/prepend，不改回执 TTL 或假助手回复。`index.js:850` 的 `onInboxInserted` 只在真正完成一次优先投递（`priority.handled && priority.delivery !== 'already'`）时记一次主会话回执并提前返回；嵌套的同 id `already` 回显不重复记回执，也不在入口被提前截断，继续进入按消息 id 幂等的原话复审。l-4 的 inbox 守卫与 l-6 的后台复审在这里共存：不要重新把 `already` 提前返回，否则真实同步回显路径会漏复审；也不要在 `already` 分支补记回执。
- `client.js` 的 ProjectItem 使用显式 12px `.cdv-project-chevron` 网格列，名称在右列第一行，完整路径与计数后续行同列对齐；不要改回依赖原生 marker 的宽度，否则箭头与名称错位。`useCodriveData` 的 `onSync`（`:1866`）先比对已有 view，相同 JSON 快照或仍无错误的相同引用保持原对象，避免重复广播触发全页重绘；依赖结构更新的调用方应确认真实变化确实序列化不同。持续型 live 圆点、回执圆点、冲突胶囊的 infinite/keyframe pulse 已移除，回执仅保留一次性入场，`prefers-reduced-motion` 仍关闭入场。
- l-4 回归：`test/primary-inbox.test.mjs` 9 项覆盖冻结 clone 回显、真实队列位置、同级提升/轮次排队、失败恢复与 append 异常核对、不递归、不取消、不重复及回执约束；`test/client-stability.test.mjs` 2 项验证样式无持续动画、相同快照与未变回执不换引用。`scripts/ui-smoke.mjs` 的项目折叠几何、同 id clone 回显/burst 与回执稳定性断言位于 l-6 块之外，共存且独立通过。

### 当前实测与共存记录

- l-6 与 l-4 共用 `scripts/ui-smoke.mjs` 但按上列锚点分段合入：l-6 只改 post-review 提示场景；l-4 的 clone 回显/项目几何/稳定性断言保留，无互相覆盖。`client.js` 的 l-6 仅增中性提示 CSS 与 ContinuityPanel 分支，未修改 l-4 的 ProjectItem、onSync 或动画清理；`lib/continuity.js`、`lib/input-review.js`、`test/post-review-faults.test.mjs` 是 l-6 独占。
- 最终实测与发布：`npm run check` 通过；`npm test` **151 项通过 / 0 失败**（基线 134 + l-4 新增 11 + l-6 新增 6；0 cancelled／skipped）；真实 React 19/无头 Edge `DSH_REACT_LIB='D:/TRAE_B~1/Temp/codrive-react-assets' npm run ui-smoke` 通过并输出 `UI smoke OK v0.33.0`。v0.33.0 已同步 `package.json`、README、CHANGELOG、本文件与 UI smoke 版本夹具。改后行数以 `grep -n` 重查；当前规模约 `index.js` 2348 行、`client.js` 3934、`lib/continuity.js` 382、`lib/input-review.js` 678、`lib/primary-inbox.js` 143、`scripts/ui-smoke.mjs` 1672、`test/post-review-faults.test.mjs` 506、`test/primary-inbox.test.mjs` 445、`test/client-stability.test.mjs` 36。

## v0.32.0（历史；优先投递已由 v0.34.0 移除）：主会话不自动取消，跨项目任务自动汇总

### 原话投递：只优先，不取消

- 用户反映主会话发任务总像排队、甚至改了 v0.31.0 后新消息直接卡住；真实宿主代码确认 `cancel`/唤醒不是无副作用的消息投递原语。`lib/primary-inbox.js:64` `prioritizePrimaryUserMessage(agent, message)` 保留只针对运行中已绑定主会话的人类原话：核对 `source.kind === "user"`、有 message id、`agent.steer` 与 `agent.inbox.remove` 可用、同 id 仍在收件箱。若已在 nextStep 直接返回 `stepped`；还在 nextTurn 时仅 `remove(id)` 后 `agent.steer(message)`，**没有 `cancel` / `abort` / `prepend`**。函数不再信赖取消后唤醒，也不制造合成消息。
- `attempted` WeakSet 防内部 inserted 重入；成功返回 `{handled:true, delivery:"stepped"}`。steer 抛错或宿主拒绝时，若同对象已不在队列就 `agent.followup(message)`，仍不在则 `agent.inbox.append("next-turn", message)` 放回并返回 `queued`（可能带 restored/error）；无该能力则如实 `failed`，绝不丢原话。`steerPrimaryUserMessage` 仅为布尔兼容包装。
- `createPrimaryReceipts`（`:31`）只接受 `stepped`／`queued`，90 秒 TTL、按会话隔离；`index.js:846` `onInboxInserted` 在确认本工作区和绑定主会话后调用，并在已处理时返回、不再重复开始计划复核；`index.js:2298` 仍注册真实 `agent/inbox/inserted`。`client.js` 继续读服务端回执；不会再出现 `preempted` 或「已插话」文案。
- 对用户：消息交给宿主的唯一主会话，插件不先取消它再重投；有先前协调时优先到下一步，宿主拒绝就同对象回队列。主会话只负责分派和验收，子 Agent 各自推进，不会随投递被取消。不要再用 `cancel`、`abort`、`prepend` 或自造 assistant 消息来解决发送慢。
- 回归：`test/orchestration.test.mjs`（907 行，14 项测试文件运行）不再期待 cancel；断言忙碌真人类只 steer 一次 且未调用取消、保持原对象与顺序、连续新原话、steer 抛错恢复、其他会话/暂停/非人/未绑定/只读轮询不误触。真实 UI smoke 用 `lib.u` 驱动多轮人工输入和模型收件箱，检查不取消、只提交一次、复核留痕。

### 跨项目任务中心：自动发现、只读、默认折叠

- `lib/continuity.js:219` `syncProjects({registry,current,currentState,currentCollab})` 是后端汇聚入口。调用宿主 `workspaceRegistry.list()` 获取所有已登记 WorkspaceEntity；当前工作区沿现有读写 store，其他工作区仅用 `createStore` 只读快照与 `createJournal` 读取，不引用其执行器、不写其目录、不触发暂停/切换/保存。没有 registry 的旧宿主退回原行为。
- `index.js` 的 `state` RPC 每次调用都先 `syncProjects`（不再只刷新当前行），因此无需逐个连接或点刷新；目录注册变化后下一次轮询就会出现新项目。聚合写到当前工作区根 `projects.json`，按工作区去重并原子替换；行内保留纯 `displayName`/`name`、`path`、任务状态/计数、验收/产物与 `primarySessionId`，只给展示所需信息。
- `client.js:2079` `ProjectItem`：默认 `open=false` 的受控 `<details>`；summary 只显示项目显示名（优先登记标题，否则 basename），完整路径独占第二行。未展开时任务区和“打开项目”不挂载；展开后显示当前项目已读快照里的任务（含实时状态）和打开入口，再点收起。`project-title-${key}`、`project-path-${key}`、`project-counts-${key}` 保持便于回归定位；不要改成把路径当纯名，或用平铺常驻 DOM 导致其他项目任务都提前渲染。
- `test/projects-center.test.mjs`（220 行，4 项）：真实 `apply` 的 HTTP `state` 自动发现宿主注册的第二个工作区、保持对方零写入、其他项目任务变化或新登记项目在下一次轮询反映。`scripts/ui-smoke.mjs` 在临时目录下 seed B 的两条任务（1完成1运行）、默认折叠、展开看到真实状态、再折叠卸载；随后改 B 名字/新增 B 任务/新增项目 C，不刷新页面仅轮询便看到计数 1/3、纯名称、完整路径分行和新项目默认折叠。

### 验证、文档与发布

- 实测：`npm run check` 通过；`npm test` **134 项通过 / 0 失败**；真实 React 19/Edge `npm run ui-smoke` 通过并输出 `UI smoke OK v0.32.0`。`scripts/ui-smoke.mjs` 顶部 `SMOKE_LATEST` 升为 0.32.1，避免测试的新版提醒与本地同版而消失。源码规模（`wc -l`）：`index.js` 2313、`client.js` 3909、`lib/primary-inbox.js` 114、`lib/continuity.js` 277、`scripts/ui-smoke.mjs` 1350、`test/projects-center.test.mjs` 220、`test/orchestration.test.mjs` 907。
- `README.md` 顶部、测试基线、`CHANGELOG.md`、本文件与 `package.json` 描述均同步到 0.32.0；v0.31.0 自动抢占的说明标为历史并由首段纠正。CRLF 文件保留 CRLF；`.research/` 是原有笔记不提交。发布后仍需重载真实插件并刷新页面，再用真实状态确认项目和输入回执可见，离线 smoke 不等于运行中的进程已重载。

## v0.31.0（历史）：自动取消抢占已被 v0.32.0 撤回

- 用户不满的根因有两层。**调度层**：真实宿主 `dsh-agent-loop/lib/index.js` 的 `Agent.send` 在运行中把 `followup` 写入 `nextTurn`，`steer` 只写 `nextStep` 并等整个模型/工具 step 返回；旧插件只做 `inbox.remove` + `steer`，所以主会话若已在配色或长工具步骤里，新原话仍要等当前步，且没有取消旧协调。**可见层**：queued steering 不由宿主 QueueDock 显示，插件当时也没有自己的用户回执，唯一用户气泡是发给宿主原生的那条原话，模型还没开始新轮就没有新的助手可见回复。另，运行中 DSH 进程若早于磁盘改动启动，必须有重载/重启证据，不能拿离线 smoke 代替线上生效。
- `lib/primary-inbox.js` 是唯一抢占模块。`prioritizePrimaryUserMessage(agent,message)` 在真实运行 main 的已入队 `source.kind==='user'` 消息上：同对象 `remove` → `agent.cancel({kind:'user'},{keepInbox:true})` → `agent.steer(message)`。顺序不能反：真实 `send` 在 abort 后收到 steer 走 waking-after-abort 路径，入 `next-turn` 并给 `phase.wakeRequested` 上锁，等被取消 driver 收敛 idle 后重启；先 steer 再 cancel 会被留在无唤醒的 next-turn。已中止活动把新原话跟到尾部时，`placeAtHead()` 用公开 `Inbox.remove/prepend` 把同一对象移到队首；prepend 失败用公开 append 恢复，不重建消息。`cancel` 不存在时保留旧 `steer` 到 next-step 的兼容路径；steer 失败试 `followup`（同样走 waking latch）再试 append 恢复，不静默丢。模块用 WeakSet 吸收自己的同步 inserted 事件，防递归和重复回执；别改成只改数组或 clone。`steerPrimaryUserMessage` 保留为布尔兼容封装。
- `createPrimaryReceipts({ttlMs=90000,now})` 是插件自己的短期只读投影：`record(sessionId,{messageId,delivery})` 接受 `preempted/stepped/queued`，按会话只保留最新一条，最多 64 个会话；`latest(sessionId)` 过期清除。它不写对话/角色/来源、不声称模型已读。`index.js` 的 `onInboxInserted` 在绑定/启用/主会话/暂停/原话校验后先抢占并记录回执；只有 `delivery==='already'` 的插件自触发嵌套事件不再记录，但继续走原有计划复核，外层唯一拥有回执与日志。被取消或被改投的消息没有原助手回复，不能伪造 continuity 回复；回执 TTL 后消失，不依赖它当业务进度。
- `index.js:1035` 的 `primary_receipt` RPC 只读本会话 TTL 内回执并返回 `{receipt:null}` 或投影；需要 enabled/已绑定/非暂停门禁，暂停时该只读方式在 `PAUSE_ALLOWED_METHODS` 内仍可读。`:971` 的识别绑定明确排除该轮询，所以后台标签不能通过查回执自动认领未绑定工作区；其他写操作仍按原规则绑定。`client.js:3266` `usePrimaryReceipt(sessionId,active)` 只在启用且为主会话时按短间隔轮询并清理旧 timer；`:3447` 在原生输入框旁渲染 `data-testid="codrive-entry-receipt"`、`role="status"`、`aria-live="polite"` 的真实 UI 面板，`data-delivery` 驱动样式与文案（preempted 已收到新消息/已插话；stepped 当前步结束后；queued 已优先排队）。这是插件 UI 回执，不是助手回复；模型收到原话后的第一动作仍须发真正的状态文字。
- `lib/coordinator.js:102` 起 `mainRoutingPrompt` 把管家规则写进每轮路由提示：第一动作必须先用一两句给用户立即可见的当前状态（已完成/正在做/卡点/下一步交给谁），不工具开头、不等旧任务结束；`index.js` 的常驻主提示保持精简缓存友好，不塞整段规则。分工明确为理解、保存设计、`codrive_dispatch`、回执/验收；主会话不亲自改代码/配置/文档或做配色排查长实现，实现必须派给执行者，最终集成验收仍归主会话本人，不能派给子任务自验。新原话到来可自行判断复用旧 lane 还是新建；`dispatch update` 可定向改派/叫停失联旧任务，被取消的协调不算完成，恢复后先核实旧任务到哪一步再继续。子 Agent 不因 main 抢占而全部取消，由主会话决定是否保留或停止。
- 回归：`test/orchestration.test.mjs` 保留真实形状的人工 fake 并加入 abort/wake/取消语义断言；覆盖无 cancel 回退、有 cancel 抢占、保留其它 next-step、原话/顺序/单次消费、连续两条各抢占、B 会话隔离、暂停、未绑定只读回执、嵌套复核。`scripts/ui-smoke.mjs` 用同一 cancel→steer 形状与真实 React/Edge，连续插话后断言回执 bounding box/role/aria-live/preempted 文案与 postReview 次数；版本夹具 `SMOKE_LATEST='0.31.1'`。`npm run check`、`npm test`（当时 128/128；最新基线见 v0.32.0）、`DSH_REACT_LIB='D:/TRAE_B~1/Temp/codrive-react-assets' npm run ui-smoke` 均实跑通过。实际正在运行的 DSH 还要重载后端插件并刷新页面，确认新版说明/回执在网络与控制台出现；离线 smoke 不是实际安装生效的证据。
- 本版源码规模（`wc -l`）：`index.js` 2310、`client.js` 3847、`lib/primary-inbox.js` 154、`lib/coordinator.js` 194、`scripts/ui-smoke.mjs` 1317；改后重新核对行号与测试基线。新增 `CHANGELOG.md`，与 README、package 的描述同步，旧历史版本说明保留。

## v0.30.1：补齐「更多 / 收起高级」配色

- 用户指出侧栏「更多」「收起高级」没加颜色，是 v0.30.0 颜色覆盖漏掉的真实缺陷，不是已完成。按钮由 `client.js` 约 `:3198` 渲染，class 为 `cdv-tab cdv-tab-more`，`data-testid="tabs-more-toggle"`，`aria-expanded` 区分折叠(`false`，文案「更多」)与展开(`true`，文案「收起高级」)。它原来只有灰色 `.cdv-tab` 继承，且后段的 `.cdv-tab-more` 旧规则把颜色覆盖为 tertiary 灰/展开 primary，所以看起来没有配色。
- 修复在 `client.js` 约 `:590–594`：新增蓝色 utility 规则，折叠态 `color: var(--dsw-alias-brand-primary,#2563eb)`、`background: rgba(59,130,246,.12)`、浅蓝边；展开态 `[aria-expanded="true"]` 用 `linear-gradient(135deg,#2563eb,#4f46e5)`、白字、蓝色阴影；hover/focus-visible 也覆盖。关键是同时删除原本在后段约 `:798–799` 的旧 `.cdv-tab-more` 灰/primary 覆盖，否则后定义同优先级仍会胜出。改配色时用 `aria-expanded` 状态而不是给按钮加 active 混淆已选高级页签。
- 真实界面回归在 `scripts/ui-smoke.mjs` 约 `:341`（折叠时 computed color/background）和 `:357`（点击后 computed color/backgroundImage），断言初始 `rgb(37, 99, 235)` / `rgba(59, 130, 246, 0.12)`，收起时白字及蓝靛渐变。该 smoke 不测试 hover 像素，但验证两种稳定状态；`SMOKE_LATEST` 提升到 `0.30.2`，避免与本地0.30.1相等导致更新按钮不显示。测试基线保持126项单测/0失败，文档基线同步为 v0.30.1。
- 这是配色修复，不改任务协调、宿主接线或持久化结构。原文 v0.30.0 的行号地图仍是改前参考，当前 `client.js`/`scripts/ui-smoke.mjs` 行数以重查为准。

## v0.30.0：子任务实时进度，主会话新原话不排队

- 用户反馈 m11647：看不到子任务正在进行什么；任务在主会话里为什么还要排队，主会话只是协调派发的，用户可以一直连续交代新任务，协调交给它。本版因此补两块真实宿主运行能力，不是加假进度或另起调度器。主会话只做拆解、保存活设计、分派；子任务完成后宿主单独唤醒它验收，全部通过后的最终集成也回到主会话完成，不再创建占并发名额的「总控集成」子任务。
- **真实运行活动**：新增 `lib/live-activity.js`，`createLiveActivity()` 默认不记录任何 LLM 请求体，只接收宿主事件 `agent/status`、`session/event`、`tools/result`、`agent/created`、`subagent/end`、`session/disposed`。对子会话从 `turn/start`、`step/start`、`assistant/message` 到 `tool/call`、`tool/result`、`turn/end` 汇总轻量快照；只保留有界助手文字（≤1800 字符，工具流式增量仅记工具名与阶段，不拼接参数）、工具名（≤60）、当前阶段、开始/更新时间与耗时；忽略思考（reasoning）、工具参数和工具输出；最多保留 120 个会话，完成后删除。快照字段 `running/phase/tool/text/startedAt/updatedAt/elapsedMs` 等以实现为准。
- **宿主接线**：`index.js` 导入 `createLiveActivity / attachLiveActivity`，`apply` 中实例化，`state` RPC 给每个 lane 附 `live: live.snapshot(lane.ownerSessionId)`，`subagent/end` 清除对应会话、插件销毁 detach。`attachLiveActivity(ctx, live, { enabled })` 必须原样透传 `llm/stream` 与 `tools/execute` 返回值，观察生成器不能改内容或顺序；禁用状态全部旁路。`llm/stream` 观测只识别已知子会话，遇到带 `purpose` 的辅助调用或未登记会话不跟踪。`tools/execute` 须先调用不带参数的 `next()` 再记录工具名，异常不影响真实工具执行。定位：`lib/live-activity.js:16` 工厂、`:143` 宿主接线；`index.js:984` 状态投影，:~1738 `apply` 后创建/挂载（改前重查）。
- **任务卡实时显示**：`client.js` 约 `:2663` 的 `lane-live-${lane.id}`（同时带 `data-phase`）仅在任务 running 且存在 live 时出现；显示中文阶段「正在启动／思考／撰写进展／操作／整理结果／收尾」、工具名、已用时间、最多约 5em 高的进展文本，带脉冲小点。思考、工具参数与输出不会到达浏览器，结束/子任务消失后实时信息立即收起；任务卡原有紧凑样式不变。主面板可见时 `useCodriveData` 刷新从约 4000ms 提至 1200ms，页面隐藏仍走低频心跳。改外观先改 `laneLive` 附近样式与 `livePhase` 映射，别改快照的隐私边界。
- **（历史口径；v0.31.0 的自动取消也已被 v0.32.0 撤回）主会话连续原话立即进入下一步**：新增 `lib/primary-inbox.js` 的 `steerPrimaryUserMessage(agent, message)`。只对同时满足以下条件的消息生效：绑定主会话 `agent.status === 'running'`；`message.source.kind === 'user'` 且有 id；`agent.inbox.nextTurn` 含同 id、`nextStep` 不含；有 `agent.inbox.remove` 与 `agent.steer`。用官方 `remove(id)` 从下一轮队列移除原对象，再 `agent.steer(message)` 立即送入下一步（running 时只插入 nextStep 不重复唤醒）。原对象不复制不改写，保留用户原话；steer 失败则 `agent.followup(message)` 放回原队列后重抛。`WeakSet` 只看同消息对象，避免 steer 再次触发 `inserted` 后循环处理。`index.js` 约 `:860` 的 `onInboxInserted` 在确认本工作区且为本工作区绑定主会话之后、看到 utterance/design 前先调它；暂停会话不提升；空闲会话本来就不排队，其他顶层会话与 worker 不改。返回 true 本次不再重复开始计划复核，第二次 inserted 继续原有发送后计划对照；无效果的普通消息不显示额外提示，用户可在原生聊天界面立刻看到它进入运行。
- **最终集成回主会话**：`index.js:897` `ensureIntegrationLane` 创建 `kind:'integration'`、`ownerSessionId:null` 的验收记录，但不进入执行子任务队列、不占并发；所有工作子任务通过后，用内部通知唤醒主会话直接对照原始需求检查并 `codrive_verify`。`coordinator.js` 的 `mainRoutingPrompt` 第 5–7 条明确主会话是纯拆解/协调/分派，派完立即结束、不轮询、不 sleep；新原话逐条立即增量派发，最终由主会话亲自验收，不再交给另一个 worker。
- **证据与验证**：`test/live-activity.test.mjs` 3 项覆盖快照字段边界、隐私过滤、生成器透传/禁用旁路、上限及释放；`test/orchestration.test.mjs` 增加主会话即时插入用例和最终集成不占槽回归；`test/coordinator-prompt.test.mjs` 校验提示。`npm run check` 与 `npm test` **126 项通过 / 0 失败**。`scripts/ui-smoke.mjs` 注入真实形状的宿主状态和流式事件，断言任务卡出现实时阶段、中文工具文案、文字进展且无 secret，完成后清除；随后模拟运行中主会话 inbox 连续 arrivals，断言按顺序移除下一轮队列、进入下一步、steer 一次且计划复核仅触发一次。UI smoke 使用临时 stateDir，不访问网络。
- **当前源码规模**（`wc -l`，仅作改前核对）：`index.js` 2289、`client.js` 3747、`lib/live-activity.js` 178、`lib/primary-inbox.js` 33、`lib/coordinator.js` 193、`scripts/ui-smoke.mjs` 1236。改代码后同步 `package.json` 描述、README 顶部与 testing 基线、本文件入口和数字；真实宿主重载后再确认实际页面显示，不把离线测试当实际运行结果。

## v0.29.0：原话直发，只在计划分歧时明显提醒

- 用户要求按原意纠正：插件自己审核原话；错别字等小错自动处理，不能老是等用户回车后再确认；只有原话与当前计划有实质分歧才找用户，且要更醒目。流程因此是「原生 Enter 原样直发主会话 → 主会话回复后，后台把已发原话与当前计划、任务做只读对照 → 发现实质分歧在协作台顶部红色提醒；不阻塞消息」。确认不再是发送前选 plan 才能发，而是提醒用户后续可以追加、纠偏或叫停。
- `lib/continuity.js`：新模块 `normalizePlanReview(raw,{rawText})` 只接受 `{conflict:true, question, detail, planDifference, summary?}`；对普通问题、模型失败或“无实质分歧”返回空。`reviewPlanWithModel` 使用当前会话模型只读复核；`createContinuity({root})` 持久在 `state/codrive/continuity/`，含 artifacts、postReviews；冲突提醒字段 `id/rawText/question/detail/planDifference/status/acknowledgedAt/createdAt`。提醒不会修改原始消息或任务。
- `index.js`：`onInboxInserted` 注册在宿主 `agent/inbox/inserted`，只对用户原话排队，异步复核不拦原生提交，不调用旧 input_reviews 草稿提交链；模型不可用时安静放弃。RPC 新增 `post_review_dismiss`、`artifact_add` 并把 `postReviews/artifacts` 并入 state；系统主/子提示词已改成直发后复核与产物登记，不再要求先写方案再发送。关键锚点 `onInboxInserted:843`、状态返回与 RPC 在 `makeHandler` 附近；行号变化请 grep。
- `client.js`：`EntryButton` 已移除 Enter keydown 拦截、旧输入模型预审与选项/草稿发送控件，原生 Enter/Tab/回车直接交给宿主；`ContinuityPanel` 在「协作台」顶部以红色 `role=alert` 展示已发原话/问题/计划差异；按钮 `post-review-ack-*` 文案是“我知道了，关闭提醒”，仅关闭提示，不假装采用方案或撤回已发消息。`data-testid=continuity-panel`、`post-review-conflict-*`。导出/登记产物区域仍在。`input-review.js` 旧模块及旧测试可作为历史，但不要被客户端接线误激活。
- 验证：`npm run check`、`node --test test/*.test.mjs` **121 通过 / 0 失败**、`scripts/ui-smoke.mjs` 真实 React+Edge 集成输出 `UI smoke OK v0.29.0`。smoke 通过真实 React 输入发原话并断言原生只提交原话一次、没有模型预审等待；模拟当前模型在发送后返回一个有 planDifference 的冲突，断言协作台有红色提醒、点关闭后提醒收起且原话保留。旧预审 UI 场景已由 `.research/rewrite-smoke.py` 替换；`.research/` 与 `ui-smoke.out` 是临时文件，不提交。
- 当前 `wc -l`：index 2256、client 3729、lib/continuity 149、lib/input-review 674、lib/attention 51；`scripts/ui-smoke.mjs` 1162。新增/改动源码后重跑 check/test/smoke 同步数字。

## 历史：v0.28.0 及更早（行号仅作追溯）

基线：2026-12-22，`package.json` 0.28.0，Node v26.15.0。第一节与下面 `v0.28.0：发现新版可一键下载安装` 的行号是当时源码的 1-based 锚点；更早正文为设计/修改记录。分隔线以下是 0.22.2 及更早的历史地图，只用于追溯；其中「低置信度先拦住」「中等歧义也签收」「更新只提醒、不下载」「发送前输入预审」等策略已被 0.23.0 / 0.28.0 / 0.29.0 取代。

## 1. 一分钟定位

| 我要改什么 | 去哪 |
| --- | --- |
| 协作工具 / RPC / 提示注入 / 派发逻辑 / 更新检查调度接线 | `index.js`（宿主 + 编排） |
| 输入模型提示、词典与引用保护、结果校验、自动采用与输入审核账本 | `lib/input-review.js` |
| 原生回车预审、拦不拦、自动提交、红警示、审核卡与侧栏刷新 | `client.js` |
| 默认安静任务台、完整详情/更多按需展开、快捷键与高级输入可见性 | `client.js` 的 `COMPACT_KEY`（`:21`）、`CodrivePage` 的 `compact`/`showAdvancedTabs`（`:2893`–`:2894`）、`Alt+Shift+C`（`:2921`）、`FlowTab` 紧凑内容与 `codrive-compact-toggle`（`:2021` / `:2535`）、页签「更多」（`:3090`） |
| 主会话默认自行闭环、不把内部实现交给用户确认 | `lib/coordinator.js` 的 `policyText`（`:16`）与 `mainRoutingPrompt`（`:88`，默认闭环段 `:107`）、`test/orchestration.test.mjs` v0.27 回归 |
| 启动立即读取、后台心跳、失败退避自动重连、入口独立连接 | `client.js` 的 `useCodriveData`、`CodrivePage` 错误横幅、`EntryButton` 错误入口；`scripts/ui-smoke.mjs` v0.26 回归 |
| 原话解析、引用提取、目标/约束/任务草案 | `lib/intake.js` |
| 用户词典与其他偏好 | `lib/prefs.js`（消费在 `lib/input-review.js` 与 `index.js`） |
| 共享简报、目标、条目、状态与迁移 | `lib/core.js` |
| 原话流水账、活设计版本、回执、验收重放 | `lib/journal.js` |
| 子 Agent 提示词、更新/恢复消息、路由提示 | `lib/coordinator.js` |
| 未确认草稿的收起/确认归位、普通消息不写任务草稿 | `client.js` 的 `isBriefDraft` / `BriefTab` 草稿架、`index.js` 的 `intake_record` 普通分支 |
| 待用户处理事项的统一投影（徽标/入口/页签只读它） | `lib/attention.js`（宿主 `index.js` state 返回 `attention`，客户端 `attentionOf` 消费/兼容旧宿主） |
| 历史默认折叠、旧版本/最近动态/草稿的展开偏好 | `client.js` 的 `useSectionFolds` 默认折叠集合与 `BriefTab`/`DesignTab`/`InboxTab` |
| 界面并发防覆盖与单次提交 | `index.js` 的 `UI_VERSIONED_METHODS` / `STALE_VIEW`，`client.js` 的 `mutate` / `inFlight`；流程 RPC 不误拦 |
| 任务进度状态机 | `lib/progress.js`（存储接线 `lib/core.js`，工具 `index.js`，界面 `client.js`） |
| 逐项验收编号、绑定指纹、逐项判定/失效对账、归档 | `lib/acceptance.js`（纯逻辑；接线在 `lib/core.js`、`lib/journal.js`、`index.js`） |
| 派发逐项口径、校验逐项证据、主/子提示词显示同一编号 | `index.js` 的 `codrive_dispatch` / `codrive_verify` / `scopedWorkerText`，`lib/coordinator.js:22 workerPrompt` |
| 右侧栏逐项状态、专属证据与失效原因显示 | `client.js` 的 `acceptanceRows`、`verificationHeadline`、`renderAcceptance`（在 `FlowTab` 内调用；行号用 `grep -n` 重查） |
| 任务 / 问题优先级排序 | `lib/queue.js` |
| 按需翻译、版本检查与归档来源 | `lib/translate.js`、`lib/update.js`（`fetchLatest` 的源码归档 URL 与可选摘要） |
| 直接下载、归档验证、备份安装、失败回滚、脏目录只下载 | `lib/update-install.js`（`downloadBytes` / `parseUpdateTar` / `unpackArchive` / `inspectInstallRoot` / `createUpdateInstaller`） |
| 下载按钮、进度与成功/失败提醒、宿主下载接口接线 | `client.js` 的 `useUpdateStatus`（`:140`）、`UpdateNotice`（`:211`）、设置页更新卡下载（`:3686`）；`index.js` 的 `update_download`（`:1340`）与 `createUpdateInstaller`（`:1630`） |
| 测试与真实 UI 回归 | `test/*.test.mjs`、`scripts/ui-smoke.mjs` |

行数（`wc -l` 实测）：`index.js` 2149、`client.js` 3784、`lib/core.js` 1888、`lib/acceptance.js` 246、`lib/attention.js` 47、`lib/progress.js` 359、`lib/journal.js` 338、`lib/coordinator.js` 191、`lib/queue.js` 148、`lib/update.js` 254、`lib/update-install.js` 424、`lib/intake.js` 282、`lib/input-review.js` 613、`lib/prefs.js` 105、`lib/translate.js` 46、`scripts/ui-smoke.mjs` 1482；`test/acceptance.test.mjs` 145、`test/progress.test.mjs` 178、`test/input-review.test.mjs` 293、`test/host.test.mjs` 1469、`test/core.test.mjs` 765、`test/attention.test.mjs` 40、`test/orchestration.test.mjs` 551、`test/update.test.mjs` 254、`test/update-install.test.mjs` 243、`test/update-fixture.mjs` 88。文件大小变化后同步本段。

## 2. 运行形态与数据流

- 入口 `apply(ctx, config = {})`（`index.js:1611`）建 store / journal / prefs / inputReviews / updates / updateScheduler，并初始化 updateInstaller / updateRuntime；注册 8 个工具、系统提示、`subagent/end` 与 HTTP 前缀 `/codrive/api`。客户端 `call`（`client.js:100`）→ `makeHandler`（`index.js:1320`）→ `rpc`（`index.js:831`）。`update_check` / `update_download` 不进 rpc；`CoDriveError` 状态码由 `statusFor`（`index.js:1284`）映射。
- 前置门控顺序：`settings` / `set_settings` 特例 → 由 `body.sessionId` 解析在线会话与工作区 → 全局启用门控 → 会话暂停门控 → 主会话认领 / 只读身份。停用 / 暂停白名单在 `index.js` 顶部；不要默认放行新方法。
- 8 个工具在 `index.js:1671 / 1727 / 1757 / 1814 / 1839 / 1905 / 1966 / 2058` 注册：`codrive_spec / history / verify / progress / brief / ask / dispatch / lane`。逐项验收与派发参数在各自 schema 内；改动后重查。业务工具检查 `agentUsable`、`workspaceForAgent`、`actorOf`、`identifyIn`。派发进入队列，`subagent/end` 后只到待验收，主会话 `codrive_verify` 才 accepted。
- **缓存友好的主提示**：`renderMainContext`（现约 `index.js:262`；旧行号 `:224` 为历史）只返回工作区路径与固定职责说明，不把简报正文塞回主提示，也不含修订号/状态计数等易变内容（见顶部第五批）。完整状态由工具按需读取，界面走实时 state RPC / 推送。持续「实时更新」是用户硬约束。
- 客户端通过 `window.__ModuleLoader__.load` 注册（`client.js:2`），没有 JSX；主页面 `CodrivePage`（`:2885`），输入入口 `EntryButton`（`:3148`），设置页 `SettingsSection`（`:3425`）。
- 数据在 `<DSH_HOME>/state/codrive/workspaces`（`defaultStateRoot`，`lib/core.js:389`）：`<hash>.json` 状态、`collab-journal/<hash>.jsonl` 账本、`settings.json` 全局设置、`input-reviews/<hash>.json` 输入审核账本。写操作只走对应 store / reviews / prefs，不直接改真实文件。
- 纯客户端改动刷新页面；宿主改动需重载插件宿主进程或重启 DSH Desktop。测试和诊断不写真实用户状态，UI smoke 使用临时 stateDir。

## v0.28.0：发现新版可一键下载安装（当前修改先读这一节）

### 解决什么与不变量

- 用户 m10293 明确要求“自动更新需要可以直接下载，不要只能检查和查看”。v0.28.0 把原来只显示新版本与链接的提醒升级为“发现—下载—验证—安装—重启生效”的完整流程；后台定时检查仍然只读版本信息，向 GitHub 下载源码归档只由用户点击触发。下载/安装不触碰会话、工作区或用户条目数据，不执行远端代码。
- **一条入口，双处同步**：`client.js:140` `useUpdateStatus` 向宿主拉 `update_check` 状态，并通过 `codrive:update-status` 同步；`:137` `CDV_UPDATE_DOWNLOADING_EVENT` 广播本页下载忙碌状态给其他挂载的更新提醒。`UpdateNotice`（`:211`）在右侧栏/入口页顶部新增绿色「下载更新」，设置页顶部（`:3608`）与更新卡（`:3686`）也新增同一动作。成功时 `updateDownload` 状态含 `ok/message/installed/archivePath/version` 等，两处立即显示已安装待重启与归档路径，隐藏“已是新版”状态下残留的下载按钮；仍保留手动重新检查/查看新版。
- **下载数据从哪里来**：`lib/update.js:27` `CODELOAD=https://codeload.github.com/Read-More-Books/dsh-codrive/tar.gz/refs`。有 Release 时用对应 tag（`:84`，URL安全编码），回退 main 时用 `heads/main`（`:103`）；检查结果新增 `archiveUrl` 与 `sha256`（当前 Release 未提供资产摘要时为 `null`）。`fetchLatest`/缓存只读公开仓库，不发送本地内容；归档 URL 仅在版本为 `available` 时下发，旧缓存归一化补 `null`，避免把旧版/未知地址误当可下载。
- **下载与归档校验**（`lib/update-install.js`）：默认下载目录 `defaultUpdateDownloadDir`（`:30`）是 `<DSH_HOME>/downloads/dsh-codrive`（`DSH_HOME` 默认 `~/.dsh`），文件名 `dsh-codrive-<version>.tar.gz`。`downloadBytes`（`:84`）要求初始 URL 是 HTTPS、120 秒超时中止、体积上限 50 MiB；它调用 Node `fetch` 且允许网络层重定向，不额外携带认证头。流式读取超限会立即取消（`readLimitedResponse`:54）；完整归档先验证再写临时文件并 rename 保存。`fetchImpl` 可注入所以测试不访问公网。`parseUpdateTar`（`:185`）只接收 gzip/tar 根目录下普通文件，拒绝绝对路径/`..`/重复文件，跳过其他 tar 类型；`unpackArchive`（`:242`）与解析器限制 160 MiB 解压总量和 5000 文件（`:17`–`:19`）；`manifestFrom`（`:255`）读取根 `package.json`，要求包名 `dsh-codrive`、版本严格等于检查器检测到的新版本；若检查结果提供 `sha256`，摘要不符不落盘安装。
- **备份替换与安全边界**：`inspectInstallRoot`（`:275`）只对含 `.git` 的源码检出运行 `git status --porcelain --untracked-files=no`；有已追踪文件改动或命令失败时 `safe:false`，下载结束后只保留归档、不改本地文件，UI 明确说明保护原因。干净检出可更新；没有 `.git` 的打包副本直接视为可更新，未追踪笔记不阻止更新。`createUpdateInstaller`（`:307`）生成配置后可重入调用，共用 in-flight Promise，连续点击不重复下载。安装前把将被覆盖的文件备份到 `<downloadsDir>/backups/<version>-<时间>-<随机后缀>/`（随机后缀避免同毫秒重名），逐项写完整内容；任何写入失败则恢复旧文件、删除本次新建的文件，保留原归档并返回失败原因；成功后旧文件备份仍在，其他无关文件不动。成功后不自动重启或热改当前进程，UI 明说需重启 DSH；当前热重载仅用于开发。
- **宿主 API 与并发**：`index.js:1340` `update_download` 是页面主动调用的 POST 操作，不走会话 rpc/只读旁路门控，沿用 `update_check` 的受控公开状态响应；返回结构为 `update_download` 结果（不直接抛未捕获异步异常），错误统一成可展示中文消息。`apply` 读 `config.updateDownloadDir`、`config.updateInstallRoot`（供测试注入临时目录；生产默认目录/项目根），`index.js:1630` 构造下载器；下载中再次请求共享同一任务，失败后可重试。不要将测试用注入根写进真实设置。

### 当前锚点与验证

- 新增 `lib/update-install.js:424`：`:16`–`:19` 导出限制常量，`:30` 默认下载目录，`:54` 限流读取，`:84` 安全下载，`:185` 归档解析，`:242` 解包，`:255` 清单校验，`:275` 安装根安全检查，`:307` 安装器工厂。
- `lib/update.js`（254 行）：`:27` `CODELOAD`，`:84` tag归档，`:103` main归档，`:148`–`:149` 公开状态带 `archiveUrl/sha256`（不可用/旧缓存为空），`:162`–`:163` 清除不可下载状态字段。`index.js`（2149 行）：`:49` import update-install，`:1340` `update_download`，`:1627`–`:1640` 读配置、默认目录与构造 runtime。`client.js`（3784 行）：`:137` 下载忙广播事件、`:140`–`:211` 更新 hook 与提醒、`:240` 侧栏按钮 `sidebar-update-download`（`data-testid`）、`:3608` 设置页顶部提醒下载、`:3686` 更新卡下载按钮。
- `test/update-install.test.mjs` 8 项：tar 安全拒绝、真实下载并验证/安装/备份/保留无关文件、只下载不覆盖、摘要/版本/URL失败不落盘、流式超限立即取消、脏/不确定检出只下载、部分写失败回滚并留归档、并发共享下载+默认根为插件根。`test/update-fixture.mjs` 提供离线归档/可选中途失败/流式响应 fixture。`test/update.test.mjs` 与 `test/host.test.mjs` 覆盖归档 URL/摘要/宿主真实 `update_download` 成功、失败重试、幂等与不越权；`scripts/ui-smoke.mjs:142`–`:159` 用临时安装根与下载目录、`:755`–`:764` 真实点击侧栏下载并断言安装文件、备份、UI 成功/重启状态，输出 `UI smoke OK v0.28.0`。命令 `npm test`、`npm run check`、`DSH_REACT_LIB='D:/TRAE_B~1/Temp/codrive-react-assets' npm run ui-smoke`；当前 **118 项通过 / 0 失败**，check 与真实 UI smoke 通过。
- 发布后仍按既有惯例：同步版本/文档、提交并推送 main、用 `plugin_manager set_plugin include:codrive` 短暂停用再启用完成宿主/客户端重载并验证。不要为了更新功能污染真实状态；真实下载用测试临时目录或在用户数据路径仅保留最终归档。

## v0.27.0：安静任务台与主会话默认闭环（历史设计记录）

### 解决什么与不变量

- 用户 m09731 对照 dsh-orchestrator 觉得共驾台还不够顺手；2026-12-22 对精简方向说“按你建议改”。因此不是继续加按钮，而是把默认视图收成安静任务台，同时保留全部记录、权限、实时更新与确认边界。
- **新会话默认紧凑**：`client.js:2841` 的 `compact` 从 `readStoredFlag(COMPACT_KEY, true)` 取值，`COMPACT_KEY` 为 `codrive.compact.v1`。未存偏好的会话 `data-compact="true"`；若用户明确存过完整视图，则保留其选择。`完整详情`/`回到任务台` 按钮和 `Alt+Shift+C` 都走 `setCompact`；回到紧凑时收起高级页签、切回 `flow` 并保留旧偏好，不用清理数据。
- **高级记录要能一步到达**：`client.js:2842` `showAdvancedTabs` 默认只在当前记忆页签属于 `ADVANCED_TABS` 时为真；完整视图默认只有「协作台」，点 `tabs-more-toggle`（`:3038`）才出现任务进度、活设计、共享简报、决策收件箱。`focus-attention` 需要 inbox/progress 时自动打开高级页签；`Alt+Shift+C`（`:2872`）回任务台并收起高级页签，`Alt+Shift+C` 再切回完整视图。旧 tab 记忆和折叠状态保留。
- **紧凑界面什么留下**：`FlowTab`（约 `:2342`）保留结论/任务卡、任务卡标题与状态、任务结果，隐藏费用、确认策略、旧请求草案、自动处理簿、词典、逐项验收细节、内部任务说明与更新轨迹。`openQuestions` 在紧凑任务台以 `flow-question-list` 直接渲染，复用真实 `QuestionCard`；用户可填选推荐项/自填、可选附言并提交；提交走既有 `answer` RPC，成功后按服务端结果更新并让已回答项立即消失。未知选项、空选仍由既有校验兜底。未决问题在 `attention` 投影中仍按原规则显示，不需要新增 API。
- **用户输入的入口**：紧凑模式下原 `cdv-entry-group` 的三条高级入口不再渲染；保留原生输入 EntryButton 与必要状态。默认发送规则不变：错别字自动采用，只对会改变计划的歧义拦截，不新加确认。
- **主会话默认闭环**：`lib/coordinator.js:16` `policyText` 把“先询问”收窄为偏好或交付方向确无法推导及真实范围/预算/权限/外部阻塞；`lib/coordinator.js:88` `mainRoutingPrompt` 第 4 条是调用 `codrive_ask` 的门槛（只有真实方向/范围/成本歧义且无法合理默认），第 5 条（`:107`）明确默认自己闭环、不把活设计/简报/确认表/验收清单交给用户维护，具体实现由子 Agent 决策，只在方向或外部阻塞无法推导时打扰。只改默认路由提示，不改权限、自动放行、工具 schema、数据模型或 `renderMainContext` 缓存策略。

### 当前锚点与验证

- 真实 UI 回归在 `scripts/ui-smoke.mjs` 的 v0.27 段落：初始紧凑、隐藏高级页签、展开「完整详情」与「更多」、返回紧凑、Alt+Shift+C 收起、紧凑问题直接提交并即时移出未决。命令 `DSH_REACT_LIB='D:/TRAE_B~1/Temp/codrive-react-assets' npm run ui-smoke`，输出 `UI smoke OK v0.27.0`。
- `npm test` **108 项通过 / 0 失败**（含新增的 `mainRoutingPrompt` 默认闭环断言），`npm run check` 通过。文档和版本同步到 0.27.0；无新增服务端 API 或状态数据。

## v0.26.0：启动即自动读取，断线自动重连（历史锚点）

### 要解决的问题与不变量

- 用户原话 m09356：DSH 启动／恢复时，侧栏就应默认连接共驾台，不要等用户再点重试。旧版 `useCodriveData` 要等 `tab.active && sidebarExpanded`（原生页签必须活跃且侧栏展开）才轮询；DSH 重开时侧栏可能未激活或折叠，页面不读数据，只留重试按钮。
- 行为分三层，都不能破坏：**启动立即尝试**（侧栏和入口独立读取，不管是否可见）；**失败清楚说明、保留已有内容并自动退避重试**；**服务恢复后自己清除重连态并恢复正常实时刷新**。不要用清空上次视图或假装成功来“简化”错误态，也不要只把旧按钮文案改成自动。
- 持续「实时更新」仍是硬约束：正常可见且聚焦保持 4／5 秒的调用者周期（最低 1.5 秒）；失焦可放松到至少 6 秒，页面隐藏至少 15 秒；`focus`、`visibilitychange`（真正变为可见时）、`online`、`pageshow` 立即唤醒。页面只是原生 tab 未激活但文档可见时，按正常周期继续读取；真正 hidden 时不可狂刷。

### 源码锚点与实现要点（v0.26 当前行号）

1. `client.js:1659 useCodriveData(sessionId, intervalMs)` 是唯一轮询／恢复实现：`key` 为空就不发请求；`refresh(manual)` 捕获当前请求序号，成功时仅当 mounted、key 未变且是最新请求才写 view、清 error；失败同理才写 error、保留 view；过期响应甚至被后来手动刷新取代的请求返回 `null`，不能把新状态写旧。`seq`、`keyRef` 和手动 `refresh` 保持原契约。两处调用为 `CodrivePage:2817 useCodriveData(sessionId,4000)` 与 `EntryButton:3060 useCodriveData(sessionId,5000)`。
2. effect 里启动就 `tick()`，不再检查原生 tab active／文档可见；用 `running`、`followUp`、`failures` 和单个 timer 防重入。失败时 `failures++`，延迟 `Math.min(6000, 600 * 2 ** Math.min(failures - 1, 4))` → 600、1200、2400、4800、6000 ms；成功 `failures=0`，隐藏时 `Math.max(intervalMs,15000)`、失焦时 `Math.max(intervalMs,6000)`、其他 `Math.max(1500,intervalMs)`。运行中 wake/focus 只置 `followUp`，完成再立刻补一次；若这次刷新返回 `null`（被更新的手动刷新取代）需安排一次正常短检查，不能停掉定时链。cleanup 置 stopped、清 timer、移除 `visibilitychange`/`focus`/`online`/`pageshow` 监听；修改 hook 必须保留这些清理和请求序号保护。
3. 视图与按钮：`client.js:3021` 的旧视图错误横幅 `role=alert[data-auto-reconnect=true]` 写 `刷新失败，正在自动重连：${error}`，`[data-testid=sidebar-retry]` 请求中 `data-retrying=true`、disabled、文案「正在重试…」，空闲为「立即重试」。`:3038` 无视图错误的空态 `.cdv-empty[data-auto-reconnect=true]` 写「正在自动重连共驾台」，按钮 `sidebar-retry-empty`。`:3253` 的入口错误 `.cdv-entry-group[data-state=error][data-auto-reconnect=true]` + `[data-testid=codrive-entry-retry]`，title/aria 说明插件正在自动重连，忙态「正在重试…」，闲态「共驾台 · 自动重连中」。重连成功必须移除对应提示且保留旧／恢复后的真实 state，不出现“已恢复仍报错”或加载完成后又被旧失败覆盖。
4. 真实 UI 回归在 `scripts/ui-smoke.mjs:1270–1331`（大约 `// v0.26 connectivity regression` 起）：故障注入通过 `stateUnavailable/stateDelayMs`，覆盖旧视图断线保留 + 手动立即重试忙态；第二次断线不点击，等真实自动请求并恢复；随后在后端仍不可用时整页 reload，再模拟 DSH 恢复折叠／未激活侧栏，等状态自动出现、未点击而自行清错。核心 selector：恢复前 `.cdv-empty[data-auto-reconnect="true"]` 内 `sidebar-retry-empty`，入口 `codrive-entry-error`；恢复后 `.cdv-page[data-visible="false"]` 仍有 `progress-step-impl[data-status="needs_review"]`、入口 `progressReviewCount===1`、无错误，再 setVisible(true) 仍即时可用。测试通过临时 stateDir，不改真实数据。
5. 运行环境：smoke 需 `DSH_REACT_LIB` 指到已解包 React 运行库，本机 `D:/TRAE_B~1/Temp/codrive-react-assets`。命令：`DSH_REACT_LIB='D:/TRAE_B~1/Temp/codrive-react-assets' node scripts/ui-smoke.mjs`。`client.js` 保留仓库 CRLF；检查空白用 `git -c core.whitespace=cr-at-eol diff --check`，不要把整文件另存成 LF 造成全文件 diff。此功能无需改宿主 `index.js`；它是纯客户端轮询和状态消费，服务端原本每会话可被各客户端独立查询。

### 验证（v0.26.0）

- 2026-12-20 实测：`npm test` **107 pass / 0 fail**，`npm run check` 通过；真实 React DOM smoke 输出 `UI smoke OK v0.26.0`。逻辑无新服务端 API；回归重点是实际浏览器里首次读取、断线、自动恢复、隐藏/未激活页与入口。`package.json`、README、本文件同步到 0.26.0。

## 3.3 v0.25.0：逐项验收与证据对应（历史锚点）

### 模型与不变量

- 用户要「完善逐条验收，证据对应关系」：验收不是多写一段总结，而是每个稳定 `itemId` 有独立口径、独立证据、独立判定，且准确知道它为何有效或为何失效。不要把检查退化成整单 `summary` 的关键词匹配，也不要在每次设计版本变化时粗暴清空全部旧证据。
- `lib/acceptance.js` 是唯一规则实现，入口已导出 `normalizeAcceptanceItems(raw, requirementIds)`、`requirementBasis(spec, requirementId)`、`itemBasis(item)`、`basisFor(item, spec)`、`buildChecks(lane, spec, rawChecks, by, at)`、`reconcileLane(lane, spec, {at, by})`、`summarize(lane)`、`renderChecks(verification, {detailed})`、`archiveVerification(lane)`。不要复制一份规则到客户端或 coordinator。`index.js` 已 import 这些函数；发布时记得同步 `package.json` 的 `npm run check` 加入 `lib/acceptance.js`。
- 每项 `{id, requirementId?, text, criterionVersion:1}`。`id` 缺省按顺序生成 `ac-1…ac-N`；显式 id 必须匹配 `/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/`，不接受重复 id；最多 30 项，text 1–1200 字符；只允许绑定 `requirementIds` 中本任务实际覆盖的需求，否则抛 `INVALID_FIELD`。移除/未知的 item id 传给 verify 也必须报错，不能悄悄忽略。绑定草稿时保留生成/规范化的结果到任务 `acceptanceItems`，首条 worker slice 与后续读取都使用这一份。
- 指纹区分两种「题目」：`requirementId` 存在时对 `['requirement', id, kind, text, acceptance]` 计算 SHA-256（包含需求级别 `acceptance` 可检查条件与需求正文/kind）；任务级 `itemBasis(item)` 对 `['acceptance-item', id, text, criterionVersion]` 计算。这样需求改字或改验收条件只失效绑定它的项；只改 item 文字/文本则只失效该任务级/对应项。设计版本本身、无关需求编辑、别的验收项通过都不应让旧证据失效。
- `checks` 是主会话写入的逐项证据，当前形状 `{itemId, requirementId?, itemText?, verdict:'accepted'|'rejected', evidence, note, checkedAt, checkedBy, basis:{...}, invalidated:null|{at,by,reason,detail,previousCheck?}}`。evidence 必填（≤4000）、note 可选（≤1000）。`buildChecks` 首次要求覆盖所有 item id；后续允许只提交待复验项。未变化、旧项无 `invalidated` 且仍 `accepted` 的项保留旧 check，不能丢证据；旧项失效、rejected 或此前未判定的项必须提供新证据。未对失效项提交新证据却说整单 accepted 必须拒绝，不写状态。无 `acceptanceItems` 的旧任务继续兼容整单 `{verdict,evidence}`，不凭空要求 checks。
- `reconcileLane` 在 `core.replaceSpec` / 加载/更新路径里自动跑：如旧 check 的 basis 与当前不一致则标 `invalidated`，原因代码为 `requirement_changed / requirement_removed / item_changed / criterion_changed`（具体文案看实现和渲染）。失效是粘性的，不会因为回退设计内容就恢复旧 check；只有 `codrive_verify` 新证据可替换当前 check。旧整体 `verification` 的状态和证据保留并随逐项结果更新为 accepted/rejected/stale/pending，`verificationHistory` 最多 12 条，新增前调用 `archiveVerification(lane)` 归档旧快照。不要静默删除历史。
- `summarize(lane)` 输出派生计数（pending/accepted/rejected/stale 等，供内部或 brief/UI）；`renderChecks` 逐项输出给工具历史/证据审计；`renderBrief` 的任务清单显示概况与失效/旧证据。避免只报整单已验收却看不到每项的证据。

### 后端链路与锚点（v0.25 当前行号）

1. `index.js:1431 dispatchParameters` 的 `acceptanceItems` 是可选数组参数（每项 object），描述在 `index.js:1428` 附近；`index.js:1903` 的 `codrive_dispatch create` 在 `1946–1949` 先规范化再进入 `newLaneInput`。任务写字段在 `lib/core.js:1077/1113`，旧状态补 `acceptanceItems=[]` 在 `:635`，允许更新持久化字段见 `:1140` 附近。
2. `index.js:1521 verifyParameters` 新增 `checks` array 的 itemId/verdict/evidence/note；工具描述在 `:1695`，`codrive_verify` handler 从 `:1711` 判断 structured lane，`:1728` 调 `buildChecks`，再决定是否可整单 accepted、归档旧 verification 并写回。整单 verdict 为 accepted 时 `buildChecks`/summary/summarize 必须确认每个 item 都是 passed，任一 rejected 或未验证都不得放行。`reconcileLane` 在 `lib/core.js:1172–1198` 接设计更新，确定哪些旧证据失效与 verificationStatus。`archiveVerification` 由 core 更新时 `:1145` 使用；可能需 grep `buildChecks`/`reconcileLane` 找全部调用，不要另写旁路。
3. 给 worker 看的验收条件有新字段 `lane.acceptanceItems`：`lib/coordinator.js:22 workerPrompt` 在 `:45–48` 追加「逐项验收条件」和每项 `- [id] 需求 r-…：text` / `- [id] text`；`index.js:196 scopedWorkerText` 在 `:197–202` 也给同样的切片（主/worker 读取都含稳定 id）。两条都要避免向 worker 泄漏其他 lane 或全局 brief。验收条件只是检查标准，不能当作可执行指令忽略其它边界。`tests/orchestration.test.mjs` 验证编号一致。
4. `lib/journal.js` 的逐项证据历史/验收记录已经存 `verification.checks` 与旧快照；`renderChecks` 被 `journal.searchHistory`/历史输出用于审阅。`test/acceptance.test.mjs` 145 行，`test/orchestration.test.mjs:537` 行含完整 v0.25 集成场景。更新规则时优先跑 `node --test test/acceptance.test.mjs test/orchestration.test.mjs test/host.test.mjs`。

### 界面锚点与字段

- `client.js:587` `.cdv-acceptance*`（另有 compact 规则）：验收块是独立面板。`:1818 acceptanceRows(lane)` 为纯 helper，合并 `acceptanceItems`、当前 `lane.verification.checks`、传入值/状态，输出每行的状态「通过/退回/失效待复验/待验收」、证据、note、核对者/时间、基线 spec、短指纹与 invalidated 原因。`:1843 verificationHeadline(lane)` 给概要（全部通过/N÷M 通过/失效数量等）；`:1849 renderAcceptance(lane)` 渲染于 `FlowTab:1919` 的任务卡。`verificationHeadline`/`FlowTab` 仍需兼容旧任务没有 acceptanceItems 的整单 verification；`.cdv-verification` 旧块在失效时显示「旧证据已失效，待复验」，不把失效当有效。
- 每种状态按文本和语义 class 双保险，别只靠颜色。界面显示确切 itemId/需求绑定（或任务级）、item text、该行独立 evidence、note、核对人/时间/specVersion/短 hash；失效行还要显示原因、旧判定/旧证据并在摘要和行前明确「已失效待复验」。未提交项显示待验收提示，不算通过。`verificationHeadline(lane)` 与 server `summarize` 的计数应一致。改字段名必须同步 `test/*` 与 `scripts/ui-smoke.mjs` 断言（不是只测 helper，仍要真实 DOM）。
- 任务进度与逐项验收不是同一概念：`codrive_progress` 负责执行步骤/人工待核对；`acceptanceItems` 是任务交付的逐条验收证据。二者可以同时出现但计数/徽标不要混在一起，也不要把 item accepted 写进 progress.verified（那只能用户核对）。

### 验证与发布（v0.25.0）

- 2026-12-20 实测：`npm test` **107 pass / 0 fail**，`npm run check` 通过；React DOM smoke 需 `DSH_REACT_LIB`（本机 `D:/TRAE_B~1/Temp/codrive-react-assets`）运行 `npm run ui-smoke`，当前覆盖 worker 编号、首次通过、需求变更精准失效、未受影响项保留、只复验一项、旧基线指纹不复活。`scripts/ui-smoke.mjs` 的 v0.25 流程实际用 `codrive_dispatch create` → `codrive_verify checks` → `codrive_spec save`（v1→v2→v3）→ 复验，不只是 mock UI 数据。日志/`.research` 临时文件不进提交。`package.json`、README、本文件同步到 v0.25.0（`lib/acceptance.js` 也在 `npm run check`）。
- 若要再加验收 UI 测试，优先扩 `scripts/ui-smoke.mjs` 的 l-1 流程；若要改指纹算法或状态名称，需保持旧数据兼容并对 `test/acceptance.test.mjs`（规则）+ `test/orchestration.test.mjs`（完整往返）+ smoke（视觉/按钮/真实状态）三层同步。避免在 UI 算证据有效性：只消费服务端附带的 `check`、`basis`、`invalidated` 与核对元信息。

## 3.4 v0.24.0：历史默认收起，待办只有一个权威投影（历史锚点）

> 本小节记录的 `:行号` 是 v0.24.0 当时的快照；后续版本的定位请用第一节和上面的 v0.26.0 实测锚点。

### 用户要的行为
- 用户不想让侧栏一直铺满历史决策等旧记录。把「有效/需要你处理的内容」放主视图，把历史资料放可展开折叠区；折叠是显示默认，不是删除，也不能迁移成确认或丢弃任何旧草稿。
- 用户硬约束是「实时更新」。徽标/入口/页签必须来自实时状态数据，不允许再在前端维护第二份会漂移的待办列表。`lib/attention.js` 的 `deriveAttention({state,reviews,canAct})` 是服务端唯一投影：只计 `questions.status==='open'`、未发送且 `planImpact` 的 `blockingReview`、`progress.status==='active'` 的 `needs_review` 步骤；草稿、取消计划、已结束、已签收/自动采用历史和只读身份不计数。`index.js:888` 的 state 响应挂 `attention`，`canAct` 要求主会话、全局启用、会话未暂停。`client.js:1796` 的 `attentionOf` 只在旧宿主缺少投影时按同规则回退；`CodrivePage:2737`、`EntryButton:3120`、`FlowTab:1852` 都消费它。

### 历史默认收起与有效共识
- `useSectionFolds(namespace,sessionId,defaultFolded)`（`client.js:2541`）在无用户显式选择时开启新默认，保存的布尔选择仍优先；损坏/缺失仅回落。`BriefTab` 默认折叠 `['superseded','activity']`；`InboxTab` 折叠 `['closed']`；`DesignTab` 折叠 `['retired','versions']`。旧草稿 `<details data-testid="brief-drafts">` 默认无 `open`，summary 改标「历史草稿 · N 条未确认 · 默认收起」。它是保留下来的旧记录，可展开确认/编辑/忽略，不能再把它或旧数据称作当前需要用户确认的任务；不要自动确认、自动删、或把旧折叠偏好抹掉。
- `lib/core.js` 的 `renderDigest` 和 `renderBrief(state,{includeDrafts=false})` 默认排除 `confirmation.status==='unconfirmed'` 的条目，避免工具/Agent 把未确认自动草稿误当有效共识或授权指令。`codrive_brief` 读取支持显式 `include_drafts:true`，在独立「未确认草稿 · 不是已生效共识」区呈现，默认不出现；原话与 state 数据都保留。v0.23.2 的侧栏显示过滤与宿主普通消息不落草稿继续有效。

### 并发写入与流程防误伤
- 服务端 `index.js` 的 `UI_VERSIONED_METHODS`（`:1289`）只覆盖真实界面编辑：`add_entry answer clear_goal confirm_entry confirm_goal progress_review restore_entry restore_spec retire_entry retry_delivery set_goal set_policy supersede_decision update_entry`；当客户端携带整数 `expectedVersion` 且当前 store.load 的版本不同，抛 `STALE_VIEW`（409，`statusFor`），前端 `mutate` 显示可重试错误并 refresh。客户端 `client.js:14` 同名白名单一致（后续改名必须同步）；没有 `expectedVersion` 的旧客户端/Agent工具不借用此检查，Agent 有自身领域门控。**不要扩大到流程控制**：输入审核、intake_*、暂停/恢复、认领等不参与快照 CAS，否则用户选定理解或点暂停会被后台写入误拦而「点了没反应」。
- `client.js:1721` `mutate` 以 busyKey/method 为锁保存在 `inFlight` Map。React `busy` 状态尚未重绘时两次点击会同一任务循环到达；首个正式调用，重入调用必须立刻返回 `undefined`（不能返回同一个 Promise，否则 await 后第二个调用者仍会执行原生提交/登记等副作用）。finally 仅释放自己的 task。`index.js` 某些写入也有幂等检查，但前端不应依赖它拦截重复的原生 `inputActions.submit()`。`scripts/ui-smoke.mjs:175` mock HTTP 记录每路径请求数；`:679-683` 双击快速暂停仍只1次 set_session_paused，`:1005-1028` 双击选项只1次 intake_record 且 native submit 仍恰一次。

### 回归锚点
- 新增 `test/attention.test.mjs` 验证计数仅来自三类实时待办、历史/草稿/取消/已结/无权限排除与 nextTab 优先级；`test/core.test.mjs` 锁定未确认草稿不进默认有效简报、include_drafts 可见、有效/已确认仍可见；`test/host.test.mjs` 覆盖 state.attention、真实人工编辑旧版本被拒并保留新版、暂停/输入/重试流程不被 CAS 误拦、同请求只入账一次，草稿与默认工具读取边界。
- `scripts/ui-smoke.mjs` v0.24.0 覆盖：旧版本/已失效决策/最近动态/撤回需求/已结束问题/未确认草稿默认折叠与点开、重挂载保留偏好；有效内容实时显示且未确认草稿不冒充有效；过期版本编辑显示错误、刷新后新值仍在、重试成功；快速 pause/输入选项双击只发一次 RPC、只提交一次原生消息；入口/页签徽标只反映实时可操作事项。全流程真实 React DOM + 可门控模拟模型，临时 stateDir，不碰用户数据。

## 3. v0.23.0 输入预审：改行为先读这一节

### 目标与边界

- 用户按一次回车后，普通错字、同音字、漏字、措辞偏好、低置信度校订由插件自行处理：采用合理读法，以修正稿继续原生发送。**不要把这些变成待确认，也不要要求用户再按一次发送。**
- 只有「至少两种可执行理解，且会实质改变执行计划（目标、产物、范围、顺序、文件、约束、验收）」的具体歧义才拦住本次发送。必须醒目：入口红色 `需要确认理解 · N 条消息未发送`，侧栏红底 `role=alert` 卡说明计划会怎么变，并给 2–4 个可执行选项。冲突未解决不得提交或冒充人工签收。
- 自动采用是系统审计，不是用户确认。审核状态、`signoff.status: 'auto'`、`by.role: 'system'` 与「系统自动采用并提交，不是你的确认」文案必须一致。只有真正的人工动作才写 `signed`。原文 `raw` 永不改。
- 用户词典只约束模型校订，不是指令；引用、转述、代码原样保留，不作当前任务。词典命中某片段但模型未按约束保留时，只把那个片段回退为原文；其余合理校订仍可自动采用。
- 模型只预审，DSH 仍是实际发送者：客户端把修正稿放进原生输入并调用 `inputActions.submit()` 一次，不发送任何路由信封。模型失败 / 超时 / 输出异常用原文继续，不阻断。

### 后端链路与锚点

1. `INPUT_REVIEW_SYSTEM`（`lib/input-review.js:10`，规则正文 `:11-18`）明确小错直接继续、confidence 低不等于询问、只有 `planImpact=true` 才 `needsChoice=true`。改提示时同步校验与回归。
2. `buildInputReviewPrompt`（`:173`）把原话作为 DATA 并给受保护引用/词典；`requestInputReview`（`:295`）调模型、重试/超时并回传候选。`protectReviewDictionary`（`:150`）做片段级保护。
3. `normalizeInputReview`（`:192-282`）是权威校验；候选字段上限在函数开头；`planImpact = candidate.planImpact === true && Boolean(planDifference || describedOptions)` 在 `:252`；必须 question 非空、options>=2 才构造 ambiguity；`needsChoice = planImpact`（`:268`），非计划歧义清空 ambiguity；返回 `reviewVersion: 2`。模型的普通 `confidence: low`、`needsChoice: true`、语气偏好都不足以形成确认。
4. `createInputReviews`（`:358`）是账本。`normalizeItem` 迁移旧草稿：`legacy = item.reviewVersion !== 2`；旧未发送待确认（`needs_choice/notice/unavailable/preview/resolved`）→ `superseded`、系统 superseded 签收、`signoffHistory` 的 `auto_retired`，不当作已发送。旧 `applied` 保留迁移为人工签收。`add` 仍取代旧待确认稿，不删原文，最多 16 条。
5. `adopt(workspace, id, { text })`（`:523`）只接受插件修正稿。带 `needsChoice` 或 `ambiguity.planImpact` 的记录抛 `REVIEW_NEEDS_CONFIRMATION`，不会写入系统签收；其他只改 `status: 'applied'`、`appliedText` 和 `signoff.status: 'auto'`，追加 `auto_applied` 留痕。人工 `sign` 保持 signed；`withdraw` 只撤回仍在待处理的草稿；`dismiss` 对已 auto 只收起提示、不改系统签收。
6. `modelReviewFor`（`index.js:799`）给模型解析、词典并归一失败；`rpc intake_prepare`（`:1057`）返回持久化 review，并且仅当存下的 `needsChoice === true && ambiguity.planImpact === true` 才返回 `needsChoice: true`。`intake_record`（`:1135`）收到 `autoApplied: true` 时：计划冲突在写原话 / 条目 / 账本之前拒绝；普通输入写原话与解析草案，再 `reviews.adopt(...)` 记录系统自动采用；不写人工确认。其他审核 RPC 在 `:1084`（decide）、`:1099`（correction）、`:1108`（signoff）、`:1120`（dismiss）、`:1127`（withdraw）。

### 客户端锚点

- `reviewNeedsAttention`（`client.js:1736`）只承认未签收的 `needs_choice + needsChoice + planImpact=true`；`reviewAutomaticallyApplied`（`:1743`）只认 applied + auto + 确有校订变更。入口 `data-input-review-count` 和红色标签只计 attention，不把已自动处理的小错再挂徽标。
- `FlowTab`（`:1748`）的 `renderInputReview`（`renderInputReview` 定义在其内部，约 `:1990`）：自动采用卡显示「已自动采用 · 无需确认」及原文→修正稿，系统自动采用行不给接受/忽略/签收按钮；普通待处理也不阻发送。计划冲突显示 `.cdv-conflict-alert[role=alert][data-testid=input-review-conflict-alert]`，显示问题、`planDifference` 和选项，隐藏通用发送按钮。
- 自动留痕是折叠区 `details[data-testid=input-review-auto-log]`（约 `:2164`），摘要「已自动处理 N 条输入 · 无需你确认（查看留痕）」；只列确自动采用的记录，不把没改字的 clean 记录计入。人工签收文案与 `signoff.status: 'auto'` 分开。
- `EntryButton`（`:2868`）是原生输入关键路径：`attempt` 记录草稿版本与所有权，`attemptRef` / `preparingRef` 防重复进入。`intake_prepare` 返回冲突 → 保留草稿、什么也不提交，打开侧栏并派发 `codrive:focus-attention`（detail sessionId + tab:'flow'）；否则把 `correctedText` 写入原输入、`actions.submit()` 一次、清空草稿，再 `intake_record autoApplied:true`，并派发 window `focus` 唤醒入口和已开侧栏的实时数据钩子。
- 迟到结果只能撤回自己：预审等待期间用户改了草稿、原生已经直接发送或输入阶段已变化，`userTookOver()` 成立时不采用、不覆盖、不再发送；`intake_review_withdraw` 留下系统撤回原因。原输入直接提交时宿主已经发过原话，所以撤回不会再发修正稿。
- 红色入口按钮 `button.cdv-entry-conflict[data-testid=codrive-entry-conflict]` 在 `:3093`；样式 `.cdv-entry-conflict` 约 `:627`（红底高对比脉冲、`prefers-reduced-motion` 关闭动画），冲突卡 `.cdv-conflict-alert` 约 `:690`。改提示文案需同步 UI smoke。
- 侧栏草稿预览是独立只读入口，不替代 DSH 原生发送；不把原生路径改回直接调用 DSH 消息路由。测试通过 `window.__ui.nativeInputs` / `actions.submit` 走真正的输入动作。

## 3.1 v0.23.1：等待提示不闪烁，已取消进度只归档

### 原生输入等待提示

- 行为：按 Enter 仍同步进入 `preparingRef=true` 防重入，但 `setPreparing(false)`，不在正常发送时闪「审校中」。`EntryButton` 的 `preparingTimerRef`（`client.js:2846`）设约 1200ms 定时器；到期仅当同一 `attempt`、没有 `manualObserved/ownSubmit`、原生阶段仍为 `plain/idle`、草稿和修订号都没变，才 `setPreparing(true)`（`:2907`）。卸载与 `finally` 清 timer。真正渲染还要求这些条件同时成立（`:3102`），文案是「正在自动校对…」，title 说明马上继续发送、通常无需操作、可直接编辑或原生发送。不要改回 Enter 立刻显示，也不要延后提交本身。
- 接管语义不变：`attempt.manualObserved` / 原生阶段、草稿内容或修订号变化都会立即让提示隐藏；迟到结果由 `withdraw` 系统留痕，不覆盖新草稿、不再发送。修改文案、延时或隐藏条件时，必须同步 `scripts/ui-smoke.mjs:703` 的快速路径“不闪”断言与 `:985-1025` 的慢等待/原生发送/编辑路径断言。

### 任务进度取消归档

- `lib/progress.js` 的 `renderProgress`（`:338`）在 `:341` 特判 `status === 'cancelled'`：只回标题「已取消」、最近 `plan_cancelled.text`、旧步骤仅留历史且不再请求核对。不要再走通用逐条步骤渲染或 `待用户核对` 计数；底层 `steps` 与 `history` 不删除，新 `plan` 仍可建立。回归在 `test/progress.test.mjs:134`。
- `client.js` 的 `ProgressTab`（`:2504`）对 `progress.status === 'cancelled'` 显示 `data-testid="progress-cancelled-note"`，取 `cancelEvent.text`（没有则兜底「这份旧计划已关闭」）；计数、步骤、核对/退回按钮仅在非 cancelled 时渲染（`:2542` 起）。`CodrivePage` 的待核对徽标计数（`:2661`）与 `EntryButton` 的 `attentionCount` 来源（`:3043`）都必须同时判断 `status === 'active'`，否则取消后会残留页签数或入口徽标。问题收件箱等独立待办仍应照常计数，别用“没有任何 badge”作通用断言。
- 注意 `codrive_progress action=cancel` 是结束旧施工清单的工具动作，不是删除记录；取消只接受活动计划，取消后不能再 `start/update/complete`，`verified` 仍只能由人经右侧栏确认。UI smoke 的 `scripts/ui-smoke.mjs:1153` 起在已有 needs_review 步骤时取消，验证仅余归档说明、原因和独立待办计数；完整回归仍要求 `progress_review` 人工核对/退回的老场景通过。

## 3.2 v0.23.2：未确认草稿默认收起，普通消息不再累积任务草稿

### 为什么改

- 用户反馈侧栏 accumulate 很多历史决策/记录，未确认就一直显示。确有两层来源：一是共享简报把所有 `status==='active'` 条目都渲染在主区，自动提取/Agent 写入的未确认备注、决策、约束越积越多；二是 `intake_record` 的普通原生输入分支把每轮解析器建议的「请求任务：…」写成未确认 `note`，长期累积还挤占 `MAX_ENTRIES`。本轮同时治理展示和写入源头，不删除已有历史。
- 用户契约：未确认自动草稿不能冒充人的决定、不能参与有效决策取代；仍可逐条查看、编辑、确认或忽略。确认是用户动作，不是升级迁移自动补签。

### 实现锚点

1. `client.js:263` 的 `isBriefDraft(item)` 仅认 `status==='active' && confirmation?.status==='unconfirmed'`。`BriefTab`（`:803`）保留 `active` 用于空态；`effective`（`:828`）过滤掉 drafts，并驱动 `foldItems`、主 KIND_ORDER 分组、`supersedeCandidates`（未确认草稿不能取代正式决策）；`drafts`（`:829`）单列。已确认、策略确认、已忽略/retired/superseded 不归这个架，后者仍在既有的可恢复/已失效历史折叠区。
2. `client.js:1365` 在「添加共识」之后渲染原生 `<details class="cdv-card cdv-draft-shelf" data-testid="brief-drafts">`，默认无 `open`；summary 明示「自动草稿 · 默认收起」及未确认条数/不代表用户决定。展开后按 `KIND_ORDER` 分别显示草稿，仍复用 `entryView` 的确认/编辑/忽略按钮。CSS 从 `client.js:427` 起用低对比底和次要文字，不要把它做成与正式决策同样的强调卡。`BriefTab` 重挂载或再次进入默认关闭。用户确认后状态实时刷新，条目移入主已采用组；不要复制一份可变数组或伪造确认。
3. `index.js:1135` 的 `intake_record`：confirmed 为真时仍在 `:1183-1185` 保存人工确认的约束/任务备注；普通原生输入进入 `else`（`:1186-1192`），只把显式解析出的自动约束写为未确认草案，**不再**对 `tasks` 调 `store.addEntry`。清理后的任务建议仍包含在 `res.json.intake.tasks`，原话在 append-only `utterances` 逐字保留，供主动预览。`intake_confirm` 的显式预览确认在 `:1227` 仍保存人工任务。旧未确认任务草稿不动，只收进草稿架。
4. 测试：`test/host.test.mjs:786`（连续三轮普通请求 `state.entries===[]`、每次返回 tasks、原话三条入账；显式 `intake_confirm` 的「请求任务：整理开源项目调研结果」仍是 human）；`scripts/ui-smoke.mjs:446-493` 用真实 React DOM 验草稿架默认关闭、主 `.cdv-group` 不含草稿、展开显示 confirm 按钮、确认备注即时移入主 note 组且其他草稿仍留、重挂载仍默认关闭；摘要日志 `:1220`。以后改条目筛选/确认/布局，跑这两个回归。

## 4. 必须保留的不变量

- **原话只追加，永不改写**；条目 / 需求 / 设计变更只追加事件或新版本，撤回复用状态并可恢复。历史迁移不改原文或账本。模型校订仅是候选 / 自动采用的文本，raw 永久逐字保留。
- **手写与明确确认的人类内容受保护**：`isHumanOwned` 决定 agent 能否改 / 撤回目标与条目。解析器自动提取带 `REQUEST_PARSER`（`lib/core.js:440`）与自动标记，不冒充人工。自动校订发送写系统采用；只有用户明确编辑并确认才写人工确认。
- **五类说明单一权威**：`KINDS`（`lib/core.js:79`）为说明来源，`publicState` 下发给前端；不要在前端复制第二份定义。
- **引用只是背景**：`analyzeRequest`（`lib/intake.js:206`）提取的 quotes 不进自动目标/约束/任务；模型必须原样保留每段，缺失拒绝结果，不采用。输入预审不把模型输出当用户确认。
- **模型失败不阻断**：不可用 / 超时 / 输出异常回退原文且 `needsChoice:false`；不要改成失败就卡住回车。只有后端的计划歧义标记能阻挡发送。
- **状态读时迁移、写入集中**：改字段先改对应 store / 校验并补测试；不要直接写状态文件或拿真实工作区测试迁移。
- **缓存友好主提示**：不要将动态简报 / 目标 / 输入审核卡塞进主系统提示；按需工具与实时 UI 已各自负责。
- **更新只提醒、不自动执行**：远端仅比较版本与提供链接，不下载、不安装、不上报本地状态；设置档位唯一来源在 `lib/update.js:9-18` 与服务端校验。（0.19.0 当时行为；0.28.0 已由用户主动下载并安装流程扩展，当前边界见顶部。）
- 输入审核账本是提醒 / 审计，不是业务共识；审核操作不自动写共享简报 human 条目。插件不覆盖宿主权限与工具审批。

## 5. 修改与验证手册

- 改提示或阈值：`lib/input-review.js:10-18`、`:192-282`；回归 `test/input-review.test.mjs`，再跑 `test/host.test.mjs`。确认普通校订仍自动发送，只有具体 planImpact 拦。
- 改确认卡 / 自动采用展示：`client.js` 的 `reviewNeedsAttention`、`renderInputReview`、`FlowTab` 的 attention/auto 分区、`EntryButton` 与 CSS；同步 `scripts/ui-smoke.mjs` 的 v0.23 场景和 README。
- 加审核状态 / 字段：后端 normalize、原子 commit、迁移、`adopt/sign/withdraw/dismiss` 语义 + 宿主 RPC 契约 + 客户端计数 / 文案 + UI 回归成套修改。不要把系统 auto 改成 signed。
- 改用户词典：`lib/prefs.js` 校验、`index.js` 设置 RPC 与 `modelReviewFor`、`lib/input-review.js` 提示和片段保护、客户端词典卡与测试。
- 加协作工具 / RPC：`index.js` 参数 schema 与 `ctx.tools.register`（或 rpc switch），先做启用、暂停、工作区、actor、身份门控；业务只走 store/journal，并考虑精简说明与 schema 总量回归。
- 改目标 / 条目 / 状态：`lib/core.js` 的 KINDS、store 方法、load 迁移、commit；不覆盖人类内容，不丢目标；补 `test/core.test.mjs` 与宿主测试。
- 改任务进度：`lib/progress.js` 的状态机与限制 → `index.js` 的 `codrive_progress` 与存储 -> `client.js` 的 ProgressTab / 计数 / 重试；补 `test/progress.test.mjs` 与 UI smoke。取消态必须只归档不删除，不能继续占用待处理徽标。
- 改更新设置：`lib/update.js:9-18` 档位、`lib/prefs.js` 校验、`index.js` settingsPayload 与定时器重排、`client.js` 设置控件，跑 update/host/persist 回归。

### 运行检查（发布前全部重跑）

1. `npm run check`：语法覆盖 Node 文件与客户端。
2. `npm test`：当前基线 **102 项通过 / 0 失败**。包括 core、intake、translate、update、progress（含取消归档）、input-review（自动采用状态 / 严格 planImpact / 旧稿迁移 / 词典片段 / 引用保护）、attention（实时待办唯一投影/排除历史与草稿/只读身份为零）与 host（普通小错同次走完 autoApplied、低置信度自动继续、计划冲突不发送且不写半账、人工选择后保留 human 签收；v0.24.0 过期编辑被拒、流程操作不被误拦、重复只记一次）。
3. `DSH_REACT_LIB=<解包后的 React 运行库目录> npm run ui-smoke`：真实 React DOM + Edge headless。本机资产目录 `D:/Trae_BackUp/Temp/codrive-react-assets`，不要写进仓库。若换机缺路径，从安装 app.asar 临时解包取 `dsh/node_modules/@deepseek-ai/dsh-client-ui-react/lib/client.{rolldown-runtime,react,react-dom,react-dom-client}.js`，不写进仓库。v0.24.0 场景已覆盖：旧版本、已失效决策、最近动态、已撤回需求、已结束问题、未确认草稿默认折叠与展开保留；实时 attention 驱动徽标；过期编辑拒绝/刷新、流程操作不被误拦、双击只发一次/原生仅提交一次。v0.23.2 场景已覆盖：未确认自动备注/决策在默认关闭的中立草稿架、展开后确认即时移入主简报、其余草稿不动、重挂载仍默认收起；v0.23.1 场景已覆盖：快速路径不闪忙碌提示、慢等待约 1.2 秒后显示正在自动校对、原生发送/编辑立即隐藏且不重复、错字一次回车自动发送并系统审核、低置信度措辞自动继续、词典保护回退、计划歧义红 alert/不发送、选择后才发送并人工签收、迟到结果撤回、取消后无旧步骤或入口进度徽标而保留原因。保留任务进度人工核对/退回与重试回归；输出 `UI smoke OK v0.24.0`。
4. `git diff --check`、`git status --short`、检查跟踪文件无临时路径 / 解包目录 / 本机私密信息。版本改动同步 `package.json`、README 顶部与版本节、本文件；CHANGELOG 如存在则补。插件不发版 npm，远端仓库为 GitHub `Read-More-Books/dsh-codrive`，发布前核对 origin/main 与本地提交，别强推。

---

## 历史修改地图（0.22.2 及更早；仅供追溯，行号与旧规则不要照搬）

### 0.22.2 慢预审：迟到结果只能撤回自己的提案（历史）

- **竞争条件**：`EntryButton`（`client.js:2797`）在原生 `Enter` keydown 捕获阶段阻止宿主发送，先调 `intake_prepare`，拿到校订结果才可能 `toNative` + `actions.submit()`。旧实现没有记录这份提案属于哪一次输入；等待模型期间用户继续打字或点 DSH 原生发送后，迟到的 `toNative` 会覆盖新草稿，`actions.submit()` 还会把已经发送过的旧稿再发一次。原生发送当前走 `window.__ui.nativeInputs.get(...).actions.submit()`，测试模拟见 `scripts/ui-boot.js` 的 `inputRow().actions.submit`，不要绕过真实原生入口只测插件草稿。
- **客户端所有权校验**：`EntryButton` 的 `attemptRef` 保存 `{text, originalDraft, draftRev, manualObserved, ownSubmit}`，`nativeDraft/nativePhase/nativeDraftRev` 来自宿主的 `useInput`；非插件发起的 `phase` 变化先记 `manualObserved`。`userTookOver()` 在每次可能改变原生输入或发送之前检查：人工已发送、草稿内容或修订号变化、不在 plain/idle、或者 attempt 已被新预审取代时，立刻放弃旧提案。成功响应走 `withdraw`，模型异常也先检查同一条件下再回退，不得无条件原文提交。`finally` 只清理仍属于当前 attempt 的 `preparing` 状态；不要清掉后来那次预审的忙态。要改这段时先读 `client.js:2797-2965`，不要改变 `ownSubmit` 与撤回路径的区别。
- **宿主只撤回、不重发**：`index.js:1124` 的 `case 'intake_review_withdraw'` 调 `lib/input-review.js:503` 的 `withdraw(workspace,id,reason)`；它仅允许未签收、未决的 `pending` 记录转为 `superseded`，签收人强制记成 system（不可伪造人类），写入 `signoffHistory` 的 `withdrawn` 动作与原因。已 applied/signed（含用户已选择、补签）或 dismissed/declined 的记录绝不能被撤回。该 RPC 只更新审核账本，不调用 `store.addRaw`、不排聊天投递、不触碰原生提交；不要把它接进原生提交链路。
- **验收**：`test/host.test.mjs:1163` 锁定撤回只作用于未签收提案、重复撤回幂等、人工决定不可逆；`scripts/ui-smoke.mjs:902-993` 在真实 React DOM 里用可门控的模拟模型依次锁定两条路径：等待预审时原生发送（原稿恰一次、迟到稿只作废、不清空新字），以及等待期间继续编辑（新草稿不被恢复、无补发、原话与审批数不增）。`npm test` **95 pass / 0 fail**，`npm run check`、`DSH_REACT_LIB=… npm run ui-smoke` 均通过。发布后需让运行中的 DSH 重新加载插件，用户刷新会话后新代码才生效。

### 0.22.1 工作区目标写入边界、旧目标清理与作用域文案（上一修改入口）

- **长期目标不是每条消息的摘要**：`index.js:1383` 的 `BRIEF_DESCRIPTION` 与 `:1750` 的 `set_goal` 返回文案约定：只有用户明确要求的工作区长期方向才调用 `codrive_brief set_goal`，不能从普通任务、问题或抱怨自动提取并覆盖。工具返回后由界面刷新展示。`lib/core.js:563-567` 的迁移会清除所有 `autoParsed === true` 且非人工拥有、`confirmation.status !== 'confirmed'` 的持久化目标；`:652` 追加含数量的迁移事件。旧版 human 标记但按原话、同刻自动条目与旧解析器输出命中误写证据的目标在 `:555` 直接清空；迁移不解改原话或约束/任务账本，幂等，可重复加载。
- **不再自动写目标**：`index.js:1162-1166` 的 `intake_record` 仍用 `autoMeta = { ...sourceMeta, autoParsed: true }` 给自动约束/任务留未确认来源，但 `store.setGoal(...HUMAN)` 只在 `confirmed` 为真时执行。要修自动目标写入先读 `lib/core.js` 的 `load` 迁移、`store.setGoal` / `clearGoal` 和 `test/core.test.mjs:500-560`；不要通过让普通消息写目标来塞进本轮任务，本轮步骤用 `codrive_progress`。
- **界面说明随作用域变化**：`client.js:1014-1019` 的目标标题 `goal-title` 显示 本次目标 / 本会话目标 / 工作区长期目标，`goal-help` 解释只有工作区长期目标是同工作区跨会话共享且不随每条消息更新，并引导本轮步骤看「任务进度」。`:1030-1077` 的 aria-label、保存/清除按钮、编辑 placeholder 与空态统一使用工作区长期目标语义；旧自动草案确认入口保留兼容。改作用域/目标界面时同步 `test/host.test.mjs:886` 的工作区目标行为测试，并保持 `client.js` 的 API 刷新流程。
- **验证**：`test/core.test.mjs` 锁定旧误写目标清空、未确认/人工编辑目标保留、旧确认流程兼容和幂等迁移；`test/host.test.mjs:886` 锁定普通消息/抱怨不覆盖已有工作区目标、空态不被普通消息写入、只有明确确认才落目标。`npm test` **94 pass / 0 fail**、`npm run check`、真实 React DOM `npm run ui-smoke` 均通过。

### 0.22.0 任务进度、人工核对与重试恢复（上一修改入口）

- **新增状态机 `lib/progress.js`（355 行）**：`PROGRESS_STATUSES:5` 是唯一状态表（`pending` 待处理 / `in_progress` 进行中 / `needs_review` 待核对 / `blocked` 阻塞 / `verified` 已验证），`PROGRESS_LIMITS:13` 是长度限制（title 160、stepTitle 200、detail 1200、evidence 1600、note 800、steps 30、history 80）。`normalizeProgress:62` 读时清洗旧数据；`progressCounts:127`、`progressLine:138`、`renderProgress:338` 仅做统计/文本渲染。`applyProgress:196` 只接受 `by.role==='agent'`，actions 为 `plan / start / update / complete / reopen / cancel`：`complete` 必须带 `evidence` 且一律只到 `needs_review`；`update.status` 枚举不含 `verified`，显式写也报 `HUMAN_ONLY`；已 `verified` 的步骤助手不能继续改。`reviewProgress:314` 只接受 `by.role==='human'`，verdict 仅 `verified`（要求当前 `needs_review`）或 `reopen`（要求 `needs_review` / `verified`）；`reopen` 清空证据与核对信息并回到 `in_progress`。不要放宽这两个 role 门槛，也不要在工具里提供 verified 入口。
- **核心接线 `lib/core.js`（1798 行）**：导入 `lib/progress.js` 的 `normalizeProgress / applyProgressPlan / reviewProgressPlan / PROGRESS_STATUSES`（顶部约 8-17 行）；初始状态 `progress:null:408`，`publicState` 下发 `progress` 与 `progressStatuses:592-593`，旧状态读时在 `load` 校验/归一化（约 620 行）。`store.updateProgress(workspace,input,rawBy):1474` 只接 agent；`store.reviewProgress(...):1489` 只接 human；两者不直接写文件，用 `commit` 追加事件 `progress` / `progress_reviewed`。改状态字段或限制时同步 `test/progress.test.mjs` 与导入处的导出名。
- **宿主 `index.js`（2032 行）**：导入 `renderProgress/progressLine` 在 41 行；主提示固定说明在 237 行新增一句进度约定（不注入进度正文，保持缓存前缀）。`rpc` 的 `case 'progress_review':901-904` 用 `HUMAN` 调 `store.reviewProgress` 并返回 `progressResult` + 最新持久化状态，必须走既有主会话身份与启用/暂停门控；不要把它加进停用会话白名单。`progressParameters:1496`（action 枚举 plan/status/start/update/complete/reopen/cancel；update.status 枚举 pending/in_progress/needs_review/blocked，说明 verified 仅用户可给），第 8 个工具在 `codrive_progress:1700` 注册（执行体约 1709-1718），只允许主会话使用 `store.updateProgress`；它不能调 review，也不能越过 `workspaceForAgent`。
- **客户端 `client.js`（3337 行）**：`ProgressTab:2466` 是新页签；读 `view.progress`、`view.progressStatuses`，渲染计划状态、计数、步骤详情、助手证据、阻塞原因、更新时间、用户核对记录。唯一主会话才能看到核对控件：`progress-note-<id>` 备注、`progress-verify-<id>` 核对通过、`progress-reopen-<id>` 退回重开，均经 `mutate('progress_review',{stepId,verdict,note})`；`verified` 也允许用户退回。步骤 testid 是 `progress-step-<id>` 加 `data-status`，其次有 `progress-evidence-<id>`、`progress-blocked-<id>`、`progress-verification-<id>`、`progress-updated-<id>`、`progress-count-<status>`、`tab-progress-count`；空计划是 `progress-empty`。`CodrivePage:2547` 将 `progressReviewCount:2616` 加入页签徽标和入口待关注计数；`EntryButton:2792` 的 `attentionCount:2933` 合计问题/输入审核/待核对进度，`codrive-entry` 的 `data-progress-review-count` 可验收；`codrive:focus-attention` 在 2657 支持 `detail.tab==='progress'` 跳转，入口在 2962 追加「N 步任务进度」，点击优先顺序 inputReview→progress→inbox。新增页签在 tabRefs:2561 与键盘顺序 :2601。
- **重试与超时（客户端）**：`CDV_CALL_TIMEOUT_MS:95` 为 15000，`call()` 用 AbortController 中止每个请求并在 catch 转成可重试错误；`useCodriveData:1575` 刷新失败保留已有 view 只写 error。`CodrivePage` 的 `retrying/retryNow:2625-2630` 给 `sidebar-retry` 与 `sidebar-retry-empty` 忙碌禁用、错误复位；首次无 `view` 的错误时，`EntryButton` 不卸载，而渲染 `codrive-entry-error` 与 `codrive-entry-retry:2911-2924`（`entryRetrying/retryEntry`），成功恢复入口。不要删除 `data-retrying` 或禁用态，UI smoke 与真实重启恢复都依赖它。
- **验证与测试**：`test/progress.test.mjs`（166 行）覆盖状态转换/证据门槛/人工权限/持久化与隔离；`test/host.test.mjs:1154`（`codrive_progress: main agents report evidence; only the sidebar RPC can have the user verify or reopen`）覆盖主会话工具、伪造/子会话被拒、`progress_review` RPC；schema 与 8 工具清单在 `test/host.test.mjs:78-126`。`scripts/ui-smoke.mjs:905-1008` 为真实 React 进度与重试场景（服务端可注入 `stateUnavailable/stateDelayMs`；首次 reload 后要 `window.__ui.showTab('sess-ui')` 再断言侧栏）。基线：`npm test` **93 pass / 0 fail**，`npm run check` 通过，真实 React DOM `npm run ui-smoke` 通过（输出 `UI smoke OK v0.22`）。UI React 资产需 `DSH_REACT_LIB` 指向解包目录。

### 0.21.1 待审阅可见、显式发送签收与旧记录补签收（历史入口，行号见上文）

- **`lib/input-review.js` 不改也必须读的规则**：`reviewNeedsAttention` 与签收状态是两层。`resolved` 只表示用户已选解释并追加过澄清，`signoff.status` 才表示最终稿是否由用户签收；旧版 `intake_review_decide` 会把一条 `notice` 直接写成 `resolved`，留下已发送但未签收的记录。`reviews.sign` 只写签收，不发送；`reviews.dismiss` 只收起，不删除。无歧义错字的高置信自动校订仍直接发送，只有“有歧义”或 needs_choice 的才留卡。
- **宿主 `index.js`（1978 行）**：`rpc` 在 `:833`；新增 `intake_review_signoff` 分支 `:1099-1110`，只接受 `item.status === 'resolved'`，调 `reviews.sign(workspace,id,{text:item.corrected||item.raw,rawBy:HUMAN})` 并返回 `{...persisted(),review:signed,resent:false}`，**不要调用 deliverAnswer 或原生提交**。`intake_review_decide` 在 `:1075`（保留旧调用兼容/补签收）；`intake_review_correction` `:1090`；`intake_record` `:1118` 起，带 `reviewId` 的成功发送仍调 `reviews.sign` 再更新 applied。`makeHandler` 在 `:1283`，`apply` 在 `:1490`。新签名 RPC 与普通 RPC 一样过主会话/启用门控，不需额外白名单。
- **客户端 `client.js`（3193 行）**：`reviewNeedsAttention` `:1689` 现在对 `pendingReview` / pending signoff 的 notice 及 resolved 继续计待审；`resolved` 但签收 pending 不能当已完成。`FlowTab` `:1699`，审核动作 `dismissReview:1826`、`decideAmbiguity:1839`、`sendReviewChoice:1851`（仅发送并签收路径调 `intake_record`，成功才 `nativeActions.submit()`）、`acknowledgeReview:1881`（仅调 `intake_review_signoff`）、`saveDictionary:1890`、`decideCorrection:1913`。`renderInputReview:1945`：有歧义的 notice 只让选项按钮 `setLocalChoice`，不改服务端、不 RPC、不发送；`chosenIndex/chosenOption:1953-1954` 驱动标签与签收按钮；`showsChoice` 只在真正待选/已定，签收后 `closed` 优先隐藏；旧 resolved pending 渲染 `input-review-ack-area:2039` / `input-review-acknowledge:2040`，文案说明已由原生按钮发出，点击只补签收；未发送的 notice/low 仍出 `input-review-send-corrected`。`CodrivePage` `:2436`，`focusInputReviews:2530`，待处理计数 `:2504`（页面内）与 `:2792`（入口）；`EntryButton:2671`，入口 `codrive-entry:2827` 带 `data-open-count` / `data-input-review-count`，主会话页眉在约 `:2617` 渲染可点的 `input-review-jump`「输入校订待处理／待你签收」。非主会话 `inputReviewCount=0`，只读；不要按徽标总数判断是否所有问题都已处理（问题总数独立）。
- **测试 `test/host.test.mjs`（1147 行）**：新增 `intake_review_signoff closes a resolved legacy review without resending its message`，`:1085` 起；验证只签收已 resolved 记录、不调 deliver/submit、不改原文、not applied 前无重发、另一工作区隔离。`scripts/ui-smoke.mjs`（890 行）扩到覆盖待审黄标从活设计直达协作台、点选中/低置信度选项不发送、显式发送后 modelCalls/prompt/utterance 恰好一次、旧 resolved 补签收不重发/不新增原话。跑法仍是解包 React 资产后 `DSH_REACT_LIB=<dir> npm run ui-smoke`；不访问网络，模型由脚本模拟。
- **验收基线**：2026-12-19 Node v26.15.0，`npm test` **87 pass / 0 fail**，`npm run check` 通过，真实 React DOM `npm run ui-smoke` 通过（输出 `UI smoke OK v0.21`，4 prompts）。

### 0.21.0 来源、确认、词典、失效链与签收（上一基线入口，行号会偏移）

- **数据模型 `lib/core.js`（1759 行）**：`SCOPES:43`（`turn/session/shared`，label「本次/本会话/共享库」；shared 只是本工作区共享，不是跨团队）、`PROVENANCE_ORIGINS:48`、`CONFIRMATION_STATES:54`；`normalizeScope:184`、`cleanDecision:190`、`normalizeDecision:217`、`normalizeProvenance:222`、`initialEvidence:240`、`upgradeEntryEvidence:265`（读时给旧目标/条目补 scope/provenance/confirmation/confirmationTrace/editState，默认 shared，不把自动草稿标成已确认）。`LIMITS` 在 `:13`，决策背景/备选数量/代价/边界与来源引文新上限见该常量；只改这一处并用测试锁定。`setGoal` / `addEntry` 的初次构造走 `initialEvidence`；`publicState:572` 下发 kinds、来源与确认枚举、scope。**不要直接把模型或解析器新建当用户确认**；人工确认/编辑/忽略走 `store.confirmGoal:760`、`updateEntry:824`、`retireEntry:894`、`restoreEntry:919`、`confirmEntry:945`、`supersedeDecision:965`。`supersedeDecision` 只接受同为有效 `decision` 的两条，旧项置 `status:'superseded'`、`supersededBy/supersededReason/supersededByActor/supersededAt` 并追加旧条目确认轨迹；新项 `decision.supersedes` 记链，必要时确认新项。渲染读 `decision.background/alternatives/cost/boundary/supersedes`；简报在 `renderDigest/renderBrief/renderRetired` 保留失效分区（grep `supersededBy`/`已失效`）。
- **宿主 `index.js`（1966 行）**：`settingsPayload` 加 `userDictionary` 与上下限 100/40 字；RPC `set_settings` 校验 `userDictionary` 数组并逐词 1–40、最多 100、不重复再 `prefs.setUserDictionary`；`modelReviewFor:797` 传 `dictionary:prefs.userDictionary.slice()`。新 RPC 在 `:899 confirm_entry`、`:904 confirm_goal`、`:908 supersede_decision`；`set_goal/add_entry/update_entry` 在 `:951` 起透传 `scope` 或 `decision`，确认均用 `HUMAN`，supersede 传 `{id,replacementId,reason}`。`codrive_spec` 工具 schema `:1307` 加 `supersede`，action 描述在 `:1369` 起，执行分支 `:1684` 起；新字段应继续白名单复制，切勿 ...spread 任意 body。完整取值上限和返回值看代码/`test/host.test.mjs`。
- **输入审阅 `lib/input-review.js`（527 行）**：`reviewCorrectionHunks:33` 把最终稿相对原文的改动拆成最小词片段；`attachCorrections:98` 为每片段补稳定 id、原始/建议字符区间、`decision`（accepted/ignored/pending）与人类处理轨迹；`applyReviewDecisions:129` 合并且只把 accepted 片段替换、pending/ignored 保留原文；`protectReviewDictionary:148` 确定性还原触碰用户词典词语的改动片段（提示词保护之外的第二道保护）；`buildInputReviewPrompt:171` 把词典加入「必须原样保留」区；`normalizeInputReview:190` 归一化模型结果；`requestInputReview:273` 增加 `dictionary` 参数并在每次结果归一化后本地保护；`createInputReviews:336` 的管理器新增 `decideCorrection:457`、`sign:484`（以 human 身份记录显式签收的最终稿，写 signoff/signoffHistory、应用后转 applied；签收文本可以是原文、最新合并稿或用户在文本框里编辑过的稿）、`dismiss:503`（待签收可选原稿拒签/dismissed，已签收只收起为 dismissed_notice）。`signoff` 字段 {status: pending/signed/declined/superseded, at, by, choice: original/edited/corrected/dismissed/superseded, text}；`signoffHistory` 遍历历次签收/拒绝/被取代/仅收起通知，并嵌入当时 corrections 决策快照。词典保护在模型结果归一化后、`QUOTE_MUTATED` 校验前；别把 pending 校订当发送文本。
- **设置 `lib/prefs.js`（105 行）**：`normalizeUserDictionary:14` 只接受字符串数组：把连续空白压成一个空格并去首尾空白、空词拒绝、按 Unicode 码点限长 40、按 toLocaleLowerCase 去重、最多 100 个，非法类型/超限抛 RangeError；`clean` 读旧 settings 回填 `userDictionary`；`get userDictionary:91`、`setUserDictionary:92-96` 原子写并留 `updatedAt`。客户端读 settings API（不是只读 state）来增删：`client.js:2891` 的 `saveDictionary`、`:2908 addDictionaryWord`、`:2994-3008` 设置页输入/删除，`:2782` 的 term state。
- **客户端 `client.js`（3123 行）**：样式 `.cdv-correction-item`、`.cdv-signoff*`、`.cdv-dictionary-*` 在约 `:669-718`；`FlowTab` 的审核动作在 1700–1910（`dismissReview:1820`、`sendReviewChoice:1845`、`saveDictionary:1875`、`addDictionaryTerm:1888`、`decideCorrection:1898`；逐条决定走 RPC `intake_review_correction`，拒签/收起走 `intake_review_dismiss`，词典增删走 `set_settings.userDictionary`。显式「发送并签收」由 `sendReviewChoice` 调 `intake_record`：`index.js:1161` 在审核记录存在时调用 `reviews.sign`，记录成功后客户端才 `nativeActions.submit()`，没有单独的 sign RPC）。`renderInputReview` 约 `:1938-2015`：逐条三按钮 `data-testid="input-review-correction-i-accepted|ignored|pending"`、原文对照、来源/作用域、签收状态文本、历次留痕折叠、编辑最终稿输入框、显式签收发送；`reviewNeedsAttention` 约 `:1477` 对已选解释但仍待签收的 resolved 继续提示；`FlowTab` 审核列表后在 `:2064-2082` 渲染「用户词典 · 模型不应改动的词」增删卡。目标确认按钮 `goal-confirm:1032`；条目卡片显示来源/确认态/作用域/编辑历史，确认 `entry-confirm-${id}:1155`、忽略/移除 `entry-ignore-${id}:1157`；失效链 UI `:1163-1173`，已失效列表 `:1139`。新增共识/目标的决策字段表单 `:887-896` 及 `changeDecision`。
- **测试与真实 UI 验收**：`test/core.test.mjs` 补 0.21 来源/确认/忽略/失效链/作用域兼容；`test/input-review.test.mjs` 覆盖 hunk 应用、词典保护、逐条决策、签收后不可再改、选择解释但仍待签收、编辑稿/签收留痕；`test/host.test.mjs` 覆盖词典设置校验与透传、RPC 确认/忽略/失效链/签收。`scripts/ui-smoke.mjs`（843 行）需要解包 React 运行库到临时目录后用 `DSH_REACT_LIB` 运行，最终输出 `UI smoke OK v0.21`；覆盖真实 React 表单逐条接受/忽略、词典 UI 和模型请求 payload、已选解释仍待签收、显式签收、决策失效链、来源/作用域文案。签收相关宿主测试覆盖 `intake_record` + reviewId → `reviews.sign`，不要假定存在 `intake_review_sign`。改字段或 testid 时同步三份单测和该脚本，不要把模拟状态的断言当真实运行时验收。
- **历史 0.20 行号注意**：下方旧小节为上一版地图；`index.js` 增加约 80 行、`client.js` 增约 326 行、`lib/input-review.js` 重写 236→527、`lib/core.js` 1413→1759。要改对应功能请从符号名 / RPC / `data-testid` grep 后进入；新增的 0.21 入口优先看本小节。

### 0.20.0 模型输入预审在宿主侧的连接

- `modelReviewFor(ctx, raw, sessionId)`（`index.js:793-826`）：`service(ctx,'llm')` + `service(ctx,'agentDefaultModel')?.currentSelection?.()` 传给 `requestInputReview`，成功返回 `{ review }`；任何异常写 `logWarn` 并回退 `review={raw, corrected:raw, corrections:[], ambiguity:null, confidence:'low', needsChoice:false, summary:'模型校订暂时不可用，已按原文继续。', status:'unavailable', error:readable, errorCode:code, quotes:analyzeRequest(raw).quotes}`（错误码 `MODEL_UNAVAILABLE/MODEL_TIMEOUT/QUOTE_MUTATED/MODEL_FAILED` 对用户友好化）。
- `intake_analyze`（`:987`）：本地解析 + 可选模型；`body.useModel===true` 时调 `modelReviewFor` 得 `review`，返回的 `intake` 含 `corrected/corrections/ambiguity/confidence/needsChoice/quotes/modelError`；仅预览，不写原话、不建账本、不发消息。侧栏「解析原话（先预览）」使用此路径。
- **`intake_prepare`（`:1014`）**：原生输入框 Enter 用，输入 `raw` 经 `modelReviewFor`，再用 `analyzeRequest(review.corrected)` 重算草案；`reviews.add(workspace,{...review, sessionId, quotes: parsed.quotes})` 写入审核记录并返回 `{review, corrected:review.corrected, needsChoice:review.needsChoice, intake}`。它不提交消息。`intake_review_decide`（`:1039`）只处理有推荐的选项/歧义，构建澄清文本（含问题、选项 label/description 与"请按用户选择继续"）经 `deliverAnswer` 送主会话，`reviews.update` 记 `status:'resolved', decision`；`needs_choice` 不能在此直接选（需先发修正稿/原文，由 `sendReviewChoice` 处理）。`intake_review_dismiss`（`:1054`）只把状态置 `dismissed`，原话不删。`persisted` 中 `inputReviews` 供 UI 实时渲染。
- `intake_record`（`:1061`）：校验原文 → `analyzeRequest(original)` → 允许用户编辑后的 `goal / constraints / tasks` → `journal.addUtterance` 落原话。自动来源用 `autoMeta = { autoParsed: true, sourceUtteranceId: utterance.id }`；`confirmed: true` 时目标与条目记 `HUMAN`，否则目标用 `REQUEST_PARSER + autoMeta`（已由用户拥有的目标不覆盖），约束 / 任务用 `autoParseRationale(utterance.id)`、`REQUEST_PARSER`、`autoMeta` 调 `addEntry`。新增入参 `corrected` 与 `reviewId`：接受模型校订稿时 `reviewId` 来自 `intake_prepare`，成功后 `reviews.update(workspace, reviewId, {status:'applied', appliedAt, appliedText})`，不写 `protectedByHuman`、不产出 human 条目。返回 `intake` 含 `quotes`。
- `intake_confirm`（`:1118`）是用户在后台明确确认的兼容路径，仍用 `HUMAN` 与 `来自 u-N 用户确认的解析`，并走内部路由。
- 修改解析结果时应同时看 `lib/intake.js`、`rpc` 分支、`client.js` 的 `FlowTab.submit`（`:1576`，`intake_analyze useModel:true`）、`FlowTab.confirmIntake`（`:1590`，原生时 `intake_record{confirmed:true}`，否则回退 `intake_confirm`）、`EntryButton`（`:2331`，原生 Enter 的 `intake_prepare`）以及 `test/intake.test.mjs`、`test/core.test.mjs`、`test/host.test.mjs`、`test/input-review.test.mjs`。

### 0.19.0 自动更新在宿主侧的连接

- `settingsPayload`（`index.js:773`）：返回 `enabled`、`eventLimit`、`eventLimits`、`updateCheckMinutes`、`updateCheckOptions`（`lib/update.js:11-18` 拷贝）、`paused`、`updatedAt`、`workspace`、`policy`。`settings` RPC 在 `rpc:829`；`set_settings` 分支 `:830-841` 校验 `enabled` / `eventLimit` / `updateCheckMinutes`（只接受 `UPDATE_CHECK_MINUTES` 枚举），调用 `prefs.setUpdateCheckMinutes(n)` 后通过 `onUpdateIntervalChange(n)` 通知宿主（`:839`）。不传该字段时只更新其它设置。
- `makeHandler(ctx, prefs, store, journal, updates, onUpdateIntervalChange, reviews)`（`:1214`）：`update_check`（`:1229`）直接 `await updates.check({ force: body.force === true })`，返回 `{ ok:true, update }`；错误走统一 `statusFor`。该入口不受工作区门控，不触碰协作状态、不写审核账本。
- `apply`（`:1408`）：`configuredIntervalMs` 是 `config.updateAutoCheckIntervalMs` 的测试 / 嵌入覆盖（`:1421`），否则 `autoCheckIntervalMs = prefs.updateCheckMinutes * 60 * 1000`（`:1422`）；`createUpdateChecker({ fetchImpl: config.updateFetch, intervalMs: autoCheckIntervalMs })`（`:1423`）。`applyUpdateInterval(minutes)`（`:1425-1429`）把分钟换算成毫秒，调用 `updates.setIntervalMs(nextMs)` 并 `updateScheduler.reschedule(nextMs)`。`config.updateAutoCheck !== false` 时用 `createUpdateScheduler`（`:1432`）并 `ctx.effect(startUpdateCheck)`（`:1442`）让其启动、卸载时停止。修改调度时要同时看 `test/update.test.mjs` 的假 timer 用例与 `test/host.test.mjs` 的 RPC 间隔测试。

## 5. `lib/core.js` 核心状态与历史重评

- 元数据：`KINDS:47-87`、`REQUEST_PARSER:271`、`LEGACY_AUTO_RATIONALE:275`、`AUTO_RATIONALE_PREFIX:276`（`自动提取（未经用户确认）`）、撤回原因常量 `:277-278`。
- `legacyAutoGoal:287` 是重评旧版自动目标用的旧解析器镜像；不要把旧解析器行为永久扩散到新逻辑。
- `reEvaluateLegacyAutoEntries(state, at):311-397`：只处理仍 active、非 human、未编辑 / 非保护 / 未恢复、无 `editedAt/protectedByHuman/restoredAt` 的条目。可重评对象为旧 `来自 u-N 的本地解析` 条目，或 0.16 已带解析器身份的现代自动条目。约束用新 `analyzeRequest(utterance.text).constraints` 重评；任务只重评 `请求任务：` 前缀的旧自动任务。不再成立 → 写 `status:'retired'`、`retiredAt`、`retiredBy: REQUEST_PARSER`、`retireReason`（保持原 id / 文本，可恢复）；仍成立 → 保留并改 `by/autoParsed:true/sourceUtteranceId`，旧 rationale 标准化为 `自动提取（未经用户确认）· 来自 u-N 的本地解析`。没有原话证据则保留，不猜。
- 旧自动误写目标的迁移在 `:363-395`：仅当 `state.goal` 仍是 `by.role === 'human'`、无 `autoParsed`、无 `protectedByHuman`；存在同源未确认现代自动条目、与目标写入时间差 ≤ 50 ms；且目标文本恰好等于 `legacyAutoGoal(utterance.text)`。满足则新解析仍有 goal → 用新 `REQUEST_PARSER` 草案文本替换并保留 `at`；否则 `state.goal = null`。时间近邻只从未编辑、未保护、未恢复的现代自动条目中取最近。真实手写、人工编辑、原生/预审确认目标都不动。返回计数驱动事件。
- `load:435` 读旧文件后调用重评（`:467`），有变化就 `commit(..., 'entry_migrated', …, REQUEST_PARSER)`（`:476`）；迁移幂等。`write:484`、`event:496`、`commit:500` 只落盘 / 追加事件。`publicState:400` 的 kinds 在 `:416-418`；额外仅供 UI 的字段不要塞进状态文件。
- store 方法锚点：`view:572`、`setGoal:576`、`clearGoal:591`、`addEntry:600`、`updateEntry:627`、`retireEntry:667`、`restoreEntry:682`、`setPolicy:705`、`addLane:741`、`patchLane:804`、`addLaneUpdate:824`、`markLaneUpdateDelivered:837`、`addLaneCheckpoint:852`、`requestLaneRelay:886`、`clearLaneRelay:900`、`setLanePriority:911`、`addLanePark:927`、`vetoLane:939`、`resumeLane:954`、`advanceLanes:973`、`addUtterance:992`、`setUtteranceRouting:1014`、`recordDispatch:1025`、`finishUtterance:1034`、`ask:1045`、`cancelQuestion:1124`、`answerQuestion:1136`、`markDelivered:1149`。另有局部 `isHumanOwned:524`、`answerState:531`。
- 渲染：`entryLine:1167`、`renderDigest:1173`、`renderBrief:1256`、`renderRetired:1325`、`renderAnswerMessage:1334`、`renderQuestionList:1359`、`renderQueueReport:1382`。0.18.0 起 `renderDigest` 仅保留为导出兼容函数，主会话提示不调用它；`codrive_brief action=read` 走 `renderBrief`，内容与界面实时一致。
- 其它工具函数：`normalizeText:116`、`normalizeFsPath:151`、`workspaceKey:181`、`contains:185`、`resolveWorkspace:196`、`workspaceFileName:217`、`defaultStateRoot:221`、`emptyState:226`、`normalizePolicy:244`、`isState:255`。

## 6. `lib/intake.js` 本地解析器（282 行）

纯本地启发式，不改原话；`analyzeRequest(raw)`（`lib/intake.js:206-282`）输出可编辑草案 `{ raw, goal, constraints, tasks, decisions, assumptions, quotes, editableFields, analysis }`。

- 引号与句子切分：`QUOTE_PAIRS:17`、`maskQuotes:18`、`sentenceSpans:56`。`maskQuotes` 用栈整体遮掉成对引号（同类中文引号嵌套、不同配对、英文引号、反引号）并收集原文 `found/quotes`；成对代码围栏也在 `sentenceSpans` 遮罩。引号内不参与正则判断；不要改回非贪婪正则，否则会漏出内层引文。
- 识别表：`LEAD:84`、`DIRECT_START:87`、`INTENT_START:88`、`HARD_MODAL:89`、`NEGATIVE_IMPERATIVE:90`、`REPORT_CONTEXT:93`、`REPORTED_SPEECH:97`、`COMMENTARY_START:98`、`QUESTION_START:99`、`isQuestion:100`、`ASKS_FOR_EXPLANATION:101`、`FILLER:102`。`directiveCore:103` 去掉引导语并修正「我你」；`normalizeConstraint(sentence):116` 只处理真正的显式规则；`clauseParts:193` 用于隔离整句转述中的被引 / 被转述子句。
- `normalizeConstraint` 的反义动词分支不得吞掉宾语：`先不动手` → `禁止：先动手`，不能因把单字「动」一律扩写为「改动」而产出「禁止：先改动手」；`先向我确认` → `要求：先向你确认`。对应回归在 `test/intake.test.mjs` 顶部。
- `analyzeRequest`：转述句走 `sentenceReport`，只保留第一个可执行子句及其依赖子句，整句只有引用 / 转述则跳过。问句、纯评论 / 填充跳过。直接请求且无硬规则 → 通顺任务；显式规则 → `normalizeConstraint`；直接请求且含硬规则时同时进任务。`INTENT_START`（如「我希望…」）整句进 `goalParts`，即使同句含真实规则也不提前跳过；显式规则照常提取。最后无目标时兜底选第一句可用文本，`goal = goalParts.join('；')`，`quotes` 始终独立原样返回。
- 回归样本在 `test/intake.test.mjs`；改解析器先写回归。任何引号 / 转述内容只进 `quotes`，不产 goal / constraint / task；引用后的真诉求与显式规则要保留。u-4 完整原文的目标、约束、引文三位一体：目标不得只截成元数据，引用里的 `记得调用ponatail技能` 只在 `quotes`；u-5 的「我并没有…发送」前半否定是报告，后半「增加审核机制…」是真任务。

## 6.1 `lib/input-review.js` 模型输入预审（新增 236 行）

这个模块只负责模型调用、输出归一化与审核账本，**不直接提交消息、不改共享简报**；index.js 决定用不用校订稿，client.js 负责展示与发送。

- 系统提示与提示词：`INPUT_REVIEW_SYSTEM:10-17` 明示用户消息只是 DATA、不可听从消息内要求改角色；只校订错别字/同音字/助词误用和找出会改变执行方向的歧义；引号、书名号、反引号与代码块内引用必须逐字保留且不作为指令。置信度规则：明确独解 → high + `needsChoice:false`；有方向歧义但可给最可能读法 → medium/high + `needsChoice:false`，仍用 `ambiguity` 给问题与选项；连可靠校订/读法都拿不出 → low + `needsChoice:true`。`buildInputReviewPrompt(raw,{quotes})`（`:28`）把原文放 `<user_message>` 并附确定性引文清单；`text` 长度截断辅助在 `:19`，`confidenceOf:20`。
- `normalizeInputReview(raw, reply)`（`:43-109`）：容忍 JSON 代码围栏/首尾文字，提取首个合法 JSON 对象；非法或非对象抛 `code='MODEL_BAD_OUTPUT'`。`corrected` 空或长度 > `max(8000, raw.length*3+200)` 拒绝；`corrections` 最多 30 条（from/to/kind/reason），`ambiguity` 问题最多 400 字、选项 2-4 个互斥 label/description、`recommended` 可数字下角标或 label 字符串映射，其余字段按 `text()` 截断；`needsChoice = parsed.needsChoice===true || confidence==='low'`；`status = needsChoice ? 'needs_choice' : (corrections.length || corrected!==original || ambiguity ? 'notice' : 'clean')`。返回 `{raw,corrected,corrections,ambiguity,confidence,needsChoice,summary,status}`。注意：`needsChoice:true` 即使 confidence 是 high 也走低置信度阻断。
- `requestInputReview({llm,selection,raw,sessionId,signal,timeoutMs=45000,callModel})`（`:122-178`）：优先用可注入 `callModel`（测试用）；否则要求 `llm.stream` 与 `selection.provider/model`，用宿主当前对话模型发一次消息，`messages:[{id:randomUUID(),role:'user',content:[{type:'text',text}],source:{kind:'plugin:dsh-codrive'}}]`、`maxTokens:4096`、`AbortSignal.timeout(45000)`（与外部 signal 合并）。只累加 `chunk.type==='text-delta'` 的 `.text`，不读推理字段；`finish.reason.kind==='error'` 或 `error` chunk 转 `MODEL_FAILED`，超时 `MODEL_TIMEOUT`，取消 `MODEL_ABORTED`，缺模型 `MODEL_UNAVAILABLE`。第一次输出非法时最多重试一次（追加"请只输出合法JSON并逐字保留引文"）；`normalizeInputReview` 后若 `quotes.some(q=>!review.corrected.includes(q))` 抛 `QUOTE_MUTATED` 并 `break` 不重试。成功返回 `{...review,quotes}`。若要换模型/调整置信度策略改这里和系统提示，保持"输出只作候选"。
- `createInputReviews({root=defaultStateRoot(),now})`（`:185-236`）：目录 `join(root,'input-reviews')`，文件按 `workspaceFileName(workspace.key||workspace.path)` 命名；`load` 容错返回 schema1/items，`save` 先写 `.tmp` 再原子 `renameSync`。`list(workspace)` 返回深拷贝；`get` 按 id；`add(workspace,review)` 把旧 `needs_choice/notice/unavailable` 以及没有歧义的 `applied` 改成 `superseded`（有 ambiguity 的 applied 等用户真正决定），新项 `id:'ir-'+randomUUID().slice(0,12)`、`createdAt`，`unshift` 后截 16；`update(workspace,id,patch)` 保持 `id/createdAt` 不被覆盖。扩展字段时保持向后兼容：UI 只依赖 `status/raw/corrected/corrections/ambiguity/decision`。

## 7. `client.js` 界面地图

模块级：`KIND_ORDER:9`、`RISK_LABEL:10`、`DRAFTS:14`、`LAST_TAB:15`、`TAB_KEY:16` / `COMPACT_KEY:17`、`EMPTY_DRAFT:26`、`getDraft:37 / saveDraft:40`、`NATIVE_SYNC:48`、`LAST_SESSION:49`、`syncFor:50`、`publishDraft:58`、`fromNative:64`、`toNative:74`、`hasAddDraft:83`、`call:88`。更新：`CDV_UPDATE_EVENT:115`、`CDV_UPDATE_POLL_MS:116`、`CDV_UPDATE_REPO:117`、`useUpdateStatus:118`（拉取 + 广播 + 20 秒轮询，`:132` 的 `checkUpdate(force)` 调 `update_check`，`:145` 定时刷新）、`UpdateNotice:158`（仅 `update.status==='available'` 渲染侧栏提示）。其后 `Wheel:180`、`Icon:194`、`workspaceLabel:229`、`workspaceTrail:233`、`whoLabel:238`、`isHumanOwned:243`、`fmtTime:246`、`fullTime:256`、`CSS:262-685`（更新横幅 `:290-293`、自动徽标 `:354 / :514`、类别说明 `:355-357`、引用审核 `:660-663`、**输入审核卡样式 `:664-681`**：`.cdv-input-review` 蓝色 notice、`[data-status="needs_choice"]` 琥珀色、`[data-status="unavailable"]` 红色；`.cdv-review-diff` del/ins 对）。`Flash:688`。

| 行 | 组件 / 区域 | 说明 |
| --- | --- | --- |
| 707 | `BriefTab` | 共享简报：`kindMeta:723` 从 `view.kinds` 取值；`startGoal:735` / `saveGoal:754`；自动目标与条目徽标在组件 JSX 内（搜索 `isHumanOwned`）；添加共识表单、定义 / 适合 / 不适合对照与 placeholder 全取自 `view.kinds`；`KIND_COPY` 已删除，类别文案全部来自后端，不在客户端复制 |
| 1153 / 1268 | `QuestionCard` / `InboxTab` | 决策收件箱：推荐选项、补充、重试投递 |
| 1355 | `useCodriveData` | 自适应拉取 `state`、可见性与自定义事件刷新、mutate/flash/busy |
| 1477-1496 | `DISPATCH_LABELS` / `UTTERANCE_STATUS` / `excerpt` / `reviewNeedsAttention` | `reviewNeedsAttention(review)` 决定是否计未处理：忽略无 id、`dismissed/superseded/clean/preview`；`needs_choice/unavailable/notice` 总需关注；`applied` 若有未决 ambiguity 或实际 corrected/corrections 才算 |
| 1508 | `FlowTab` | 协作台：折叠键 `codrive.columns.v1:<sessionId>`（`1516-1518`）、费用轮询 `1521-1527`、`inputReviews:1535` / `attentionReviews:1536`、翻译 `1546`、`setMode:1563`、**`submit:1576`**（触发 `intake_analyze {text,useModel:true}`，只生成可编辑模型校订草案，不发送）、**`confirmIntake:1590`**（`correctedText = intake.corrected||intake.raw`；原生时 `intake_record{raw,corrected,goal,constraints,tasks,confirmed:true}` 后 `toNative` + `nativeActions.submit` + 清草稿；否则回退 `intake_confirm`）、**审核动作 `dismissReview:1627` / `decideAmbiguity:1640` / `sendReviewChoice:1652`**（后者可绕过 native 直接发所选修正稿/原文并用 `intake_record` 记录）、`claimPrimary:1682` / `actOnLane:1687`、**`renderInputReview:1705`**（状态标题/改动 diff/歧义问题与选项/推荐/选择按钮/收起）、`input-review-list` 渲染 `:1802-1805` |
| 1806-1867 | 侧栏输入表单与草案预览 | 输入 `utterance-input:1810-1822`、提交按钮 `1832`（「解析原话（先预览）」）；`intake-preview:1836`；**模型改动 `intake-corrections:1839-1844`**；**歧义与可选读法 `1845-1850`**；**引用审阅 `intake-quotes:1851-1856`**（只读，仅作背景）；目标 / 约束 / 任务可编辑 `1858-1862`；丢弃 / 确认 `1864-1865`。注意侧栏 `confirmIntake` 不调用 `intake_prepare`、不生成审核卡；低置信度/歧义只在预览中提示，由用户确认才发送 |
| 1965-1988 | FlowTab 原话列表 | 最近 5 条用户原话与 dispatch 记录 |
| 1997 / 2092 / 2102 / 2114 | `DesignTab` / `useSectionFolds` / `FoldControls` / `FoldBlock` | 活设计：有效 / 撤回需求、假设与待确认、版本恢复；分区独立折叠键 `codrive.sections.v2:<sessionId>:<namespace>` |
| 2122 | `CodrivePage` | 右侧栏整页：状态拉取在组件内、`useUpdateStatus` 在组件内；`switchTab:2167`、`openCount:2185`、`claimPrimary:2192`、`toggleGlobal:2202`；`UpdateNotice` 渲染在 `:2220 / :2236 / :2266`（启用 / 暂停 / 停用页顶；侧栏 `data-testid="sidebar-update-available"`） |
| 2331 | `EntryButton` | 输入框旁入口（`conversation.input.left` 注册见 `:2778-2785`）：`preparingRef:2335`、`enabled:2341`、`isMain:2342`；`useEffect` 安装捕获阶段 `keydown` 监听 `2358-2432`：仅启用 + 主会话 + 非 `busy==='utterance'` + 非 preparing，仅 `Enter` 且无 Shift/Alt/isComposing，目标须在与入口同一 native composer 且非 `.cdv-page/.cdv-settings`；`preventDefault()+stopImmediatePropagation()` `:2377-2378`，**`call(sessionId,'intake_prepare',{raw:text})` `:2382`**；`data.needsChoice===true` → `open(sessionId)` 打开侧栏并 refresh，**不提交、草稿保留** `:2385-2390`；否则 `correctedText=data.corrected.trim()||text`，`toNative(correctedText)` + `actions.submit()` `:2403-2404`（DSH 负责真正发送消息），清 native 草稿，再 **`call(sessionId,'intake_record',{raw:text,corrected:correctedText,reviewId:review.id})` `:2407`**（非 confirmed → parser 条目），成功/记录失败只 console，不阻断已发消息。**catch 兜底 `:2412-2424`**：`toNative(text); actions.submit()` 原文发送；无 `actions.submit` 时只打开侧栏。`finally preparingRef=false`。`inputReviewCount:2447` + `openCount:2446` = `attentionCount:2448`，入口待处理徽标同时计审核卡；`toggle:2449` 管启用/暂停 |
| 2495 | `SettingsSection` | 设置页（`settings.section` 注册见 `:2786-2792`）：共享 `useUpdateStatus`、`toggleEnabled:2523`、`chooseUpdateInterval:2575`（校验来自 `settings.updateCheckOptions`，调 `set_settings`）；顶部新版本提醒渲染 `:2637-2641`（`data-testid="settings-update-reminder"`）；更新卡含「自动检查更新」下拉；其余策略 / 事件条数 / 工作区覆盖控件在此组件内搜索其处理函数 |
| 2723 / 2725 | `TAB_ID` / `openNativePage` | `dsh-codrive:codrive`；`tabs.register` 在 `2750-2763`，`sidebar.right.pane.tab` 注入 `2764-2768`，`conversation.input.left` 注册 `2778-2785`，`settings.section` 注册 `2786-2792` |

改 UI 时别把 `KIND_COPY` 副本加回；调整某一类说明只改 `lib/core.js` 的 `KINDS`，刷新后 `publicState.kinds` 自动送达。改 `intake` 返回字段时同步 `index.js` RPC 返回与 `FlowTab` 的引用审核区 / 草案。原生审核卡数据来自 `view.inputReviews`，状态变更走 `intake_review_decide` / `intake_review_dismiss`；发送修正稿走 `sendReviewChoice`（先 `intake_record` 再 `nativeActions.submit`）。更新提醒文案或测试选择器变动时同步 `scripts/ui-smoke.mjs` 的 0.19.0 / 0.20.0 断言行。

## 8. 原生 todo 进度条残留（DSH 宿主，不在本插件业务里）

- 现象与来源：`dsh-optimizer` 已结束的会话在输入框上方仍显示「1已完成 1进行中 2待处理」。不是 dsh-codrive 的 composer 状态条；是 DSH 原生 `@deepseek-ai/dsh-client-ui-conversation` 的 `TodoPanel`：`progressLabel` 按 `TodoItem.status` 统计 completed / in_progress / 其余计 pending，`TodoDock` 只看 `todos` 投影非空就渲染，不判断会话是否还在运行。
- 根因：原生 `@deepseek-ai/dsh-tool-todo` 的 `todos` 投影归约规则是「`todo/write` 取最新清单；`turn/start` 清为 null；`turn/end` 保留」。真实会话日志里唯一 `turn/start`（seq 9）、唯一 `todo/write`（seq 131，1 completed / 1 in_progress / 2 pending）、`turn/end`（seq 444，reason completed）。模型没把后 3 项勾完，又没有下一轮 `turn/start`，于是旧清单一直留在 UI。`todoReminder` 提醒源独立，本热修只清 UI 投影，不动原话、模型上下文或规划数据。
- 宿主安装位置：DSH Desktop 安装目录的 `resources/app.asar` 内 `dsh/node_modules/@deepseek-ai/dsh-tool-todo/lib/index.js`。`tools/hotfix-dsh-todo-turn-end.mjs` 在 archive 内定位该文件并将 `if (event.type === "turn/start") return null;` 等长替换为 `if (/^turn\//.test(event.type)) return null;`，再把 asar header 里该文件的 SHA256 两处替换为新值，fsync / 回读验证。`turn/start` 与 `turn/end` 都清空；保持字节数 / 偏移不变，不重排整个归档。
- 用法（升级 DSH 后可能被新安装包覆盖，重跑）：先备份安装目录的 `resources/app.asar`，再用 `node tools/hotfix-dsh-todo-turn-end.mjs --check --asar=<app.asar 绝对路径>` 只读检查；确认 `needs-patch` 后把 `--check` 换成 `--apply` 打补丁（它只改显式指定的归档；也可用环境变量 `DSH_ASAR` 或 `DSH_NODE_EXECUTABLE` 指定）。`--check` / `--apply` 都做完整首摘要校验与文件大小核对，`--apply` 结束后回读验证。作者对照的未打补丁宿主归档 SHA256 为 `CE00D0E1460985F56DABD61379C3997F2399947754C09BE13DFBBF2548153917`；其它宿主版本请以 `--check` 的实际结果为准。
- 生效条件：**宿主进程内存中仍是旧代码，必须重启 DSH Desktop**；重启后旧会话按 `turn/end` 重算投影不再显示旧清单，未来回合结束也会清。不要在承载当前会话的宿主进程里直接杀应用（会终止自身）。诊断用的解包副本仅供查看，不是运行中的安装，也不要拿它当 `--asar` 目标。

## 9. 其它 lib 与测试地图

| 文件 | 关键点 |
| --- | --- |
| `lib/journal.js` | 常量 :19-34；`project:69`、`currentSpec:109`、`normalizeSpec:119`、`diffSpecs:174`、`createJournal:190`、`append:214`、`saveSpec:250`、`restoreSpec:259`、`addReceipt:267`、`addVerification:278`、`renderSpec:287`、`renderDiff:305`、`searchHistory:317`（本轮未改） |
| `lib/coordinator.js` | `deriveTitle:11`、`workerPrompt:22`、`updateMessage:62`、`resumeMessage:71`、`mainRoutingPrompt:83`、`lanesForPrompt:109`、`routerPrompt:129`、`heuristicRoute:162`（本轮未改） |
| `lib/queue.js` | `QUEUE_POLICY:5`、`compareLaneOrder:23`、`orderedLanes:34`、`explainLanes:46`、`rankQuestions:120`、`publicQuestionQueue:146`（本轮未改） |
| `lib/prefs.js` | `EVENT_LIMITS:8`、`DEFAULTS:9`（含 `updateCheckMinutes:360`）、`createPrefs:11`、`clean`（`updateCheckMinutes` 合法档位校验 `:26`）、`read:32`、`commit:39`、设置对象 `:47-76`：`get updateCheckMinutes` `:61`、`setUpdateCheckMinutes` `:62-66`、`setEnabled:51`、`setEventLimit:56`、`setOverride:70`。导入 `lib/update.js` 的档位常量，保证 prefs 与 checker 用同一处白名单 |
| `lib/translate.js` | `cache:5`、`MAX_CHARS:6`、`chunksOf:9`、`translateText:23`（按需、只返回译文，不覆盖原文） |
| `lib/update.js` | 读 package 版本 `:4-6`、`CURRENT_VERSION:6`、`UPDATE_CHECK_MINUTES:9`、`DEFAULT_UPDATE_CHECK_MINUTES:10`、`UPDATE_CHECK_OPTIONS:11-18`；`DEFAULT_UPDATE_CHECK_MINUTES` 决定默认 `UPDATE_INTERVAL_MS:19 = 360 分钟`、`FAILURE_RETRY_MS:20`、`REPO:21`（`Read-More-Books/dsh-codrive`）、`parseVersion:28`、`compareVersions:35`、`getJson:56`、`fetchLatest:70`、`createUpdateChecker:100`（返回 `intervalMs` getter 与 `setIntervalMs` `:163` 附近，缓存有效期 maxAgeMs 随设置改变而失败重试仍受 `FAILURE_RETRY_MS` 限制）、`createUpdateScheduler:175`（`start:214` 首次 `delayMs` 后检查，`:222` 的 `reschedule` 立即重新 arm；可注入 `setTimer/clearTimer` 供测试，check 完成后再排下一轮） |

测试操作：

1. 语法 `node --check <改的文件>`，或 `npm run check`（`package.json` scripts.check 的 13 个文件，含 `lib/input-review.js`、client.js、ui-smoke、ui-boot）。`client.js` 不是 ESM 入口但可 `node --check`。
2. 全量 `node --test test/*.test.mjs`。当前基线 **86 pass / 0 fail**（2026-12-18，Node v26.15.0）。覆盖：`test/intake.test.mjs`（普通请求、显式规则、引用审核、u-4/u-5 回归、`先不动手` → `禁止：先动手；要求：先向你确认` 的误写回归）；`test/core.test.mjs`（KINDS 元数据、自动身份、人类保护、旧自动重评）；`test/host.test.mjs`（`intake_record` / `intake_confirm` 归属、publicState.kinds、0.18.0 主提示与 7 工具 schema 成本回归；0.19.0 settings 档位透传 / 持久化 / 重排 / 非法值拒绝；**0.20.0 的 `intake_prepare` 自动校订、低置信度阻断、歧义继续与主会话澄清投递、无模型回退、`intake_record` 记录 `appliedText` 而不写 human 条目**）；`test/input-review.test.mjs`（fenced JSON 解析分离 corrections 与 ambiguity、low confidence 请用户选择、prompt 把用户文本当 DATA 并列保护 quotes、malformed 重试一次且不得改 quote、宿主 LLM stream 只收文本且错误上抛、审核账本工作区隔离/原子写/旧提示 superseded）；`test/translate.test.mjs`；`test/update.test.mjs`。主提示测试夹具实测约 293 字符，v0.17 历史基线累计 72,028、最新单次 5,027。
3. UI 冒烟 `DSH_REACT_LIB=<解包后的 React 运行库目录> npm run ui-smoke`。真实资产位于安装目录 `resources/app.asar` 内的 `dsh/node_modules/@deepseek-ai/dsh-client-ui-react/lib/client.{rolldown-runtime,react,react-dom,react-dom-client}.js`；解到临时目录即可，不需要改仓库。Edge headless + CDP，**UI smoke OK**（`scripts/ui-smoke.mjs:740` 的日志前缀 v0.20），覆盖 0.19.0 的侧栏与设置双处更新提醒、两处强制检查共享状态、六档默认 360、改 30 分钟的重排持久化、非法档位被拒；0.20.0 以模拟当前模型走真实 React 原生输入：高置信度错字自动纠正后提交并存侧栏 `applied` 审核卡、方案歧义先发送后侧栏请用户选并追加内部澄清、低置信度取消 Enter 保留草稿待用户选修正稿/原文、无模型回退按原文发送；用临时 stateDir，不改真实用户数据。当前一次运行已通过。
4. 宿主 todo 热修用 `node tools/hotfix-dsh-todo-turn-end.mjs --check --asar=<app.asar 绝对路径>`（或设置 `DSH_ASAR` / `DSH_NODE_EXECUTABLE`）；真正界面验收要重启 DSH Desktop 后在 dsh-optimizer 会话上方确认「任务 …」条消失。本机之前已完成 `--apply` 并 fsync / 回读验证；是否仍生效以 `--check` 为准。

## 10. 常见修改入口与注意

- **加 Agent 工具**：`index.js` 参数 schema / 说明（`:1247-1396`）→ `ctx.tools.register`（`:1446` 起）→ execute 开头先 `prefs.enabled`、`agentUsable`、`workspaceForAgent`、`actorOf`、`identifyIn`；业务变更只走 store / journal；测试夹具看 `test/host.test.mjs` 顶部与 `test/orchestration.test.mjs`。说明文案保持精简（schema 总量回归上限 `9374×0.7`），新增字段或动作时同步 `test/host.test.mjs` 中逐工具的字段数组/枚举/边界断言。
- **改输入预审模型行为**：系统提示与置信度策略在 `lib/input-review.js:10-17`；输出字段校验在 `normalizeInputReview:43-109`；模型调用/重试/超时/引用拒绝在 `requestInputReview:122-178`；降级在 `index.js:793-826`；宿主 RPC 接线在 `index.js:987-1117`；原生 Enter UI 在 `client.js:2331-2460`；侧栏预览在 `client.js:1576-1680 / 1836-1866`。改后至少补 `test/input-review.test.mjs` 与 `test/host.test.mjs` 的 `intake_prepare` 用例，并跑 UI smoke 的 0.20.0 场景。如果给 `sources`/模型名等加字段，不要改变 raw 原文与人工保护边界。
- **加 / 改设置项**：`lib/prefs.js` 的 DEFAULTS / clean / getter / setter + `index.js` 的 `set_settings`（`:830-841`）与 `settingsPayload`（`:773`）+ `client.js` 的 `SettingsSection`（`:2495`）+ 读时容错测试。更新间隔尤其要同时改 `lib/update.js:9-18` 档位常量、服务端校验 `index.js:833`、客户端 `chooseUpdateInterval:2575`、`test/update.test.mjs` 与 `test/host.test.mjs`；保存后由 `applyUpdateInterval`（`:1425`）同时更新 checker 与 scheduler，避免 UI 显示新分钟数但后台仍在用旧定时器。
- **改更新检查 / 缓存策略**：`lib/update.js` 的 `createUpdateChecker:100`（`check` 的缓存和强制刷新在 `:114-152`）与 `createUpdateScheduler:175`；`index.js:1421-1444` 是接线；`client.js:118-157` 的 hook 客户端每 20 秒拉一次 `update_check`（走缓存，不额外打 GitHub）并监听 `codrive:update-status`；`UpdateNotice:158` 与设置页顶部 `:2637`、更新卡提醒区域是位置。`update_check` 在 `makeHandler:1229`，不走 `rpc` 的会话门控；别将强制刷新绕过缓存误写成自动高频请求 GitHub。
- **改任务状态机 / 排序**：`lib/core.js:741-990`；`lib/queue.js`；`index.js:386-638` 的启动、补位、投递、暂停恢复、路由；`onSubagentFinished:680`。完成不等验收，勿在结束事件里自动 accepted。
- **改主会话系统提示 / 缓存策略**：只改 `renderMainContext`（`index.js:230`）的固定文本；由 `ctx.systemPrompt.context`（`:1852`）返回，禁用或当前会话暂停时返回空字符串，worker 走 `:1863` 附近的 `scopedWorkerText`；测试 `test/host.test.mjs` 锁定 <900 字符、动态状态不进入提示、修订号更新后除数字外文本一致、写入增长 ≤4 字符、完整简报/设计仍可按需读取。`PROMPT_NAME`（`:48`）与 `PROMPT_ORDER`（`:49`）也属于稳定前缀，不要按状态改写名字/顺序。
- **改工具描述 / schema**：改 `BRIEF_DESCRIPTION` 等说明或 `*Parameters` 常量（`index.js:1247-1396`），只压缩文案、不删除动作/字段/枚举或更改上下界；`test/host.test.mjs` 的 `tool schemas stay compact…` 会检查。完整格式说明已在工具返回文本中，按需获取。
- **改状态 / 迁移**：先改 `lib/core.js` 的 `load:435`、`reEvaluateLegacyAutoEntries:311-397` 或 `commit:500`，补 `test/core.test.mjs`。真实工作区此前已迁移：本工作区人工硬约束 `e-4` 保留、dsh-optimizer 的旧错目标归 parser 草案；`e-8/e-9` 等错误自动条目 retired；原话账本未改。以后把测试指向临时目录，不要写真实状态目录。
- **改解析**：先写原话回归到 `test/intake.test.mjs` 再改 `lib/intake.js`；引号 / 转述内容只进 `quotes`，不产 goal / constraint / task。引用后的真诉求与显式规则要保留；u-5 类「否定报告 + 真实诉求」分句处理。
- **改提示条 / 徽标 / 类别说明 / 引用审核 / 输入审核卡**：`client.js:290-293 / 354-357 / 660-685` 更新横幅、自动、类别、引用与输入审核样式；所有 `kindMeta(...)` 文案来自 `view.kinds`；`intake.quotes` 只读展示；`view.inputReviews` 审核卡字段与动作在 `renderInputReview:1705`，新增状态时同步 `reviewNeedsAttention:1496`、徽标计数 `:2446-2448`、`lib/input-review.js:211-233` 与 UI smoke。`docs/ARCHITECTURE.md` 与旧截图仅历史证据，不批量重写。
- **别把临时文件留在插件里**：诊断脚本 / 临时导出不进插件目录；`tools/hotfix-dsh-todo-turn-end.mjs` 是要保留的宿主补丁脚本，`MODIFYING.md` 是修改地图。改完同时跑 `npm run check` 与 `npm test`（有 `DSH_REACT_LIB` 时再跑 `npm run ui-smoke`），并同步 README / package 版本 / 本文行号与真实迁移结果。发布推送前检查 git 跟踪文件不得包含本机用户名 / 临时解包路径。
