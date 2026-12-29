import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

import {
  DEFAULT_AGY_BIN,
  disposeAllAcpClients,
  resolveAgyBinary,
  runAgyAcpAgent,
} from './acp.js';

export const BUNDLED_CHATGPT_CODEX_BIN =
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';

export const DEFAULT_AGENT_ID = 'antigravity';

function isExecutableFile(filePath) {
  if (!filePath) return false;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function findBinaryInPath(binName, envPath = process.env.PATH || '') {
  if (!binName) return '';
  if (binName.includes('/')) {
    return isExecutableFile(binName) ? binName : '';
  }
  const searchDirs = [
    ...String(envPath).split(path.delimiter).filter(Boolean),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(os.homedir(), '.local', 'bin'),
  ];
  for (const dir of searchDirs) {
    const candidate = path.join(dir, binName);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return '';
}

export function resolveCodexBinary(explicitBin = '', { existsFn = isExecutableFile, findInPathFn = findBinaryInPath } = {}) {
  const trimmed = String(explicitBin || '').trim();
  if (trimmed) {
    if (trimmed.includes('/')) return existsFn(trimmed) ? trimmed : trimmed;
    return findInPathFn(trimmed) || trimmed;
  }
  if (existsFn(BUNDLED_CHATGPT_CODEX_BIN)) {
    return BUNDLED_CHATGPT_CODEX_BIN;
  }
  return findInPathFn('codex') || '';
}

/**
 * Build normalized agent registry from bridge config.
 * Always keeps `antigravity` as built-in default and `codex` (ChatGPT / Codex CLI)
 * as built-in local agent, plus any user-defined CLI or OpenAI-compatible HTTP agents.
 */
export function buildAgentRegistry(agentsConfig = {}, { workspaceDir = process.cwd(), existsFn = isExecutableFile, findInPathFn = findBinaryInPath } = {}) {
  const defaultAgentRaw = String(agentsConfig.defaultAgent || DEFAULT_AGENT_ID).trim().toLowerCase();
  const userProviders = agentsConfig.providers && typeof agentsConfig.providers === 'object'
    ? agentsConfig.providers
    : {};

  const codexUser = userProviders.codex && typeof userProviders.codex === 'object'
    ? userProviders.codex
    : {};
  const codexBin = resolveCodexBinary(codexUser.bin || '', { existsFn, findInPathFn });

  const acpUser = userProviders.acp && typeof userProviders.acp === 'object'
    ? userProviders.acp
    : {};
  const acpBin = resolveAgyBinary(acpUser.bin || '', { existsFn, findInPathFn });

  const providers = {
    antigravity: {
      id: 'antigravity',
      label: 'Antigravity',
      type: 'antigravity',
      enabled: true,
      available: true,
      aliases: ['antigravity', 'agy', 'ag'],
      description: '默认引擎（直连 Antigravity 客户端原会话）',
    },
    acp: {
      id: 'acp',
      label: String(acpUser.label || 'Antigravity ACP').trim(),
      type: 'acp',
      enabled: acpUser.enabled !== undefined ? Boolean(acpUser.enabled) : true,
      available: Boolean(acpBin && existsFn(acpBin)),
      bin: acpBin || DEFAULT_AGY_BIN,
      mode: String(acpUser.mode || 'auto').trim(),
      sandbox: String(acpUser.sandbox || 'workspace-write').trim(),
      cwd: String(acpUser.cwd || workspaceDir).trim(),
      model: String(acpUser.model || '').trim(),
      timeoutSeconds: Number(acpUser.timeoutSeconds) >= 15 ? Number(acpUser.timeoutSeconds) : 600,
      extraArgs: Array.isArray(acpUser.extraArgs) ? acpUser.extraArgs.map(String) : [],
      aliases: Array.isArray(acpUser.aliases) && acpUser.aliases.length > 0
        ? acpUser.aliases.map((a) => String(a).trim().toLowerCase()).filter(Boolean)
        : ['acp', 'agy-acp', 'antigravity-acp'],
      description: `本地 Antigravity CLI ACP（支持手机端原生协议审批，模式: ${String(acpUser.mode || 'auto').trim()}）`,
    },
    codex: {
      id: 'codex',
      label: String(codexUser.label || 'ChatGPT / Codex').trim(),
      type: 'codex',
      enabled: codexUser.enabled !== undefined ? Boolean(codexUser.enabled) : true,
      available: Boolean(codexBin && existsFn(codexBin)),
      bin: codexBin || BUNDLED_CHATGPT_CODEX_BIN,
      mode: String(codexUser.mode || 'app-server').trim(),
      sandbox: String(codexUser.sandbox || 'workspace-write').trim(),
      approvalPolicy: String(codexUser.approvalPolicy || 'on-request').trim(),
      cwd: String(codexUser.cwd || workspaceDir).trim(),
      model: String(codexUser.model || '').trim(),
      timeoutSeconds: Number(codexUser.timeoutSeconds) >= 15 ? Number(codexUser.timeoutSeconds) : 600,
      extraArgs: Array.isArray(codexUser.extraArgs) ? codexUser.extraArgs.map(String) : [],
      aliases: Array.isArray(codexUser.aliases) && codexUser.aliases.length > 0
        ? codexUser.aliases.map((a) => String(a).trim().toLowerCase()).filter(Boolean)
        : ['codex', 'gpt', 'chatgpt'],
      description: `本地 ChatGPT.app 内置 Codex CLI（权限: ${String(codexUser.sandbox || 'workspace-write').trim()}）`,
    },
  };

  for (const [rawId, cfg] of Object.entries(userProviders)) {
    const id = String(rawId || '').trim().toLowerCase();
    if (!id || id === 'antigravity' || id === 'codex' || id === 'acp' || !cfg || typeof cfg !== 'object') {
      continue;
    }
    const type = String(cfg.type || 'cli').trim().toLowerCase();
    const aliases = Array.isArray(cfg.aliases)
      ? cfg.aliases.map((a) => String(a).trim().toLowerCase()).filter(Boolean)
      : [];
    if (!aliases.includes(id)) aliases.unshift(id);

    if (type === 'openai-http') {
      const endpoint = String(cfg.endpoint || '').trim();
      providers[id] = {
        id,
        label: String(cfg.label || id).trim(),
        type: 'openai-http',
        enabled: cfg.enabled !== undefined ? Boolean(cfg.enabled) : Boolean(endpoint),
        available: Boolean(endpoint),
        endpoint,
        apiKey: String(cfg.apiKey || '').trim(),
        model: String(cfg.model || '').trim(),
        systemPrompt: String(cfg.systemPrompt || '').trim(),
        timeoutSeconds: Number(cfg.timeoutSeconds) >= 10 ? Number(cfg.timeoutSeconds) : 180,
        aliases,
        description: String(cfg.description || `本地 HTTP Agent (${endpoint || '未配置 endpoint'})`).trim(),
      };
    } else {
      const rawCmd = String(cfg.command || cfg.bin || id).trim();
      const resolvedCmd = findInPathFn(rawCmd) || (existsFn(rawCmd) ? rawCmd : '');
      providers[id] = {
        id,
        label: String(cfg.label || id).trim(),
        type: 'cli',
        enabled: cfg.enabled !== undefined ? Boolean(cfg.enabled) : true,
        available: Boolean(resolvedCmd),
        command: resolvedCmd || rawCmd,
        args: Array.isArray(cfg.args) ? cfg.args.map(String) : ['{prompt}'],
        resumeArgs: Array.isArray(cfg.resumeArgs) ? cfg.resumeArgs.map(String) : null,
        cwd: String(cfg.cwd || workspaceDir).trim(),
        env: cfg.env && typeof cfg.env === 'object' ? { ...cfg.env } : {},
        timeoutSeconds: Number(cfg.timeoutSeconds) >= 10 ? Number(cfg.timeoutSeconds) : 600,
        jsonOutputField: String(cfg.jsonOutputField || '').trim(),
        sessionIdField: String(cfg.sessionIdField || '').trim(),
        aliases,
        description: String(cfg.description || `本地 CLI Agent (${rawCmd})`).trim(),
      };
    }
  }

  const aliasToId = {};
  for (const provider of Object.values(providers)) {
    aliasToId[provider.id] = provider.id;
    for (const alias of provider.aliases || []) {
      if (!aliasToId[alias]) {
        aliasToId[alias] = provider.id;
      }
    }
  }

  const defaultAgent = aliasToId[defaultAgentRaw] || DEFAULT_AGENT_ID;
  return {
    defaultAgent,
    providers,
    aliasToId,
  };
}

export function resolveAgentByName(registry, rawName) {
  if (!registry || !rawName) return null;
  const key = String(rawName).trim().toLowerCase().replace(/^\/+/, '');
  const id = registry.aliasToId?.[key];
  if (!id) return null;
  return registry.providers?.[id] || null;
}

export function formatAgentsListText(registry, activeAgentId = '') {
  const current = activeAgentId || registry.defaultAgent;
  const lines = ['🤖 可用本地 Agent 列表：'];
  for (const agent of Object.values(registry.providers || {})) {
    if (!agent.enabled) continue;
    const isDefault = agent.id === registry.defaultAgent;
    const isCurrent = agent.id === current;
    const badges = [];
    if (isDefault) badges.push('默认');
    if (isCurrent) badges.push('当前会话');
    const status = agent.available ? '✅' : '⚠️ 未检测到可执行程序';
    const aliasHint = (agent.aliases || [agent.id]).map((a) => `/${a}`).join(' / ');
    const badgeStr = badges.length > 0 ? ` [${badges.join(' · ')}]` : '';
    lines.push(`- ${status} ${agent.label} (${agent.id})${badgeStr}`);
    lines.push(`  触发：${aliasHint}  |  说明：${agent.description}`);
  }
  lines.push(
    '',
    '用法示例：',
    '- 直接发消息：默认走当前会话 Agent（未切换时为 Antigravity）',
    '- 单条指定：/gpt 帮我分析这个报错  或  /codex 修一下单测',
    '- 切换默认：/use gpt（切回默认发 /use antigravity 或 /new）',
  );
  return lines.join('\n');
}

/**
 * Parse Codex JSONL stdout to recover thread/session ID and any assistant message fallback.
 */
export function parseCodexJsonlOutput(stdoutText) {
  let sessionId = '';
  let lastAgentText = '';
  const errors = [];

  for (const rawLine of String(stdoutText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }

    const foundId =
      evt.thread_id ||
      evt.session_id ||
      evt.conversation_id ||
      evt.thread?.id ||
      evt.session?.id ||
      '';
    if (foundId && !sessionId) {
      sessionId = String(foundId).trim();
    }

    if (evt.type === 'error' && evt.message) {
      errors.push(String(evt.message));
    }

    // Newer codex JSONL item format: { type: "item.completed", item: { type: "agent_message", text: "..." } }
    if (
      evt.item &&
      typeof evt.item === 'object' &&
      ['agent_message', 'assistant_message', 'message'].includes(String(evt.item.type || ''))
    ) {
      const itemText = typeof evt.item.text === 'string'
        ? evt.item.text
        : Array.isArray(evt.item.content)
          ? evt.item.content.map((c) => c?.text || '').join('')
          : '';
      if (itemText.trim()) {
        lastAgentText = itemText.trim();
      }
    }

    if (typeof evt.last_agent_message === 'string' && evt.last_agent_message.trim()) {
      lastAgentText = evt.last_agent_message.trim();
    }
  }

  return { sessionId, lastAgentText, errors };
}

function buildFallbackPromptWithHistory(prompt, priorThread) {
  const turns = Array.isArray(priorThread?.turns) ? priorThread.turns : [];
  if (turns.length === 0) return prompt;
  const parts = ['以下是本会话之前的对话上下文，请在此基础上继续回答或执行最新指令：', ''];
  turns.forEach((turn, idx) => {
    parts.push(`[第 ${idx + 1} 轮 - 用户]`, turn.userText || '');
    if (turn.assistantText) {
      parts.push(`[第 ${idx + 1} 轮 - 助手]`, turn.assistantText);
    }
    parts.push('');
  });
  parts.push('---', '【最新指令】', prompt);
  return parts.join('\n');
}

function spawnCollect(command, args, { cwd, env, timeoutMs, signal, spawnImpl = spawn }) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;

    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore
          }
        }, timeoutMs)
      : null;

    const onAbort = () => {
      aborted = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({ code: code ?? 1, stdout, stderr, timedOut, aborted });
    });
  });
}

