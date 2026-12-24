# Changelog

本文件记录共驾台的版本变更；较早版本的完整背景与验证记录保留在 [README](README.md)。

## 0.34.2 — 2026-12-24

### 优先复用已有员工，原会话承接新切片（r-38）

- **复用成为默认路径。** `codrive_dispatch` 新增 `action:"reuse"`（`targetLaneId` + 同 `create` 的新切片字段），由 `lib/core.js:claimLaneReuse` 原子归档再让同一真实子会话经 `ctx.subagents.sendMessage` 承接；`update` 发给已完成员工也在送达时归档旧轮、复用原会话。提示现在列出已完成空闲的原员工并明确只有无合适员工、需并行、不适配／不可用、跨工作区或用户要求新员工时才新建。
- **历史、验收与隔离。** `assignmentHistory` 原文保留旧轮任务、需求、验收、证据、结果、输出和交接点；本次 `runCount/reuseCount` 增加、结果与检查点清空、验收重新 `pending`，旧 `accepted` 或 `stale` 不冒充新证据。跨工作区、运行中／暂停／待启动／失败／已取消、只读集成任务均拒绝复用，不并发抢占。宿主唤醒失败明确报错、不当成功、不自动新建或并行重派；主会话可如实说明后用 `update` 重试或经判断后 `create`。未传新字段的 `create` 等调用向后兼容。
- **回执与界面。** dispatch 回执写明复用哪位原员工及第几轮；任务卡显示「↻ 复用原员工 · 第 N 次」「没有新建员工」和默认折起的归档轮，含原结果与原验收（证据、总结、说明）。不产生新员工，不悄悄把复用记成新建。
- **主会话守卫仍严格。** 保留 46 个精确拒绝名（含 `cua_run_code`、`fl_bash`、`send_message`、`plugin_manager`）；v0.34.2 仅让真实宿主 PTC 的外层 root `run_code` 通过，使其中 `codrive_*` 可用；程序内实际工具仍按名拒绝，外层只是提示约束，不是任意代码沙箱。
- **回归与文档。** 新增 `test/reuse.test.mjs`、`test/primary-policy-ptc.test.mjs`，扩充 `test/orchestration.test.mjs`、`test/host.test.mjs` 与真实 React 19 + Edge `scripts/ui-smoke.mjs`（复用原员工与归档界面，同时保留 v0.34.1 折叠、v0.34.0 no-steer、直发复审、任务台、跨项目与更新回归）。`package.json`、README、MODIFYING 与 smoke `SMOKE_LATEST='0.34.3'` 同步；未修改 DSH 核心，不提交 `.research/`。

### 验证

- `npm run check` 通过；全量 `npm test` **157 项通过 / 0 失败**。真实 React 19 + 无头 Edge `npm run ui-smoke` 通过（`UI smoke OK v0.34.2`），验证复用原员工的归属徽标、归档旧验收不冒充本轮、默认折叠与既有回归。自动化宿主为确定性夹具，不宣称已启动真实模型员工或重载运行中宿主。

## 0.34.1 — 2026-12-24

### 跨项目任务中心整体默认折叠（r-29）

