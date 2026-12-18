# dsh-codrive 修改地图（v0.21.0）

> 基线：2026-12-18，`package.json` 0.21.0，Node v26.15.0。行号为当前源码的 1-based 行号；改动后请搜索符号名并同步本表。0.21.0 新改的区域以下方「0.21.0」小节为准；更旧小节里的名称与边界仍有效，行号可能随版本平移，优先搜符号。
> 本文件对应已落盘的可信来源 / 逐条审阅 / 用户词典 / 决策失效链 / 签收留痕（0.21.0），并保留模型输入预审 / 自动校订 / 歧义决断（0.20.0）、同时覆盖 0.19.0 自动更新双处提醒与检查间隔、0.18.0 按需上下文 / 缓存优化、0.17 引用审核与解析器归因、0.16 历史误写重评和原生任务条热修。`docs/ARCHITECTURE.md` 只适合看总体边界；行号、RPC、工具与新增模块以本文件和源码为准。`README.md` 面向使用者。

## 1. 一分钟定位

| 我要改什么 | 去哪 |
| --- | --- |
| 协作工具 / RPC / 提示注入 / 派发逻辑 / 更新检查调度接线 | `index.js`（宿主 + 编排） |
| 模型输入校订、引用保护、输出校验与输入审核账本 | `lib/input-review.js` |
| 新版本检查、缓存有效期、后台调度与可选间隔档位 | `lib/update.js` |
| 全局设置（含 `updateCheckMinutes`）与工作区覆盖 | `lib/prefs.js` |
| 右侧栏、输入框入口、校订审核卡、草案引用审核区、设置页、自动更新提醒与样式 | `client.js` |
| 简报条目、目标、五类说明、历史重评 | `lib/core.js` |
| 原话流水账、活设计版本、回执、验收重放 | `lib/journal.js` |
| 子 Agent 提示词、更新/恢复消息、路由提示 | `lib/coordinator.js` |
| 原话引用遮罩 → 目标 / 约束 / 任务草案与 `quotes` | `lib/intake.js` |
| 任务 / 问题优先级排序 | `lib/queue.js` |
| 按需翻译 | `lib/translate.js` |
| 测试 | `test/*.test.mjs`、`scripts/ui-smoke.mjs` |
| 本机 DSH 原生 todo 进度条清理 | `tools/hotfix-dsh-todo-turn-end.mjs`（见 §8） |

行数：`index.js` 1966、`client.js` 3123、`lib/core.js` 1759、`lib/journal.js` 330、`lib/coordinator.js` 186、`lib/queue.js` 148、`lib/update.js` 236、`lib/intake.js` 282、`lib/input-review.js` 527、`lib/prefs.js` 105、`lib/translate.js` 46、`scripts/ui-smoke.mjs` 843；`test/input-review.test.mjs` 225、`test/host.test.mjs` 1097、`test/core.test.mjs` 718。0.21.0 改动 `lib/core.js`、`lib/input-review.js`、`lib/prefs.js`、`index.js`、`client.js`，扩充三组单测与 UI 冒烟，并同步 `package.json`、`README.md`、本文件。

## 2. 运行形态与数据流

