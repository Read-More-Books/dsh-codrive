import { isPrefixRewritingTool, prefixRewriteGuardMessage } from './context-policy.js';

// Technical guard for the project-manager main session. This is an execution
// guard evaluated by DSH immediately before a tool body is dispatched. It is
// deliberately narrow: read-only inspection and co-drive coordination stay
// available; implementation, direct blocking delegation, messaging employees
// outside codrive_dispatch, and host/artifact administration do not.

/**
 * Built-in/tool-facing names that would make the main session do an employee's
 * work, block it on an employee, contact workers outside codrive_dispatch, or
 * change host state that belongs to an operator/employee. This is a snapshot
 * of the audited installed built-ins, not a namespace wildcard: new tools,
 * MCP/custom/plugin-injected names must be reviewed and added explicitly.
 * Employee sessions are never checked here.
 */

// Waiting / direct orchestration (codrive_dispatch owns delegation instead).
const WAITING_ORCHESTRATION = [
  'wait_agent', 'subagent', 'subagent_fork', 'workflow',
  'spawn_agent', 'send_input', 'close_agent', 'interrupt_agent',
  'ralph', 'job_output', 'job_list', 'job_kill',
];

// Direct messages to employees or other sessions (employees may still use
// their native send_message to report; only the bound main is checked).
const DIRECT_MESSAGING = ['send_message', 'session_send_message'];

// Code, files and configuration implementation, including computer-use and
// the harness's executable code tools. `run_code` stays on this list: it is
// blocked as a nested/direct execution tool. The one exception is the PTC
// root's model-direct gateway described at isPrimaryPtcGateway below.
const EXECUTION = [
  'bash', 'pwsh', 'ops_bash', 'ops_pwsh', 'run_code', 'apply_patch', 'edit', 'write',
  'ops_edit', 'ops_write', 'ops_apply_patch', 'str_replace_editor',
  'fl_bash', 'cua_run_code', 'cua',
  'terminal_open', 'terminal_send', 'terminal_signal',
];

// Host management, persistent automation, self-continuation, workspace/host
// switches and shared task-board writes. Read-only companions such as
// plugin_market, schedule_list/view, team_task_list/get and get_goal stay open.
// plugin_manager is mixed read/write and is denied as a whole by exact name.
const HOST_ADMIN_WRITES = [
  'plugin_manager', 'schedule_create', 'schedule_edit', 'create_skill',
  'create_goal', 'update_goal', 'enter_worktree', 'exit_worktree', 'change_host',
  'team_task_create', 'team_task_update',
];

// Final artifact production belongs to employees. document_render remains a
// read/inspection aid; present (showing an existing deliverable) also stays.
const ARTIFACT_PRODUCTION = ['document_convert', 'document_recalculate'];

// Native user questioning bypasses codrive_ask's recorded decision and the
// workspace's auto-recommend policy.
const NATIVE_USER_QUESTIONING = ['ask_user_question'];

export const PRIMARY_BLOCKED_TOOLS = Object.freeze([...new Set([
  ...WAITING_ORCHESTRATION, ...DIRECT_MESSAGING, ...EXECUTION,
  ...HOST_ADMIN_WRITES, ...ARTIFACT_PRODUCTION, ...NATIVE_USER_QUESTIONING,
])]);

const BLOCKED = new Set(PRIMARY_BLOCKED_TOOLS);

// The plugin's own coordination namespace is the main session's job, not an
// employee capability. Keep the whole namespace explicitly outside the guard
// even if a future host exposes extra codrive_* tools that this snapshot did
// not know when it was written. This is not a wildcard for host tools.
export const COORDINATION_TOOL_PREFIX = 'codrive_';

export function isCoordinationTool(toolName) {
  return typeof toolName === 'string'
    && toolName.startsWith(COORDINATION_TOOL_PREFIX)
    && toolName.length > COORDINATION_TOOL_PREFIX.length;
}

export function isPrimaryToolBlocked(toolName) {
  return typeof toolName === 'string' && !isCoordinationTool(toolName) && BLOCKED.has(toolName);
}

/**
 * A PTC root is the only host mode that offers `run_code` directly to the
 * model, and it hides every other tool inside the program as `tools.<name>`.
 * Returning a denial for the outer program therefore also denies the main
 * session every codrive_* coordination tool before its first line can run.
 *
 * Identify that exact host-dispatched root call from fields DSH actually
 * supplies (not merely from a user/plugin-supplied name):
 *   - `definition` is the registered run_code root definition;
 *   - `callId === rootCallId` marks a root dispatch;
 *   - `token` is present on a host-dispatched execution; and
 *   - no `parent` is set. PTC nested calls carry `parent` and have a
 *     `<root>:ptc:<n>` callId (and execute under their own tool name anyway).
 * A bare `{ name: 'run_code', agent }` fixture or a nested run_code does not
 * qualify and remains denied.
 *
 * The host guard runs before the program starts and cannot inspect or rewrite
 * its source, distinguish which binding a program will finally call, or turn
 * off the runtime's Node APIs for one call. This outer gateway is therefore
 * deliberately prompt-only: the primary instructions restrict the program to
 * codrive_* coordination. Every actual nested tool call re-enters the shared
 * host pipeline and is checked here by its own exact name, so direct
 * execution/waiting bindings (bash, edit, write, wait_agent, ...) remain
 * technically blocked. `cua_run_code` is not a general coordination gateway
 * and never qualifies.
 */
