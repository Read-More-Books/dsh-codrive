# 共驾台 v0.10.1 · 架构与边界

面向维护者。v0.10.0 在 v0.9.0 的临时暂停/恢复、统一策略选中色与真实子 Agent 回执之上，增加：`lib/translate.js` 仅按需调用的机器翻译（缓存、超时、长度上限，原文不改）；`lib/prefs.js` 的 `eventLimit` 固定枚举 `[10,20,30,50]` 并在设置页持久修改；客户端自适应轮询、持久化页签/折叠状态、`Alt+Shift+C` 折叠详情；子 Agent 完成改为静默 `pending` 待验收，不再向主会话投递“交付待验收”队列消息。

## v0.10 数据与刷新边界

- `settings.json`：`{ enabled, eventLimit, updatedAt }`；`eventLimit` 仅允许 10/20/30/50，非法值被拒绝而非截断。单会话暂停仍在进程内，不写入全局设置。
- `codrive_brief/ask/...` 受全局启用和当前会话暂停门控；暂停/全局停用期间不注入摘要、不拦截原生输入、不派发或投递模型任务。
- 设置页「最近动态显示条数」调用 `set_settings { eventLimit }`；成功后广播设置给已挂载面板，当前简报立即重绘，提示中含“立即生效”“下次打开共驾台仍沿用”，历史不删除。
- 任务自报结束：只更新 lane 的 `done / verificationStatus=pending / lastOutput` 并写日志；用户消息不再由插件自动追加。主会话在下一回合或用户询问时对照绑定需求验收。
- `translate` RPC 仅主会话、仅用户点击译文按钮时调用 `translateText`（Google gtx，12000ms 超时，40 条内存缓存），返回 `{ text, detected, machine: true, cached }`；失败不影响原文。输出包装保留 `.cdv-lane-output` 原文，译文位于 `.cdv-translation` 并标“机器翻译 · 可能不准确”。
- 折叠只由客户端隐藏对应渲染块，不改变状态文件或草稿。v0.14 起 `DesignTab / BriefTab / InboxTab` 使用 `useSectionFolds(namespace, sessionId)`，键 `codrive.sections.v2:<sessionId>:<namespace>` 保存各块布尔偏好，`FoldControls` 渲染独立按钮、`FoldBlock` 在折叠时不渲染该块内容；协作台保留 `codrive.columns.v1:<sessionId>` 的逐栏显示切换。`data-compact` 与 `Alt+Shift+C` 只负责可选的全局紧凑模式；页签键 `codrive.activeTab.v1:<sessionId>`，归档页签键 `codrive.archive.v1:<sessionId>`，均在本机 localStorage。
- 真实执行子 Agent 为 DSH continuable resident child（`provider: spawn`），归唯一主会话管理，不新建独立用户会话；其执行者 `ownerSessionId` 显示在协作台卡片。
- **0.10.1 内部消息通道**：`deliverAnswer(ctx, sessionId, text, options)` 优先使用 `ctx.agents.get(sessionId)` 的实时 Agent，而不是 `sessionController.prompt({mode:'queue'})`。运行中 `agent.steer(message)` 在下个步边界消费，空闲 `agent.followup(message)` 唤醒；消息是冻结的 user-role 模型上下文，但 `source.kind` 为 `codrive-utterance-route` / `codrive-coordination`、`form:'notice'`，不是人类 `source.kind:'user'`。故原话不延迟成用户气泡，主模型仍拿完整路由内容；暂停/停用门控不变。仅无实时 Agent 的轻量宿主回退到旧 controller。

## 1. 目标与不变量

**用户只给自然语言原话；唯一主会话掌握总需求并协调，执行子 Agent 只拿自己的切片；必要选择回到用户。**

