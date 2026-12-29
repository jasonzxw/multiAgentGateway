import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildAgentRegistry } from './agents.js';
import { DEFAULT_ANTIGRAVITY_RUNTIME_PATH } from './runtime.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const GATEWAY_DIR = path.resolve(__dirname, '..');
export const BRIDGE_DIR = GATEWAY_DIR; // Backward-compatible export alias
export const DATA_DIR = path.join(GATEWAY_DIR, 'data');
export const DEFAULT_CONFIG_PATH = path.join(GATEWAY_DIR, 'gateway.local.json');
export const DEFAULT_WORKSPACE_DIR = process.cwd();
export const DEFAULT_PROJECT_ID = '';

/**
 * Parse comma-separated or array ID list into a normalized string array.
 */
export function normalizeOpenIds(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

/**
 * Load standalone gateway config from gateway.local.json with environment variable overrides.
 */
export function loadConfig({
  configPath = process.env.GATEWAY_CONFIG_PATH || process.env.FEISHU_CONFIG_PATH || DEFAULT_CONFIG_PATH,
  env = process.env,
} = {}) {
  let fileConfig = {};
  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8');
    fileConfig = JSON.parse(raw);
  }

  const appId = (env.FEISHU_APP_ID || fileConfig.appId || '').trim();
  const appSecret = (env.FEISHU_APP_SECRET || fileConfig.appSecret || '').trim();
  const domain = (env.FEISHU_DOMAIN || fileConfig.domain || 'feishu').trim().toLowerCase();
  const allowedOpenIds = env.FEISHU_ALLOWED_OPEN_IDS
    ? normalizeOpenIds(env.FEISHU_ALLOWED_OPEN_IDS)
    : normalizeOpenIds(fileConfig.allowedOpenIds);
  const projectId = (
    env.FEISHU_PROJECT_ID ||
    fileConfig.projectId ||
    env.ANTIGRAVITY_PROJECT_ID ||
    DEFAULT_PROJECT_ID
  ).trim();
  const model = (env.FEISHU_MODEL || fileConfig.model || 'flash').trim();
  const workspaceDir = (
    env.GATEWAY_WORKSPACE_DIR ||
    env.BRIDGE_WORKSPACE_DIR ||
    fileConfig.workspaceDir ||
    DEFAULT_WORKSPACE_DIR
  ).trim();
  const candidateReplyScript = path.join(workspaceDir, '.agents/skills/feishu-reply/scripts/reply.mjs');
  const defaultReplyScript = fs.existsSync(candidateReplyScript) ? candidateReplyScript : '';
  const replyScriptPath = (
    env.FEISHU_REPLY_SCRIPT_PATH ||
    fileConfig.replyScriptPath ||
    defaultReplyScript
  ).trim();
  const stallAlertSecondsRaw = Number(
    env.FEISHU_STALL_ALERT_SECONDS || fileConfig.stallAlertSeconds || 60,
  );
  const stallAlertSeconds =
    Number.isFinite(stallAlertSecondsRaw) && stallAlertSecondsRaw >= 10
      ? stallAlertSecondsRaw
      : 60;
  const sessionTimeoutMinutesRaw = Number(
    env.FEISHU_SESSION_TIMEOUT_MINUTES || fileConfig.sessionTimeoutMinutes || 15,
  );
  const sessionTimeoutMinutes =
    Number.isFinite(sessionTimeoutMinutesRaw) && sessionTimeoutMinutesRaw >= 1
      ? sessionTimeoutMinutesRaw
      : 15;

  const fileTelegram = fileConfig.telegram && typeof fileConfig.telegram === 'object'
    ? fileConfig.telegram
    : {};
  const tgToken = (env.TELEGRAM_BOT_TOKEN || fileTelegram.botToken || '').trim();
  const tgEnabledEnv = env.TELEGRAM_ENABLED;
  const tgEnabled = tgEnabledEnv !== undefined
    ? ['1', 'true', 'yes', 'on'].includes(String(tgEnabledEnv).trim().toLowerCase())
    : fileTelegram.enabled !== undefined
      ? Boolean(fileTelegram.enabled)
      : Boolean(tgToken);
  const tgAllowedUserIds = env.TELEGRAM_ALLOWED_USER_IDS
    ? normalizeOpenIds(env.TELEGRAM_ALLOWED_USER_IDS)
    : normalizeOpenIds(fileTelegram.allowedUserIds);
  const tgApiBaseUrl = (
    env.TELEGRAM_API_BASE_URL ||
    fileTelegram.apiBaseUrl ||
    'https://api.telegram.org'
  ).trim().replace(/\/+$/, '');
  const tgPollTimeoutRaw = Number(
    env.TELEGRAM_POLL_TIMEOUT_SECONDS || fileTelegram.pollTimeoutSeconds || 25,
  );
  const tgPollTimeoutSeconds =
    Number.isFinite(tgPollTimeoutRaw) && tgPollTimeoutRaw >= 5 && tgPollTimeoutRaw <= 50
      ? tgPollTimeoutRaw
      : 25;

  const fileWeixin = fileConfig.weixin && typeof fileConfig.weixin === 'object'
    ? fileConfig.weixin
    : {};
  const wxEnabledEnv = env.WEIXIN_ENABLED;
  const defaultWxBaseUrl = (
    env.WEIXIN_API_BASE_URL ||
    fileWeixin.baseUrl ||
    'https://ilinkai.weixin.qq.com'
  ).trim().replace(/\/+$/, '');

  const rawAccounts = [];
  if (Array.isArray(fileWeixin.accounts)) {
    for (let i = 0; i < fileWeixin.accounts.length; i += 1) {
      const item = fileWeixin.accounts[i];
      if (!item || typeof item !== 'object') continue;
      const botToken = String(item.botToken || '').trim();
      const botId = String(item.botId || '').trim();
      const name = String(item.name || botId || `account-${i + 1}`).trim();
      const id = String(item.id || botId || name).trim();
      rawAccounts.push({
        id,
        name,
        enabled: item.enabled !== undefined ? Boolean(item.enabled) : Boolean(botToken),
        botToken,
        botId,
        baseUrl: String(item.baseUrl || defaultWxBaseUrl).trim().replace(/\/+$/, ''),
        allowedUserIds: normalizeOpenIds(item.allowedUserIds),
      });
    }
  }

  const legacyWxToken = (env.WEIXIN_BOT_TOKEN || fileWeixin.botToken || '').trim();
  const legacyWxBotId = (env.WEIXIN_BOT_ID || fileWeixin.botId || '').trim();
  const legacyWxAllowed = env.WEIXIN_ALLOWED_USER_IDS
    ? normalizeOpenIds(env.WEIXIN_ALLOWED_USER_IDS)
    : normalizeOpenIds(fileWeixin.allowedUserIds);

  if (legacyWxToken) {
    const alreadyPresent = rawAccounts.some(
      (acc) => (legacyWxBotId && acc.botId === legacyWxBotId) || acc.botToken === legacyWxToken,
    );
    if (!alreadyPresent) {
      rawAccounts.unshift({
        id: legacyWxBotId || 'default',
        name: String(fileWeixin.name || 'default').trim(),
        enabled: true,
        botToken: legacyWxToken,
        botId: legacyWxBotId,
        baseUrl: defaultWxBaseUrl,
        allowedUserIds: legacyWxAllowed,
      });
    }
  }

  const hasAnyWxToken = rawAccounts.some((acc) => acc.enabled && Boolean(acc.botToken));
  const wxEnabled = wxEnabledEnv !== undefined
    ? ['1', 'true', 'yes', 'on'].includes(String(wxEnabledEnv).trim().toLowerCase())
    : fileWeixin.enabled !== undefined
      ? Boolean(fileWeixin.enabled)
      : hasAnyWxToken;

  const primaryWx = rawAccounts.find((acc) => acc.enabled && acc.botToken) || rawAccounts[0] || {
    botToken: '',
    botId: '',
    baseUrl: defaultWxBaseUrl,
    allowedUserIds: [],
  };

  const weixinInboxDir = (
    env.GATEWAY_WEIXIN_INBOX_DIR ||
    fileWeixin.inboxDir ||
    (workspaceDir ? path.join(workspaceDir, '.agents', 'inbox', 'weixin') : path.join(DATA_DIR, 'inbox', 'weixin'))
  ).trim();
  const feishuInboxDir = (
    env.GATEWAY_FEISHU_INBOX_DIR ||
    fileConfig.feishuInboxDir ||
    (workspaceDir ? path.join(workspaceDir, '.agents', 'inbox', 'feishu') : path.join(DATA_DIR, 'inbox', 'feishu'))
  ).trim();
  const telegramInboxDir = (
    env.GATEWAY_TELEGRAM_INBOX_DIR ||
    fileTelegram.inboxDir ||
    (workspaceDir ? path.join(workspaceDir, '.agents', 'inbox', 'telegram') : path.join(DATA_DIR, 'inbox', 'telegram'))
  ).trim();
  const coalesceWindowRaw =
    env.GATEWAY_COALESCE_WINDOW_MS !== undefined
      ? Number(env.GATEWAY_COALESCE_WINDOW_MS)
      : fileConfig.coalesceWindowMs !== undefined
        ? Number(fileConfig.coalesceWindowMs)
        : 1500;
  const coalesceWindowMs = Number.isFinite(coalesceWindowRaw) && coalesceWindowRaw >= 0 ? coalesceWindowRaw : 1500;
  const retentionDaysRaw = Number(env.GATEWAY_RETENTION_DAYS || fileConfig.retentionDays || 14);
  const retentionDays = Number.isFinite(retentionDaysRaw) && retentionDaysRaw >= 1 ? retentionDaysRaw : 14;
  const maxLogBytesRaw = Number(env.GATEWAY_MAX_LOG_BYTES || fileConfig.maxLogBytes || 10 * 1024 * 1024);
  const maxLogBytes = Number.isFinite(maxLogBytesRaw) && maxLogBytesRaw >= 1024 * 1024 ? maxLogBytesRaw : 10 * 1024 * 1024;
  const weixinDeliverablesDir = (
    env.GATEWAY_WEIXIN_DELIVERABLES_DIR ||
    fileWeixin.deliverablesDir ||
    path.join(DATA_DIR, 'deliverables')
  ).trim();
  const longReplyRaw =
    env.GATEWAY_WEIXIN_LONG_REPLY_THRESHOLD !== undefined
      ? Number(env.GATEWAY_WEIXIN_LONG_REPLY_THRESHOLD)
      : fileWeixin.longReplyThreshold !== undefined
        ? Number(fileWeixin.longReplyThreshold)
        : 1500;
  const longReplyThreshold = Number.isFinite(longReplyRaw) && longReplyRaw >= 0 ? longReplyRaw : 1500;
  const compactAckEnv = env.GATEWAY_COMPACT_ACK;
  const compactAck = compactAckEnv !== undefined
    ? !['0', 'false', 'no', 'off'].includes(String(compactAckEnv).trim().toLowerCase())
    : fileConfig.compactAck !== undefined
      ? Boolean(fileConfig.compactAck)
      : true;

  const antigravityRuntimePath = (
    env.GATEWAY_ANTIGRAVITY_RUNTIME_PATH ||
    fileConfig.antigravityRuntimePath ||
    DEFAULT_ANTIGRAVITY_RUNTIME_PATH
  ).trim();

  const rawAgents = fileConfig.agents && typeof fileConfig.agents === 'object'
    ? { ...fileConfig.agents }
    : {};
  if (env.GATEWAY_DEFAULT_AGENT || env.BRIDGE_DEFAULT_AGENT) {
    rawAgents.defaultAgent = (env.GATEWAY_DEFAULT_AGENT || env.BRIDGE_DEFAULT_AGENT).trim();
  }
  const agents = buildAgentRegistry(rawAgents, { workspaceDir });

  const fileA2a = fileConfig.a2a && typeof fileConfig.a2a === 'object' ? fileConfig.a2a : {};
  const a2aEnabledEnv = env.GATEWAY_A2A_ENABLED;
  const a2aEnabled =
    a2aEnabledEnv !== undefined
      ? !['0', 'false', 'no', 'off'].includes(String(a2aEnabledEnv).trim().toLowerCase())
      : fileA2a.enabled !== undefined
        ? Boolean(fileA2a.enabled)
        : true;
  const a2aSocketPath = (
    env.MAG_A2A_SOCKET_PATH ||
    fileA2a.socketPath ||
    path.join(os.homedir(), '.multi-agent-gateway', 'a2a.sock')
  ).trim();
  const a2aStorageDir = (
    env.GATEWAY_A2A_STORAGE_DIR ||
    fileA2a.storageDir ||
    path.join(DATA_DIR, 'a2a')
  ).trim();
  const a2aMaxRoundsRaw = Number(env.GATEWAY_A2A_MAX_ROUNDS || fileA2a.maxRounds || 2);
  const a2aMaxRounds = Number.isFinite(a2aMaxRoundsRaw) && a2aMaxRoundsRaw >= 1 ? Math.min(a2aMaxRoundsRaw, 5) : 2;
  const a2aMaxDepthRaw = Number(env.GATEWAY_A2A_MAX_DEPTH || fileA2a.maxDepth || 1);
  const a2aMaxDepth = Number.isFinite(a2aMaxDepthRaw) && a2aMaxDepthRaw >= 1 ? Math.min(a2aMaxDepthRaw, 3) : 1;
  const a2aStepTimeoutRaw = Number(env.GATEWAY_A2A_STEP_TIMEOUT_SECONDS || fileA2a.stepTimeoutSeconds || 300);
  const a2aStepTimeoutSeconds =
    Number.isFinite(a2aStepTimeoutRaw) && a2aStepTimeoutRaw >= 15 ? a2aStepTimeoutRaw : 300;
  const defaultParticipants = {
    reviewer: {
      provider: 'codex',
      role: '代码与方案审查员',
      accessMode: 'read-only',
      systemPrompt: '你作为独立只读评审员，专注发现逻辑漏洞、并发风险、边界条件和遗漏项，直接给具体建议。',
    },
    architect: {
      provider: 'antigravity',
      role: '多仓技术架构师',
      accessMode: 'read-only',
      systemPrompt: '你作为多仓技术架构师，专注评估跨仓库契约、模块边界、兼容性与最小改动方案。',
    },
  };
  const mergedParticipants = {
    ...defaultParticipants,
    ...(fileA2a.participants && typeof fileA2a.participants === 'object' ? fileA2a.participants : {}),
  };

  const fileApprovals = fileConfig.approvals && typeof fileConfig.approvals === 'object'
    ? fileConfig.approvals
    : {};
  const approvalTtlRaw = Number(env.GATEWAY_APPROVAL_TTL_SECONDS || fileApprovals.ttlSeconds || 180);
  const approvalTtlSeconds = Number.isFinite(approvalTtlRaw) && approvalTtlRaw >= 15 ? approvalTtlRaw : 180;
  const approvalMaxAttemptsRaw = Number(fileApprovals.maxAttempts || 3);
  const approvalMaxAttempts =
    Number.isFinite(approvalMaxAttemptsRaw) && approvalMaxAttemptsRaw >= 1
      ? Math.min(Math.floor(approvalMaxAttemptsRaw), 10)
      : 3;
  const approvalStoragePath = (
    env.GATEWAY_APPROVAL_STORAGE_PATH ||
    fileApprovals.storagePath ||
    path.join(DATA_DIR, 'approvals.jsonl')
  ).trim();
  const allowAutoAllowReadOnly =
    fileApprovals.allowAutoAllowReadOnly !== undefined
      ? Boolean(fileApprovals.allowAutoAllowReadOnly)
      : true;

  return {
    configPath,
    dataDir: DATA_DIR,
    workspaceDir,
    antigravityRuntimePath,
    appId,
    appSecret,
    domain: domain === 'lark' ? 'lark' : 'feishu',
    allowedOpenIds,
    projectId,
    model,
    replyScriptPath,
    stallAlertSeconds,
    sessionTimeoutMinutes,
    compactAck,
    coalesceWindowMs,
    retentionDays,
    maxLogBytes,
    feishuInboxDir,
    telegramInboxDir,
    agents,
    approvals: {
      enabled: fileApprovals.enabled !== false,
      ttlSeconds: approvalTtlSeconds,
      maxAttempts: approvalMaxAttempts,
      allowAutoAllowReadOnly,
      storagePath: approvalStoragePath,
    },
    a2a: {
      enabled: a2aEnabled,
      socketPath: a2aSocketPath,
      storageDir: a2aStorageDir,
      maxRounds: a2aMaxRounds,
      maxDepth: a2aMaxDepth,
      defaultAccessMode: String(fileA2a.defaultAccessMode || 'read-only').trim(),
      defaultWriter: String(fileA2a.defaultWriter || 'antigravity').trim().toLowerCase(),
      defaultReviewer: String(fileA2a.defaultReviewer || 'codex').trim().toLowerCase(),
      stepTimeoutSeconds: a2aStepTimeoutSeconds,
      participants: mergedParticipants,
    },
    telegram: {
      enabled: tgEnabled,
      botToken: tgToken,
      allowedUserIds: tgAllowedUserIds,
      apiBaseUrl: tgApiBaseUrl,
      pollTimeoutSeconds: tgPollTimeoutSeconds,
    },
    weixin: {
      enabled: wxEnabled,
      botToken: primaryWx.botToken,
      botId: primaryWx.botId,
      baseUrl: primaryWx.baseUrl,
      allowedUserIds: primaryWx.allowedUserIds,
      inboxDir: weixinInboxDir,
      deliverablesDir: weixinDeliverablesDir,
      longReplyThreshold,
      accounts: rawAccounts,
    },
    lsAddress: (env.ANTIGRAVITY_LS_ADDRESS || '').trim(),
    csrfToken: (env.ANTIGRAVITY_CSRF_TOKEN || '').trim(),
  };
}

/**
 * Create a cached config loader that hot-reloads when the local JSON file changes.
 */
export function createConfigReloader(options = {}) {
  const configPath =
    options.configPath ||
    process.env.GATEWAY_CONFIG_PATH ||
    process.env.FEISHU_CONFIG_PATH ||
    DEFAULT_CONFIG_PATH;
  let lastMtimeMs = -1;
  let cached = null;

  return function getConfig() {
    let currentMtimeMs = 0;
    try {
      currentMtimeMs = fs.statSync(configPath).mtimeMs;
    } catch {
      currentMtimeMs = 0;
    }

    if (!cached || currentMtimeMs !== lastMtimeMs) {
      cached = loadConfig({ ...options, configPath });
      lastMtimeMs = currentMtimeMs;
    }
    return cached;
  };
}
