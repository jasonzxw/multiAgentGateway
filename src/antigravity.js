import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveAntigravityRuntime } from './runtime.js';

const execFileAsync = promisify(execFile);
export const DEFAULT_AGENTAPI_BIN = path.join(os.homedir(), '.gemini', 'antigravity', 'bin', 'agentapi');

/**
 * Client for Antigravity's local Connect HTTP+JSON ConversationService.
 * Dynamically resolves live lsAddress & csrfToken from the thin Sidecar probe file
 * (or explicit overrides / env), so this standalone gateway survives Antigravity restarts.
 */
function buildEndpoint(lsAddress, method) {
  const baseUrl = lsAddress.startsWith('http://') || lsAddress.startsWith('https://')
    ? lsAddress.replace(/\/+$/, '')
    : `http://${lsAddress}`;
  return `${baseUrl}/product.v1.ConversationService/${method}`;
}

async function callConversationService(
  method,
  payload,
  { lsAddress = '', csrfToken = '', runtimePath, fetchImpl = fetch, runtimeResolver = resolveAntigravityRuntime } = {},
) {
  const runtime = runtimeResolver({ lsAddress, csrfToken, runtimePath });
  if (!runtime.online) {
    throw new Error(
      `Antigravity 客户端当前未运行或探针离线 (${runtime.reason})。请启动 Antigravity 客户端，或发 /gpt 使用本地 ChatGPT / Codex。`,
    );
  }

  const url = buildEndpoint(runtime.lsAddress, method);
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': runtime.csrfToken,
    },
    body: JSON.stringify(payload),
  });

  const rawBody = await response.text();
  let data = null;
  try {
    data = rawBody ? JSON.parse(rawBody) : null;
  } catch {
    data = { rawBody };
  }

  if (!response.ok) {
    const detail = data?.message || rawBody || response.statusText;
    throw new Error(`ConversationService.${method} 失败 (HTTP ${response.status}): ${detail}`);
  }

  return data;
}

export async function createConversation(payload, options = {}) {
  return callConversationService('CreateConversation', payload, options);
}

export async function getConversation(conversationId, options = {}) {
  return callConversationService('GetConversation', { conversationId }, options);
}

export function resolveAgentApiBin(explicitPath = '') {
  if (explicitPath) return explicitPath;
  if (fs.existsSync(DEFAULT_AGENTAPI_BIN)) return DEFAULT_AGENTAPI_BIN;
  return 'agentapi';
}

/**
 * Relay a follow-up user message through the genuine Antigravity Sidecar probe's
 * chmod-600 Unix domain socket so `agentapi send-message --as-user` runs natively
 * inside the Sidecar process.
 */
export function sendMessageViaProbeSocket({ socketPath, conversationId, content, model = '', timeoutMs = 35_000 }) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ conversationId, content: String(content), model });
    const req = http.request(
      {
        socketPath,
        path: '/send-message',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8').trim();
          let data = null;
          try {
            data = raw ? JSON.parse(raw) : null;
          } catch {
            data = { raw };
          }
          if (res.statusCode >= 200 && res.statusCode < 300 && data?.ok) {
            resolve({
              ok: true,
              stdout: String(data.stdout || ''),
              stderr: String(data.stderr || ''),
            });
          } else {
            reject(new Error(data?.error || `Sidecar probe /send-message 失败 (HTTP ${res.statusCode}): ${raw}`));
          }
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error('Sidecar probe /send-message 超时'));
    });
    req.on('error', (err) => {
      reject(new Error(`连接 Sidecar probe Socket 失败: ${err?.message || err}`));
    });

    req.write(body);
    req.end();
  });
}

/**
 * Send a follow-up user message directly into an existing Antigravity conversation.
 * Prefers relaying via the genuine Sidecar probe Unix socket (required by `agentapi --as-user`),
 * falling back to direct `agentapi` invocation when running inside a Sidecar or mocked in tests.
 */
export async function sendMessageToConversation(
  { conversationId, content, model = '' },
  {
    agentApiBin = '',
    execFileImpl = null,
    env = process.env,
    lsAddress = '',
    csrfToken = '',
    socketPath = '',
    runtimePath,
    runtimeResolver = resolveAntigravityRuntime,
  } = {},
) {
  if (!conversationId) {
    throw new Error('缺少目标 conversationId');
  }
  if (!content || !String(content).trim()) {
    throw new Error('消息内容不能为空');
  }

  const runtime = runtimeResolver({ lsAddress, csrfToken, runtimePath, env });
  const effectiveSocket = String(socketPath || runtime.socketPath || '').trim();

  if (!execFileImpl && effectiveSocket && fs.existsSync(effectiveSocket)) {
    return sendMessageViaProbeSocket({
      socketPath: effectiveSocket,
      conversationId,
      content: String(content),
      model,
    });
  }

  const childEnv = { ...env };
  if (runtime.online) {
    childEnv.ANTIGRAVITY_LS_ADDRESS = runtime.lsAddress;
    childEnv.ANTIGRAVITY_CSRF_TOKEN = runtime.csrfToken;
  }

  const runner = execFileImpl || execFileAsync;
  const bin = resolveAgentApiBin(agentApiBin);
  const args = ['send-message', '--as-user'];
  if (model) {
    args.push(`--model=${model}`);
  }
  args.push(conversationId, String(content));

  try {
    const { stdout, stderr } = await runner(bin, args, {
      env: childEnv,
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
    });
    return {
      ok: true,
      stdout: String(stdout || '').trim(),
      stderr: String(stderr || '').trim(),
    };
  } catch (err) {
    const detail = [err?.stderr, err?.stdout, err?.message].filter(Boolean).join(' ').trim();
    throw new Error(`agentapi send-message 失败: ${detail}`);
  }
}
