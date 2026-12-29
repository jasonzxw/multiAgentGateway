import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

export const DEFAULT_AGY_BIN = path.join(os.homedir(), '.local', 'bin', 'agy');

const acpClientPool = new Map();

function isExecutableFile(filePath) {
  if (!filePath) return false;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function resolveAgyBinary(explicitBin = '', { existsFn = isExecutableFile, findInPathFn = null } = {}) {
  const trimmed = String(explicitBin || '').trim();
  if (trimmed) {
    if (trimmed.includes('/')) return existsFn(trimmed) ? trimmed : '';
    if (typeof findInPathFn === 'function') return findInPathFn(trimmed) || '';
    return trimmed;
  }
  if (existsFn(DEFAULT_AGY_BIN)) return DEFAULT_AGY_BIN;
  if (typeof findInPathFn === 'function') return findInPathFn('agy') || '';
  return '';
}

/**
 * Persistent JSON-RPC 2.0 client wrapping `agy acp --stdio --sandbox`.
 * Supports native `session/request_permission` routed through `ApprovalBroker`,
 * native `session/cancel` interruption, and exact JSON-RPC `id` type preservation (string/number).
 */
export class AgyAcpClient {
  constructor({
    bin = DEFAULT_AGY_BIN,
    cwd = process.cwd(),
    extraArgs = [],
    spawnImpl = spawn,
  } = {}) {
    this.bin = bin;
    this.cwd = cwd;
    this.extraArgs = Array.isArray(extraArgs) ? extraArgs.map(String) : [];
    this.spawnImpl = spawnImpl;
    this.runtimeInstanceId = `acp_${process.pid}_${crypto.randomBytes(3).toString('hex')}`;
    this.connectionEpoch = 0;
    this.child = null;
    this.initPromise = null;
    this.nextRpcId = 1;
    this.pendingRpc = new Map();
    this.loadedSessions = new Map();
    this.activeTurns = new Map();
    this.seenBrokers = new Set();
    this.stderrBuf = '';
  }

  async ensureStarted() {
    if (this.initPromise && this.child && !this.child.killed && this.child.exitCode === null) {
      return this.initPromise;
    }

    this.connectionEpoch += 1;
    const myEpoch = this.connectionEpoch;
    this.loadedSessions.clear();
    this.pendingRpc.clear();
    this.stderrBuf = '';

    const args = ['acp', '--stdio', '--sandbox', ...this.extraArgs];
    const child = this.spawnImpl(this.bin, args, {
      cwd: this.cwd || process.cwd(),
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;

    child.stderr?.on('data', (chunk) => {
      this.stderrBuf = `${this.stderrBuf}${String(chunk)}`.slice(-4000);
    });

    const handleFatalExit = (reason) => {
      for (const broker of this.seenBrokers) {
        try {
          broker?.invalidateConnectionEpoch?.(this.runtimeInstanceId, myEpoch, `acp_disconnected: ${reason}`);
        } catch {
          // ignore
        }
      }
      if (this.child === child) {
        this.child = null;
        this.initPromise = null;
      }
      this.loadedSessions.clear();
      for (const pending of this.pendingRpc.values()) {
        pending.reject(new Error(reason));
      }
      this.pendingRpc.clear();
      for (const turnCtx of this.activeTurns.values()) {
        turnCtx.fail?.(new Error(reason));
      }
      this.activeTurns.clear();
    };

    child.on('error', (err) => {
      handleFatalExit(`agy acp 启动失败: ${err?.message || err}`);
    });

    child.on('close', (code) => {
      const detail = this.stderrBuf.trim() || `agy acp 已退出 (code=${code ?? 1})`;
      handleFatalExit(detail);
    });

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (rawLine) => this.#handleLine(rawLine));

    this.initPromise = this.callRpc('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: {
        name: 'multi-agent-gateway',
        version: '2.0.0',
      },
    });

    try {
      await this.initPromise;
    } catch (err) {
      this.dispose();
      throw err;
    }
    return true;
  }

  sendJson(obj) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error('agy acp stdin 不可用');
    }
    this.child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  callRpc(method, params, timeoutMs = 0) {
    return new Promise((resolve, reject) => {
      const id = this.nextRpcId;
      this.nextRpcId += 1;
      let timer = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
      };
      this.pendingRpc.set(id, {
        resolve: (val) => {
          cleanup();
          resolve(val);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
        method,
      });
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (this.pendingRpc.has(id)) {
            this.pendingRpc.delete(id);
            reject(new Error(`ACP ${method} 超时 (${timeoutMs}ms)`));
          }
        }, timeoutMs);
        timer.unref?.();
      }
      try {
        this.sendJson({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        cleanup();
        this.pendingRpc.delete(id);
        reject(err);
      }
    });
  }

  #sendServerResponse(epochAtRequest, reqId, result) {
    if (this.connectionEpoch !== epochAtRequest) return false;
    if (!this.child || this.child.killed || this.child.exitCode !== null) return false;
    try {
      this.sendJson({ jsonrpc: '2.0', id: reqId, result });
      return true;
    } catch {
      return false;
    }
  }

  #sendServerError(epochAtRequest, reqId, code, message) {
    if (this.connectionEpoch !== epochAtRequest) return false;
    if (!this.child || this.child.killed || this.child.exitCode !== null) return false;
    try {
      this.sendJson({ jsonrpc: '2.0', id: reqId, error: { code, message } });
      return true;
    } catch {
      return false;
    }
  }

  #handleLine(rawLine) {
    const line = String(rawLine || '').trim();
    if (!line || !line.startsWith('{')) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    // Response to our RPC request
    if (msg.id !== undefined && !msg.method) {
      const pending = this.pendingRpc.get(msg.id);
      if (pending) {
        this.pendingRpc.delete(msg.id);
        if (msg.error) {
          pending.reject(new Error(`ACP ${pending.method} 失败: ${msg.error.message || JSON.stringify(msg.error)}`));
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    // Server-initiated RPC request (e.g. session/request_permission)
    if (msg.id !== undefined && typeof msg.method === 'string') {
      void this.#handleServerRequest(msg);
      return;
    }

    // Streaming notifications (`session/update`)
    if (msg.method === 'session/update') {
      const sessionId = String(msg.params?.sessionId || '');
      const turnCtx = sessionId ? this.activeTurns.get(sessionId) : null;
      if (!turnCtx) return;
      const update = msg.params?.update || {};
      if (update.sessionUpdate === 'agent_message_chunk' && typeof update.content?.text === 'string') {
        turnCtx.chunks.push(update.content.text);
      } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        if (update.toolCallId) {
          turnCtx.tools.set(update.toolCallId, {
            name: update.name || '',
            status: update.status || '',
            kind: update.kind || '',
          });
        }
      }
    }
  }

  async #handleServerRequest(msg) {
    const reqId = msg.id; // Preserve exact type (agy 1.6.5 sends string IDs like "1")
    const epochAtRequest = this.connectionEpoch;
    const method = String(msg.method || '');
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

    if (method !== 'session/request_permission') {
      this.#sendServerError(epochAtRequest, reqId, -32601, `Unsupported ACP server request: ${method}`);
      return;
    }

    const sessionId = String(params.sessionId || '');
    const turnCtx = sessionId ? this.activeTurns.get(sessionId) : null;
    const approvalCtx = turnCtx?.approvalContext || null;
    const broker = approvalCtx?.approvalBroker || null;
    const options = Array.isArray(params.options) ? params.options : [];
    const allowOnceOpt =
      options.find((o) => String(o.kind || '') === 'allow_once') ||
      options.find((o) => String(o.optionId || '').toLowerCase() === 'allow');
    const rejectOnceOpt =
      options.find((o) => String(o.kind || '') === 'reject_once') ||
      options.find((o) => String(o.optionId || '').toLowerCase() === 'deny');

    const replyOutcome = (decision) => {
      if (decision === 'accept' && allowOnceOpt) {
        this.#sendServerResponse(epochAtRequest, reqId, {
          outcome: { outcome: 'selected', optionId: allowOnceOpt.optionId },
        });
      } else if (decision === 'cancel') {
        this.#sendServerResponse(epochAtRequest, reqId, {
          outcome: { outcome: 'cancelled' },
        });
        if (sessionId) {
          try {
            this.sendJson({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
          } catch {
            // ignore
          }
        }
      } else if (rejectOnceOpt) {
        this.#sendServerResponse(epochAtRequest, reqId, {
          outcome: { outcome: 'selected', optionId: rejectOnceOpt.optionId },
        });
      } else {
        this.#sendServerResponse(epochAtRequest, reqId, {
          outcome: { outcome: 'cancelled' },
        });
      }
    };

    // Strict A2A / read-only / no-broker Fail-Closed guard
    if (
      !turnCtx ||
      !broker ||
      approvalCtx.source === 'agent' ||
      approvalCtx.source === 'a2a' ||
      turnCtx.sandbox === 'read-only'
    ) {
      replyOutcome('decline');
      return;
    }

    this.seenBrokers.add(broker);
    const toolCall = params.toolCall || {};
    const toolName = String(toolCall.name || '').trim();
    const args = toolCall.args || toolCall.rawInput || {};
    const kind = String(toolCall.kind || '').toLowerCase();
    const command = String(args.CommandLine || args.command || (kind === 'execute' ? toolCall.title || '' : '')).trim();
    const paths = [];
    for (const k of ['Path', 'path', 'TargetFile', 'file_path']) {
      if (typeof args[k] === 'string' && args[k].trim()) {
        paths.push(args[k].trim());
      }
    }
    const actionType =
      kind === 'execute' || toolName === 'run_command'
        ? 'command'
        : kind === 'edit' || ['edit_file', 'write_file'].includes(toolName)
          ? 'file_change'
          : 'acp_tool';

    try {
      const res = await broker.requestRuntimeApproval(
        {
          providerId: 'acp',
          runtimeLabel: 'Antigravity ACP',
          runtimeInstanceId: this.runtimeInstanceId,
          connectionEpoch: epochAtRequest,
          rpcRequestId: reqId,
          requestMethod: method,
          threadId: sessionId,
          itemId: String(toolCall.toolCallId || ''),
          ownerUserId: approvalCtx.ownerUserId || '',
          channel: approvalCtx.channel || '',
          chatKey: approvalCtx.chatKey || '',
          taskKey: approvalCtx.taskKey || '',
          source: approvalCtx.source || 'user',
          workspaceDir: approvalCtx.workspaceDir || this.cwd || '',
          actionType,
          toolName,
          command,
          target: !command ? String(toolCall.title || toolName) : '',
          cwd: String(this.cwd || ''),
          paths,
          scope: 'once',
          supported: true,
          scopeExpressible: Boolean(allowOnceOpt),
          modelReason: String(args.toolSummary || ''),
        },
        {
          sendPromptFn: approvalCtx.sendPromptFn,
          signal: turnCtx.signal,
        },
      );
      replyOutcome(res.decision);
    } catch {
      replyOutcome('decline');
    }
  }

  async runTurn({
    prompt,
    sessionId = '',
    cwd = this.cwd,
    sandbox = 'workspace-write',
    mode = 'auto',
    model = '',
    approvalContext = null,
    timeoutSeconds = 600,
    signal = null,
  }) {
    await this.ensureStarted();

    const effectiveSandbox = sandbox || 'workspace-write';
    const isReadOnlyOrA2a =
      effectiveSandbox === 'read-only' ||
      approvalContext?.source === 'agent' ||
      approvalContext?.source === 'a2a';
    const effectiveMode = isReadOnlyOrA2a ? 'default' : String(mode || 'auto').trim();

    if (approvalContext?.approvalBroker) {
      this.seenBrokers.add(approvalContext.approvalBroker);
    }

    let activeSessionId = '';
    let resumed = false;

    if (sessionId && this.loadedSessions.has(sessionId)) {
      activeSessionId = sessionId;
      resumed = true;
    } else if (sessionId) {
      try {
        const res = await this.callRpc('session/load', { sessionId, cwd: cwd || this.cwd, mcpServers: [] }, 30_000);
        activeSessionId = res?.sessionId || sessionId;
        resumed = true;
      } catch (err) {
        err.isResumeError = true;
        throw err;
      }
    } else {
      const created = await this.callRpc('session/new', { cwd: cwd || this.cwd, mcpServers: [] }, 30_000);
      activeSessionId = created?.sessionId || '';
      if (!activeSessionId) {
        throw new Error('ACP session/new 未返回 sessionId');
      }
    }

    this.loadedSessions.set(activeSessionId, { sandbox: effectiveSandbox, mode: effectiveMode });

    if (effectiveMode) {
      await this.callRpc('session/set_mode', { sessionId: activeSessionId, modeId: effectiveMode }, 10_000).catch(
        () => {},
      );
    }
    if (model) {
      await this.callRpc(
        'session/set_config_option',
        { sessionId: activeSessionId, configId: 'model', value: model },
        10_000,
      ).catch(() => {});
    }

    const turnCtx = {
      sessionId: activeSessionId,
      sandbox: effectiveSandbox,
      approvalContext,
      signal,
      chunks: [],
      tools: new Map(),
      fail: null,
    };

    this.activeTurns.set(activeSessionId, turnCtx);

    const onAbort = () => {
      try {
        this.sendJson({
          jsonrpc: '2.0',
          method: 'session/cancel',
          params: { sessionId: activeSessionId },
        });
      } catch {
        // ignore
      }
    };
    if (signal) {
      if (signal.aborted) {
        this.activeTurns.delete(activeSessionId);
        const err = new Error('ACP 任务已被取消');
        err.cancelState = 'cancelled';
        throw err;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const promptRes = await this.callRpc(
        'session/prompt',
        {
          sessionId: activeSessionId,
          prompt: [{ type: 'text', text: String(prompt || '') }],
        },
        Math.max(15, Number(timeoutSeconds) || 600) * 1000,
      );

      if (signal?.aborted || promptRes?.stopReason === 'cancelled') {
        const err = new Error('ACP 任务已被取消');
        err.cancelState = 'cancelled';
        throw err;
      }

      const replyText = turnCtx.chunks.join('').trim() || '（Antigravity ACP 执行完成，无文本输出）';
      return {
        replyText,
        sessionId: activeSessionId,
        resumed,
        stopReason: promptRes?.stopReason || 'end_turn',
      };
    } finally {
      this.activeTurns.delete(activeSessionId);
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  dispose() {
    const child = this.child;
    this.child = null;
    this.initPromise = null;
    this.loadedSessions.clear();
    if (child) {
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
  }
}

function getPooledAcpClient(agent) {
  const key = `${agent.bin}::${agent.cwd || ''}`;
  let client = acpClientPool.get(key);
  if (!client) {
    client = new AgyAcpClient({ bin: agent.bin, cwd: agent.cwd, extraArgs: agent.extraArgs });
    acpClientPool.set(key, client);
  }
  return client;
}

export async function disposeAllAcpClients() {
  for (const client of acpClientPool.values()) {
    client.dispose();
  }
  acpClientPool.clear();
}

export async function runAgyAcpAgent(
  agent,
  { prompt, sessionId = '', signal = null, approvalContext = null },
  { spawnImpl = null, client = null } = {},
) {
  if (!agent.bin) {
    throw new Error('未找到本地 Antigravity CLI (`agy`)，请先安装并登录 `agy`。');
  }
  const ephemeralClient =
    !client && spawnImpl
      ? new AgyAcpClient({ bin: agent.bin, cwd: agent.cwd, extraArgs: agent.extraArgs, spawnImpl })
      : null;
  const targetClient = client || ephemeralClient || getPooledAcpClient(agent);

  try {
    return await targetClient.runTurn({
      prompt,
      sessionId,
      cwd: agent.cwd,
      sandbox: agent.sandbox,
      mode: agent.mode || 'auto',
      model: agent.model || '',
      approvalContext,
      timeoutSeconds: agent.timeoutSeconds || 600,
      signal,
    });
  } finally {
    if (ephemeralClient) {
      ephemeralClient.dispose();
    }
  }
}