1. **唯一主会话**：每个工作区只认一个 `primary` 顶层主会话，负责原话、活设计、分派、验收与决策入口；不绑定模型或 preset。主会话由用户在其会话里显式接管/确认身份，其他会话只读或执行。
2. **切片隔离**：执行子 Agent 只从主会话派生，只收到自己的任务 ID、标题、原话切片、验收条件、对应需求、检查点及针对自己的更新；不读取完整活设计、其他 lane、用户原话总账、策略或收件箱。
3. **完成≠通过**：子 Agent 返回只是 `done` 自报；主会话必须用 `codrive_verify` 对照绑定需求与证据写 `accepted/rejected`。需求版本改变让旧验收变 stale；worker 不能验收自己或升级为主会话。
4. **真实动作**：暂停/否决调用宿主 `subagents.interrupt(..., {kind:'user'})` 并保留队列；更新调用 `subagents.sendMessage` 真正送达或唤醒；启动调用 `startActivation`。不能伪称状态。
5. **长期事实只追加**：原始话语、设计版本、回执、验收不被窗口裁剪改写；上下文只注入当前摘要/近期窗口，旧内容通过检索取回。
6. **宿主权限优先**：插件的决策策略只是“是否等待用户点选推荐选项”，不增加/减少 DSH 的沙箱、工具审批或完全权限。DSH 已授权的动作不由插件额外拦截。

## 2. 工作区与身份

### 工作区 = 会话真实文件夹

- 新归属规则：`detectedWorkspace(session) = resolveWorkspace(session.header.cwd, [])`，即对当前会话真实工作目录规范化（绝对化、解析链接、Windows 忽略大小写），**不再向上折叠到已登记的工作区根或其 `workspaces` 目录**。
- `lib/prefs.js` 的 `workspaceOverrides[sessionId]` 可把某个会话指向另一个已存在目录；设置页会显示警告“不建议，会影响隔离与检索”，可一键清除恢复默认。修改只影响当前会话 id。
- 工具从 `exec.agent` 的真实 session header 取路径并应用同一 override；HTTP 从认证 `sessionId` 解析，再应用 override。请求体自报的 cwd/workspace 一律不采信；其他工作区 id 返回不存在/越权结果。
- 共享键仍是规范化路径的 SHA-256 前 32 位。工作区逻辑隔离不抵御同机同用户恶意进程；摘要会进入同目录会话的日志，不放秘密。

### 身份

`identifyIn()` 的综合依据：宿主当前工具执行者或认证 HTTP 会话 id、追加账本里的主会话绑定、活跃子 Agent 的 `parentSessionId/session id`。读接口允许同工作区主会话/成员按权限查看；写操作仅主会话；worker 只能 `codrive_lane list/park/checkpoint/relay` 操作自己绑定的 lane；只读会话即使伪造 RPC 也不能提升。

## 3. 三个状态域与偏好

| 域 | 位置 | 作用 |
| --- | --- | --- |
| 全局设置 | `<DSH_HOME>/state/codrive/settings.json` | `{version:1,enabled,savedAt,workspaceOverrides}`，原子写、缓存；首个设置写入建立文件 |
| 协作状态 | `<DSH_HOME>/state/codrive/workspaces/<hash>.json` | goal/entries/questions/events/policy/lanes/utterances/pendingDeliveries，schema v1 向下兼容 |
| 长期账本 | `<DSH_HOME>/state/codrive/workspaces/collab-journal/<hash>.jsonl` | 追加原话、不可变活设计版本及理由、绑定、投递/状态回执、验收；重放恢复视图 |

`lib/prefs.js` 默认 `enabled=true`，路径根可由 `config.root` 覆盖（测试隔离）。`enabled` 是全局持久偏好；每个会话还有一层仅存在宿主进程 `PAUSED_SESSIONS WeakMap` 的临时暂停态，不写入设置或业务状态。JSON 损坏时回落安全默认并记录警告，不覆盖原文件。所有状态仅本机，无第三方依赖、无遥测。

## 4. 启用 / 停用的全链路门控

`apply` 创建 prefs 并放 `PREFS WeakMap`；`rpc` 先处理设置类接口。启停不仅隐藏按钮，而是 host 多层短路：

