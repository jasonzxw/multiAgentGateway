#!/usr/bin/env node
/**
 * Ultra-thin Antigravity Sidecar Runtime Probe (zero dependencies).
 *
 * Registered as an Antigravity Sidecar so Antigravity injects the ephemeral
 * ANTIGRAVITY_LS_ADDRESS, ANTIGRAVITY_CSRF_TOKEN, and Sidecar execution context.
 *
 * Responsibilities:
 * 1. Publishes `{ lsAddress, csrfToken, socketPath, pid, status }` atomically (chmod 600)
 *    to `~/.multi-agent-gateway/antigravity-runtime.json`, with 15s heartbeats.
 * 2. Listens on a local chmod-600 Unix domain socket (`~/.multi-agent-gateway/antigravity-probe.sock`)
 *    for `POST /send-message` so the standalone Multi-Agent Gateway can relay follow-up
 *    messages into existing Antigravity conversations via `agentapi send-message --as-user`
 *    executed natively inside this genuine Sidecar process.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_RUNTIME_DIR = path.join(os.homedir(), '.multi-agent-gateway');
export const DEFAULT_RUNTIME_PATH = path.join(DEFAULT_RUNTIME_DIR, 'antigravity-runtime.json');
export const DEFAULT_PROBE_SOCKET_PATH = path.join(DEFAULT_RUNTIME_DIR, 'antigravity-probe.sock');
export const DEFAULT_AGENTAPI_BIN = path.join(os.homedir(), '.gemini', 'antigravity', 'bin', 'agentapi');

export function resolveAgentApiBin(explicitPath = '') {
  if (explicitPath) return explicitPath;
  if (fs.existsSync(DEFAULT_AGENTAPI_BIN)) return DEFAULT_AGENTAPI_BIN;
  return 'agentapi';
}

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

function readJsonBody(req, maxBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err?.message || err}`));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, body) {
  const raw = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(raw),
  });
  res.end(raw);
}

export function startProbe({
  runtimePath = process.env.GATEWAY_ANTIGRAVITY_RUNTIME_PATH || DEFAULT_RUNTIME_PATH,
  socketPath = process.env.GATEWAY_ANTIGRAVITY_SOCKET_PATH || DEFAULT_PROBE_SOCKET_PATH,
  env = process.env,
  heartbeatMs = 15_000,
  pid = process.pid,
  agentApiBin = '',
  execFileImpl = execFileAsync,
  log = (msg) => console.log(`[${new Date().toISOString()}] [antigravity-probe] ${msg}`),
} = {}) {
  const lsAddress = String(env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrfToken = String(env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  const startedAt = Date.now();
  let server = null;
  let activeSocketPath = '';

  const publish = (status) => {
    const payload = {
      status,
      pid,
      lsAddress: status === 'online' ? lsAddress : '',
      csrfToken: status === 'online' ? csrfToken : '',
      socketPath: status === 'online' ? activeSocketPath : '',
      startedAt,
      updatedAt: Date.now(),
    };
    writeRuntimeFile(runtimePath, payload);
    return payload;
  };

  if (socketPath) {
    const sockDir = path.dirname(socketPath);
    fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
    try {
      if (fs.existsSync(socketPath)) {
        fs.unlinkSync(socketPath);
      }
    } catch {
      // ignore stale socket cleanup error
    }

    server = http.createServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/health') {
        sendJson(res, 200, { ok: true, pid, lsAddress, status: lsAddress && csrfToken ? 'online' : 'offline' });
        return;
      }

      if (req.method === 'POST' && req.url === '/send-message') {
        try {
          const body = await readJsonBody(req);
          const conversationId = String(body?.conversationId || '').trim();
          const content = String(body?.content || '');
          const model = String(body?.model || '').trim();

          if (!conversationId) {
            sendJson(res, 400, { ok: false, error: '缺少目标 conversationId' });
            return;
          }
          if (!content.trim()) {
            sendJson(res, 400, { ok: false, error: '消息内容不能为空' });
            return;
          }

          const bin = resolveAgentApiBin(agentApiBin);
          const args = ['send-message', '--as-user'];
          if (model) {
            args.push(`--model=${model}`);
          }
          args.push(conversationId, content);

          const { stdout, stderr } = await execFileImpl(bin, args, {
            env,
            timeout: 30_000,
            maxBuffer: 1024 * 1024,
          });
          sendJson(res, 200, {
            ok: true,
            stdout: String(stdout || '').trim(),
            stderr: String(stderr || '').trim(),
          });
        } catch (err) {
          const detail = [err?.stderr, err?.stdout, err?.message].filter(Boolean).join(' ').trim();
          sendJson(res, 500, { ok: false, error: `agentapi send-message 失败: ${detail}` });
        }
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not Found' });
    });

    server.listen(socketPath, () => {
      try {
        fs.chmodSync(socketPath, 0o600);
      } catch {
        // ignore
      }
      log(`Sidecar IPC Socket 就绪: ${socketPath}`);
    });
    server.on('error', (err) => {
      log(`Sidecar IPC Socket 异常: ${err?.message || err}`);
    });
    activeSocketPath = socketPath;
  }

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
    if (server) {
      try {
        server.close();
      } catch {
        // ignore
      }
      server = null;
    }
    if (activeSocketPath) {
      try {
        if (fs.existsSync(activeSocketPath)) {
          fs.unlinkSync(activeSocketPath);
        }
      } catch {
        // ignore
      }
      activeSocketPath = '';
    }
    try {
      publish('offline');
      log(`探针已下线 (${reason})`);
    } catch {
      // best-effort
    }
  };

  return { stop, publish, runtimePath, socketPath: activeSocketPath, server };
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
