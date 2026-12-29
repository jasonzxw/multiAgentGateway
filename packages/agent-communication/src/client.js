import crypto from 'node:crypto';
import http from 'node:http';
import { DEFAULT_A2A_SOCKET_PATH } from './server.js';

/**
 * Zero-dependency JS SDK talking to the local A2A Unix Domain Socket JSON-RPC server.
 */
export function createA2AClient({
  socketPath = process.env.MAG_A2A_SOCKET_PATH || DEFAULT_A2A_SOCKET_PATH,
  timeoutMs = 360_000,
} = {}) {
  function requestJson(method, urlPath, payload = null, customTimeoutMs = timeoutMs) {
    return new Promise((resolve, reject) => {
      const body = payload !== null ? JSON.stringify(payload) : '';
      const req = http.request(
        {
          socketPath,
          path: urlPath,
          method,
          agent: false,
          headers:
            payload !== null
              ? {
                  'Content-Type': 'application/json; charset=utf-8',
                  'Content-Length': Buffer.byteLength(body),
                  Connection: 'close',
                }
              : { Connection: 'close' },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            try {
              const parsed = raw ? JSON.parse(raw) : {};
              resolve({ statusCode: res.statusCode || 0, data: parsed });
            } catch (err) {
              reject(new Error(`Invalid JSON from A2A server: ${err?.message || err}`));
            }
          });
        },
      );

      req.setTimeout(customTimeoutMs, () => {
        req.destroy(new Error(`A2A RPC 请求超时 (${Math.round(customTimeoutMs / 1000)}s)`));
      });

      req.on('error', (err) => {
        if (err?.code === 'ENOENT' || err?.code === 'ECONNREFUSED') {
          reject(
            new Error(
              `无法连接本地 Agent 通信服务 (${socketPath})。请确认 multiAgentGateway 或 npm run start:agents 正在运行。`,
            ),
          );
          return;
        }
        reject(err);
      });

      if (payload !== null) {
        req.write(body);
      }
      req.end();
    });
  }

  async function call(rpcMethod, params = {}, customTimeoutMs = timeoutMs) {
    const id = `rpc_${crypto.randomBytes(4).toString('hex')}`;
    const { data } = await requestJson(
      'POST',
      '/rpc',
      { jsonrpc: '2.0', id, method: rpcMethod, params },
      customTimeoutMs,
    );
    if (data?.error) {
      throw new Error(data.error.message || `RPC ${rpcMethod} failed`);
    }
    return data?.result;
  }

  return {
    socketPath,
    async health() {
      const { statusCode, data } = await requestJson('GET', '/health', null, 5_000);
      return statusCode === 200 && Boolean(data?.ok) ? data : { ok: false };
    },
    listAgents: () => call('a2a.listAgents', {}, 10_000),
    ask: (params) => call('a2a.ask', params, (params?.timeoutMs || timeoutMs) + 30_000),
    compare: (params) => call('a2a.compare', params, (params?.timeoutMs || timeoutMs) + 30_000),
    discuss: (params) => {
      const stepMs = params?.timeoutMs || timeoutMs;
      const rounds = Math.max(1, Number(params?.maxRounds) || 2);
      const count = Math.max(2, Array.isArray(params?.participants) ? params.participants.length : 2);
      return call('a2a.discuss', params, stepMs * (rounds * count + 2) + 30_000);
    },
    coop: (params) => {
      const stepMs = params?.timeoutMs || timeoutMs;
      const rounds = Math.max(1, Number(params?.maxRounds) || 2);
      return call('a2a.coop', params, stepMs * (rounds * 2 + 1) + 30_000);
    },
    getConversation: (conversationId) => call('a2a.getConversation', { conversationId }, 10_000),
    listConversations: (params = {}) => call('a2a.listConversations', params, 10_000),
    cancelConversation: (conversationId) => call('a2a.cancelConversation', { conversationId }, 10_000),
  };
}
