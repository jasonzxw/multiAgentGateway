import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import {
  BUNDLED_CHATGPT_CODEX_BIN,
  CodexAppServerClient,
  buildAgentRegistry,
  buildCodexAppServerThreadName,
  buildCodexArgs,
  buildCodexTurnInput,
  collectNewGeneratedImages,
  extractLocalImagesFromPrompt,
  formatAgentsListText,
  parseCodexJsonlOutput,
  runCodexAppServerAgent,
  runOpenAiHttpAgent,
  snapshotDirectoryFiles,
} from '../src/agents.js';
import { parseUserCommand } from '../src/message.js';
import { SessionStore } from '../src/session.js';
import { dispatchChannelMessage } from '../src/dispatcher.js';

function createTestRegistry() {
  return buildAgentRegistry(
    {
      defaultAgent: 'antigravity',
      providers: {
        codex: {
          sandbox: 'workspace-write',
        },
        ollama: {
          type: 'openai-http',
          label: 'Local Ollama',
          endpoint: 'http://127.0.0.1:11434/v1/chat/completions',
          model: 'qwen2.5-coder',
          aliases: ['ollama', 'local'],
        },
      },
    },
    {
      workspaceDir: '/tmp/workspace',
      existsFn: (p) => p === BUNDLED_CHATGPT_CODEX_BIN,
      findInPathFn: () => '',
    },
  );
}

test('buildAgentRegistry sets antigravity as default and auto-detects bundled ChatGPT codex CLI', () => {
  const reg = createTestRegistry();
  assert.equal(reg.defaultAgent, 'antigravity');
  assert.equal(reg.providers.antigravity.available, true);
  assert.equal(reg.providers.codex.available, true);
  assert.equal(reg.providers.codex.bin, BUNDLED_CHATGPT_CODEX_BIN);
  assert.equal(reg.providers.codex.sandbox, 'workspace-write');
  assert.equal(reg.aliasToId.gpt, 'codex');
  assert.equal(reg.aliasToId.chatgpt, 'codex');
  assert.equal(reg.aliasToId.codex, 'codex');
  assert.equal(reg.aliasToId.ollama, 'ollama');
  assert.equal(reg.aliasToId.local, 'ollama');
});

test('parseUserCommand parses /agents, /use, /<alias>, /agent, and /new cleanly', () => {
  const reg = createTestRegistry();

  assert.equal(parseUserCommand('/agents', reg).action, 'list_agents');
  assert.equal(parseUserCommand('/agent', reg).action, 'list_agents');

  const useGpt = parseUserCommand('/use gpt', reg);
  assert.equal(useGpt.action, 'use_agent');
  assert.equal(useGpt.agent, 'codex');

  const bareGpt = parseUserCommand('/gpt', reg);
  assert.equal(bareGpt.action, 'use_agent');
  assert.equal(bareGpt.agent, 'codex');

  const directGpt = parseUserCommand('/gpt 帮我检查这个单测', reg);
  assert.equal(directGpt.action, 'message');
  assert.equal(directGpt.agent, 'codex');
  assert.equal(directGpt.text, '帮我检查这个单测');

  const explicitAgent = parseUserCommand('/agent ollama 总结这段日志', reg);
  assert.equal(explicitAgent.action, 'message');
  assert.equal(explicitAgent.agent, 'ollama');
  assert.equal(explicitAgent.text, '总结这段日志');

  const reset = parseUserCommand('/new', reg);
  assert.equal(reset.action, 'message');
  assert.equal(reset.forceNew, true);
  assert.equal(reset.text, '');

  const normal = parseUserCommand('发一遍 81 环境', reg);
  assert.equal(normal.action, 'message');
  assert.equal(normal.agent, '');
  assert.equal(normal.text, '发一遍 81 环境');
});

