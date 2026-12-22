import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startProbe } from '../probe/antigravity-probe.mjs';
import { resolveAntigravityRuntime } from '../src/runtime.js';
import { createConversation, sendMessageToConversation } from '../src/antigravity.js';
import { dispatchChannelMessage } from '../src/dispatcher.js';
import { SessionStore } from '../src/session.js';
import { buildAgentRegistry, BUNDLED_CHATGPT_CODEX_BIN } from '../src/agents.js';

test('antigravity-probe publishes online runtime file (chmod 600), relays /send-message over Unix socket, and cleans up on stop', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-probe-test-'));
  const runtimePath = path.join(tmpDir, 'antigravity-runtime.json');
  const socketPath = path.join(tmpDir, 'probe.sock');
  const seenCalls = [];
  let probe = null;
  try {
    probe = startProbe({
      runtimePath,
      socketPath,
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:54321',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf_probe_token_1',
        ANTIGRAVITY_SIDECAR_MARKER: 'genuine-sidecar',
      },
      heartbeatMs: 60_000,
      pid: process.pid,
      execFileImpl: async (bin, args, opts) => {
        seenCalls.push({ bin, args, marker: opts.env?.ANTIGRAVITY_SIDECAR_MARKER });
        return { stdout: 'relayed ok', stderr: '' };
      },
      log: () => {},
    });

    // Wait briefly for Unix socket bind
    await new Promise((r) => setTimeout(r, 30));

    const online = resolveAntigravityRuntime({ runtimePath });
    assert.equal(online.online, true);
    assert.equal(online.source, 'probe');
    assert.equal(online.lsAddress, '127.0.0.1:54321');
    assert.equal(online.csrfToken, 'csrf_probe_token_1');
    assert.equal(online.socketPath, socketPath);
    assert.equal(online.pid, process.pid);

    const mode = fs.statSync(runtimePath).mode & 0o777;
    assert.equal(mode, 0o600);
    const sockMode = fs.statSync(socketPath).mode & 0o777;
    assert.equal(sockMode, 0o600);

    // Relay sendMessageToConversation over the probe Unix socket!
    const relayRes = await sendMessageToConversation(
      { conversationId: 'conv-42', content: '确认继续', model: 'flash' },
      { runtimePath },
    );
    assert.equal(relayRes.ok, true);
    assert.equal(relayRes.stdout, 'relayed ok');
    assert.equal(seenCalls.length, 1);
    assert.deepEqual(seenCalls[0].args, ['send-message', '--as-user', '--model=flash', 'conv-42', '确认继续']);
    assert.equal(seenCalls[0].marker, 'genuine-sidecar');

    probe.stop('test');
    probe = null;
    const offline = resolveAntigravityRuntime({ runtimePath, env: {} });
    assert.equal(offline.online, false);
    assert.equal(offline.reason, 'probe_offline');
    assert.equal(fs.existsSync(socketPath), false);
  } finally {
    if (probe) probe.stop('cleanup');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveAntigravityRuntime rejects stale heartbeats and dead probe PIDs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-runtime-stale-'));
  const runtimePath = path.join(tmpDir, 'antigravity-runtime.json');
  try {
    fs.writeFileSync(
      runtimePath,
      JSON.stringify({
        status: 'online',
        pid: 999999,
        lsAddress: '127.0.0.1:11111',
        csrfToken: 'tok',
        updatedAt: 1000,
      }),
    );

    const dead = resolveAntigravityRuntime({
      runtimePath,
      env: {},
      nowFn: () => 2000,
      isPidAliveFn: () => false,
    });
    assert.equal(dead.online, false);
    assert.equal(dead.reason, 'probe_pid_dead');

    const stale = resolveAntigravityRuntime({
      runtimePath,
      env: {},
      nowFn: () => 200_000,
      staleMs: 90_000,
      isPidAliveFn: () => true,
    });
    assert.equal(stale.online, false);
    assert.equal(stale.reason, 'probe_heartbeat_stale');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('antigravity client dynamically injects probe credentials into HTTP and agentapi env', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-client-probe-'));
  const runtimePath = path.join(tmpDir, 'antigravity-runtime.json');
  const probe = startProbe({
    runtimePath,
    socketPath: '',
    env: {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:61234',
      ANTIGRAVITY_CSRF_TOKEN: 'csrf_dynamic_xyz',
    },
    heartbeatMs: 60_000,
    pid: process.pid,
    log: () => {},
  });

  try {
    let seenUrl = '';
    let seenCsrf = '';
    await createConversation(
      { title: 'test', prompt: [{ text: 'hi' }] },
      {
        runtimePath,
        fetchImpl: async (url, init) => {
          seenUrl = url;
          seenCsrf = init.headers['x-antigravity-csrf-token'];
          return { ok: true, status: 200, text: async () => JSON.stringify({ conversation: { id: 'c1' } }) };
        },
      },
    );
    assert.equal(seenUrl, 'http://127.0.0.1:61234/product.v1.ConversationService/CreateConversation');
    assert.equal(seenCsrf, 'csrf_dynamic_xyz');

    let injectedEnv = null;
    await sendMessageToConversation(
      { conversationId: 'c1', content: '确认' },
      {
        runtimePath,
        env: {},
        execFileImpl: async (_bin, _args, opts) => {
          injectedEnv = opts.env;
          return { stdout: 'ok', stderr: '' };
        },
      },
    );
    assert.equal(injectedEnv.ANTIGRAVITY_LS_ADDRESS, '127.0.0.1:61234');
    assert.equal(injectedEnv.ANTIGRAVITY_CSRF_TOKEN, 'csrf_dynamic_xyz');
  } finally {
    probe.stop('test');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('when Antigravity probe is offline, default message gives graceful tip while /gpt and /status keep working', async () => {
  const sessions = new SessionStore({
    filePath: path.join(os.tmpdir(), `gw-offline-test-${Date.now()}.json`),
  });
  const activeWatchers = new Map();
  const replies = [];
  const config = {
    workspaceDir: '/tmp/workspace',
    antigravityRuntimePath: '/tmp/nonexistent-probe-runtime.json',
    projectId: 'proj-1',
    model: 'flash',
    replyScriptPath: '',
    stallAlertSeconds: 60,
    lsAddress: '',
    csrfToken: '',
    agents: buildAgentRegistry(
      { defaultAgent: 'antigravity' },
      {
        workspaceDir: '/tmp/workspace',
        existsFn: (p) => p === BUNDLED_CHATGPT_CODEX_BIN,
        findInPathFn: () => '',
      },
    ),
  };

  const replyFn = async (text, opts = {}) => {
    replies.push({ text, opts });
    return `msg_${replies.length}`;
  };

  const offlineResolver = () => ({
    online: false,
    source: 'none',
    lsAddress: '',
    csrfToken: '',
    reason: 'probe_offline',
  });

  // 1. Default Antigravity message reports graceful offline message
  const r1 = await dispatchChannelMessage({
    channel: 'weixin',
    chatKey: 'wx:u1',
    messageKey: 'm1',
    rawChatId: 'u1',
    rawMessageId: 'm1',
    senderId: 'u1',
    text: '查一下状态',
    replyFn,
    config,
    sessions,
    activeWatchers,
    deps: { resolveRuntimeFn: offlineResolver },
  });
  assert.equal(r1.status, 'antigravity_offline');
  assert.match(replies[0].text, /Antigravity 客户端当前未运行/);
  assert.match(replies[0].text, /\/gpt/);

  // 2. /status works cleanly even when Antigravity is offline
  const r2 = await dispatchChannelMessage({
    channel: 'weixin',
    chatKey: 'wx:u1',
    messageKey: 'm2',
    rawChatId: 'u1',
    rawMessageId: 'm2',
    senderId: 'u1',
    text: '/status',
    replyFn,
    config,
    sessions,
    activeWatchers,
    deps: { resolveRuntimeFn: offlineResolver },
  });
  assert.equal(r2.status, 'status_reported');
  assert.equal(r2.antigravityOnline, false);
  assert.match(replies[1].text, /Multi-Agent Gateway 运行状态/);

  // 3. /gpt still works seamlessly when Antigravity is offline!
  const r3 = await dispatchChannelMessage({
    channel: 'weixin',
    chatKey: 'wx:u1',
    messageKey: 'm3',
    rawChatId: 'u1',
    rawMessageId: 'm3',
    senderId: 'u1',
    text: '/gpt 帮我写个脚本',
    replyFn,
    config,
    sessions,
    activeWatchers,
    deps: {
      resolveRuntimeFn: offlineResolver,
      runExternalAgentFn: async () => ({
        replyText: 'Codex 正常回复！',
        sessionId: 'codex-t1',
        resumed: false,
        generatedFiles: [],
      }),
    },
  });
  assert.equal(r3.status, 'dispatched');
  assert.equal(r3.agent, 'codex');
  await r3.completionPromise;
  assert.ok(replies.some((r) => r.text.includes('Codex 正常回复！')));
});