export function buildCodexArgs({
  prompt,
  sessionId = '',
  cwd = '',
  sandbox = 'workspace-write',
  model = '',
  outputFile = '',
  extraArgs = [],
}) {
  if (sessionId) {
    // Note: `codex exec resume` inherits cwd & sandbox from the existing session
    const args = ['exec', 'resume', sessionId, '--skip-git-repo-check', '--json'];
    if (outputFile) args.push('-o', outputFile);
    if (model) args.push('-m', model);
    if (Array.isArray(extraArgs) && extraArgs.length > 0) args.push(...extraArgs);
    args.push(prompt);
    return args;
  }

  const args = ['exec', '--skip-git-repo-check', '--json'];
  if (cwd) args.push('-C', cwd);
  if (sandbox) args.push('-s', sandbox);
  if (outputFile) args.push('-o', outputFile);
  if (model) args.push('-m', model);
  if (Array.isArray(extraArgs) && extraArgs.length > 0) args.push(...extraArgs);
  args.push(prompt);
  return args;
}

export const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);

/**
 * Extract existing local image paths referenced in prompt text (e.g. WeChat inbox attachments)
 * so Codex app-server can receive them as native `localImage` vision inputs.
 */
export function extractLocalImagesFromPrompt(promptText, { existsFn = (p) => fs.existsSync(p) } = {}) {
  const found = [];
  const seen = new Set();
  const re = /(?:本地路径[:：]\s*|(?<=[\s"'`(]))(\/[^\s"'`()<>|]+?\.(?:png|jpe?g|webp|gif|bmp))\b/gi;
  let match;
  while ((match = re.exec(String(promptText || ''))) !== null) {
    const filePath = String(match[1] || '').trim();
    if (!filePath || seen.has(filePath)) continue;
    const ext = path.extname(filePath).toLowerCase();
    if (!IMAGE_EXTS.has(ext)) continue;
    if (existsFn(filePath)) {
      seen.add(filePath);
      found.push(filePath);
    }
  }
  return found;
}

export function buildCodexTurnInput(promptText, { existsFn = (p) => fs.existsSync(p) } = {}) {
  const input = [{ type: 'text', text: String(promptText || '') }];
  const images = extractLocalImagesFromPrompt(promptText, { existsFn });
  for (const imgPath of images) {
    input.push({ type: 'localImage', path: imgPath });
  }
  return input;
}

export function buildCodexAppServerThreadName(promptText, channel = '') {
  const prefix = channel === 'telegram' ? 'TG' : channel === 'weixin' ? '微信' : channel === 'feishu' ? '飞书' : '桥接';
  const firstLine = String(promptText || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && !/^【用户通过(?:微信|飞书|Telegram)发送了以下本地附件/.test(line)) || '新对话';
  const clean = firstLine.replace(/\s+/g, ' ').slice(0, 40);
  return `${prefix}: ${clean}`;
}

export const DEFAULT_CODEX_GENERATED_IMAGES_DIR = path.join(os.homedir(), '.codex', 'generated_images');
const CODEX_IDLE_UNSUBSCRIBE_MS = 20 * 60 * 1000;

const codexClientPool = new Map();

export function snapshotDirectoryFiles(dirPath) {
  const snap = new Map();
  if (!dirPath) return snap;
  try {
    if (!fs.existsSync(dirPath)) return snap;
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const fullPath = path.join(dirPath, entry.name);
      try {
        const stat = fs.statSync(fullPath);
        snap.set(fullPath, stat.mtimeMs);
      } catch {
        // ignore unreadable files
      }
    }
  } catch {
    // ignore missing directory
  }
  return snap;
}

/**
 * Collect newly generated images saved by Codex under `~/.codex/generated_images/<threadId>/`
 * during the current turn (compared against pre-turn snapshot).
 */
export function collectNewGeneratedImages(
  threadId,
  beforeSnapshot,
  { generatedImagesRoot = DEFAULT_CODEX_GENERATED_IMAGES_DIR } = {},
) {
  if (!threadId) return [];
  const threadDir = path.join(generatedImagesRoot, String(threadId));
  const afterSnapshot = snapshotDirectoryFiles(threadDir);
  const created = [];
  for (const [filePath, mtimeMs] of afterSnapshot.entries()) {
    const ext = path.extname(filePath).toLowerCase();
    if (!IMAGE_EXTS.has(ext)) continue;
    const prevMtime = beforeSnapshot?.get(filePath);
    if (prevMtime === undefined || mtimeMs > prevMtime) {
      created.push({ filePath, mtimeMs });
    }
  }
  created.sort((a, b) => a.mtimeMs - b.mtimeMs);
  return created.map((item) => item.filePath);
}

/**
 * Persistent JSON-RPC 2.0 client wrapping a long-lived `codex app-server --listen stdio://` process.
 * Keeping the server alive across turns lets the bridge keep owning active bridge threads in-memory
 * and send follow-up `turn/start` calls directly into the SAME thread without hitting Desktop writer-lock conflicts.
 */
export class CodexAppServerClient {
  constructor({ bin, cwd = process.cwd(), spawnImpl = spawn, idleUnsubscribeMs = CODEX_IDLE_UNSUBSCRIBE_MS } = {}) {
    this.bin = bin;
    this.cwd = cwd;
    this.spawnImpl = spawnImpl;
    this.idleUnsubscribeMs = idleUnsubscribeMs;
    this.runtimeInstanceId = `codex_${process.pid}_${crypto.randomBytes(3).toString('hex')}`;
    this.connectionEpoch = 0;
    this.child = null;
    this.initPromise = null;
    this.nextRpcId = 1;
    this.pendingRpc = new Map();
    this.loadedThreads = new Map();
    this.activeTurns = new Map();
    this.detachedTurns = new Map();
    this.idleTimers = new Map();
    this.seenBrokers = new Set();
    this.stderrBuf = '';
  }

  async ensureStarted() {
    if (this.initPromise && this.child && !this.child.killed && this.child.exitCode === null) {
      return this.initPromise;
    }

    this.connectionEpoch += 1;
    const myEpoch = this.connectionEpoch;
    this.loadedThreads.clear();
    this.pendingRpc.clear();
    this.#clearAllDetachedTurns();
    this.stderrBuf = '';

    const child = this.spawnImpl(this.bin, ['app-server', '--listen', 'stdio://'], {
      cwd: this.cwd || process.cwd(),
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;

    child.stderr?.on('data', (chunk) => {
      const text = String(chunk);
      if (!text.includes('could not create PATH aliases')) {
        this.stderrBuf = `${this.stderrBuf}${text}`.slice(-4000);
      }
    });

    const handleFatalExit = (reason) => {
      for (const broker of this.seenBrokers) {
        try {
          broker?.invalidateConnectionEpoch?.(this.runtimeInstanceId, myEpoch, `codex_disconnected: ${reason}`);
        } catch {
          // ignore
        }
      }
      if (this.child === child) {
        this.child = null;
        this.initPromise = null;
      }
      this.loadedThreads.clear();
      for (const timer of this.idleTimers.values()) clearTimeout(timer);
      this.idleTimers.clear();

      for (const pending of this.pendingRpc.values()) {
        pending.reject(new Error(reason));
      }
      this.pendingRpc.clear();

      for (const turnCtx of this.activeTurns.values()) {
        turnCtx.fail(new Error(reason));
      }
      this.activeTurns.clear();
      this.#clearAllDetachedTurns();
    };

    child.on('error', (err) => {
      handleFatalExit(`codex app-server 启动失败: ${err?.message || err}`);
    });

    child.on('close', (code) => {
      const detail = this.stderrBuf.trim() || `codex app-server 已退出 (code=${code ?? 1})`;
      handleFatalExit(detail);
    });

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (rawLine) => this.#handleLine(rawLine));

    this.initPromise = (async () => {
      await this.callRpc('initialize', {
        clientInfo: {
          name: 'antigravity-bridge',
          title: 'Antigravity Bridge',
          version: '1.0.0',
        },
      });
      this.sendJson({ method: 'initialized' });
      return true;
    })();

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
      throw new Error('codex app-server stdin 不可用');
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
            reject(new Error(`${method} 超时 (${timeoutMs}ms)`));
          }
        }, timeoutMs);
        timer.unref?.();
      }
      try {
        this.sendJson({ id, method, params });
      } catch (err) {
        cleanup();
        this.pendingRpc.delete(id);
        reject(err);
      }
    });
  }

  touchThread(threadId, sandbox = '') {
    if (!threadId) return;
    const prevSandbox = this.loadedThreads.get(threadId);
    this.loadedThreads.set(threadId, sandbox || prevSandbox || 'workspace-write');
    const prev = this.idleTimers.get(threadId);
    if (prev) clearTimeout(prev);
    if (this.idleUnsubscribeMs > 0) {
      const idleTimer = setTimeout(() => {
        void this.releaseThread(threadId);
      }, this.idleUnsubscribeMs);
      idleTimer.unref?.();
      this.idleTimers.set(threadId, idleTimer);
    }
  }

  async releaseThread(threadId) {
    if (!threadId) return;
    const prev = this.idleTimers.get(threadId);
    if (prev) {
      clearTimeout(prev);
      this.idleTimers.delete(threadId);
    }
    if (!this.loadedThreads.has(threadId)) return;
    this.loadedThreads.delete(threadId);
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      try {
        await this.callRpc('thread/unsubscribe', { threadId });
      } catch {
        // Best-effort release
      }
    }
  }

  #clearAllDetachedTurns() {
    for (const set of this.detachedTurns.values()) {
      for (const entry of set) {
        try {
          entry.resolve();
        } catch {
          // ignore
        }
      }
    }
    this.detachedTurns.clear();
  }

  #addDetachedTurn(threadId, turnId, resolve) {
    let set = this.detachedTurns.get(threadId);
    if (!set) {
      set = new Set();
      this.detachedTurns.set(threadId, set);
    }
    const entry = { turnId: String(turnId || ''), resolve };
    set.add(entry);
    return entry;
  }

  #resolveDetachedTurns(threadId, completedTurnId = '') {
    const set = this.detachedTurns.get(threadId);
    if (!set) return;
    const targetId = String(completedTurnId || '').trim();
    if (!targetId) return;
    for (const entry of Array.from(set)) {
      if (entry.turnId && entry.turnId === targetId) {
        set.delete(entry);
        try {
          entry.resolve();
        } catch {
          // ignore
        }
      }
    }
    if (set.size === 0) {
      this.detachedTurns.delete(threadId);
    }
  }

  #isDetachedEntryRunning(threadId, entry) {
    const set = this.detachedTurns.get(threadId);
    return Boolean(set && set.has(entry));
  }

  dispose() {
    for (const timer of this.idleTimers.values()) clearTimeout(timer);
    this.idleTimers.clear();
    this.loadedThreads.clear();
    this.#clearAllDetachedTurns();
    const child = this.child;
    this.child = null;
    this.initPromise = null;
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

  #handleLine(rawLine) {
    const line = String(rawLine || '').trim();
    if (!line || !line.startsWith('{')) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    // RPC response to our client request
    if (msg.id !== undefined && !msg.method) {
      const pending = this.pendingRpc.get(msg.id);
      if (pending) {
        this.pendingRpc.delete(msg.id);
        if (msg.error) {
          const errMsg = msg.error.message || JSON.stringify(msg.error);
          pending.reject(new Error(`${pending.method} 失败: ${errMsg}`));
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    // Server-initiated RPC request (e.g. command/file/permissions approval)
    if (msg.id !== undefined && typeof msg.method === 'string') {
      void this.#handleServerRequest(msg);
      return;
    }

    const threadId = String(msg.params?.threadId || '');
    if (msg.method === 'serverRequest/resolved') {
      const resolvedReqId = msg.params?.requestId;
      for (const broker of this.seenBrokers) {
        try {
          broker?.markExternalResolved?.({
            runtimeInstanceId: this.runtimeInstanceId,
            connectionEpoch: this.connectionEpoch,
            rpcRequestId: resolvedReqId,
          });
        } catch {
          // ignore
        }
      }
      return;
    }

    if (msg.method === 'turn/completed' && threadId && this.detachedTurns.has(threadId)) {
      this.#resolveDetachedTurns(threadId, msg.params?.turn?.id || '');
    }
    const turnCtx = threadId ? this.activeTurns.get(threadId) : null;
    if (!turnCtx) return;

    if (msg.method === 'item/agentMessage/delta') {
      const itemId = String(msg.params?.itemId || 'default');
      const delta = String(msg.params?.delta || '');
      if (delta) {
        turnCtx.deltaByItemId.set(itemId, `${turnCtx.deltaByItemId.get(itemId) || ''}${delta}`);
      }
      return;
    }

    if (msg.method === 'item/completed') {
      const item = msg.params?.item;
      if (item?.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim()) {
        turnCtx.finalAgentText = item.text.trim();
      }
      return;
    }

    if (msg.method === 'turn/completed') {
      const turn = msg.params?.turn || {};
      if (turnCtx.turnId && turn.id && turn.id !== turnCtx.turnId) {
        return;
      }
      if (!turnCtx.finalAgentText && Array.isArray(turn.items)) {
        for (const item of turn.items) {
          if (item?.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim()) {
            turnCtx.finalAgentText = item.text.trim();
          }
        }
      }
      if (!turnCtx.finalAgentText && turnCtx.deltaByItemId.size > 0) {
        turnCtx.finalAgentText =
          Array.from(turnCtx.deltaByItemId.values())
            .map((s) => s.trim())
            .filter(Boolean)
            .slice(-1)[0] || '';
      }

      if (turnCtx.abortRequested) {
        const err = new Error(
          turnCtx.abortIsTimeout
            ? `Codex 执行超时（超过 ${turnCtx.timeoutSeconds || 600} 秒，底层回合已结束）`
            : 'Codex 执行已被新消息或手动取消（底层回合已确认结束）',
        );
        err.code = turnCtx.abortIsTimeout ? 'ETIMEDOUT' : 'ECANCELLED';
        err.cancelState = turnCtx.abortIsTimeout ? 'timeout' : 'cancelled';
        turnCtx.fail(err);
        return;
      }

      if (turn.status && turn.status !== 'completed') {
        const errDetail =
          turn.error?.message ||
          turn.error?.additionalDetails ||
          `Codex 回合未正常完成（status=${turn.status}）`;
        const loginHint = /login|auth|unauthorized|401|not logged in/i.test(errDetail)
          ? '\n提示：请在终端运行一次 `/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex login` 完成登录。'
          : '';
        const partialHint = turnCtx.finalAgentText
          ? `\n（失败前已输出片段：${turnCtx.finalAgentText.slice(0, 120)}）`
          : '';
        turnCtx.fail(new Error(`Codex 执行失败：${errDetail}${loginHint}${partialHint}`));
        return;
      }

      turnCtx.succeed(turnCtx.finalAgentText || '（Codex 执行完成，但未返回文本内容）');
    }
  }

  #sendServerResponse(epochAtRequest, reqId, result) {
    if (this.connectionEpoch !== epochAtRequest) return false;
    if (!this.child || this.child.killed || this.child.exitCode !== null) return false;
    try {
      this.sendJson({ id: reqId, result });
      return true;
    } catch {
      return false;
    }
  }

  #sendServerError(epochAtRequest, reqId, code, message) {
    if (this.connectionEpoch !== epochAtRequest) return false;
    if (!this.child || this.child.killed || this.child.exitCode !== null) return false;
    try {
      this.sendJson({ id: reqId, error: { code, message } });
      return true;
    } catch {
      return false;
    }
  }

  async #handleServerRequest(msg) {
    const reqId = msg.id; // Preserve exact JSON-RPC id type (number or string)
    const epochAtRequest = this.connectionEpoch;
    const method = String(msg.method || '');
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
    const threadId = String(params.threadId || params.conversationId || '');
    const turnCtx = threadId ? this.activeTurns.get(threadId) : null;
    const approvalCtx = turnCtx?.approvalContext || null;
    const broker = approvalCtx?.approvalBroker || null;

    const failClosed = () => {
      if (method === 'item/permissions/requestApproval') {
        this.#sendServerResponse(epochAtRequest, reqId, { permissions: {}, scope: 'turn' });
      } else if (
        method === 'item/commandExecution/requestApproval' ||
        method === 'item/fileChange/requestApproval' ||
        method === 'execCommandApproval' ||
        method === 'applyPatchApproval'
      ) {
        this.#sendServerResponse(epochAtRequest, reqId, { decision: 'decline' });
      } else {
        this.#sendServerError(
          epochAtRequest,
          reqId,
          -32601,
          `Unsupported or disallowed server request (${method})`,
        );
      }
    };

    // Strict A2A / read-only / headless isolation: never approve escalation without a live human approval broker
    if (
      !turnCtx ||
      !broker ||
      approvalCtx.source === 'agent' ||
      approvalCtx.source === 'a2a' ||
      turnCtx.sandbox === 'read-only'
    ) {
      failClosed();
      return;
    }

    this.seenBrokers.add(broker);

    let normalized = null;
    if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
      const cmdStr = Array.isArray(params.command)
        ? params.command.join(' ')
        : String(params.command || '');
      const netCtx = params.networkApprovalContext || null;
      normalized = {
        actionType: 'command',
        supported: true,
        scopeExpressible: true,
        command: cmdStr,
        cwd: String(params.cwd || this.cwd || ''),
        networkContext: netCtx,
        scope: netCtx ? 'network_host' : 'once',
        modelReason: String(params.reason || ''),
        protocolApprovalId: params.approvalId || null,
        itemId: String(params.itemId || params.callId || ''),
        turnId: String(params.turnId || turnCtx.turnId || ''),
      };
    } else if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
      const paths = [];
      if (params.fileChanges && typeof params.fileChanges === 'object') {
        paths.push(...Object.keys(params.fileChanges));
      }
      if (params.grantRoot) {
        paths.push(String(params.grantRoot));
      }
      normalized = {
        actionType: 'file_change',
        supported: true,
        scopeExpressible: true,
        paths,
        cwd: String(this.cwd || ''),
        scope: params.grantRoot ? 'session' : 'once',
        modelReason: String(params.reason || ''),
        itemId: String(params.itemId || params.callId || ''),
        turnId: String(params.turnId || turnCtx.turnId || ''),
      };
    } else if (method === 'item/permissions/requestApproval') {
      const perms = params.permissions || {};
      const parts = [];
      const paths = [];
      if (perms.network?.enabled) {
        parts.push('网络访问 (network.enabled=true)');
      }
      if (perms.fileSystem) {
        const fsPerms = perms.fileSystem;
        if (Array.isArray(fsPerms.read) && fsPerms.read.length > 0) {
          parts.push(`读路径: ${fsPerms.read.join(', ')}`);
          paths.push(...fsPerms.read);
        }
        if (Array.isArray(fsPerms.write) && fsPerms.write.length > 0) {
          parts.push(`写路径: ${fsPerms.write.join(', ')}`);
          paths.push(...fsPerms.write);
        }
        if (Array.isArray(fsPerms.entries) && fsPerms.entries.length > 0) {
          for (const e of fsPerms.entries) {
            const p = e?.path?.path || e?.path?.pattern || e?.path?.value?.kind || 'unknown';
            parts.push(`${e.access}:${p}`);
            if (e?.path?.path) paths.push(e.path.path);
          }
        }
      }
      normalized = {
        actionType: 'permissions',
        supported: true,
        scopeExpressible: parts.length > 0,
        paths,
        cwd: String(params.cwd || this.cwd || ''),
        permissions: perms,
        permissionsSummary: parts.join('；'),
        scope: 'turn',
        modelReason: String(params.reason || ''),
        itemId: String(params.itemId || ''),
        turnId: String(params.turnId || turnCtx.turnId || ''),
      };
    } else {
      // Unknown server request method -> Fail-Closed!
      failClosed();
      return;
    }

    try {
      const res = await broker.requestRuntimeApproval(
        {
          providerId: 'codex',
          runtimeLabel: 'ChatGPT / Codex',
          runtimeInstanceId: this.runtimeInstanceId,
          connectionEpoch: epochAtRequest,
          rpcRequestId: reqId,
          requestMethod: method,
          threadId,
          ownerUserId: approvalCtx.ownerUserId || '',
          channel: approvalCtx.channel || '',
          chatKey: approvalCtx.chatKey || '',
          taskKey: approvalCtx.taskKey || '',
          source: approvalCtx.source || 'user',
          workspaceDir: approvalCtx.workspaceDir || this.cwd || '',
          ...normalized,
        },
        {
          sendPromptFn: approvalCtx.sendPromptFn,
          signal: turnCtx.signal,
        },
      );

      if (method === 'item/permissions/requestApproval') {
        if (res.decision === 'accept') {
          this.#sendServerResponse(epochAtRequest, reqId, {
            permissions: params.permissions || {},
            scope: 'turn',
          });
        } else {
          this.#sendServerResponse(epochAtRequest, reqId, {
            permissions: {},
            scope: 'turn',
          });
        }
        return;
      }

      const finalDecision =
        res.decision === 'accept' ? 'accept' : res.decision === 'cancel' ? 'cancel' : 'decline';
      this.#sendServerResponse(epochAtRequest, reqId, { decision: finalDecision });
    } catch {
      failClosed();
    }
  }

  async runTurn({
    prompt,
    displayPrompt = prompt,
    sessionId = '',
    cwd = this.cwd,
    sandbox = 'workspace-write',
    approvalPolicy = '',
    approvalContext = null,
    model = '',
    channel = '',
    timeoutSeconds = 600,
    interruptConfirmMs = 1500,
    signal,
    existsFn = (p) => fs.existsSync(p),
    generatedImagesRoot = DEFAULT_CODEX_GENERATED_IMAGES_DIR,
  }) {
    await this.ensureStarted();

    const effectiveSandbox = sandbox || 'workspace-write';
    const isHumanInteractive =
      Boolean(approvalContext?.approvalBroker) &&
      approvalContext?.source !== 'agent' &&
      approvalContext?.source !== 'a2a' &&
      effectiveSandbox !== 'read-only';
    const effectiveApprovalPolicy = isHumanInteractive
      ? String(approvalPolicy || 'on-request').trim()
      : 'never';

    if (approvalContext?.approvalBroker) {
      this.seenBrokers.add(approvalContext.approvalBroker);
    }

    let activeThreadId = '';
    let resumed = false;

    if (sessionId && this.loadedThreads.has(sessionId)) {
      const loadedSandbox = this.loadedThreads.get(sessionId);
      if (loadedSandbox === effectiveSandbox) {
        // Already loaded with identical sandbox: send turn directly in-place!
        activeThreadId = sessionId;
        resumed = true;
      } else {
        // Sandbox changed (e.g. workspace-write -> read-only): MUST unload before resuming!
        await this.releaseThread(sessionId);
      }
    }

    if (!activeThreadId && sessionId) {
      const resumeParams = {
        threadId: sessionId,
        cwd: cwd || this.cwd,
        sandbox: effectiveSandbox,
        approvalPolicy: effectiveApprovalPolicy,
      };
      if (model) resumeParams.model = model;
      try {
        const resumeRes = await this.callRpc('thread/resume', resumeParams);
        activeThreadId = resumeRes?.thread?.id || sessionId;
        resumed = true;
      } catch (err) {
        err.isResumeError = true;
        throw err;
      }
    } else if (!activeThreadId) {
      const startParams = {
        cwd: cwd || this.cwd,
        sandbox: effectiveSandbox,
        approvalPolicy: effectiveApprovalPolicy,
        ephemeral: false,
      };
      if (model) startParams.model = model;
      const started = await this.callRpc('thread/start', startParams);
      activeThreadId = started?.thread?.id || '';
      if (!activeThreadId) {
        throw new Error('Codex app-server 未返回 thread.id');
      }
      try {
        await this.callRpc('thread/name/set', {
          threadId: activeThreadId,
          name: buildCodexAppServerThreadName(displayPrompt, channel),
        });
      } catch {
        // Best-effort naming
      }
    }

    this.touchThread(activeThreadId, effectiveSandbox);

    const beforeImages = snapshotDirectoryFiles(path.join(generatedImagesRoot, activeThreadId));

    const replyText = await new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let abortInProgress = false;
      const turnCtx = {
        turnId: '',
        detachedEntry: null,
        sandbox: effectiveSandbox,
        approvalContext,
        signal,
        timeoutSeconds,
        abortRequested: false,
        abortIsTimeout: false,
        finalAgentText: '',
        deltaByItemId: new Map(),
        succeed: (text) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          if (this.activeTurns.get(activeThreadId) === turnCtx) {
            this.activeTurns.delete(activeThreadId);
          }
          resolve(text);
        },
        fail: (err) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          if (this.activeTurns.get(activeThreadId) === turnCtx) {
            this.activeTurns.delete(activeThreadId);
          }
          reject(err);
        },
      };

      const requestInterruptAndSettle = async ({ isTimeout = false } = {}) => {
        if (settled || abortInProgress) return;
        abortInProgress = true;
        turnCtx.abortRequested = true;
        turnCtx.abortIsTimeout = isTimeout;
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);

        const interruptParams = { threadId: activeThreadId };
        if (turnCtx.turnId) interruptParams.turnId = turnCtx.turnId;

        let interruptAccepted = false;
        let interruptErr = '';
        try {
          await this.callRpc('turn/interrupt', interruptParams, interruptConfirmMs);
          interruptAccepted = true;
        } catch (err) {
          interruptErr = err?.message || String(err);
        }

        // If native turn/completed already settled turnCtx while awaiting turn/interrupt, we're done!
        if (settled) return;

        // If turn/interrupt was accepted, give native turn/completed a brief window to arrive cleanly.
        if (interruptAccepted) {
          await new Promise((r) => setTimeout(r, Math.min(200, interruptConfirmMs)));
          if (settled) return;
        }

        // Underlying turn is STILL running (interrupt rejected or turn/completed has not arrived).
        // Mark as detached and track by exact entry (threadId + turnId, backfilled if turn/start resolves late)!
        const detachedTurnId = String(turnCtx.turnId || '');
        let resolveBgDone;
        const bgDonePromise = new Promise((r) => {
          resolveBgDone = r;
        });
        const detachedEntry = this.#addDetachedTurn(activeThreadId, detachedTurnId, resolveBgDone);
        turnCtx.detachedEntry = detachedEntry;

        const err = new Error(
          isTimeout
            ? `Codex 执行超时（超过 ${timeoutSeconds} 秒，底层回合尚未确认结束）`
            : `Codex 取消请求未确认终止（${interruptErr || '等待底层 turn/completed'}），已转为 detached 状态保护工作区写锁`,
        );
        err.code = isTimeout ? 'ETIMEDOUT' : 'EDETACHED';
        err.cancelState = 'detached';
        err.detachInfo = {
          agentId: 'codex',
          threadId: activeThreadId,
          get turnId() {
            return detachedEntry.turnId;
          },
          waitUntilSettled: () => bgDonePromise,
          isStillRunning: () => this.#isDetachedEntryRunning(activeThreadId, detachedEntry),
        };
        turnCtx.fail(err);
      };

      const onAbort = () => {
        if (!turnCtx.turnId && !this.activeTurns.has(activeThreadId)) {
          const err = new Error('Codex 执行已被新消息或手动取消');
          err.cancelState = 'cancelled';
          turnCtx.fail(err);
          return;
        }
        void requestInterruptAndSettle({ isTimeout: false });
      };
      if (signal) {
        if (signal.aborted) {
          const err = new Error('Codex 执行已被新消息或手动取消');
          err.cancelState = 'cancelled';
          turnCtx.fail(err);
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(() => {
        void requestInterruptAndSettle({ isTimeout: true });
      }, timeoutSeconds * 1000);

      this.activeTurns.set(activeThreadId, turnCtx);

      const turnParams = {
        threadId: activeThreadId,
        input: buildCodexTurnInput(prompt, { existsFn }),
        approvalPolicy: effectiveApprovalPolicy,
      };
      if (model) turnParams.model = model;

      this.callRpc('turn/start', turnParams)
        .then((turnStarted) => {
          turnCtx.turnId = turnStarted?.turn?.id || '';
          if (turnCtx.detachedEntry && turnCtx.turnId) {
            turnCtx.detachedEntry.turnId = turnCtx.turnId;
          }
        })
        .catch((err) => {
          turnCtx.fail(err);
        });
    });

    this.touchThread(activeThreadId, effectiveSandbox);
    const generatedFiles = collectNewGeneratedImages(activeThreadId, beforeImages, { generatedImagesRoot });

    return {
      replyText,
      sessionId: activeThreadId,
      resumed,
      generatedFiles,
    };
  }
}