- **首屏只留一行。** `ContinuityPanel` 的整个“跨项目任务中心（计数）”现在默认折叠；原生 `details/summary` 前是可旋转箭头，标题与计数是唯一文字。折叠时整个中心主体条件不挂载：自动发现的工作区、任务行、产物列表与产物登记表单都不在 DOM，不靠隐藏或大面板占位。外层状态是组件本地初值 `false`，不跟随已保存的详细模式偏好、不跨刷新记忆；当前视图手动展开不会被轮询折回，真实刷新后重新默认折叠。
- **两层折叠独立。** 产物空间归入同一中心的展开主体，不再单独挤占首屏。点中心后才看到全部自动发现的工作区；`ProjectItem` 改为父面板托管 `expanded/onToggle` 的原生 `details`，每个工作区仍从折叠开始、箭头与纯名称同排、路径与计数在下方，再点该项目才挂载任务行。手动展开的项目在当前视图内保持，轮询仍实时更新任务与计数；收合再展开中心不破坏已打开项目、产物草稿或直达打开项目能力。无新依赖，沿用现有深色安静风格。
- **回归与文档同步。** `test/client-stability.test.mjs` 新增 v0.34.1 静态单测；`scripts/ui-smoke.mjs` 用真实 React 19 + 无头 Edge 覆盖详细模式初始整中心折叠且无内部节点、点标题／箭头／真实 Enter 键展开所有自动发现项目且每项默认折、点开工作区看任务实时更新、轮询时两层手动状态保持、产物草稿跨折叠保留并可真实登记、收合再开保持、真实整页刷新后重新默认折叠及产物仍在；既有断言保留并适配同一归属关系。`SMOKE_LATEST` 提升到 `0.34.2`。`package.json` 版本与描述、README、MODIFYING、本文件同步至 0.34.1；未修改 DSH 核心。

### 验证

- `npm run check` 通过；集成工作树全量 `npm test` **152 项通过 / 0 失败**（含并行任务回归；v0.34.1 本任务新增 1 项折叠契约单测）。真实 `DSH_REACT_LIB='D:/TRAE_B~1/Temp/codrive-react-assets' npm run ui-smoke` 通过，输出 `UI smoke OK v0.34.1: the whole cross-project center starts folded, its workspaces fold independently, live polling preserves both layers, drafts survive folding, and earlier UI regressions still pass.`；`git -c core.whitespace=cr-at-eol diff --check` 通过。以上为提交前集成工作树实测；提交只纳入本任务文件，保留用户原有 `.research/` 与其他并行改动，不重载宿主。

## 0.34.0 — 2026-12-24

### 主会话只做项目经理，运行中原话不再抬升或插话

