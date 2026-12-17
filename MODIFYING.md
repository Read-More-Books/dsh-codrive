# dsh-codrive 修改地图（v0.18.0）

> 基线：2026-12-17，`package.json` 0.18.0。行号为当前源码的 1-based 行号；改动后请搜索符号名并同步本表。
> 本文件对应已落盘的按需上下文 / 缓存优化（0.18.0）、引用审核、目标归因、历史重评、共识类型说明与原生任务条热修。`docs/ARCHITECTURE.md` 的标题仍写旧版本，只适合看总体边界；行号、RPC、工具与新增模块以本文件和源码为准。`README.md` 面向使用者。

## 1. 一分钟定位

| 我要改什么 | 去哪 |
| --- | --- |
| 协作工具 / RPC / 提示注入 / 派发逻辑 | `index.js`（宿主 + 编排） |
| 简报条目、目标、五类说明、历史重评 | `lib/core.js` |
| 原话流水账、活设计版本、回执、验收重放 | `lib/journal.js` |
| 子 Agent 提示词、更新/恢复消息、路由提示 | `lib/coordinator.js` |
| 原话引用遮罩 → 目标 / 约束 / 任务草案与 `quotes` | `lib/intake.js` |
| 任务 / 问题优先级排序 | `lib/queue.js` |
| 全局设置、工作区覆盖 | `lib/prefs.js` |
| 按需翻译 / 更新检查 | `lib/translate.js` / `lib/update.js` |
| 右侧栏、输入框入口、草案引用审核区、设置页、样式 | `client.js` |
| 测试 | `test/*.test.mjs`、`scripts/ui-smoke.mjs` |
| 本机 DSH 原生 todo 进度条清理 | `tools/hotfix-dsh-todo-turn-end.mjs`（见 §8） |

行数：`index.js` 1751、`client.js` 2489、`lib/core.js` 1413、`lib/journal.js` 330、`lib/coordinator.js` 186、`lib/queue.js` 148、`lib/update.js` 147、`lib/intake.js` 275、`lib/prefs.js` 69、`lib/translate.js` 46。本版只改 `index.js`（主提示与工具描述/schema 精简）与 `lib/core.js` 一行兼容注释，`client.js` / `lib/intake.js` / 其它 lib 行号沿用上一版。

## 2. 运行形态与数据流

