import { createConfigReloader } from './config.js';
import { SessionStore } from './session.js';
import { resolveAntigravityRuntime } from './runtime.js';
import { isFeishuConfigured, startFeishuChannel } from './channels/feishu.js';
import { isTelegramConfigured, startTelegramChannel } from './channels/telegram.js';
import { isWeixinConfigured, startWeixinChannel } from './channels/weixin.js';

const getConfig = createConfigReloader();
const activeWatchers = new Map();
let sessionStore = null;

function getSessionStore(timeoutMinutes) {
  const timeoutMs = timeoutMinutes * 60 * 1000;
  if (!sessionStore) {
    sessionStore = new SessionStore({ sessionTimeoutMs: timeoutMs });
  } else {
    sessionStore.sessionTimeoutMs = timeoutMs;
  }
  return sessionStore;
}

function log(level, msg, extra = '') {
  const ts = new Date().toISOString();
  const suffix = extra ? ` ${extra}` : '';
  console[level === 'error' ? 'error' : 'log'](`[${ts}] [multi-agent-gateway] [${level}] ${msg}${suffix}`);
}

function main() {
  const config = getConfig();
  const hasFeishu = isFeishuConfigured(config);
  const hasTelegram = isTelegramConfigured(config);
  const hasWeixin = isWeixinConfigured(config);

  if (!hasFeishu && !hasTelegram && !hasWeixin) {
    log(
      'error',
      `请先在 ${config.configPath} 中至少配置飞书 (appId/appSecret)、Telegram (telegram.botToken) 或微信 (npm run login:weixin)。`,
    );
    process.exit(1);
  }

  const agRuntime = resolveAntigravityRuntime({
    lsAddress: config.lsAddress,
    csrfToken: config.csrfToken,
    runtimePath: config.antigravityRuntimePath,
  });

  if (!agRuntime.online) {
    log(
      'info',
      `Antigravity 探针当前离线 (${agRuntime.reason})；网关照常运行（Codex 等其他本地 Agent 可用，Antigravity 启动后会自动上线）。`,
    );
  } else {
    log('info', `Antigravity 探针已在线 (source=${agRuntime.source}, lsAddress=${agRuntime.lsAddress})`);
  }

  const availableAgents = Object.values(config.agents?.providers || {})
    .filter((a) => a.enabled && a.available)
    .map((a) => a.id)
    .join(',');

  log(
    'info',
    `Starting standalone Multi-Agent Gateway (pid=${process.pid}, feishu=${hasFeishu}, telegram=${hasTelegram}, weixin=${hasWeixin}, defaultAgent=${config.agents?.defaultAgent || 'antigravity'}, agents=[${availableAgents}], workspaceDir=${config.workspaceDir})`,
  );

  if (hasFeishu) {
    startFeishuChannel({ getConfig, getSessionStore, activeWatchers, log });
  }
  if (hasTelegram) {
    startTelegramChannel({ getConfig, getSessionStore, activeWatchers, log });
  }
  if (hasWeixin) {
    startWeixinChannel({ getConfig, getSessionStore, activeWatchers, log });
  }
}

main();