- **彻底撤下优先投递（r-34）**：删除 `lib/primary-inbox.js` 与其测试。运行中主会话收到的真人类消息留在宿主原生收件箱；插件不再 `cancel/abort/remove/steer/followup/prepend/append`，不重写、不复制、不伪造消息。`onInboxInserted` 只对真正被宿主接受的人的原话按 id 幂等启动后台计划复核；同 id 深层冻结回显和连续 burst 不再触发插件投递或额外复审。删除主会话优先回执的采集、state 投影、`primary_receipt` RPC、客户端轮询、蓝胶囊 DOM 及「已插话／已优先处理／已捕获」旧字符串；发送后实质计划冲突与复审失败提示保留，并明确不是送达回执。
- **项目经理工作流与真实守卫（r-33）**：主提示、路由提示、员工提示和 `codrive_dispatch` 返回统一要求：主会话只接收、拆解分派、对照证据验收并反馈；派发后立即向用户报一句状态并结束本轮、保持空闲，不亲自实现、跑长测试、调用 `wait_agent`／直接起或等子任务。新增 `lib/primary-policy.js`，在宿主支持时经官方 `ctx.tools.guard` 只拒绝对绑定且启用的主会话的已列工具，经普通失败结果给出分类指引；员工、只读伴随工具、暂停／停用放行。无该宿主扩展点则 state 如实标为 `prompt-only`。守卫不能强制结束一轮，未覆盖命名空间／MCP／自定义／新增工具，不是硬沙箱。
- **主会话工具名单补强（用户 2026-12-24 复核）**：冻结名单扩至 46 个精确工具名。把当前宿主实际暴露的 `cua_run_code`、`fl_bash` 与通用 `send_message` 纳入；并补齐已安装官方工具中的 `cua`、`session_send_message`、`ralph`、`plugin_manager`、`schedule_create/edit`、`create_skill`、`create_goal/update_goal`、`enter_worktree/exit_worktree`、`change_host`、`team_task_create/update`、`document_convert/recalculate`、`ask_user_question`。`send_message` 与 `session_send_message` 只对绑定主会话拒绝：主会话只能用 `codrive_dispatch` 的 `create/update/priority/veto` 分派和调整员工，不能绕道直接联系或另派任务；员工的原生 `send_message` 汇报完全不受影响。`cua*`／`fl_bash` 等不能代跑代码；`plugin_manager` 等管理写工具、自动续轮目标和原生提问由主会话调用时返回普通失败指引。混合读写的 `plugin_manager` 按名字整体拒绝；只读列表／检查工具、`present`、`todo_write`、全部 `codrive_*` 保留。已审计当前宿主工具表与安装的 `@deepseek-ai` 0.3.0-rc.5 官方源码；未列出的新工具、别名、MCP／自定义动态工具和宿主已有活跃 goal／自动驱动仍是明确边界，不宣称 OS 级隔离。
- **员工执行与汇报唤醒（r-35）**：workerPrompt 要求员工开始、阻塞／需拍板、完成／失败都向主会话汇报，阻塞落 checkpoint 后结束当前轮、保持未完成；员工负责实施、测试、取证，不把失败当完成。派发只记录并安排真实子代理，快速返回不等于完成。真实宿主 `notifySettlement` 把父投递员工的终态汇报送回空闲主会话；插件只处理 `subagent/end` 更新 lane 为待验收，不制造重复通知。事件层回归验证主会话结束本轮后，员工仍运行时追加的人类原话正常唤醒，开始／阻塞消息与完成／失败结算回到同一主会话；未在真实运行宿主中启动多员工模型做在线验收。
- **坏工具调用防护（r-36）**：`ops_glob` 的无效 JSON 来自模型生成的参数，在宿主解析／校验边界失败，插件没有改写 JSON 的路径；旧重入时序是否有关联不能证实，已移除重入源但不声称修复 DSH 核心。提示要求坏调用不冒充成功、不改原话、按 schema 重新生成合法 JSON；分派失败先核对当前状态无记录再重试或重派。回归覆盖畸形／缺字段的插件分派失败、零任务与零员工激活、原话保留且随后合法调用能开工；该证据为直接工具处理函数／提示层，不冒充真实宿主 JSON 解析器或线上任务的恢复实测。
- **发布（r-37）**：版本 0.34.0，同步 package 描述、README、MODIFYING、本文件、UI smoke 版本期望。未修改 DSH 核心。员工交付阶段未 commit／push、未重载；主会话验收后统一提交、推送，并加载新版复核运行状态。

### 验证

- `npm run check` 通过；`npm test` **144 项通过 / 0 失败**（0 cancelled／skipped）。`test/primary-policy.test.mjs` 现有 4 项：新增名单扩展回归逐项验证上述新工具与分类拒绝信息、员工仍可执行和发送、绑定主会话仍可用只读伴随与展示工具；`test/orchestration.test.mjs` 的 v0.34 host guard 回归同步扩充拒绝／放行名称并继续通过；既有 no-steer、pm-loop、reports-wake、bad-tools 等 v0.34 事件层回归同次通过；`test/client-stability.test.mjs` 改查无旧回执展示、无持续动画。旧 `test/primary-inbox.test.mjs` 9 项针对已删除的抬升功能移除，因此总数不等于上版。
- 真实 React 19 + 无头 Edge `DSH_REACT_LIB='D:/TRAE_B~1/Temp/codrive-react-assets' npm run ui-smoke` 通过并输出 `UI smoke OK v0.34.0`：原生直发／连续真人与 36 条冻结 burst 不丢不重、无 remove/steer/followup/cancel、旧蓝胶囊与 `primary_receipt` 轮询不再出现、同 id 回显与等值快照有界；正常直发、后台计划冲突／失败复审、任务台、跨项目、更新等旧回归同次通过。它和确定性宿主夹具都是离线证据，不表示当前已运行的宿主进程或浏览器已加载新版。