- 入口 `apply(ctx, config)`（`index.js:1277`）建 store / journal / prefs / updates，并注册 7 个工具、系统提示、`subagent/end` 与 HTTP 前缀 `/codrive/api`。调用链：客户端 `call`（`client.js:88`）→ `makeHandler`（`index.js:1083`）→ `rpc`（`index.js:788`）。`update_check` 不进 rpc；`CoDriveError` 的状态码由 `statusFor`（`index.js:1049`）映射。
- 前置门控：`settings` / `set_settings` 特例 → 由 `body.sessionId` 解析在线会话与工作区 → 全局启用门控 → 会话暂停门控 → 主会话认领 / 只读身份。白名单在 `index.js:56-57`：`SETTINGS_READ_METHODS` 在停用时仍可用，`PAUSE_ALLOWED_METHODS` 在本会话暂停时仍可用；不要默认放行新方法。
- 7 个工具在 `index.js:1311 / 1384 / 1414 / 1453 / 1509 / 1570 / 1659` 注册，依次是 `codrive_spec / codrive_history / codrive_verify / codrive_brief / codrive_ask / codrive_dispatch / codrive_lane`；均走 `agentUsable`、`workspaceForAgent`、`actorOf`、`identifyIn` 四步。子 Agent 派发：`codrive_dispatch` → `store.addLane` → `pumpOnce`（`index.js:439`）→ `startLane`（`index.js:383`）→ `ctx.on('subagent/end')`（`index.js:1739`）→ `onSubagentFinished`（`index.js:677`）置 `done`、待验收，主会话 `codrive_verify` 才 accepted。
- **缓存友好的主提示（0.18.0）**：`ctx.systemPrompt.context`（`index.js:1717`）仍返回文本，但主会话只走 `renderMainContext`（`index.js:227`）：共 4 行 = 1 行动态标题（工作区路径 + `core.version` 与 `c.version` 修订号）+ 3 行固定说明；不调用 `renderDigest`、不拼简报/目标/条目。测试夹具实测 293 字符（随工作区路径长度略有变化），`brief` 写操作后只变修订数字。完整简报 / 活设计由 `codrive_brief action=read`、`codrive_spec action=read` 按需读取；界面仍通过 state RPC 实时刷新。worker 只取 `scopedWorkerText`（`index.js:189`）自己的切片，只读顶层会话只拿固定提示。`invalidateSpecLanes`（`index.js:200`）会让需求变更后的旧验收失效。不要把动态简报文本加回主提示，否则会重新破坏稳定前缀。新代码同样需重启 DSH Desktop / 重载插件宿主才会被安装进程加载。
- 客户端不是 ESM 入口，而是通过 `window.__ModuleLoader__.load({...})` 注册（`client.js:2`），`factory(require)` 返回 `{ inject: ['slots'], apply(ctx) }`；没有 JSX，全是 `React.createElement`。GUI 交互契约改动前先读 `dsh-doc` 技能。
- 数据路径：状态在 `<DSH_HOME>/state/codrive`，可用 `config.stateDir` 覆盖。`state/codrive/workspaces/<hash>.json` 是状态文件（`lib/core.js` 的 `write:484`、`commit:500`、`load:435`）；`collab-journal/<hash>.jsonl` 是只追加账本（`lib/journal.js`）；`settings.json` 是全局设置（`lib/prefs.js` 的 `commit:37`）。把 `$DSH_HOME` 指向实际 DSH 主目录即可定位这些文件。
- 开发时把本插件目录 link 进 profile 的已装依赖即可直接改这里；纯客户端改动刷新页面，宿主代码改动需重启对应宿主进程（见 §8）。

## 3. 必须保留的不变量

- **原话只追加，永不改写**；条目 / 需求 / 设计变更只追加事件或新版本，撤回复用 `retired` 状态并可恢复。历史迁移也不得改写 `utterances` 原文或协作账本。
- **手写与明确确认的人类内容受保护**：`isHumanOwned`（`lib/core.js:524`，判断 `protectedByHuman` 或 `by.role === 'human'`）决定 agent 能否改 / 撤回目标与条目；UI 的自动提取徽标只在 `autoParsed && !isHumanOwned(...)` 时显示（目标 `client.js:829`、条目 `client.js:895`）。解析器自动提取的目标 / 条目 `by` 为 `REQUEST_PARSER`（`lib/core.js:271`）且 `autoParsed:true`，不带 `protectedByHuman`；不要把它们标成 human。`intake_record` 未确认不覆盖已由用户拥有的目标（`index.js:972-975`）。
- **五类说明只有一处权威**：`KINDS`（`lib/core.js:47-87`），每类有 `label / hint / definition / useFor / notFor / placeholder`；`publicState`（`lib/core.js:400`，kinds 投影在 `416-418`）下发给前端。新增 / 修改说明只改 `KINDS`，不要在前端加第二份文案；`KIND_ORDER` 只规定展示顺序。测试只断言必需元数据字段。
- **引用只是背景**：`quotes` 供审阅，绝不进入自动 `goal / constraints / tasks`；只有引用之后同一句中真正可执行的诉求才可进入草案。不要把整句含引文的话简单丢弃，也不要为了去掉引号而拆坏真正规则。
- **状态读时迁移**：旧自动内容的修正只在 `load`（`lib/core.js:435`）里做；`commit` 只落盘并追加事件。调整迁移逻辑前先备份实际的 `<DSH_HOME>/state/codrive/workspaces`，真实工作区数据不要拿来做迁移测试。
- **改条目走 store 方法**，不要直接写文件；新字段在 `addEntry` / `updateEntry` / `commit` 处校验并补测试。输入上限在 `LIMITS`（`lib/core.js:13`）和 `MAX_BODY`（`index.js:48`）。
- 插件不覆盖宿主权限机制；`auto` 只自动回答带推荐的问题，不修改 DSH 审批策略。

