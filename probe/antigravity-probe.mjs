#!/usr/bin/env node
/**
 * Ultra-thin Antigravity Sidecar Runtime Probe (zero dependencies).
 *
 * Registered as an Antigravity Sidecar so Antigravity injects the ephemeral
 * ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN into this process.
 * It publishes those values atomically (chmod 600) to
 * `~/.multi-agent-gateway/antigravity-runtime.json`, heartbeats every 15s,
 * and marks itself offline on graceful shutdown.
 *
 * The standalone Multi-Agent Gateway reads that runtime file dynamically on
 * demand — so gateway code edits, restarts, and other local agents (Codex/CLI/HTTP)
 * NEVER require restarting the Antigravity desktop client.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_RUNTIME_PATH = path.join(
  os.homedir(),
  '.multi-agent-gateway',
  'antigravity-runtime.json',
);

export function writeRuntimeFile(runtimePath, payload) {
  const dir = path.dirname(runtimePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${runtimePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmpPath, runtimePath);
  try {
    fs.chmodSync(runtimePath, 0o600);
  } catch {
    // ignore on platforms without POSIX chmod
  }
}

export function startProbe({
  runtimePath = process.env.GATEWAY_ANTIGRAVITY_RUNTIME_PATH || DEFAULT_RUNTIME_PATH,
  env = process.env,
  heartbeatMs = 15_000,
  pid = process.pid,
  log = (msg) => console.log(`[${new Date().toISOString()}] [antigravity-probe] ${msg}`),
} = {}) {
  const lsAddress = String(env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrfToken = String(env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  const startedAt = Date.now();

  const publish = (status) => {
    const payload = {
      status,
      pid,
      lsAddress: status === 'online' ? lsAddress : '',
      csrfToken: status === 'online' ? csrfToken : '',
      startedAt,
      updatedAt: Date.now(),
    };
    writeRuntimeFile(runtimePath, payload);
    return payload;
  };

  if (!lsAddress || !csrfToken) {
    publish('offline');
    log('未检测到 ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN，已写入 offline 状态。');
  } else {
    publish('online');
    log(`探针已上线 (pid=${pid}, lsAddress=${lsAddress}) -> ${runtimePath}`);
  }

  const timer = setInterval(() => {
    if (lsAddress && csrfToken) {
      publish('online');
    }
  }, heartbeatMs);

  let stopped = false;
  const stop = (reason = 'signal') => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    try {
      publish('offline');
      log(`探针已下线 (${reason})`);
    } catch {
      // best-effort
    }
  };

  return { stop, publish, runtimePath };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const probe = startProbe();
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(sig, () => {
      probe.stop(sig);
      process.exit(0);
    });
  }
}