test('buildCodexArgs omits -C and -s on resume and includes them on fresh exec', () => {
  const fresh = buildCodexArgs({
    prompt: 'hello',
    cwd: '/work/proj',
    sandbox: 'workspace-write',
    outputFile: '/tmp/out.txt',
  });
  assert.deepEqual(fresh, [
    'exec',
    '--skip-git-repo-check',
    '--json',
    '-C',
    '/work/proj',
    '-s',
    'workspace-write',
    '-o',
    '/tmp/out.txt',
    'hello',
  ]);

  const resumed = buildCodexArgs({
    prompt: 'follow up',
    sessionId: 'uuid-1234',
    cwd: '/work/proj',
    sandbox: 'workspace-write',
    outputFile: '/tmp/out.txt',
  });
  assert.deepEqual(resumed, [
    'exec',
    'resume',
    'uuid-1234',
    '--skip-git-repo-check',
    '--json',
    '-o',
    '/tmp/out.txt',
    'follow up',
  ]);
});

test('parseCodexJsonlOutput skips warning lines and extracts thread_id and agent_message', () => {
  const sample = [
    'WARNING: proceeding, even though we could not create PATH aliases: File exists (os error 17)',
    JSON.stringify({ type: 'thread.started', thread_id: '0195a000-1111-2222-3333-444455556666' }),
    JSON.stringify({
      type: 'item.completed',
      item: { type: 'agent_message', text: '已完成分析，问题在 config.js 第 12 行。' },
    }),
  ].join('\n');

  const parsed = parseCodexJsonlOutput(sample);
  assert.equal(parsed.sessionId, '0195a000-1111-2222-3333-444455556666');
  assert.equal(parsed.lastAgentText, '已完成分析，问题在 config.js 第 12 行。');
  assert.deepEqual(parsed.errors, []);
});