## 4. `index.js` 宿主地图

| 锚点 | 内容 |
| --- | --- |
| `:45 / :48 / :56-57` | `PROMPT_NAME`（`codrive:brief-digest`）、`MAX_BODY`、停用 / 暂停仍允许的 RPC 白名单 |
| `:99 / :119 / :130` | `agentUsable` / `actorOf(exec)` / `prefsOf(ctx)` |
| `:134 / :146 / :154` | 工作区解析：`detectedWorkspaceForAgent`、工具用 `workspaceForAgent`、RPC 用 `workspaceForSession` |
| `:174 / :189 / :200 / :227` | `identifyIn` 主会话认领与 worker 归属；`scopedWorkerText`；`invalidateSpecLanes`；`renderMainContext`（极小主提示） |
| `:236 / :240` | `HUMAN` 与 `autoParseRationale(utteranceId)` = `自动提取（未经用户确认）· 来自 u-N 的本地解析` |
| `:273 / :282 / :331 / :339` | `coordinationMessage` / `deliverAnswer` / `outputText` / `errText` |
| `:342 / :354 / :369 / :378` | `liveAgent` / `capacityForRoot` / `observeCapacities` / `laneQueueFor` |
| `:383 / :439 / :473 / :490` | `startLane` / `pumpOnce` / `pumpWorkspace` / `schedulePump` |
| `:494 / :508 / :543 / :553` | `interruptChild` / `deliverLaneUpdate` / `pauseLane` / `resumeLaneWork` |
| `:581 / :601 / :635 / :677` | `newLaneInput` / `fallbackRoute` / `startRouter` / `onSubagentFinished` |
| `:744 / :758 / :770` | `deliverAutoAnswers` / `workspaceReport` / `settingsPayload` |
| `:788 / :1049` | `rpc` / `statusFor` |
| `:1054 / :1074 / :1083` | `readJson` / `sendJson` / `makeHandler` |
| `:1116-1276` | 工具参数 schema 与精简后的说明：`briefParameters:1116`、`askParameters:1130`、`textOutput:1161`、`BRIEF_DESCRIPTION:1166`、`ASK_DESCRIPTION:1171`、`DISPATCH_DESCRIPTION:1178`、`dispatchParameters:1183`、`laneParameters:1203`、`specParameters:1217`、`historyParameters:1252`、`verifyParameters:1265` |
| `:1277 / :1717 / :1739 / :1747` | `apply` / 系统提示回调 / `subagent/end` / `webServer.register` |
| `:1311 / :1384 / :1414 / :1453 / :1509 / :1570 / :1659` | 7 个工具的 `ctx.tools.register`：spec / history / verify / brief / ask / dispatch / lane |

`rpc` 分支（`index.js`）：`state` 835、`cost_summary` 837、`claim_primary` 839、`set_session_paused` 841、`translate` 846、`set_workspace_override` 855、`restore_spec` 869、`set_goal` 874、`clear_goal` 878、`add_entry` 882、`update_entry` 886、`retire_entry` 893、`restore_entry` 897、`answer` 901、`retry_delivery` 911、`set_policy` 929、`intake_analyze` 941、`intake_record` 945、`intake_confirm` 987、`utterance` 1013、`lane_pause` 1028、`lane_resume` 1033、`lane_veto` 1038。加 RPC 时改 `rpc` 的 switch，校验用 `CoDriveError('INVALID_FIELD', …)`，考虑是否进 `:56-57` 白名单并测门控；改返回形状时同步 client 与宿主契约测试。

### 解析相关的宿主改动（0.16.0 → 0.17.0，行号已按 0.18.0 重核）