- 入口 `apply(ctx, config)`（`index.js:1408`）建 store / journal / prefs / inputReviews / updates / updateScheduler，注册 7 个工具、系统提示、`subagent/end` 与 HTTP 前缀 `/codrive/api`。调用链：客户端 `call`（`client.js:88`）→ `makeHandler`（`index.js:1214`）→ `rpc`（`index.js:828`）。`update_check` 不进 rpc：在 `makeHandler` 的 `index.js:1229-1233` 直接 `updates.check({ force })`；`CoDriveError` 状态码由 `statusFor`（`index.js:1180`）映射，内部错误由 `:1236-1242` 的日志出口记录。
- 前置门控：`settings` / `set_settings` 特例 → 由 `body.sessionId` 解析在线会话与工作区 → 全局启用门控 → 会话暂停门控 → 主会话认领 / 只读身份。白名单在 `index.js:59-60`：`SETTINGS_READ_METHODS` 在停用时仍可用，`PAUSE_ALLOWED_METHODS` 在本会话暂停时仍可用；不要默认放行新方法。
- 7 个工具在 `index.js:1446 / 1519 / 1549 / 1588 / 1644 / 1705 / 1794` 注册，依次是 `codrive_spec / codrive_history / codrive_verify / codrive_brief / codrive_ask / codrive_dispatch / codrive_lane`；均走 `agentUsable`（`:102`）、`workspaceForAgent`（`:149`）、`actorOf`（`:122`）、`identifyIn`（`:177`）四步。子 Agent 派发：`codrive_dispatch` → `store.addLane` → `pumpOnce`（`:442`）→ `startLane`（`:386`）→ `ctx.on('subagent/end')`（`:1874`）→ `onSubagentFinished`（`:680`）置 `done`、待验收，主会话 `codrive_verify` 才 accepted。
- **缓存友好的主提示（0.18.0）**：`ctx.systemPrompt.context`（`index.js:1852`）仍返回文本，但主会话只走 `renderMainContext`（`index.js:230`）：共 4 行 = 1 行动态标题（工作区路径 + `core.version` 与 `c.version` 修订号）+ 3 行固定说明；不调用 `renderDigest`、不拼简报/目标/条目。不要为了“让模型直接看到”把动态简报正文加回主提示，否则会重新破坏稳定前缀。完整简报 / 活设计由 `codrive_brief action=read`、`codrive_spec action=read` 按需读取；界面仍通过 state RPC 实时刷新。worker 只取 `scopedWorkerText`（`index.js:192`）自己的切片，只读顶层会话只拿固定提示。`invalidateSpecLanes`（`index.js:203`）会让需求变更后的旧验收失效。新代码同样需重启 DSH Desktop / 重载插件宿主才会被安装进程加载。
- 客户端不是 ESM 入口，而是通过 `window.__ModuleLoader__.load({...})` 注册（`client.js:2`），`factory(require)` 返回 `{ inject: ['slots'], apply(ctx) }`（`client.js:2742-2796`）；没有 JSX，全是 `React.createElement`。GUI 交互契约改动前先读 `dsh-doc` 技能。
- 数据路径：状态在 `<DSH_HOME>/state/codrive`，可用 `config.stateDir` 覆盖。`workspaces/<hash>.json` 是状态文件（`lib/core.js` 的 `load:435`、`write:484`、`event:496`、`commit:500`）；`collab-journal/<hash>.jsonl` 是只追加账本（`lib/journal.js:190` 的 `createJournal`）；`settings.json` 是全局设置（`lib/prefs.js:39` 的 `commit`）；`input-reviews/<hash>.json` 是输入审核记录（`lib/input-review.js:336` 的 `createInputReviews`，不在状态文件里）。
- 开发时把本插件目录 link 进 profile 的已装依赖即可直接改这里；纯客户端改动刷新页面，宿主代码改动需重启对应宿主进程（见 §8）。

## 3. 必须保留的不变量