- **RPC**：停用时除 `settings`、`set_settings`、`state`、`set_policy` 外的读写返回 `PLUGIN_DISABLED`；`state` 仍给客户端最少信息 `{enabled:false}`。用户仍能打开设置重新启用。
- **工具**：`codrive_spec/history/verify/brief/ask/dispatch/lane` 七个 execute 入口统一先检查 `prefs.enabled`，停用时返回 `DISABLED_TEXT`，不解析参数、不写文件、不启动/唤醒/中断 Agent。
- **提示注入**：`systemPrompt.context` 在停用时返回空/不注入，主会话与 worker 摘要都不出现。
- **事件与生命周期**：`subagent/end`、路由、自动 pump 在停用时不再调度或投递；原生 `Enter` 拦截只在启用且主会话时注册。
- **入口**：原生 slot 仍由 DSH 挂载，但 `EntryButton` 查询到停用就返回空；整页显示停用说明。系统侧栏开始页的静态卡片由宿主注册表显示，点击进入的是停用页而非恢复注入。
- **数据**：停用不清空原话、版本、任务、设置或草稿；重新启用后继续读取与注入。
- **单会话暂停**：`set_session_paused` 只改内存集合；`state/settings/set_settings/set_session_paused` 仍可调用以展示暂停页或恢复。RPC 在绑定身份前判断会话暂停，其余方法报 `SESSION_PAUSED`（409）；七个工具在执行前报 `PAUSED_TEXT`，摘要返回空；`startLane`、自动补位和答复投递不为该会话启动或投递，但已完成/正在运行的子任务结束事件仍归档。不会广播到其他会话，不取消 DSH 已运行的模型或工具。
- **快捷按钮**：输入框组在 active 态同时显示「共驾台」与「暂时关闭」；暂停态只保留「恢复共驾台」。原生整页页眉在 active/paused 两态显示对应切换键；全局关闭页显示「开启共驾台」。Composer 与整页通过 `codrive:state` 事件和轮询同步；设置区变更用 `codrive:settings`。全局停用不清除暂停集合，但重新开启时快捷按钮会同时恢复当前会话；设置页只有全局开关控制持久 `enabled`。

## 5. 原生输入同步与提交

`EntryButton({sessionId, open, useInput, inputActions})` 由 `conversation.input.left` 注入。宿主 `useInput(selector)` 读取 InputState（含 `draft/queue/phase`），`inputActions.setDraft(text)` 写回同一原生编辑器。

- `DRAFT` 按 sessionId 存本地草稿（`sayText` 等）；`NATIVE_SYNC` 记录最近一次同步值与来源，防止回环。
- 原生输入变化 → `fromNative` 仅当变化非自身上次写回时写入当前草稿；用户输入面板输入 → `toNative` 仅在启用且草稿值不同才 `setDraft`，并标记 `lastSource='codrive'`。因此两边显示同一份文字，但**不因输入触发模型或提交**。
- 草稿状态仅在当前页面生命周期/本地存储保存，不进入共享简报、活设计、长期账本或模型上下文；提交后才创建 `utterance` 并进入主会话路由。
- 原生提交只观察不接管（0.13.2）：window capture `keydown` 在启用、主会话、非输入法组合、`Enter` 无 Shift/Alt、焦点位于同一原生 composer 且原文非空时，仅后台调用 `intake_record({raw})`。不调用 `preventDefault/stopImmediatePropagation`，不清空原生/面板草稿，不调用 `utterance`/`intake_confirm`，因此 DSH 原生提交仍是唯一人类消息来源，用户看到的始终是自己的原话。记录失败不影响原生消息。
- `intake_record` 写 journal/store 原话、目标、约束、任务和活动，`routed:false`，不调用 `deliverAnswer`、不 steers/queues 任何包装文本；后台规则解析结果供侧栏继续编辑。
- 侧栏 textarea 的 `Ctrl/⌘+Enter` 与「交给共驾台」按钮仍先在本地预览解析草案；用户确认后调用 `intake_record` 保存编辑后的目标/约束/任务，再通过同一 `NATIVE_SYNC` 绑定的公开 `inputActions.setDraft(raw)` + `submit()` 把逐字原话交回 DSH 原生提交。旧 `intake_confirm` RPC 仍作为无可绑定原生动作时的兼容回退；默认真实路径不向模型发送任何插件包装消息。`codrive_dispatch` / worker 激活路径保留兼容。