- `intake_record`（`index.js:945`）：校验原文 → `analyzeRequest(original)` → 允许用户编辑后的 `goal / constraints / tasks` → `journal.addUtterance` 落原话（`:969`）。`autoMeta = { autoParsed: true, sourceUtteranceId: utterance.id }`（`:970`）；`confirmed: true` 时目标与条目记 `HUMAN`（`:974`），否则目标用 `REQUEST_PARSER + autoMeta`（`:975`，但已由用户拥有的目标不覆盖，判断在 `:972-973`），约束 / 任务用 `autoParseRationale(utterance.id)`、`REQUEST_PARSER`、`autoMeta` 调 `addEntry`（`:981-982`）。返回 `intake` 含 `quotes`。自动调用方不带 `confirmed`，因此只是草案身份。
- `intake_analyze`（`:941`）只解析不持久化；`intake_confirm`（`:987`）是用户在后台明确确认的兼容路径，仍用 `HUMAN` 与 `来自 u-N 用户确认的解析`，并走内部路由。
- 修改解析结果时应同时看 `lib/intake.js`、`rpc` 分支、`client.js` 的 `submit`（`intake_analyze`）/ `confirmIntake`（`intake_record` 带 `confirmed:true` 或回退 `intake_confirm`）以及 `test/intake.test.mjs`、`test/core.test.mjs`、`test/host.test.mjs`。

## 5. `lib/core.js` 核心状态与历史重评

- 元数据：`KINDS:47-87`、`REQUEST_PARSER:271`、`LEGACY_AUTO_RATIONALE:275`（旧 rationale 精确匹配 `/^来自 (u-\d+) 的本地解析$/`）、`AUTO_RATIONALE_PREFIX:276`（`自动提取（未经用户确认）`）、撤回原因常量 `:277-278`。
- `legacyAutoGoal:287` 是重评旧版自动目标用的旧解析器镜像；不要把旧解析器行为永久扩散到新逻辑。
- `reEvaluateLegacyAutoEntries(state, at):311-397`：只处理仍 active、非 human、未编辑 / 非保护 / 未恢复、无 `editedAt/protectedByHuman/restoredAt` 的条目。可重评对象为旧 `来自 u-N 的本地解析` 条目，或 0.16 已带解析器身份的现代自动条目。约束用新 `analyzeRequest(utterance.text).constraints` 重评；任务只重评 `请求任务：` 前缀的旧自动任务。不再成立 → 写 `status:'retired'`、`retiredAt`、`retiredBy: REQUEST_PARSER`、`retireReason`（保持原 id / 文本，可恢复）；仍成立 → 保留并改 `by/autoParsed:true/sourceUtteranceId`，旧 rationale 标准化为 `自动提取（未经用户确认）· 来自 u-N 的本地解析`。没有原话证据则保留，不猜。
- 旧自动误写目标的迁移在 `:363-395`：仅当 `state.goal` 仍是 `by.role === 'human'`、无 `autoParsed`、无 `protectedByHuman`；存在同源未确认现代自动条目、与目标写入时间差 ≤ 50 ms；且目标文本恰好等于 `legacyAutoGoal(utterance.text)`。满足则新解析仍有 goal → 用新 `REQUEST_PARSER` 草案文本替换并保留 `at`；否则 `state.goal = null`。时间近邻只从未编辑、未保护、未恢复的现代自动条目中取最近。真实手写、人工编辑、原生/预审确认目标都不动。返回计数驱动事件。
- `load:435` 读旧文件后调用重评（`:467`），有变化就 `commit(..., 'entry_migrated', …, REQUEST_PARSER)`（`:476`）；迁移幂等。`write:484`、`event:496`、`commit:500` 只落盘 / 追加事件。`publicState:400` 的 kinds 在 `:416-418`；额外仅供 UI 的字段不要塞进状态文件。
- store 方法锚点：`view:572`、`setGoal:576`（保留可选 `extra.autoParsed/sourceUtteranceId`）、`clearGoal:591`、`addEntry:600`（`extra` 处理在附近）、`updateEntry:627`、`retireEntry:667`、`restoreEntry:682`、`setPolicy:705`、`addLane:741`、`patchLane:804`、`addLaneUpdate:824`、`markLaneUpdateDelivered:837`、`addLaneCheckpoint:852`、`requestLaneRelay:886`、`clearLaneRelay:900`、`setLanePriority:911`、`addLanePark:927`、`vetoLane:939`、`resumeLane:954`、`advanceLanes:973`、`addUtterance:992`、`setUtteranceRouting:1014`、`recordDispatch:1025`、`finishUtterance:1034`、`ask:1045`、`cancelQuestion:1124`、`answerQuestion:1136`、`markDelivered:1149`。另有局部 `isHumanOwned:524`、`answerState:531`。
- 渲染：`entryLine:1167`、`renderDigest:1173`、`renderBrief:1256`、`renderRetired:1325`、`renderAnswerMessage:1334`、`renderQuestionList:1359`、`renderQueueReport:1382`。自动提取条目的展示差异在渲染与 `client.js:829/895` 徽标两处。改文案搜中文关键字。0.18.0 起 `renderDigest` 仅保留为导出兼容函数，主会话提示不调用它；`codrive_brief action=read` 走 `renderBrief`，内容与界面实时一致。
- 其它工具函数：`normalizeText:116`、`normalizeFsPath:151`、`workspaceKey:181`、`contains:185`、`resolveWorkspace:196`、`workspaceFileName:217`、`defaultStateRoot:221`、`emptyState:226`、`normalizePolicy:244`、`isState:255`。

