import path from 'node:path';
import { GATEWAY_DIR, createConfigReloader } from './config.js';
import { SessionStore } from './session.js';
import { resolveAntigravityRuntime } from './runtime.js';
import { disposeAllCodexClients } from './agents.js';
import { startHousekeeping } from './housekeeping.js';
import { createCrossChannelNotifier } from './notifier.js';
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

process.on('unhandledRejection', (reason) => {
  log('error', 'Unhandled Promise rejection:', reason?.stack || String(reason));
});

process.on('uncaughtException', (err) => {
  log('error', 'Uncaught exception:', err?.stack || String(err));
});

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

  let feishuHandle = null;
  let telegramHandle = null;
  let weixinHandle = null;
  let shuttingDown = false;

  const housekeeping = startHousekeeping({
    getConfig,
    logFiles: [
      path.join(GATEWAY_DIR, 'logs', 'gateway.stdout.log'),
      path.join(GATEWAY_DIR, 'logs', 'gateway.stderr.log'),
    ],
    log,
  });

  const notifier = createCrossChannelNotifier({
    getConfig,
    getFeishuClient: () => feishuHandle?.client || null,
    log,
  });

  async function gracefulShutdown(reason = 'signal') {
    if (shuttingDown) return;
    shuttingDown = true;
    log('info', `Shutting down Multi-Agent Gateway (${reason})...`);
    try {
      housekeeping.stop();
    } catch {
      // ignore
    }
    try {
      telegramHandle?.stop?.();
    } catch {
      // ignore
    }
    try {
      weixinHandle?.stop?.();
    } catch {
      // ignore
    }
    try {
      feishuHandle?.stop?.();
    } catch {
      // ignore
    }
    for (const ctrl of activeWatchers.values()) {
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
    }
    activeWatchers.clear();
    try {
      await disposeAllCodexClients();
    } catch {
      // ignore
    }
    process.exit(0);
  }

  const onReloadRequested = () => gracefulShutdown('reload-command');

  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(sig, () => {
      void gracefulShutdown(sig);
    });
  }

  if (hasFeishu) {
    feishuHandle = startFeishuChannel({
      getConfig,
      getSessionStore,
      activeWatchers,
      onReloadRequested,
      log,
    });
  }
  if (hasTelegram) {
    telegramHandle = startTelegramChannel({
      getConfig,
      getSessionStore,
      activeWatchers,
      onReloadRequested,
      log,
    });
  }
  if (hasWeixin) {
    weixinHandle = startWeixinChannel({
      getConfig,
      getSessionStore,
      activeWatchers,
      onReloadRequested,
      notifier,
      log,
    });
  }
}

main();