test('dispatchChannelMessage defaults to antigravity, routes /gpt to codex with session resume, and /new resets back to antigravity', async () => {
  const sessions = new SessionStore({
    filePath: path.join(os.tmpdir(), `bridge-agents-test-${Date.now()}.json`),
  });
  const activeWatchers = new Map();
  const replies = [];
  const codexCalls = [];
  const antigravityCalls = [];
  const config = {
    workspaceDir: '/tmp/workspace',
    projectId: 'proj-1',
    model: 'flash',
    replyScriptPath: '',
    stallAlertSeconds: 60,
    lsAddress: '127.0.0.1:1234',
    csrfToken: 'csrf',
    agents: createTestRegistry(),
  };

  const replyFn = async (text, opts = {}) => {
    replies.push({ text, opts });
    return `bot_msg_${replies.length}`;
  };

  const deps = {
    createConversationFn: async (payload) => {
      antigravityCalls.push(payload.title);
      return { conversation: { id: 'ag-conv-1' } };
    },
    monitorFn: async () => {},
    runExternalAgentFn: async (agent, params) => {
      codexCalls.push({ agentId: agent.id, prompt: params.prompt, sessionId: params.sessionId });
      return {
        replyText: `Codex reply to: ${params.prompt}`,
        sessionId: params.sessionId || 'codex-uuid-999',
        resumed: Boolean(params.sessionId),
      };
    },
  };

  // 1. Default message goes to Antigravity
  const r1 = await dispatchChannelMessage({
    channel: 'feishu',
    chatKey: 'feishu:chat1',
    messageKey: 'm1',
    rawChatId: 'chat1',
    rawMessageId: 'm1',
    senderId: 'ou_1',
    text: '查一下 git status',
    replyFn,
    config,
    sessions,
    activeWatchers,
    deps,
  });
  assert.equal(r1.agent, 'antigravity');
  assert.equal(antigravityCalls.length, 1);

  // 2. /gpt routes to codex on a clean thread
  const r2 = await dispatchChannelMessage({
    channel: 'feishu',
    chatKey: 'feishu:chat1',
    messageKey: 'm2',
    rawChatId: 'chat1',
    rawMessageId: 'm2',
    senderId: 'ou_1',
    text: '/gpt 解释一下这段代码',
    replyFn,
    config,
    sessions,
    activeWatchers,
    deps,
  });
  assert.equal(r2.agent, 'codex');
  await r2.completionPromise;
  assert.equal(codexCalls.length, 1);
  assert.equal(codexCalls[0].sessionId, '');

  // 3. Plain follow-up within 15 min stays on codex and resumes codex-uuid-999
  const r3 = await dispatchChannelMessage({
    channel: 'feishu',
    chatKey: 'feishu:chat1',
    messageKey: 'm3',
    rawChatId: 'chat1',
    rawMessageId: 'm3',
    senderId: 'ou_1',
    text: '继续优化它',
    replyFn,
    config,
    sessions,
    activeWatchers,
    deps,
  });
  assert.equal(r3.agent, 'codex');
  await r3.completionPromise;
  assert.equal(codexCalls.length, 2);
  assert.equal(codexCalls[1].sessionId, 'codex-uuid-999');
  assert.equal(codexCalls[1].prompt, '继续优化它');

  // 4. /use codex + /agents + /new restores antigravity
  const rUse = await dispatchChannelMessage({
    channel: 'weixin',
    chatKey: 'weixin:chat2',
    messageKey: 'm4',
    rawChatId: 'chat2',
    rawMessageId: 'm4',
    senderId: 'wx_1',
    text: '/use gpt',
    replyFn,
    config,
    sessions,
    activeWatchers,
    deps,
  });
  assert.equal(rUse.status, 'agent_switched');
  assert.equal(rUse.agent, 'codex');

  const rList = await dispatchChannelMessage({
    channel: 'weixin',
    chatKey: 'weixin:chat2',
    messageKey: 'm5',
    rawChatId: 'chat2',
    rawMessageId: 'm5',
    senderId: 'wx_1',
    text: '/agents',
    replyFn,
    config,
    sessions,
    activeWatchers,
    deps,
  });
  assert.equal(rList.status, 'agents_listed');
  assert.equal(rList.activeAgent, 'codex');

  const rReset = await dispatchChannelMessage({
    channel: 'weixin',
    chatKey: 'weixin:chat2',
    messageKey: 'm6',
    rawChatId: 'chat2',
    rawMessageId: 'm6',
    senderId: 'wx_1',
    text: '/new',
    replyFn,
    config,
    sessions,
    activeWatchers,
    deps,
  });
  assert.equal(rReset.status, 'reset');
  assert.equal(sessions.getChatAgent('weixin:chat2'), '');

  // After /new, next message goes back to Antigravity
  const rAfterReset = await dispatchChannelMessage({
    channel: 'weixin',
    chatKey: 'weixin:chat2',
    messageKey: 'm7',
    rawChatId: 'chat2',
    rawMessageId: 'm7',
    senderId: 'wx_1',
    text: '回到默认试试',
    replyFn,
    config,
    sessions,
    activeWatchers,
    deps,
  });
  assert.equal(rAfterReset.agent, 'antigravity');
  assert.equal(antigravityCalls.length, 2);
});

test('runOpenAiHttpAgent sends prior turns and returns assistant content', async () => {
  const reg = createTestRegistry();
  let sentBody = null;
  const res = await runOpenAiHttpAgent(
    reg.providers.ollama,
    {
      prompt: '第二问',
      priorThread: {
        turns: [{ userText: '第一问', assistantText: '第一答' }],
      },
    },
    {
      fetchImpl: async (_url, init) => {
        sentBody = JSON.parse(init.body);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ choices: [{ message: { content: '第二答' } }] }),
        };
      },
    },
  );
  assert.equal(res.replyText, '第二答');
  assert.equal(sentBody.model, 'qwen2.5-coder');
  assert.deepEqual(sentBody.messages, [
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: '第一答' },
    { role: 'user', content: '第二问' },
  ]);
  assert.match(formatAgentsListText(reg, 'codex'), /ChatGPT \/ Codex/);
});