## 6. `lib/intake.js` 解析器（重写后 275 行）

纯本地启发式，不改原话；`analyzeRequest(raw)` 输出可编辑草案 `{ raw, goal, constraints, tasks, decisions, assumptions, quotes, editableFields, analysis }`。改误判先读这些段：

- 引号与句子切分：`QUOTE_PAIRS:17`、`maskQuotes(text, found):18`、`sentenceSpans(raw):56`。`maskQuotes` 用栈整体遮掉成对引号（同类中文引号嵌套如 `“外“内”层”`、不同配对、英文引号、反引号）并收集原文 `found/quotes`；成对代码围栏也在 `sentenceSpans` 遮罩。引号内不参与正则判断。`sentenceSpans` 按中英文句末标点与换行切句并记 `mask/text`；不要把遮罩算法改回非贪婪正则，否则会从内层引号提前结束并漏出「记得调用 ponatail技能」。
- 识别表：`LEAD:84`（礼貌引导）、`DIRECT_START:87`（直接请求）、`INTENT_START:88`、`HARD_MODAL:89`（必须 / 不得 / 只能 / 最多等显式强规则）、`NEGATIVE_IMPERATIVE:90`、`REPORT_CONTEXT:93`、`REPORTED_SPEECH:97`（引文 / 转述 / 解析结果）、`COMMENTARY_START:98`、`QUESTION_START:99`、`isQuestion:100`、`ASKS_FOR_EXPLANATION:101`、`FILLER:102`。`directiveCore:103` 去掉引导语并修正「我你」。
- `normalizeConstraint(sentence):116`：把真正的规则规范为 `要求 / 禁止 / 仅允许 / 限额 / 偏好 / 例外 / 目的 / 兼容性 / 补充约束` 等；义务从句避免拼出「我你…」，只对显式规则使用，不问句 / 转述不走这里。`clauseParts(text, mask):186` 按逗号等拆依赖从句，用于整句转述中隔离被引用 / 被转述的子句。
- `analyzeRequest(raw):199-275`：先 `sentenceSpans` 取 `{ list, quotes }`；含 `▢` 且有转述上下文，或第三方转述的句子走 `sentenceReport`：按 `clauseParts` 找第一个可执行子句（含动作 / 直接请求 / 意图 / 决定 / 显式规则 / 保留类动词），保留它及之后的依赖子句，前面引用 / 转述子句丢掉；整句只有引用 / 转述则跳过，不产任何条目。问句、纯评论 / 填充也跳过。直接请求且无硬规则 / 否定祈使 → 通顺任务 `directiveCore`；显式规则 → `normalizeConstraint` 得约束，直接请求且含硬规则时同时进任务（不要漏掉真实诉求）。`INTENT_START`（如「我希望…」）整句进 `goalParts`，即使同句含真实规则也保留完整目标不提前 `continue`；显式规则照常提取。最后无目标时兜底选第一句可用文本，`goal = goalParts.join('；')`。`quotes` 始终原样独立返回。回归样本在 `test/intake.test.mjs`；改解析器先写回归。