export function isPrimaryPtcGateway(exec) {
  if (exec?.name !== 'run_code') return false;
  if (exec.parent !== undefined && exec.parent !== null) return false;
  if (exec.definition?.name !== 'run_code') return false;
  if (typeof exec.callId !== 'string' || exec.callId.length === 0) return false;
  if (exec.rootCallId !== exec.callId) return false;
  if (exec.token === undefined || exec.token === null) return false;
  return true;
}

/**
 * Stable, actionable denial returned through the host's normal failed-tool
 * result. A denial is not a successful call and never changes the user inbox.
 */
export function primaryGuardMessage(toolName) {
  const name = String(toolName || '');
  if (WAITING_ORCHESTRATION.includes(name)) {
    return `共驾台主会话守则：主会话只做项目经理，不直接调用 ${name} 等待或运行子任务。请用 codrive_dispatch 分派（或 update/veto 调整）给真实员工；工具已快速返回时，向用户给一句状态后立即结束本轮。员工的开始、阻塞、完成/失败汇报会作为新消息唤醒空闲主会话。`;
  }
  if (DIRECT_MESSAGING.includes(name)) {
    return `共驾台主会话守则：主会话只做项目经理，不直接调用 ${name} 联系或指挥员工/其他会话，也不能绕过分派渠道。请只用 codrive_dispatch 的 create/update/priority/veto 分派和调整真实员工，接收汇报后验收并用 codrive_verify/codrive_ask 反馈；员工用原生 send_message 向主会话汇报不受影响。分派后向用户给一句状态并结束本轮，不阻塞等待员工。`;
  }
  if (NATIVE_USER_QUESTIONING.includes(name)) {
    return `共驾台主会话守则：主会话只做项目经理，不直接调用 ${name} 另行等待用户回答或绕过共驾台决策通道。请用 codrive_ask 提交一个清晰选择，由当前授权策略放行或等待；员工实施与验证仍用 codrive_dispatch 分派，分派后向用户给一句状态并结束本轮，不阻塞等待员工。`;
  }
  if (ARTIFACT_PRODUCTION.includes(name)) {
    return `共驾台主会话守则：主会话只做项目经理，不亲自调用 ${name} 转换文档或重算交付文件，这类产物制作交给真实员工。请用 codrive_dispatch 分派并由员工回传证据，主会话只对照验收和通过 codrive_verify/codrive_ask 反馈；分派后向用户给一句状态并结束本轮，不阻塞等待员工。`;
  }
  if (HOST_ADMIN_WRITES.includes(name)) {
    return `共驾台主会话守则：主会话只做项目经理，不亲自调用 ${name} 改插件、计划任务、技能、目标/续轮、工作树、执行主机或任务板等管理状态。需要环境或权限调整时如实告知用户或交给有权限的员工；主会话用 codrive_dispatch 分派实施与验证，接收汇报后验收并反馈。分派后向用户给一句状态并结束本轮，保持空闲、不阻塞等待员工。`;
  }
  return `共驾台主会话守则：主会话只做项目经理，不亲自调用 ${name} 改代码、写文件或跑命令/测试（含桌面控制与可执行代码工具）。请把实现与验证通过 codrive_dispatch 分派给真实员工；主会话只接收汇报、对照证据验收并用 codrive_ask/codrive_verify 反馈。分派后向用户给一句状态并结束本轮，不阻塞等待员工。`;
}

/**
 * Returns the tool guard callback for ctx.tools.guard, or undefined when this
 * host does not expose that official extension point. The callback only reads
 * current plugin state; it never mutates lanes, inbox messages or the clock.
 */
export function createPrimaryToolGuard({ prefs, locate, paused = () => false, protectPromptCache = true }) {
  return function primaryToolGuard(exec) {
    try {
      // Coordination is the bound main's job and stays available even if a
      // future policy snapshot accidentally lists a codrive_* name.
      if (isCoordinationTool(exec?.name)) return undefined;
      if (prefs?.enabled !== true || !exec?.agent?.id) return undefined;
      if (paused(exec.agent.id)) return undefined;
      const role = locate(exec.agent)?.role;
      // A chat history rewrite invalidates cached prefixes for every live
      // employee, not only the bound main. Read-only/unbound sessions stay
      // untouched, as do paused and globally disabled co-drive sessions.
      if (protectPromptCache && isPrefixRewritingTool(exec.name)) {
        if (role === 'main' || role === 'worker') return prefixRewriteGuardMessage(exec.name);
        return undefined;
      }
      if (!isPrimaryToolBlocked(exec.name)) return undefined;
      if (role !== 'main') return undefined;
      // PTC's model-direct outer run_code is the transport for the main's own
      // coordination calls. It is prompt-only; nested tools are still guarded.
      if (isPrimaryPtcGateway(exec)) return undefined;
      return primaryGuardMessage(exec.name);
    } catch {
      // A broken lookup must not break unrelated host tools or workers. The
      // prompt still applies; a main guard miss is reported in docs/tests.
      return undefined;
    }
  };
}

/**
 * Install the guard through the official monotonic host API. Returns true only
 * when registration was actually called, false when the extension is absent.
 */
export function attachPrimaryToolGuard(ctx, deps) {
  if (typeof ctx?.tools?.guard !== 'function') return false;
  const guard = createPrimaryToolGuard(deps);
  const dispose = ctx.tools.guard(guard);
  if (typeof dispose === 'function' && typeof ctx.effect === 'function') ctx.effect(() => dispose);
  return true;
}