## 0.33.0 — 2026-12-23

### 后台复审可靠收尾，连续发送与界面几何稳定

- **后台复审不再遗留 reviewing 或静默失败**：发送后的原话复审始终在后台进行、不阻塞直发、不修改原话、不新增自动重试。宿主接线以 45 秒软超时与 60 秒 watchdog 覆盖取消、坏流和忽略信号的流；`finally` 与幂等 `finishReview` 将失败保存为 `unavailable`（模型不可用或流抛错）或 `interrupted`（取消、超时、宿主重启），同时记录可读原因、稳定错误码和 `reviewedAt`。已有任何终态不被重复写入覆盖，迟到结果不改写历史。
- **启动恢复只清理上一宿主代际**：每条新记录带本次实例 UUID；启动扫描仅将上一代或无代际的遗留 `reviewing` 终结为 `interrupted`，保留本次新复审、旧终态和损坏文件。恢复不调用模型、不重放原话或产生额外计费；旧代同消息再次出现也只恢复为中断，不启动新请求。
- **未完成不再是静默的 unavailable**：侧栏为未签收的 `unavailable/interrupted` 显示中性灰 `role="status"` 轻提示「该条后台复审未完成」，说明原话已正常送达、无需重发或重新确认，并附原因；可逐条收起。它不冒充计划冲突（红色告警及入口徽标不变），不当作发送失败，不阻断继续输入或直发；收起只记 `acknowledgedAt`，终态与原话仍保留。无 `reviewedAt` 的旧状态仍可读，未签收旧 `unavailable` 也获得轻提示。
- **连续发送回显竞态修复（l-4）**：主会话优先投递改按 Agent + 消息 id 识别一次同步投递，正确吸收真实宿主新发的同 id 冻结克隆回显，避免嵌套 remove/steer 递归；以实际队列位置报告「当前步结束后优先处理」或「已优先排队」，宿主异常时确认同对象已落队，不重建、不重复追加、不取消主会话。外层只记一次回执，嵌套同 id 的 `already` 回显不再被入口提前截断，仍进入按消息 id 幂等的既有原话复审，既不漏审也不重复。
- **项目行与动效稳态（l-4）**：工作区折叠箭头使用独立 12px 网格列与名称同排、路径另起一行对齐；清除 live 点、回执点与冲突胶囊的持续 pulse，只保留一次性回执入场；相同宿主快照与未变化回执保持原引用，避免无谓重绘与频闪。

### 验证

- `npm run check` 通过；`npm test` **151 项通过 / 0 失败**。基线 134 项之外新增 `test/post-review-faults.test.mjs` 6 项（失败分类、终态幂等、代际恢复、旧格式兼容、真实事件接线不重试、旧宿主迟到结果隔离）、`test/primary-inbox.test.mjs` 9 项（冻结克隆回显、实际位置、异常恢复、不递归/不重复）与 `test/client-stability.test.mjs` 2 项（无持续动画、等值快照保持引用）。
- 真实 React 19 + 无头 Edge `npm run ui-smoke` 通过：l-6 在真实 DOM 中以无模型选择和 AbortError 流注入两种失败，验证原生消息仍各直发一次、后台模型只调用一次且终态后不重试，侧栏中性非告警提示、可收起、原话与审计不变；l-4 的连续回显/burst、回执稳定、项目箭头几何及所有原回归同时通过。

## 0.32.0 — 2026-12-23

### 发言不再自动取消主会话，跨项目任务自动汇总

