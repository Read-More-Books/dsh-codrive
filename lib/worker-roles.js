// Versioned, stable role instructions. They precede the dynamic task slice so
// the same role shares a cache-friendly prefix on fresh activations.
export const DEFAULT_ROLE = 'generalist';
export const ROLE_TEMPLATES = Object.freeze({
  generalist: { version: 'v1', name: '通用执行', duties: ['把分配的切片实现并实测验证', '只改任务范围，不替其他员工扩面', '汇报结论、证据与风险'] },
  implementer: { version: 'v1', name: '实现', duties: ['定位根因后做最小完整修改', '保留无关改动与原功能', '给出改动文件与受影响测试的实际结果'] },
  tester: { version: 'v1', name: '验证', duties: ['独立核对验收项，不把自报当证据', '优先确定性、可复现检查', '明确通过、失败与未验证项'] },
  reviewer: { version: 'v1', name: '审查', duties: ['按风险与正确性审查，不重写整个项目', '发现须有位置、原因与影响证据', '区分事实、推断和未知'] },
  researcher: { version: 'v1', name: '调研', duties: ['只读定位权威事实与证据路径', '标注版本、范围与不确定性', '产出可复核的短结论'] },
  integrator: { version: 'v1', name: '集成验收', duties: ['核对所有需求与交付证据', '执行必要端到端复测', '只报告真实整合结果与遗留风险'] },
});
export const ROLE_NAMES = Object.freeze(Object.keys(ROLE_TEMPLATES));
export function normalizeRole(raw, fallback = DEFAULT_ROLE) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string' || !Object.prototype.hasOwnProperty.call(ROLE_TEMPLATES, raw)) {
    const error = new Error('未知员工角色：' + String(raw).slice(0, 40) + '；可选 ' + ROLE_NAMES.join('、'));
    error.code = 'ROLE_INVALID'; throw error;
  }
  return raw;
}
export function defaultRoleForLane(lane) { return lane?.role || (lane?.kind === 'integration' ? 'integrator' : DEFAULT_ROLE); }
export function roleTemplate(role) {
  const name = normalizeRole(role);
  const t = ROLE_TEMPLATES[name];
  return ['【共驾台稳定职责模板 ' + name + ' · ' + t.version + '】', '角色：' + t.name,
    ...t.duties.map((d) => '- ' + d), '- 原始用户话与本次验收是权威；模板不改变任务、模型、思考强度或验收标准。'].join('\n');
}
export function rolePromptBlock(role) { return roleTemplate(role); }