function getPooledCodexClient(agent) {
  const key = `${agent.bin}::${agent.cwd || ''}`;
  let client = codexClientPool.get(key);
  if (!client) {
    client = new CodexAppServerClient({ bin: agent.bin, cwd: agent.cwd });
    codexClientPool.set(key, client);
  }
  return client;
}

export async function releaseCodexThread(threadId) {
  if (!threadId) return;
  for (const client of codexClientPool.values()) {
    await client.releaseThread(threadId);
  }
}

export async function disposeAllCodexClients() {
  for (const client of codexClientPool.values()) {
    const activeIds = Array.from(client.loadedThreads?.keys?.() || []);
    for (const tid of activeIds) {
      await client.releaseThread(tid);
    }
    client.dispose();
  }
  codexClientPool.clear();
}

/**
 * Run a Codex turn via the official `codex app-server --listen stdio://` JSON-RPC 2.0 protocol.
 * Uses a persistent app-server instance so multi-turn follow-ups run in-place inside the same
 * Desktop-visible (`source: "vscode"`) thread, and collects any newly generated images for WeChat relay.
 */
export async function runCodexAppServerAgent(
  agent,
  { prompt, sessionId = '', priorThread = null, channel = '', signal, approvalContext = null },
  { spawnImpl = null, client = null, existsFn = (p) => fs.existsSync(p), generatedImagesRoot = DEFAULT_CODEX_GENERATED_IMAGES_DIR } = {},
) {
  if (!agent.bin) {
    throw new Error('未找到本地 Codex CLI（请确认已安装 ChatGPT.app 或在配置中指定 agents.providers.codex.bin）');
  }

  const ephemeralTestClient = !client && spawnImpl
    ? new CodexAppServerClient({ bin: agent.bin, cwd: agent.cwd, spawnImpl, idleUnsubscribeMs: 0 })
    : null;
  const targetClient = client || ephemeralTestClient || getPooledCodexClient(agent);

  try {
    if (sessionId) {
      try {
        return await targetClient.runTurn({
          prompt,
          displayPrompt: prompt,
          sessionId,
          cwd: agent.cwd,
          sandbox: agent.sandbox,
          approvalPolicy: agent.approvalPolicy,
          approvalContext,
          model: agent.model,
          channel,
          timeoutSeconds: agent.timeoutSeconds || 600,
          signal,
          existsFn,
          generatedImagesRoot,
        });
      } catch (err) {
        // ONLY fall back to a fresh session if thread/resume itself failed BEFORE turn/start was submitted.
        // Never replay an already-started turn (prevents duplicate file edits / external side effects)!
        if (signal?.aborted || !err?.isResumeError) throw err;
        const fallbackPrompt = buildFallbackPromptWithHistory(prompt, priorThread);
        return await targetClient.runTurn({
          prompt: fallbackPrompt,
          displayPrompt: prompt,
          sessionId: '',
          cwd: agent.cwd,
          sandbox: agent.sandbox,
          approvalPolicy: agent.approvalPolicy,
          approvalContext,
          model: agent.model,
          channel,
          timeoutSeconds: agent.timeoutSeconds || 600,
          signal,
          existsFn,
          generatedImagesRoot,
        });
      }
    }

    return await targetClient.runTurn({
      prompt,
      displayPrompt: prompt,
      sessionId: '',
      cwd: agent.cwd,
      sandbox: agent.sandbox,
      approvalPolicy: agent.approvalPolicy,
      approvalContext,
      model: agent.model,
      channel,
      timeoutSeconds: agent.timeoutSeconds || 600,
      signal,
      existsFn,
      generatedImagesRoot,
    });
  } finally {
    if (ephemeralTestClient) {
      ephemeralTestClient.dispose();
    }
  }
}

