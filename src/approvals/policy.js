import path from 'node:path';

const SECRET_ASSIGNMENT_RE =
  /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIAL|COOKIE|SESSION_ID)[A-Z0-9_]*)\s*([=:])\s*("[^"]*"|'[^']*'|[^\s&;,'"]+)/gi;
const AUTH_HEADER_RE = /\b(Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)([^\s'"]+)/gi;
const QUERY_SECRET_RE = /([?&](?:token|access_token|api_key|apikey|key|secret|password|sig|signature)=)([^&\s'"]+)/gi;
const KNOWN_TOKEN_PREFIX_RE = /\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{12,}|AIza[0-9A-Za-z_-]{20,})\b/g;

const SENSITIVE_PATH_PATTERNS = [
  /(?:^|\/)\.env(?:\.[^/\s]+)?$/i,
  /(?:^|\/)[^/\s]*\.local\.json$/i,
  /(?:^|\/)key\.json$/i,
  /(?:^|\/)gateway\.local\.json$/i,
  /(?:^|\/)\.ssh(?:\/|$)/i,
  /(?:^|\/)id_(?:rsa|ed25519|ecdsa)(?:\.pub)?$/i,
  /(?:^|\/)\.aws\/credentials$/i,
  /(?:^|\/)\.npmrc$/i,
  /(?:^|\/)antigravity-runtime\.json$/i,
];

const DESTRUCTIVE_COMMAND_PATTERNS = [
  /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(?:\/|~|\$HOME|\*)(?:\s|$|;|&&|\|)/,
  /\brm\s+-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*\s+(?:\/|~|\$HOME|\*)(?:\s|$|;|&&|\|)/,
  /\bmkfs(?:\.[a-z0-9]+)?\b/i,
  /\bdd\s+if=/i,
  /:\(\)\s*\{\s*:\|:\s*&\s*\}\s*;/,
  /\b(?:shutdown|reboot|halt|poweroff)\b/i,
  /\bchmod\s+-R\s+777\s+\/(?:\s|$)/,
];

const SHELL_METACHAR_RE = /[|;&><`$\n\r()]/;

const SAFE_READONLY_COMMAND_PATTERNS = [
  /^git\s+(?:status|diff|log|branch|show|rev-parse)(?:\s+[-a-zA-Z0-9._/@:=~^]+)*$/,
  /^(?:pwd|whoami|date|uname(?:\s+-[a-zA-Z]+)?)$/,
  /^(?:ls|ll)(?:\s+[-a-zA-Z0-9._/]+)*$/,
  /^(?:node|npm|pnpm|python3?|git)\s+(?:--version|-v)$/,
];

/**
 * Redact secrets/tokens/credentials from arbitrary text before sending to IM channels.
 */
export function redactSensitiveText(input) {
  let text = String(input || '');
  let redactedCount = 0;

  text = text.replace(AUTH_HEADER_RE, (m, prefix, val) => {
    if (val === '***') return m;
    redactedCount += 1;
    return `${prefix}***`;
  });
  text = text.replace(QUERY_SECRET_RE, (m, prefix, val) => {
    if (val === '***') return m;
    redactedCount += 1;
    return `${prefix}***`;
  });
  text = text.replace(SECRET_ASSIGNMENT_RE, (m, key, sep, val) => {
    if (val === '***') return m;
    redactedCount += 1;
    return `${key}${sep}***`;
  });
  text = text.replace(KNOWN_TOKEN_PREFIX_RE, () => {
    redactedCount += 1;
    return '***';
  });

  return { text, redactedCount };
}

export function containsSensitivePath(raw) {
  const text = String(raw || '');
  if (!text) return false;
  const tokens = text.split(/[\s"'`,;:()]+/).filter(Boolean);
  for (const tok of tokens) {
    const normalized = tok.replace(/\\/g, '/');
    if (SENSITIVE_PATH_PATTERNS.some((re) => re.test(normalized))) {
      return true;
    }
  }
  return false;
}

export function isOutsideWorkspace(targetPath, workspaceDir) {
  const target = String(targetPath || '').trim();
  const root = String(workspaceDir || '').trim();
  if (!target || !root || !path.isAbsolute(target)) return false;
  const resolvedTarget = path.resolve(target);
  const resolvedRoot = path.resolve(root);
  if (resolvedTarget === resolvedRoot) return false;
  return !resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`);
}

export function isSafeReadOnlyCommand(command) {
  const clean = String(command || '').trim();
  if (!clean || clean.length > 200) return false;
  if (SHELL_METACHAR_RE.test(clean)) return false;
  if (containsSensitivePath(clean)) return false;
  return SAFE_READONLY_COMMAND_PATTERNS.some((re) => re.test(clean));
}

/**
 * Evaluate a runtime or business approval request before sending to a human IM channel.
 * Enforces strict A2A isolation, Fail-Closed on unknown/unexpressible scopes, credential blocks,
 * and ensures agent-writable workspace scripts NEVER inherit auto-allow trust.
 */
export function evaluateApprovalPolicy(request = {}, { allowAutoAllowReadOnly = true } = {}) {
  const source = String(request.source || 'user').trim().toLowerCase();
  const warnings = [];

  if (source === 'agent' || source === 'a2a') {
    return {
      decision: 'auto_deny',
      riskLevel: 'critical',
      reason: 'A2A / Agent 内部来源禁止发起或触发人工审批授权',
      warnings: ['a2a_forbidden'],
    };
  }

  if (request.supported === false) {
    return {
      decision: 'auto_deny',
      riskLevel: 'high',
      reason: `未知审批请求类型（${request.requestMethod || 'unknown'}），按 Fail-Closed 策略默认拒绝`,
      warnings: ['unknown_request_type'],
    };
  }

  if (request.scopeExpressible === false) {
    return {
      decision: 'auto_deny',
      riskLevel: 'high',
      reason: '无法向手机端清晰表达本次授权的实际作用范围，已拒绝远程放行',
      warnings: ['unexpressible_scope'],
    };
  }

  const command = String(request.command || '').trim();
  const targetPaths = Array.isArray(request.paths) ? request.paths : [];
  const combinedInspect = [command, request.cwd || '', ...targetPaths, request.target || ''].join(' ');

  if (containsSensitivePath(combinedInspect)) {
    return {
      decision: 'auto_deny',
      riskLevel: 'critical',
      reason: '检测到本地敏感凭证文件/目录路径，策略引擎硬拦截',
      warnings: ['sensitive_credential_path'],
    };
  }

  if (command && DESTRUCTIVE_COMMAND_PATTERNS.some((re) => re.test(command))) {
    return {
      decision: 'auto_deny',
      riskLevel: 'critical',
      reason: '命中高危破坏性命令黑名单，策略引擎硬拦截',
      warnings: ['destructive_command'],
    };
  }

  if (request.networkContext?.host) {
    warnings.push('network_access');
  }
  if (request.scope === 'session' || request.scope === 'turn') {
    warnings.push(`scope_${request.scope}`);
  }
  if (request.workspaceDir) {
    for (const p of targetPaths) {
      if (isOutsideWorkspace(p, request.workspaceDir)) {
        warnings.push('outside_workspace');
        break;
      }
    }
    if (request.cwd && isOutsideWorkspace(request.cwd, request.workspaceDir)) {
      warnings.push('outside_workspace');
    }
  }
  if (request.actionType === 'file_change' || request.actionType === 'business_write') {
    warnings.push('write_operation');
  }

  const hasNetwork = Boolean(request.networkContext?.host || request.permissions?.network?.enabled);
  const hasOutsideWorkspace = warnings.includes('outside_workspace');

  // Strict read-only auto-allow ONLY for simple, non-network, in-workspace commands without shell metacharacters.
  // Note: workspace scripts (node/bash/sh/python/./script) intentionally NEVER match SAFE_READONLY_COMMAND_PATTERNS.
  if (
    allowAutoAllowReadOnly &&
    request.actionType === 'command' &&
    !hasNetwork &&
    !hasOutsideWorkspace &&
    request.kind !== 'business' &&
    isSafeReadOnlyCommand(command)
  ) {
    return {
      decision: 'auto_allow',
      riskLevel: 'low',
      reason: '命中安全只读命令白名单',
      warnings: [],
    };
  }

  let riskLevel = request.riskLevel || 'medium';
  if (
    hasNetwork ||
    hasOutsideWorkspace ||
    request.scope === 'session' ||
    request.actionType === 'permissions' ||
    request.actionType === 'business_write' ||
    /\b(?:git\s+push|rm\s+|deploy|drop|alter|delete|curl|wget|ssh|scp)\b/i.test(command)
  ) {
    riskLevel = 'high';
  }

  return {
    decision: 'ask_human',
    riskLevel,
    reason: '需要人类明确单次授权',
    warnings: Array.from(new Set(warnings)),
  };
}

function formatScopeLabel(scope, networkContext) {
  if (networkContext?.host) {
    const proto = networkContext.protocol || 'https';
    return `网络访问 ${proto}://${networkContext.host}（注意：同一主机并发请求可能由底层合并）`;
  }
  if (scope === 'session') return '整个会话期间（⚠️ 作用域较宽，请仔细核对）';
  if (scope === 'turn') return '当前整个执行回合（Turn 级作用域）';
  return '仅本次单次执行（Allow Once）';
}