- **撤回自动取消**：真实宿主在 abort／wake 的收敛上存在竞态，v0.31.0 自动 `cancel` 后再 `steer` 可能让主会话停在已停止状态，令后续原话也发不出。v0.32.0 只保留对宿主已接受原话的优先级调整：`inbox.remove` → `agent.steer` 同一对象进入下一步，完全不调用 `cancel`、`abort` 或 `prepend`。若宿主拒绝 steer，把同一对象经 `followup` 或 `inbox.append("next-turn", ...)` 放回队列；不丢、不改写、不删除其他原话。插件可见回执只可能是「当前步结束后优先处理」或「已优先排队」，不再显示「已插话」。
- **管家可以连续接活**：主会话只负责理解、保存设计、分派和验收；新原话不因前一次协调的取消而丢失，主会话仍在运行或空闲时由宿主自己的收件箱机制调度，后台执行子 Agent 不被中止。这里调整的是插件投递，不是伪造助手回复或强行跳过模型执行。
- **跨项目任务中心自动发现**：`lib/continuity.js` 通过宿主 `workspaceRegistry.list()` 遍历当前已登记工作区；当前项目读写，其他项目只读快照、不写入、不暂停、不切换。每次侧栏轮询同步 `projects.json`，新登记、改名、子任务进度和产物无需逐个点击连接即可更新。
- **名称和路径各有位置**：工作区显示名只取项目名；完整路径单独下一行。默认折叠且不把每个子任务挂载进 DOM，点击项目才展开该项目的任务实时状态，再点收起。

### 验证

- `npm run check`、`npm test`：134 项通过 / 0 失败；新增 `test/projects-center.test.mjs` 4 项真实 HTTP 自动发现与只读校验；改写 `test/orchestration.test.mjs` 的连续发送回归，覆盖禁止取消、失败恢复同一原话、顺序与多会话隔离。
- 真实 React 19 + 无头 Edge `npm run ui-smoke` 通过：两个项目初始自动可见，另一个工作区没连过仍实时显示子任务进度；名称与完整路径分行，默认折叠、展开、再收起；其他目录标题／任务变化和后来新登记的项目都在轮询后自动出现。旧 UI 回归、自动更新、发送后计划复核继续通过。

## 0.31.0 — 2026-12-23（历史；自动取消路径已由 0.32.0 撤回）

### 忙碌主会话的新原话优先

- 绑定主会话运行中收到真实用户原话时，先调用宿主公开的 `cancel({ kind: "user" }, { keepInbox: true })` 中止主会话当前协调活动，再对同一消息调用 `steer`；不复制、不改写，也不生成假的 assistant 消息。已中止的活动可能把原话留在 next-turn 尾部，插件用公开的 `remove` / `prepend` 将它排到队首，保留其他待处理消息及其相对顺序。
- 连续多条原话逐条抢占并各自留下回执；后台子 Agent 不随主会话一起取消。没有 `cancel` 或宿主拒绝取消的旧环境退回原来的步边界优先投递，投递失败时恢复或报告失败，不静默吞消息。
- 右侧共驾台新增会话隔离的短期可见回执：`preempted` 显示「已收到新消息 · 已插话」，`stepped` 显示本步结束后优先处理，`queued` 显示已优先排队。回执不代表模型已读取、理解或完成；真正的助手状态回复仍由模型在下一轮给出。回执轮询是只读的，不会自动绑定未绑定的工作区；暂停时仍可读取已有回执。

### 管家规则与验证

- 主会话系统提示要求第一动作先向用户简短说明当前做到哪、正在做什么、下一步交给谁；它只负责理解、保存设计、分派和验收，不亲自修项目代码、配色、配置或文档。收到新原话时自行判断复用旧任务还是新建，被取消的协调不算完成，失联任务须另派或按需收尾；最终集成验收仍归主会话。
- 增补真实宿主形状的取消与连续抢占回归、来源/暂停/跨会话隔离验证和真实浏览器 UI smoke。`npm run check`、`npm test`（128 项通过）与 `npm run ui-smoke` 均实跑通过；运行中的 DSH 需重载插件并刷新面板才能加载新版后端与前端。

## 较早版本

0.30.1（侧栏文字按钮配色）及更早版本的详细变更、边界和实测记录见 [README](README.md)。