## 7. `client.js` 界面地图

模块级：`KIND_ORDER:9`（仅顺序）、`RISK_LABEL:10`、`DRAFTS:14`（未提交草稿，按 session）、`LAST_TAB:15`、`TAB_KEY:16` / `COMPACT_KEY:17`、`EMPTY_DRAFT:26`、`getDraft:37 / saveDraft:40`、`NATIVE_SYNC:48`、`syncFor:50`、`publishDraft:58`、`fromNative:64`、`toNative:74`、`call:88`、`Wheel:113` / `Icon:127`、`isHumanOwned:176`、`fmtTime:179` / `fullTime:189`。**`KIND_COPY` / `KIND_FALLBACK` 已删除**，不要再加回；类别说明只在 `lib/core.js:47-87`。

| 行 | 组件 / 区域 | 说明 |
| --- | --- | --- |
| 195 | `CSS` 模板 | 全部 `.cdv-*` 样式；自动徽标 `.cdv-chip-auto` 在 283（暗色 443），类别说明 `.cdv-kind-guide` 在 284-287，引用审核 `.cdv-intake-quotes*` 在 589-591。颜色用 DSH 主题变量与语义色变量 |
| 599 | `Flash` | 底部提示条 |
| 618 | `BriefTab` | 共享简报：`kindMeta=(k)=>view.kinds?.[k]??空壳` 634；折叠标题用 `kindMeta(k).label` 638；成功提示 728；自动目标徽标 829（`自动提取 · 未确认`）；修订标题 847；自动条目徽标 895；添加表单选类别 / 说明 934-949、placeholder 951；分组标题 1014；表单和折叠块 995-1040。目标编辑 `startGoal:646`、保存 `saveGoal:665`；`set_goal` 人工保存仍人类保护 |
| 1064 / 1179 | `QuestionCard` / `InboxTab` | 决策收件箱：推荐选项、补充、重试投递 |
| 1266 | `useCodriveData` | 自适应拉取 `state`、可见性与自定义事件刷新、mutate/flash/busy |
| 1405 | `FlowTab` | 协作台：解析草案由 `intake_analyze`（`submit:1470`，调用 1475）触发；`confirmIntake:1482` 有原生 `inputActions.submit` 时带 `confirmed: true` 记 `intake_record` 再让 DSH 提交未包装原文（1495-1503），否则回退 `intake_confirm` 1506；模式 `setMode:1457`、认领 1515、`actOnLane:1520`、翻译 `translateLane:1440`、费用轮询 1419；逐栏折叠键 `codrive.columns.v1:<sessionId>`；引用审核区 1617-1621 解析 `intake.quotes` 只读展示，标题写明「仅作背景，不参与目标、硬约束或任务」 |
| 1763 | `DesignTab` | 活设计：有效 / 撤回需求、假设与待确认、版本恢复 |
| 1858 / 1868 / 1880 | `useSectionFolds` / `FoldControls` / `FoldBlock` | 分区独立折叠；键 `codrive.sections.v2:<sessionId>:<namespace>` |
| 1888 | `CodrivePage` | 右侧栏整页：紧凑状态 1894、快捷键 1912、切换页签 `switchTab:1932`、全局开关 `toggleGlobal:1967`、认领 1957 |
| 2093 | `EntryButton` | 输入框旁入口：原生 Enter 只在后台 `intake_record`（2144 附近）记录草案、不 `preventDefault`；`onKeyDown:2121`、暂停快捷键 2153；不会自动把人写目标改成 parser 所有 |
| 2211 | `SettingsSection` | 设置页：启用/停用 `toggleEnabled:2252`、策略 `set_policy:2276`、事件条数 2377-2378、工作区覆盖 2309、更新卡 2243 |
| 2415 | `TAB_ID` | `dsh-codrive:codrive`；`openNativePage:2417`；`sidebar.right.pane.tab` 注入 2456、`conversation.input.left` 2470、`settings.section` 2478 |