## 6. 语义配色

`client.js` 的 CSS 全用 `--dsw-alias-*` 与 `color-mix` fallback，亮暗主题继承。语义 token 为 `--cdv-certain`（红/绯红）、`--cdv-coord`（蓝）、`--cdv-design`（紫）、`--cdv-warn`（琥珀）、`--cdv-done`（绿）、`--cdv-muted`（灰）。应用位置：

- 共享简报条目的 `data-kind`：decision/certain 红；constraint/design 紫；contract 青蓝；artifact 琥珀；note 灰。策略 auto 绿、ask 蓝（设置卡与侧栏一致）；红色只用于确定结论/受保护/验收，不用于普通选中；警告覆盖用琥珀。
- 设置页策略选项：实心蓝底白字（ask 选中）或实心绿底白字（auto 选中）并带 ✓；未选项保持中性实底、满不透明度。快捷「暂时关闭」是操作危险色，不是策略 auto 的语义色。
- lane：`data-status=running` 蓝、parked 琥珀、done 绿、failed 红、cancelled 灰；已验收 lane 置 `data-verified=accepted`，验收 chip 用红色 certain 表示确定通过，其余用绿色仅表示自报完成。
- 页签/输入焦点/按钮/芯片/提示条均有颜色区分；正文和边界保持高对比度，不单靠颜色传达状态（同时带文字/图标）。

## 7. 设置页

独立 `SettingsSection` 注册到 `settings.section`（通过 `ctx.slots.register`），只渲染原生页面，不依赖打开过协作页。内容：

0. **使用建议**：顶部提示先新建会话再启用；说明从第一句原话建立活设计，旧长会话中途启用不会补读历史。原生整页在尚无活设计时也显示同一建议。
1. **启用共驾台**：`enabled` 开关，调 `set_settings`；持久化全局生效，并显示当前会话是否临时暂停。
2. **默认决策方式**：当前工作区（最近一次会话 id）的策略显示；`先询问用户` / `按推荐自动放行`。已有 `confirmedAt` 时直接沿用；首次选 auto 请求 `confirm:true` 明确确认；随时可改回 ask。
3. **当前工作区对应**：显示会话 id、`detected`（会话真实文件夹）、`effective`（应用 override 后）、是否手动覆盖。输入框可填另一个已存在路径并点“应用覆盖”，或“恢复默认”；应用覆盖带醒目提示不建议手动修改。设置 RPC 对不存在/非目录拒绝。

设置页与面板共用同一份 `view.settings` 数据；改完立即刷新并广播给已挂载入口/面板轮询。

## 8. 协作工具与路由

主会话工具：

- `codrive_spec`：read/save/versions/restore，完整活设计要求；新版本不可变，diff 告诉受影响需求/任务。
- `codrive_history`：检索原话、设计版本/修订、投递/验收回执，按 lane 过滤；原文不改写。
- `codrive_dispatch`：create（绑定最新 specVersion/requirementIds/acceptance/brief/priority/dependsOn）、update（原话或定向指示给原负责 Agent）、veto（真中断并取消）、priority、clarify（记录待澄清不改原话）。
- `codrive_verify`：accepted/rejected 必须写实际检查证据；仅主会话；旧版本验收 stale。
- `codrive_ask`：结构化问题、选项、推荐、理由、风险、可逆性、影响面；只有带推荐且策略 auto 才立即自动采用，否则等待用户。
- `codrive_lane`：worker 看自己的切片、写 checkpoint/relay、park；主会话可协调恢复。

### 原话流转

RPC 接收原话 → 追加 `u-N` 到账本 → 在主会话系统提示中写明“只交给唯一主会话，不自动路由／不能只回复收到”，要求主会话保存新设计版本、对照 diff、分派受影响切片、记录回执、最终验收。此处刻意不再起路由子 Agent：只有主会话拥有完整用户意图。自然语言分类是主会话的元数据判断，原文不动。