/**
 * Render a deterministic, redacted approval prompt for Telegram / Feishu / WeChat.
 * Always keeps model-supplied explanation clearly separated from trusted execution plan fields.
 */
export function formatApprovalSummary(record, { channel = 'weixin', nowMs = Date.now() } = {}) {
  const risk = record.riskLevel || 'medium';
  const badge =
    risk === 'critical'
      ? '🔴 高危拦截'
      : risk === 'high'
        ? '🔴 高危待审批'
        : risk === 'low'
          ? '🟡 待审批'
          : '🟠 待审批';

  const typeLabelMap = {
    command: '终端命令执行',
    file_change: '工作区文件修改',
    permissions: '额外权限申请',
    acp_tool: 'Antigravity 工具调用',
    business_write: '受控外部业务操作',
    business_read: '受控业务查询',
  };
  const actionLabel = typeLabelMap[record.actionType] || record.actionType || '工具操作';
  const ttlSec = Math.max(0, Math.ceil(((record.expiresAt || nowMs) - nowMs) / 1000));
  const ttlText = ttlSec >= 60 ? `${Math.floor(ttlSec / 60)} 分 ${ttlSec % 60} 秒` : `${ttlSec} 秒`;

  let totalRedacted = 0;
  const redact = (val) => {
    const r = redactSensitiveText(val);
    totalRedacted += r.redactedCount;
    return r.text;
  };

  const lines = [
    `${badge} · ${actionLabel} [#${record.challengeCode}]`,
    `- 引擎/来源：${record.runtimeLabel || record.providerId || 'gateway'}（审批单 ${record.approvalId}）`,
  ];

  if (record.toolName) {
    lines.push(`- 工具名：${record.toolName}`);
  }
  if (record.command) {
    lines.push(`- 执行命令：\`${redact(record.command).slice(0, 300)}\``);
  }
  if (record.target) {
    lines.push(`- 目标对象：${redact(record.target).slice(0, 200)}`);
  }
  if (record.cwd) {
    lines.push(`- 工作目录：${redact(record.cwd)}`);
  }
  if (Array.isArray(record.paths) && record.paths.length > 0) {
    const shown = record.paths.slice(0, 5).map((p) => redact(p)).join('、');
    const more = record.paths.length > 5 ? ` 等 ${record.paths.length} 项` : '';
    lines.push(`- 涉及路径：${shown}${more}`);
  }
  if (record.networkContext?.host) {
    lines.push(
      `- 外连目标：${record.networkContext.protocol || 'https'}://${record.networkContext.host}`,
    );
  }
  if (record.permissionsSummary) {
    lines.push(`- 申请权限：${redact(record.permissionsSummary)}`);
  }
  if (record.resourceVersion) {
    lines.push(`- 目标版本：${record.resourceVersion}`);
  }
  lines.push(`- 授权范围：${formatScopeLabel(record.scope, record.networkContext)}`);
  lines.push(`- 有效期：${ttlText}（超时自动拒绝）`);

  if (Array.isArray(record.warnings) && record.warnings.length > 0) {
    lines.push(`- ⚠️ 风险标记：${record.warnings.join(' · ')}`);
  }
  if (totalRedacted > 0) {
    lines.push(`- 🔒 已自动脱敏 ${totalRedacted} 处敏感字段`);
  }
  if (record.modelReason) {
    lines.push(`- 💬 模型说明（仅供参考）：${redact(record.modelReason).slice(0, 200)}`);
  }

  lines.push('');
  if (channel === 'telegram') {
    lines.push(
      `请点击下方按钮操作，或回复：/y ${record.challengeCode}（允许） /n ${record.challengeCode}（拒绝） /c ${record.challengeCode}（中止）`,
    );
  } else if (channel === 'feishu') {
    lines.push(
      `请点击卡片按钮操作，或直接回复：/y ${record.challengeCode}（本次允许）｜/n ${record.challengeCode}（拒绝继续）｜/c ${record.challengeCode}（拒绝并中止）`,
    );
  } else {
    lines.push(
      `操作指令（请直接发送，勿长按引用本消息）：`,
      `• /y ${record.challengeCode}  本次允许`,
      `• /n ${record.challengeCode}  拒绝（继续调整）`,
      `• /c ${record.challengeCode}  拒绝并中止本轮`,
    );
  }

  return lines.join('\n');
}