改 UI 时别把 `KIND_COPY` 副本加回；需要调整某一类说明只改 `lib/core.js` 的 `KINDS`，刷新后 `publicState.kinds` 自动送达。改 `intake` 的返回字段时同步 §4 `intake_record` 返回与 `FlowTab` 的引用审核区。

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
| `lib/prefs.js` | `EVENT_LIMITS:7`、`DEFAULTS:8`、`createPrefs:10`、`clean:12`、`read:30`、`commit:37`、对象 45-68（`setEnabled:49`、`setEventLimit:54`、`setOverride:62`） |
| `lib/translate.js` | `cache:5`、`MAX_CHARS:6`、`chunksOf:9`、`translateText:23`（按需、只返回译文，不覆盖原文） |
| `lib/update.js` | 从 package 读版本 `:4-6`、`UPDATE_INTERVAL_MS:7`、`FAILURE_RETRY_MS:8`、`REPO:9`、`compareVersions:23`、`fetchLatest:58`、`createUpdateChecker:88` |

测试操作：

1. 语法 `node --check <改的文件>`，或 `npm run check`（`package.json` scripts.check 的 12 个文件，含 client.js / ui-smoke / ui-boot）。`client.js` 不是 ESM 入口但可 `node --check`。
2. 全量 `node --test test/*.test.mjs`。当前基线 **60 pass / 0 fail**（2026-12-17，Node v26.15.0）。用例定位：`test/intake.test.mjs`（多句请求、显式规则、误判样本、引号 / 转述 / 疑问、嵌套引文 / 代码块、真实规则与引文共存、Draft 不写回原话）；`test/core.test.mjs`（KINDS 必需字段与 publicState.kinds、自动条目 / 目标身份、手写与确认保护、旧自动误判重评后的 retired / 保留 / 不动、旧自动目标更正 / 清除、同刻人工目标不误伤）；`test/host.test.mjs`（`intake_record` 生成解析器身份不带 protectedByHuman + 自动徽标数据；`intake_confirm` 仍人类；0.18.0 新增两项成本回归：主提示 <900 字符且状态写入只变修订号、完整简报 / 设计仍可按需读取；7 个工具的 name / action / 字段 / 枚举 / 边界齐全且 schema 总字符 <9374×0.7，当前实测 5,821 = −37.9%）。主提示长度随工作区路径变化，测试夹具实测 293 字符；v0.17 历史基线 19 次主提示累计 72,028、最新单次 5,027。
3. UI 冒烟 `node scripts/ui-smoke.mjs` 需要解包后的 `DSH_REACT_LIB`（`DSH_REACT_LIB` 默认指向不存在的解包目录，真实资产在 app.asar），本机未执行；至少 `npm run check`。它会用临时 stateDir，不改真实数据。
4. 宿主补丁用 `node tools/hotfix-dsh-todo-turn-end.mjs --check --asar=<app.asar 绝对路径>`（或设置 `DSH_ASAR` / `DSH_NODE_EXECUTABLE`）；真正界面验收要重启 DSH Desktop 后在 dsh-optimizer 会话上方确认「任务 …」条消失；本机 CLI 检查与 fs 回读已通过，但本轮未重启宿主。

## 10. 常见修改入口与注意