test('extractLocalImagesFromPrompt and buildCodexTurnInput attach WeChat images as native localImage inputs', () => {
  const prompt = [
    '【用户通过微信发送了以下本地附件】',
    '- 图片：screenshot.png (120 KB)',
    '  本地路径: /tmp/workspace/data/inbox/weixin/screenshot.png',
    '帮我看看这个报错截图',
  ].join('\n');

  const imgs = extractLocalImagesFromPrompt(prompt, {
    existsFn: (p) => p.endsWith('screenshot.png'),
  });
  assert.deepEqual(imgs, [
    '/tmp/workspace/data/inbox/weixin/screenshot.png',
  ]);

  const input = buildCodexTurnInput(prompt, {
    existsFn: (p) => p.endsWith('screenshot.png'),
  });
  assert.equal(input.length, 2);
  assert.equal(input[0].type, 'text');
  assert.deepEqual(input[1], {
    type: 'localImage',
    path: '/tmp/workspace/data/inbox/weixin/screenshot.png',
  });

  assert.equal(buildCodexAppServerThreadName(prompt, 'weixin'), '微信: - 图片：screenshot.png (120 KB)');
});

test('runCodexAppServerAgent performs initialize -> thread/start -> thread/name/set -> turn/start and resume cleanly', async () => {
  const calls = [];
  const createMockSpawn = () => (_cmd, _args) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      setImmediate(() => child.emit('close', 0));
    };

    let buf = '';
    child.stdin.on('data', (chunk) => {
      buf += String(chunk);
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const raw of lines) {
        if (!raw.trim()) continue;
        const msg = JSON.parse(raw);
        calls.push(msg);
        if (msg.method === 'initialize') {
          child.stdout.write(`${JSON.stringify({ id: msg.id, result: { userAgent: 'codex-test' } })}\n`);
        } else if (msg.method === 'thread/start') {
          child.stdout.write(
            `${JSON.stringify({ id: msg.id, result: { thread: { id: 'thread-desktop-1', source: 'vscode' } } })}\n`,
          );
        } else if (msg.method === 'thread/resume') {
          child.stdout.write(
            `${JSON.stringify({ id: msg.id, result: { thread: { id: msg.params.threadId, source: 'vscode' } } })}\n`,
          );
        } else if (msg.method === 'thread/name/set') {
          child.stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
        } else if (msg.method === 'turn/start') {
          child.stdout.write(`${JSON.stringify({ id: msg.id, result: { turn: { id: 'turn-1' } } })}\n`);
          child.stdout.write(
            `${JSON.stringify({
              method: 'item/completed',
              params: {
                threadId: msg.params.threadId,
                turnId: 'turn-1',
                item: { id: 'item-1', type: 'agentMessage', text: '桌面端可见的 Codex 回复！' },
              },
            })}\n`,
          );
          child.stdout.write(
            `${JSON.stringify({
              method: 'turn/completed',
              params: {
                threadId: msg.params.threadId,
                turn: { id: 'turn-1', status: 'completed', items: [] },
              },
            })}\n`,
          );
        }
      }
    });
    return child;
  };

  const agent = {
    id: 'codex',
    bin: BUNDLED_CHATGPT_CODEX_BIN,
    cwd: '/tmp/workspace',
    sandbox: 'workspace-write',
    timeoutSeconds: 30,
  };

  const r1 = await runCodexAppServerAgent(
    agent,
    { prompt: '你好 Codex', channel: 'weixin' },
    { spawnImpl: createMockSpawn(), existsFn: () => false },
  );
  assert.equal(r1.sessionId, 'thread-desktop-1');
  assert.equal(r1.replyText, '桌面端可见的 Codex 回复！');
  assert.equal(r1.resumed, false);
  assert.ok(calls.some((c) => c.method === 'thread/start' && c.params.ephemeral === false));
  assert.ok(calls.some((c) => c.method === 'thread/name/set' && c.params.name === '微信: 你好 Codex'));

  const r2 = await runCodexAppServerAgent(
    agent,
    { prompt: '继续上一轮', sessionId: 'thread-desktop-1', channel: 'weixin' },
    { spawnImpl: createMockSpawn(), existsFn: () => false },
  );
  assert.equal(r2.sessionId, 'thread-desktop-1');
  assert.equal(r2.resumed, true);
  assert.ok(calls.some((c) => c.method === 'thread/resume' && c.params.threadId === 'thread-desktop-1'));
});

