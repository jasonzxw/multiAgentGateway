import path from 'node:path';
import { GATEWAY_DIR, createConfigReloader } from './config.js';
import { SessionStore } from './session.js';
import { resolveAntigravityRuntime } from './runtime.js';
import { disposeAllAcpClients, disposeAllCodexClients } from './agents.js';
import { createApprovalBroker, createApprovalStore } from './approvals/index.js';
import { initGatewayCommunication } from './communication.js';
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

function resolveStartMode(argv = process.argv.slice(2), env = process.env) {
  for (const arg of argv) {
    if (arg.startsWith('--mode=')) {
      const val = arg.slice('--mode='.length).trim().toLowerCase();
      if (['all', 'agents', 'channels'].includes(val)) return val;
    }
  }
  const envVal = String(env.GATEWAY_MODE || '').trim().toLowerCase();
  if (['all', 'agents', 'channels'].includes(envVal)) return envVal;
  return 'all';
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

async function main() {
  const mode = resolveStartMode();
  const config = getConfig();
  const enableChannels = mode === 'all' || mode === 'channels';
  const enableA2a = (mode === 'all' || mode === 'agents') && config.a2a?.enabled !== false;

  const hasFeishu = enableChannels && isFeishuConfigured(config);
  const hasTelegram = enableChannels && isTelegramConfigured(config);
  const hasWeixin = enableChannels && isWeixinConfigured(config);

  if (!hasFeishu && !hasTelegram && !hasWeixin && !enableA2a) {
    log(
      'error',
      `请先在 ${config.configPath} 中至少启用 Agent 通信 (a2a.enabled) 或配置飞书/Telegram/微信渠道。`,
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
    `Starting standalone Multi-Agent Gateway (pid=${process.pid}, mode=${mode}, a2a=${enableA2a}, feishu=${hasFeishu}, telegram=${hasTelegram}, weixin=${hasWeixin}, defaultAgent=${config.agents?.defaultAgent || 'antigravity'}, agents=[${availableAgents}], workspaceDir=${config.workspaceDir})`,
  );

  let feishuHandle = null;
  let telegramHandle = null;
  let weixinHandle = null;
  let commHandle = null;
  let shuttingDown = false;

  const approvalBroker =
    config.approvals?.enabled !== false
      ? createApprovalBroker({
          store: createApprovalStore({ filePath: config.approvals?.storagePath }),
          defaultTtlMs: (config.approvals?.ttlSeconds || 180) * 1000,
          maxAttempts: config.approvals?.maxAttempts || 3,
          allowAutoAllowReadOnly: config.approvals?.allowAutoAllowReadOnly !== false,
          log,
        })
      : null;

  let communication = null;
  if (enableA2a) {
    commHandle = initGatewayCommunication({ getConfig, log, startServer: true });
    const a2aInit = await commHandle.ready;
    if (a2aInit.ok) {
      communication = a2aInit.communication;
    } else if (mode === 'agents') {
      log('error', '独立 Agent 通信模式 (--mode=agents) 启动失败：A2A Unix Socket 已被占用或不可用，进程退出以防双实例冲突。');
      process.exit(1);
    } else {
      log('warn', '本地 A2A 通信服务未启动，本实例仅继续运行 IM 渠道（已禁用本地 A2A 写锁以防双实例冲突）。');
    }
  }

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
    try {
      await commHandle?.stop?.();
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
    try {
      await disposeAllAcpClients();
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
      communication,
      approvalBroker,
      onReloadRequested,
      log,
    });
  }
  if (hasTelegram) {
    telegramHandle = startTelegramChannel({
      getConfig,
      getSessionStore,
      activeWatchers,
      communication,
      approvalBroker,
      onReloadRequested,
      log,
    });
  }
  if (hasWeixin) {
    weixinHandle = startWeixinChannel({
      getConfig,
      getSessionStore,
      activeWatchers,
      communication,
      approvalBroker,
      onReloadRequested,
      notifier,
      log,
    });
  }
}

void main().catch((err) => {
  log('error', 'Fatal startup error:', err?.stack || String(err));
  process.exit(1);
});