- **加 Agent 工具**：`index.js` 参数 schema / 说明（`1116-1276`）→ `ctx.tools.register`（`1311` 起）→ execute 开头先 `prefs.enabled`、`agentUsable`、`workspaceForAgent`、`actorOf`、`identifyIn`；业务变更只走 store / journal；测试夹具看 `test/host.test.mjs` 顶部与 `test/orchestration.test.mjs`。说明文案保持精简（schema 总量回归上限 `9374×0.7`），新增字段或动作时同步 `test/host.test.mjs` 中逐工具的字段数组/枚举/边界断言。
- **加 RPC**：改 `rpc`（`index.js:788`）switch；见 §4 列表与注意。
- **加设置项**：`lib/prefs.js` 的 DEFAULTS / clean / getter / setter + `index.js` 的 settings 分支与 `settingsPayload`（`:770`）+ `client.js:2211` 设置卡 + 读时容错测试。
- **改任务状态机 / 排序**：`lib/core.js:741-990`；`lib/queue.js`；`index.js:383-601` 的启动、补位、投递、暂停恢复；`onSubagentFinished:677`。完成不等验收，勿在结束事件里自动 accepted。
- **改主会话系统提示 / 缓存策略**：只改 `renderMainContext`（`index.js:227`）的固定文本；它由 `ctx.systemPrompt.context`（`:1717`）返回，禁用或当前会话暂停时返回空字符串，worker 走 `:1729` 附近的 `scopedWorkerText`，只读顶层会话拿固定提示。测试 `test/host.test.mjs` 的 `main prompt is a tiny cache-stable pointer…` 锁定 <900 字符、动态状态不进入提示、修订号更新后除数字外文本完全一致、状态写入增长 ≤4 字符、完整简报/设计仍可按需读取；不要为了“让模型直接看到”把列表正文放回主提示。`PROMPT_NAME` 与 `PROMPT_ORDER`（`:45-46`）也属于稳定前缀，不要按状态改写名字/顺序。
- **改工具描述 / schema**：改 `BRIEF_DESCRIPTION` 等说明或 `*Parameters` 常量（`index.js:1116-1276`），只压缩文案、不删除动作/字段/枚举或更改上下界；`test/host.test.mjs` 的 `tool schemas stay compact…` 会检查。完整格式说明已从 schema 移到工具返回文本，由 `codrive_* action=read` 或返回里的 usage 引导按需获取。
- **改状态 / 迁移**：先改 `lib/core.js` 的 `load`（`:435`）、`reEvaluateLegacyAutoEntries`（`:311-397`）或 `commit`（`:500`），补 `test/core.test.mjs`。真实工作区在本轮加载时已迁移：DSH 工作区父目录 goal 改归 parser 草案；dsh-codrive 的错误旧目标清除，`e-8`（引用里的 ponatail 要求）与 `e-9`（被引号截碎的「请求任务」）retired，人工硬约束 `e-4` 保留；dsh-optimizer 的旧错目标改归 parser 草案并更新为完整新目标，其中 `e-4` 是该会话用户真实说出的偏好（不是本工作区的引用），故保留 protected；原话账本未改。以后把测试指向临时目录，不要写真实状态目录。
- **改解析**：先写原话回归到 `test/intake.test.mjs` 再改 `lib/intake.js`；任何引号 / 转述内容必须只进 `quotes`，不产 goal / constraint / task；引用后的真诉求与显式规则要保留。特别注意 u-4 完整原文是目标、约束、引文三位一体：目标不得只截成第一段元数据，`记得调用ponatail技能` 必须只在 `quotes`。u-5「我并没有在这个会话发送：…，而插件却写入了硬约束，增加审核机制…」前半否定为报告，后半 `增加审核机制…` 是真任务。
- **改 toast / 徽标 / 类别说明 / 引用审核**：`client.js:283-287 / 589-591` 自动、类别与引用样式；所有 `kindMeta(...)` 文案来自 `view.kinds`；`intake.quotes` 只读展示。`docs/ARCHITECTURE.md` 与旧截图仅历史证据，不批量重写。
- **别把临时文件留在插件里**：诊断脚本 / 临时导出不进插件目录；`tools/hotfix-dsh-todo-turn-end.mjs` 是要保留的宿主补丁脚本（不在 package 的 `files` 发布清单里），`MODIFYING.md` 是修改地图。改完同时跑 `npm run check` 与 `npm test`，并同步 README / package 版本 / 本文行号与真实迁移结果。