export async function runCodexAgent(
  agent,
  params,
  deps = {},
) {
  if (agent.mode === 'exec') {
    return runCodexExecAgent(agent, params, deps);
  }
  return runCodexAppServerAgent(agent, params, deps);
}

export async function runCodexExecAgent(
  agent,
  { prompt, sessionId = '', priorThread = null, signal },
  { spawnImpl = spawn, tmpDir = os.tmpdir() } = {},
) {
  if (!agent.bin) {
    throw new Error('未找到本地 Codex CLI（请确认已安装 ChatGPT.app 或在配置中指定 agents.providers.codex.bin）');
  }

  const invokeOnce = async (effectivePrompt, resumeId) => {
    const outFile = path.join(tmpDir, `bridge-codex-out-${crypto.randomUUID()}.txt`);
    const args = buildCodexArgs({
      prompt: effectivePrompt,
      sessionId: resumeId,
      cwd: agent.cwd,
      sandbox: agent.sandbox,
      model: agent.model,
      outputFile: outFile,
      extraArgs: agent.extraArgs,
    });

    try {
      const res = await spawnCollect(agent.bin, args, {
        cwd: agent.cwd,
        timeoutMs: (agent.timeoutSeconds || 600) * 1000,
        signal,
        spawnImpl,
      });

      let fileReply = '';
      if (fs.existsSync(outFile)) {
        fileReply = fs.readFileSync(outFile, 'utf8').trim();
      }
      const parsed = parseCodexJsonlOutput(res.stdout);
      const replyText = fileReply || parsed.lastAgentText;

      if (res.aborted) {
        throw new Error('Codex 执行已被新消息或手动取消');
      }
      if (res.timedOut) {
        throw new Error(`Codex 执行超时（超过 ${agent.timeoutSeconds || 600} 秒）`);
      }
      if (res.code !== 0) {
        const errDetail = parsed.errors.join('; ') || res.stderr.trim() || res.stdout.trim() || `退出码 ${res.code}`;
        const loginHint = /login|auth|unauthorized|401|not logged in/i.test(errDetail)
          ? '\n提示：请在终端运行一次 `/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex login` 完成登录。'
          : '';
        const partialHint = replyText ? `\n（失败前已输出片段：${replyText.slice(0, 120)}）` : '';
        throw new Error(`Codex 执行失败：${errDetail.slice(0, 600)}${loginHint}${partialHint}`);
      }

      return {
        replyText: replyText || '（Codex 执行完成，但未返回文本内容）',
        sessionId: parsed.sessionId || resumeId || '',
        resumed: Boolean(resumeId),
      };
    } finally {
      try {
        if (fs.existsSync(outFile)) fs.unlinkSync(outFile);
      } catch {
        // ignore cleanup errors
      }
    }
  };

  if (sessionId) {
    try {
      return await invokeOnce(prompt, sessionId);
    } catch (err) {
      // Never replay writable turns; for read-only only fallback when session/thread itself is missing.
      const isReadOnly = agent.sandbox === 'read-only';
      const isMissingSession = /not found|no such|invalid session|unknown thread|conversation.*not exist/i.test(
        String(err?.message || ''),
      );
      if (signal?.aborted || !isReadOnly || !isMissingSession) throw err;
      const fallbackPrompt = buildFallbackPromptWithHistory(prompt, priorThread);
      return await invokeOnce(fallbackPrompt, '');
    }
  }

  return await invokeOnce(prompt, '');
}