- **原话只追加，永不改写**；条目 / 需求 / 设计变更只追加事件或新版本，撤回复用 `retired` 状态并可恢复。历史迁移也不得改写 `utterances` 原文或协作账本。模型校订只产生 `corrected` 候选/自动校订稿，`raw` 永久逐字保留。
- **手写与明确确认的人类内容受保护**：`isHumanOwned`（`lib/core.js:524`，判断 `protectedByHuman` 或 `by.role === 'human'`）决定 agent 能否改 / 撤回目标与条目；解析器自动提取的目标 / 条目 `by` 为 `REQUEST_PARSER`（`lib/core.js:271`）且 `autoParsed:true`，不带 `protectedByHuman`。`intake_record` 未确认不覆盖已由用户拥有的目标。模型自动校订发送时调用 `intake_record` 不带 `confirmed:true`，因此产生的是自动条目；只有用户编辑草稿后明确确认才写 `confirmed:true`。
- **五类说明只有一处权威**：`KINDS`（`lib/core.js:47-87`），每类有 `label / hint / definition / useFor / notFor / placeholder`；`publicState`（`lib/core.js:400`，kinds 投影在 `416-418`）下发给前端。新增 / 修改说明只改 `KINDS`，不要在前端加第二份文案；`KIND_ORDER:9` 只规定展示顺序。`KIND_COPY / KIND_FALLBACK` 已删除，不要再加回。
- **引用只是背景**：`quotes` 供审阅，绝不进入自动 `goal / constraints / tasks`；只有引用之后同一句中真正可执行的诉求才可进入草案。模型预审也必须逐字保留 `analyzeRequest(original).quotes` 的每段引用，`normalizeInputReview` 之后再核对 `corrected.includes(q)`，任一缺失（`QUOTE_MUTATED`）就拒绝整次模型结果，不重试、不采用。不要把模型输出当成"用户确认"。
- **模型只做预审，发送仍由宿主完成**：原生 `Enter` 路径 `intake_prepare` 只产生 review 与解析草案；提交由客户端调用 DSH `inputActions.submit()`。模型不可用/超时/输出异常（`modelReviewFor` 的 `catch`，`index.js:802-825`）返回 `status:'unavailable', corrected:raw, needsChoice:false`，不阻断原文发送。低置信度时 `needsChoice:true`：原生路径取消 Enter、保留草稿、等右侧审核卡决定；侧栏预览路径只显示提示，由用户明示确认。
- **状态读时迁移**：旧自动内容的修正只在 `load`（`lib/core.js:435`）里做；`commit` 只落盘并追加事件。调整迁移逻辑前先备份实际的 `<DSH_HOME>/state/codrive/workspaces`，真实工作区数据不要拿来做迁移测试。
- **改条目走 store 方法**，不要直接写文件；新字段在 `addEntry` / `updateEntry` / `commit` 处校验并补测试。输入上限在 `LIMITS`（`lib/core.js:13`）和 `MAX_BODY`（`index.js:51`）；模型结果上限在 `lib/input-review.js:60-97`（正文长度、30 个 corrections、4 个 options、80/240 字说明等）。
- **更新时间只能来自服务端档位**：唯一档位列表是 `lib/update.js:9` 的 `UPDATE_CHECK_MINUTES`（含标签的是 `UPDATE_CHECK_OPTIONS:11-18`）；客户端只能从 `settings.updateCheckOptions` 渲染并提交其中一个 `minutes`。后端 `prefs.setUpdateCheckMinutes` 与 rpc 都会校验；不要信任客户端直接传入任意毫秒或分钟。保存后必须同时更新 checker 缓存有效期和 scheduler 的 interval，并在插件卸载时清理定时器。
- **更新只提醒、不自动执行**：远端仅用于比较版本和展示链接，不下载、不安装、不执行代码，也不上报本地状态。`update_check` 不写入协作账本；不要把它并入 `set_settings` 或修改 `updateStatus` 以外的消息。
- **输入审核账本是提醒记录，不是业务共识**：`input-reviews/<hash>.json` 每工作区最多 16 条；`add` 会把旧的待处理 `needs_choice/notice/unavailable` 标为 `superseded`，不删除旧 raw；不可读文件容错返回空。`reviews.update` 不允许覆盖 `id/createdAt`，`retire`/`dismiss` 仅改审核状态，不删除原话，也不自动写共享简报 human 条目。
- 插件不覆盖宿主权限机制；`auto` 只自动回答带推荐的问题，不修改 DSH 审批策略。

## 4. `index.js` 宿主地图

