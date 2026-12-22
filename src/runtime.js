import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_ANTIGRAVITY_RUNTIME_PATH = path.join(
  os.homedir(),
  '.multi-agent-gateway',
  'antigravity-runtime.json',
);

export const DEFAULT_RUNTIME_STALE_MS = 90_000;

export function isProcessAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    // EPERM means process exists but owned by another user; ESRCH means dead.
    return err?.code === 'EPERM';
  }
}

/**
 * Dynamically resolve Antigravity's live local Language Server endpoint + CSRF token.
 *
 * Resolution order:
 * 1. Explicit overrides passed in options (`lsAddress` + `csrfToken`)
 * 2. Probe runtime file (`~/.multi-agent-gateway/antigravity-runtime.json`), verifying
 *    `status === 'online'`, heartbeat freshness, and probe PID liveness
 * 3. Direct environment variables (`ANTIGRAVITY_LS_ADDRESS` + `ANTIGRAVITY_CSRF_TOKEN`)
 */
export function resolveAntigravityRuntime({
  lsAddress = '',
  csrfToken = '',
  runtimePath = process.env.GATEWAY_ANTIGRAVITY_RUNTIME_PATH || DEFAULT_ANTIGRAVITY_RUNTIME_PATH,
  env = process.env,
  staleMs = DEFAULT_RUNTIME_STALE_MS,
  nowFn = () => Date.now(),
  isPidAliveFn = isProcessAlive,
} = {}) {
  const explicitAddr = String(lsAddress || '').trim();
  const explicitCsrf = String(csrfToken || '').trim();
  if (explicitAddr && explicitCsrf) {
    return {
      online: true,
      source: 'explicit',
      lsAddress: explicitAddr,
      csrfToken: explicitCsrf,
      socketPath: '',
      pid: 0,
      updatedAt: nowFn(),
      reason: '',
    };
  }

  let fileReason = 'probe_file_missing';
  if (runtimePath && fs.existsSync(runtimePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(runtimePath, 'utf8'));
      const status = String(parsed?.status || '').trim().toLowerCase();
      const fileAddr = String(parsed?.lsAddress || '').trim();
      const fileCsrf = String(parsed?.csrfToken || '').trim();
      const socketPath = String(parsed?.socketPath || '').trim();
      const pid = Number(parsed?.pid || 0);
      const updatedAt = Number(parsed?.updatedAt || 0);
      const ageMs = updatedAt > 0 ? nowFn() - updatedAt : Infinity;

      if (status !== 'online') {
        fileReason = 'probe_offline';
      } else if (!fileAddr || !fileCsrf) {
        fileReason = 'probe_missing_credentials';
      } else if (pid > 0 && !isPidAliveFn(pid)) {
        fileReason = 'probe_pid_dead';
      } else if (staleMs > 0 && ageMs > staleMs) {
        fileReason = 'probe_heartbeat_stale';
      } else {
        return {
          online: true,
          source: 'probe',
          lsAddress: fileAddr,
          csrfToken: fileCsrf,
          socketPath,
          pid,
          updatedAt,
          reason: '',
        };
      }
    } catch {
      fileReason = 'probe_file_corrupt';
    }
  }

  const envAddr = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const envCsrf = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (envAddr && envCsrf) {
    return {
      online: true,
      source: 'env',
      lsAddress: envAddr,
      csrfToken: envCsrf,
      socketPath: '',
      pid: process.pid,
      updatedAt: nowFn(),
      reason: '',
    };
  }

  return {
    online: false,
    source: 'none',
    lsAddress: '',
    csrfToken: '',
    socketPath: '',
    pid: 0,
    updatedAt: 0,
    reason: fileReason,
  };
}