export async function runGenericCliAgent(
  agent,
  { prompt, sessionId = '', priorThread = null, signal },
  { spawnImpl = spawn } = {},
) {
  const effectivePrompt = sessionId && agent.resumeArgs
    ? prompt
    : buildFallbackPromptWithHistory(prompt, priorThread);
  const template = sessionId && agent.resumeArgs ? agent.resumeArgs : agent.args;
  const args = template.map((arg) =>
    String(arg)
      .replaceAll('{prompt}', effectivePrompt)
      .replaceAll('{sessionId}', sessionId || ''),
  );

  const res = await spawnCollect(agent.command, args, {
    cwd: agent.cwd,
    env: agent.env,
    timeoutMs: (agent.timeoutSeconds || 600) * 1000,
    signal,
    spawnImpl,
  });

  if (res.aborted) throw new Error(`${agent.label} 执行已取消`);
  if (res.timedOut) throw new Error(`${agent.label} 执行超时`);
  if (res.code !== 0 && !res.stdout.trim()) {
    throw new Error(`${agent.label} 执行失败 (code=${res.code}): ${(res.stderr || '').trim().slice(0, 500)}`);
  }

  let replyText = res.stdout.trim();
  let nextSessionId = sessionId;
  if (agent.jsonOutputField || agent.sessionIdField) {
    try {
      const parsed = JSON.parse(replyText);
      if (agent.jsonOutputField && parsed[agent.jsonOutputField] !== undefined) {
        replyText = String(parsed[agent.jsonOutputField]).trim();
      }
      if (agent.sessionIdField && parsed[agent.sessionIdField]) {
        nextSessionId = String(parsed[agent.sessionIdField]).trim();
      }
    } catch {
      // Keep raw stdout if not valid JSON
    }
  }

  return {
    replyText: replyText || `（${agent.label} 执行完成，无文本输出）`,
    sessionId: nextSessionId,
    resumed: Boolean(sessionId && agent.resumeArgs),
  };
}