### 队列与生命周期

- `lib/coordinator.js`：纯函数负责 worker/主会话提示和标题；实际 Agent 启动、Steer、唤醒、中断在 host。
- lane 状态 ready/running/parked/done/failed/cancelled；进程内并发名额由真实运行集合约束；可运行队列按 priority 升序、创建时间稳定排序；名额满、依赖未完成均有可解释原因。
- 完成后先自动解锁依赖并 pump 下一项；主会话验收才写通过。失败/中断保留 checkpoint 与未读定向更新，relay 先保存有界交接点再派全新 continuable 子 Agent 接续；park 真取消并保留上下文/队列，resume/update 真正唤醒。
- 官方 DSH subagent `sendMessage` 在运行中为下一步 Steer，空闲则唤醒；`interrupt` 为 user cancel 且保留未领取队列；父必须精确 live root 或 resident continuable member，不能只凭持久化的旧对象引用操作。

## 9. 上下文预算

- 主会话：完整活设计当前版本、待办与风险、任务/验证概览、待处理原话路由提示；旧版本/旧原话仅检索。
- 子 Agent：仅自身切片（见 §1），不是靠提示词“请勿查看”，而是 host renderer 不含这些数据。
- 提示文案使用中性、可核验的第三人称/祈使表述；不在插件指令、错误与提示中出现“我”式拟人自述；准确说明动作、证据、限制，避免含糊或过度保证。
- 浏览器端全部 React 文本节点/转义，无 `innerHTML`；路径/原文不解释为 HTML。

## 10. 测试矩阵与已知边界

- `npm run check`：index/core/coordinator/prefs/journal/client 与 UI 脚本语法。
- `npm test`：34 项 Node 测试：core/prefs/host/orchestration/queue/journal/translate。
  - prefs：默认启用/持久/恢复、覆盖只影响指定会话；
  - host：七工具启停门控、全局与单会话暂停隔离/恢复、设置 RPC、策略、工作区路径识别与 override 校验；
  - orchestration：fake DSH runtime 验证真实 API 调用的并发/暂停/唤醒/中断/接力/验收/日志重放；
  - queue：优先级/FIFO、容量解释、park/unlock。
- `node scripts/ui-smoke.mjs`：Edge headless + CDP + 临时 DSH_HOME，真 React DOM。断言语义配色（已定/验收红、约束紫）、原生输入→面板与面板→原生双向草稿同步且不自动提交、只按 Enter 在启用主会话提交、面板 Ctrl/⌘+Enter、设置页启停持久与停用后入口隐藏/工具拒绝/状态保留、策略确认/改回/复用 confirmedAt、真实文件夹识别与 override/reset、队列/依赖/暂停/恢复/否决/验收/隔离。
- 自动化 UI 新增：输入框旁和页眉双快捷键实时同步、暂停不改全局 settings 文件/不丢草稿与历史、恢复后工具可用；策略 auto 绿色/ask 蓝色及未选项非灰化；新会话建议在整页与设置页可见。
- 真机验证：宿主热重载后插件导出与工具 schema、原生右侧栏/设置分区与快捷按钮挂载、真实用户状态校验；子 Agent 生命周期由 fake runtime 契约测试覆盖，并在真实 DSH 中由用户显式原话触发 `codrive_dispatch create` 验证真实子会话回执（2026-12-15 23:20 l-1 已有独立执行者返回，完成仅为自报待验收）。DSH 输入框的运行指示属于主会话/后台任务状态，不等同于某个 lane 的 `done`。

### 明确不做

画布阻塞叠层、workflow-canvas 联动、实时拓扑染色、跨工作区团队共享；不替代 DSH 自己的工具审批/完全权限，不建立第二个执行调度器。v0.1–0.6 的浮动抽屉/单文件全记忆/路由子 Agent 仅保留兼容接口，不属于当前路径。
