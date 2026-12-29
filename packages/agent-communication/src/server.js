import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_A2A_SOCKET_PATH = path.join(os.homedir(), '.multi-agent-gateway', 'a2a.sock');

function readRequestBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('RPC payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Probe an existing Unix socket path to see if a live A2A server is already listening.
 */
function probeExistingSocket(socketPath, timeoutMs = 800) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        socketPath,
        path: '/health',
        method: 'GET',
        agent: false,
        headers: { Connection: 'close' },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
            resolve({ alive: true, pid: parsed.pid || 0 });
          } catch {
            resolve({ alive: true, pid: 0 });
          }
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve({ alive: true, pid: 0 });
    });
    req.on('error', (err) => {
      if (err?.code === 'ECONNREFUSED' || err?.code === 'ENOENT') {
        resolve({ alive: false, code: err.code });
      } else {
        resolve({ alive: true, code: err?.code || 'UNKNOWN' });
      }
    });
    req.end();
  });
}

/**
 * Local Unix Domain Socket (chmod 600) JSON-RPC 2.0 server exposing A2A communication methods
 * for MCP servers, CLI commands, and local agent scripts without opening any TCP port.
 * Refuses to unlink regular files or hijack a socket owned by an already-running gateway.
 */
export function startA2AServer({
  communication,
  socketPath = DEFAULT_A2A_SOCKET_PATH,
  log = () => {},
}) {
  if (!communication) {
    throw new Error('startA2AServer requires communication instance');
  }

  const resolvedSocket = path.resolve(socketPath);
  fs.mkdirSync(path.dirname(resolvedSocket), { recursive: true });

  const methods = {
    'a2a.listAgents': async () => communication.listAgents(),
    'a2a.ask': async (params = {}) => communication.ask(params),
    'a2a.compare': async (params = {}) => communication.compare(params),
    'a2a.discuss': async (params = {}) => communication.discuss(params),
    'a2a.coop': async (params = {}) => communication.coop(params),
    'a2a.getConversation': async (params = {}) => communication.getConversation(params.conversationId),
    'a2a.listConversations': async (params = {}) => communication.listConversations(params),
    'a2a.cancelConversation': async (params = {}) => ({
      cancelled: communication.cancelConversation(params.conversationId),
    }),
  };

  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      sendJson(res, 200, { ok: true, pid: process.pid, socketPath: resolvedSocket });
      return;
    }

    if (req.method !== 'POST' || req.url !== '/rpc') {
      sendJson(res, 404, { error: 'Not Found' });
      return;
    }

    let rpc;
    try {
      const raw = await readRequestBody(req);
      rpc = JSON.parse(raw || '{}');
    } catch (err) {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: `Parse error: ${err?.message || err}` },
      });
      return;
    }

    const id = rpc.id ?? null;
    const methodName = String(rpc.method || '');
    const handler = methods[methodName];
    if (!handler) {
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${methodName}` },
      });
      return;
    }

    try {
      const result = await handler(rpc.params || {});
      sendJson(res, 200, { jsonrpc: '2.0', id, result });
    } catch (err) {
      log('error', `[a2a-server] RPC ${methodName} error:`, err?.message || String(err));
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: err?.message || String(err) },
      });
    }
  });

  let boundBySelf = false;

  const ready = (async () => {
    let existingStat = null;
    try {
      existingStat = fs.lstatSync(resolvedSocket);
    } catch {
      existingStat = null;
    }

    if (existingStat) {
      if (!existingStat.isSocket()) {
        throw new Error(`拒绝覆盖非 Unix Socket 文件：${resolvedSocket}`);
      }
      const probe = await probeExistingSocket(resolvedSocket);
      if (probe.alive) {
        throw new Error(
          `检测到已有活跃的 A2A 服务正在监听 ${resolvedSocket}${probe.pid ? ` (pid=${probe.pid})` : ''}，已阻止重复启动以防冲突。`,
        );
      }
      // Confirmed stale socket (ECONNREFUSED) -> safe to unlink
      try {
        fs.unlinkSync(resolvedSocket);
      } catch {
        // ignore race
      }
    }

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(resolvedSocket, () => {
        boundBySelf = true;
        try {
          fs.chmodSync(resolvedSocket, 0o600);
        } catch {
          // ignore
        }
        log('info', `[a2a-server] Listening on Unix socket ${resolvedSocket} (chmod 600)`);
        resolve();
      });
    });

    return { socketPath: resolvedSocket };
  })();

  async function stop() {
    if (server.listening) {
      server.closeAllConnections?.();
      await new Promise((resolve) => {
        server.close(() => resolve());
      });
    }
    if (boundBySelf) {
      boundBySelf = false;
      try {
        if (fs.existsSync(resolvedSocket) && fs.lstatSync(resolvedSocket).isSocket()) {
          fs.unlinkSync(resolvedSocket);
        }
      } catch {
        // ignore
      }
    }
  }

  return {
    socketPath: resolvedSocket,
    ready,
    stop,
  };
}
