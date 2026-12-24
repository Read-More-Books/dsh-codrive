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
// the harness's executable code tools.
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

export function isPrimaryToolBlocked(toolName) {
  return typeof toolName === 'string' && BLOCKED.has(toolName);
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
export function createPrimaryToolGuard({ prefs, locate, paused = () => false }) {
  return function primaryToolGuard(exec) {
    try {
      if (prefs?.enabled !== true || !exec?.agent?.id || !isPrimaryToolBlocked(exec.name)) return undefined;
      if (paused(exec.agent.id)) return undefined;
      const role = locate(exec.agent)?.role;
      if (role !== 'main') return undefined;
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