export async function runOpenAiHttpAgent(
  agent,
  { prompt, priorThread = null, signal },
  { fetchImpl = fetch } = {},
) {
  if (!agent.endpoint) {
    throw new Error(`${agent.label} 未配置 endpoint`);
  }

  const messages = [];
  if (agent.systemPrompt) {
    messages.push({ role: 'system', content: agent.systemPrompt });
  }
  for (const turn of Array.isArray(priorThread?.turns) ? priorThread.turns : []) {
    if (turn.userText) messages.push({ role: 'user', content: turn.userText });
    if (turn.assistantText) messages.push({ role: 'assistant', content: turn.assistantText });
  }
  messages.push({ role: 'user', content: prompt });

  const headers = { 'Content-Type': 'application/json' };
  if (agent.apiKey) {
    headers.Authorization = `Bearer ${agent.apiKey}`;
  }

  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), (agent.timeoutSeconds || 180) * 1000);
  const onParentAbort = () => timeoutController.abort();
  signal?.addEventListener('abort', onParentAbort, { once: true });

  try {
    const resp = await fetchImpl(agent.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: agent.model || undefined,
        messages,
      }),
      signal: timeoutController.signal,
    });
    const raw = await resp.text();
    let data = null;
    try {
      data = raw ? JSON.parse(raw) : null;
    } catch {
      data = { raw };
    }
    if (!resp.ok) {
      throw new Error(`${agent.label} HTTP ${resp.status}: ${(data?.error?.message || raw || resp.statusText).slice(0, 400)}`);
    }
    const content =
      data?.choices?.[0]?.message?.content ||
      data?.message?.content ||
      data?.reply ||
      data?.text ||
      '';
    return {
      replyText: String(content || '').trim() || `（${agent.label} 返回为空）`,
      sessionId: priorThread?.agentSessionId || `http_${Date.now()}`,
      resumed: Boolean(priorThread?.turns?.length),
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onParentAbort);
  }
}

export async function runExternalAgent(agent, params, deps = {}) {
  if (agent.type === 'codex') {
    return runCodexAgent(agent, params, deps);
  }
  if (agent.type === 'acp') {
    return runAgyAcpAgent(agent, params, deps);
  }
  if (agent.type === 'openai-http') {
    return runOpenAiHttpAgent(agent, params, deps);
  }
  if (agent.type === 'cli') {
    return runGenericCliAgent(agent, params, deps);
  }
  throw new Error(`不支持的 Agent 类型: ${agent.type}`);
}

export { disposeAllAcpClients };