| 锚点 | 内容 |
| --- | --- |
| `:34 / :45-51` | `createInputReviews` / `requestInputReview` 导入；插件名、`PROMPT_NAME`（`codrive:brief-digest`）、`PROMPT_ORDER`、`MAX_BODY`；`:59-60` 停用 / 暂停仍允许的 RPC 白名单 |
| `:64 / :84 / :92 / :95 / :102 / :108 / :115 / :122 / :133` | 费用 / 暂停集合 / 单会话暂停判定与设置 / `agentUsable` / `service` / `logWarn` / `actorOf` / `prefsOf` |
| `:137 / :149 / :157 / :177` | 工作区解析：`detectedWorkspaceForAgent`、工具用 `workspaceForAgent`、RPC 用 `workspaceForSession`、`identifyIn` 主会话认领与 worker 归属 |
| `:192 / :203 / :230 / :276 / :285` | `scopedWorkerText`；`invalidateSpecLanes`；`renderMainContext`（极小主提示）；`coordinationMessage`；`deliverAnswer` |
| `:334 / :342 / :345 / :357 / :372 / :381` | `outputText` / `errText` / `liveAgent` / `capacityForRoot` / `observeCapacities` / `laneQueueFor` |
| `:386 / :442 / :476 / :493 / :497 / :511` | `startLane` / `pumpOnce` / `pumpWorkspace` / `schedulePump` / `interruptChild` / `deliverLaneUpdate` |
| `:546 / :556 / :584 / :604 / :638 / :680` | `pauseLane` / `resumeLaneWork` / `newLaneInput` / `fallbackRoute` / `startRouter` / `onSubagentFinished` |
| `:747 / :761 / :773 / :793` | `deliverAutoAnswers` / `workspaceReport` / `settingsPayload` / `modelReviewFor`（0.20.0 调用模型并把失败归一为 `unavailable`） |
| `:828 / :1180` | `rpc` / `statusFor` |
| `:1185 / :1205 / :1214` | `readJson` / `sendJson` / `makeHandler`（`update_check` 在 `:1229-1233`；`makeHandler` 多收 `reviews` 参数并传给 rpc） |
| `:1247-1396` | 工具参数 schema 与精简后的说明：`briefParameters:1247`、`askParameters:1261`、`textOutput:1292`、`BRIEF_DESCRIPTION:1297`、`ASK_DESCRIPTION:1302`、`DISPATCH_DESCRIPTION:1309`、`dispatchParameters:1314`、`laneParameters:1334`、`specParameters:1348`、`historyParameters:1383`、`verifyParameters:1396` |
| `:1408 / :1417 / :1423-1444` | `apply` / `reviews = createInputReviews(...)` / `createUpdateChecker`、`applyUpdateInterval`、scheduler 启动与清理 |
| `:1446 / :1519 / :1549 / :1588 / :1644 / :1705 / :1794` | 7 个工具的 `ctx.tools.register`：spec / history / verify / brief / ask / dispatch / lane |
| `:1852 / :1874 / :1881-1882` | 系统提示回调 / `subagent/end` / `makeHandler(...reviews)` 与 `webServer.register` |

`rpc` 分支（`index.js`）：`state` 881、`cost_summary` 883、`claim_primary` 885、`set_session_paused` 887、`translate` 892、`set_workspace_override` 901、`restore_spec` 915、`set_goal` 920、`clear_goal` 924、`add_entry` 928、`update_entry` 932、`retire_entry` 939、`restore_entry` 943、`answer` 947、`retry_delivery` 957、`set_policy` 975、**`intake_analyze` 987、`intake_prepare` 1014、`intake_review_decide` 1039、`intake_review_dismiss` 1054**、`intake_record` 1061、`intake_confirm` 1118、`utterance` 1144、`lane_pause` 1159、`lane_resume` 1164、`lane_veto` 1169。加 RPC 时改 `rpc` 的 switch，校验用 `CoDriveError('INVALID_FIELD', …)`，考虑是否进 `:59-60` 白名单并测门控；改返回形状时同步 client 与宿主契约测试。`rpc` 的 `persisted()`（`:859-879`）在 state 里附加 `inputReviews: reviews ? reviews.list(workspace) : []`（`:867`）。

### 0.21.0 来源、确认、词典、失效链与签收（当前修改入口）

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