test('CodexAppServerClient keeps thread loaded in-memory across turns and collects newly generated images', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-gen-img-'));
  const calls = [];
  let turnCounter = 0;

  const mockSpawn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.exitCode = null;
    child.kill = () => {
      child.killed = true;
      child.exitCode = 0;
      setImmediate(() => child.emit('close', 0));
    };

    let buf = '';
    child.stdin.on('data', (chunk) => {
      buf += String(chunk);
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const raw of lines) {
        if (!raw.trim()) continue;
        const msg = JSON.parse(raw);
        calls.push(msg);
        if (msg.method === 'initialize') {
          child.stdout.write(`${JSON.stringify({ id: msg.id, result: { userAgent: 'codex-test' } })}\n`);
        } else if (msg.method === 'thread/start') {
          child.stdout.write(
            `${JSON.stringify({ id: msg.id, result: { thread: { id: 'thread-persist-1', source: 'vscode' } } })}\n`,
          );
        } else if (msg.method === 'thread/name/set' || msg.method === 'thread/unsubscribe') {
          child.stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
        } else if (msg.method === 'turn/start') {
          turnCounter += 1;
          const turnId = `turn-${turnCounter}`;
          if (turnCounter === 2) {
            const imgDir = path.join(tmpRoot, msg.params.threadId);
            fs.mkdirSync(imgDir, { recursive: true });
            fs.writeFileSync(path.join(imgDir, 'cat.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
          }
          child.stdout.write(`${JSON.stringify({ id: msg.id, result: { turn: { id: turnId } } })}\n`);
          child.stdout.write(
            `${JSON.stringify({
              method: 'item/completed',
              params: {
                threadId: msg.params.threadId,
                turnId,
                item: { id: `item-${turnCounter}`, type: 'agentMessage', text: `第 ${turnCounter} 轮完成` },
              },
            })}\n`,
          );
          child.stdout.write(
            `${JSON.stringify({
              method: 'turn/completed',
              params: {
                threadId: msg.params.threadId,
                turn: { id: turnId, status: 'completed', items: [] },
              },
            })}\n`,
          );
        }
      }
    });
    return child;
  };

  const client = new CodexAppServerClient({
    bin: BUNDLED_CHATGPT_CODEX_BIN,
    cwd: '/tmp/workspace',
    spawnImpl: mockSpawn,
    idleUnsubscribeMs: 0,
  });

  const agent = {
    id: 'codex',
    bin: BUNDLED_CHATGPT_CODEX_BIN,
    cwd: '/tmp/workspace',
    sandbox: 'workspace-write',
    timeoutSeconds: 30,
  };

  try {
    const t1 = await runCodexAppServerAgent(
      agent,
      { prompt: '第一轮', channel: 'weixin' },
      { client, existsFn: () => false, generatedImagesRoot: tmpRoot },
    );
    assert.equal(t1.sessionId, 'thread-persist-1');
    assert.deepEqual(t1.generatedFiles, []);

    const t2 = await runCodexAppServerAgent(
      agent,
      { prompt: '画一只小猫', sessionId: t1.sessionId, channel: 'weixin' },
      { client, existsFn: () => false, generatedImagesRoot: tmpRoot },
    );
    assert.equal(t2.sessionId, 'thread-persist-1');
    assert.equal(t2.resumed, true);
    assert.deepEqual(t2.generatedFiles, [path.join(tmpRoot, 'thread-persist-1', 'cat.png')]);

    // Verify only ONE initialize, ONE thread/start, ZERO thread/resume (stayed in-place in memory!)
    assert.equal(calls.filter((c) => c.method === 'initialize').length, 1);
    assert.equal(calls.filter((c) => c.method === 'thread/start').length, 1);
    assert.equal(calls.filter((c) => c.method === 'thread/resume').length, 0);
    assert.equal(calls.filter((c) => c.method === 'turn/start').length, 2);

    // Ensure snapshot diff helper ignores already-existing images on subsequent turns
    const snap = snapshotDirectoryFiles(path.join(tmpRoot, 'thread-persist-1'));
    assert.deepEqual(collectNewGeneratedImages('thread-persist-1', snap, { generatedImagesRoot: tmpRoot }), []);
  } finally {
    client.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
