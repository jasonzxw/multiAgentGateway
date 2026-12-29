import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { CodexAppServerClient } from '../src/agents.js';
import { APPROVAL_STATUS, createApprovalBroker, createApprovalStore } from '../src/approvals/index.js';

function createFakeCodexSpawn({ onTurnStart }) {
  const sentToServer = [];
  const serverReplies = [];
  let currentChild = null;

  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.exitCode = null;
    child.kill = () => {
      child.killed = true;
      child.exitCode = 0;
      child.emit('close', 0);
    };
    currentChild = child;

    const sendLine = (obj) => {
      child.stdout.write(`${JSON.stringify(obj)}\n`);
    };

    let buf = '';
    child.stdin.on('data', (chunk) => {
      buf += String(chunk);
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        sentToServer.push(msg);

        if (msg.id !== undefined && !msg.method) {
          serverReplies.push(msg);
          continue;
        }
        if (msg.method === 'initialize') {
          sendLine({ id: msg.id, result: { userAgent: 'fake-codex' } });
        } else if (msg.method === 'thread/start') {
          sendLine({ id: msg.id, result: { thread: { id: 'thr_1' } } });
        } else if (msg.method === 'thread/name/set') {
          sendLine({ id: msg.id, result: {} });
        } else if (msg.method === 'turn/start') {
          sendLine({ id: msg.id, result: { turn: { id: 'turn_1' } } });
          onTurnStart?.({ sendLine, msg, child, serverReplies });
        }
      }
    });

    return child;
  };

  return { spawnImpl, sentToServer, serverReplies, getChild: () => currentChild };
}

test('CodexAppServerClient negotiates on-request approvalPolicy, routes server requests to ApprovalBroker, and preserves exact rpcRequestId types', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mag-cdx-apr-'));
  const store = createApprovalStore({ filePath: path.join(dir, 'approvals.jsonl') });
  const broker = createApprovalBroker({ store, defaultTtlMs: 30_000 });
  const prompts = [];

  const fake = createFakeCodexSpawn({
    onTurnStart({ sendLine, serverReplies }) {
      // Send a numeric-id command approval AND a string-id permissions approval concurrently
      sendLine({
        id: 101,
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId: 'thr_1',
          turnId: 'turn_1',
          itemId: 'item_cmd',
          command: 'npm publish --dry-run',
          cwd: '/ws/proj',
          reason: 'Verify package tarball',
          startedAtMs: Date.now(),
        },
      });
      sendLine({
        id: 'req-perm-2',
        method: 'item/permissions/requestApproval',
        params: {
          threadId: 'thr_1',
          turnId: 'turn_1',
          itemId: 'item_perm',
          cwd: '/ws/proj',
          permissions: { network: { enabled: true } },
          reason: 'Need registry access',
          startedAtMs: Date.now(),
        },
      });

      const poll = setInterval(() => {
        if (serverReplies.length >= 2) {
          clearInterval(poll);
          sendLine({
            method: 'item/completed',
            params: {
              threadId: 'thr_1',
              item: { type: 'agentMessage', text: 'Done after approvals!' },
            },
          });
          sendLine({
            method: 'turn/completed',
            params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed' } },
          });
        }
      }, 5);
    },
  });

  const client = new CodexAppServerClient({ bin: 'codex', cwd: '/ws/proj', spawnImpl: fake.spawnImpl, idleUnsubscribeMs: 0 });
  const turnPromise = client.runTurn({
    prompt: 'publish dry run',
    sandbox: 'workspace-write',
    approvalPolicy: 'on-request',
    approvalContext: {
      approvalBroker: broker,
      ownerUserId: 'u1',
      channel: 'weixin',
      chatKey: 'wx:acc:u1',
      taskKey: 'wx:acc:u1',
      source: 'user',
      workspaceDir: '/ws/proj',
      sendPromptFn: async (rec, text) => {
        prompts.push({ rec, text });
        return true;
      },
    },
  });

  // Wait for both approval prompts
  while (prompts.length < 2) {
    await new Promise((r) => setTimeout(r, 10));
  }

  // Resolve in reverse order: string-id permissions DECLINED, numeric-id command ACCEPTED
  const permPrompt = prompts.find((p) => p.rec.rpcRequestId === 'req-perm-2');
  const cmdPrompt = prompts.find((p) => p.rec.rpcRequestId === 101);
  assert.ok(permPrompt && cmdPrompt);

  assert.equal(
    broker.resolveApproval({
      code: permPrompt.rec.challengeCode,
      decision: 'decline',
      actor: { userId: 'u1', channel: 'weixin', chatKey: 'wx:acc:u1', isQuoted: false },
    }).ok,
    true,
  );
  assert.equal(
    broker.resolveApproval({
      code: cmdPrompt.rec.challengeCode,
      decision: 'accept',
      actor: { userId: 'u1', channel: 'weixin', chatKey: 'wx:acc:u1', isQuoted: false },
    }).ok,
    true,
  );

  const res = await turnPromise;
  assert.equal(res.replyText, 'Done after approvals!');

  const turnStartReq = fake.sentToServer.find((m) => m.method === 'turn/start');
  assert.equal(turnStartReq.params.approvalPolicy, 'on-request');

  const permReply = fake.serverReplies.find((r) => r.id === 'req-perm-2');
  const cmdReply = fake.serverReplies.find((r) => r.id === 101);
  assert.equal(typeof permReply.id, 'string');
  assert.deepEqual(permReply.result, { permissions: {}, scope: 'turn' });
  assert.equal(typeof cmdReply.id, 'number');
  assert.deepEqual(cmdReply.result, { decision: 'accept' });

  client.dispose();
});

test('CodexAppServerClient fails closed on unknown request types and invalidates pending approvals on stdio disconnect', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mag-cdx-fail-'));
  const store = createApprovalStore({ filePath: path.join(dir, 'approvals.jsonl') });
  const broker = createApprovalBroker({ store, defaultTtlMs: 30_000 });
  const prompts = [];

  const fake = createFakeCodexSpawn({
    onTurnStart({ sendLine, child }) {
      // Unknown method -> must immediately receive JSON-RPC error without prompting human
      sendLine({ id: 77, method: 'unknown/futureApprovalMethod', params: { threadId: 'thr_1' } });
      // Known method -> prompts human, then stdio crashes before click
      sendLine({
        id: 88,
        method: 'item/commandExecution/requestApproval',
        params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'item_crash', command: 'git push', cwd: '/ws', startedAtMs: Date.now() },
      });
      setTimeout(() => {
        child.emit('close', 1);
      }, 40);
    },
  });

  const client = new CodexAppServerClient({ bin: 'codex', cwd: '/ws', spawnImpl: fake.spawnImpl, idleUnsubscribeMs: 0 });
  await assert.rejects(
    () =>
      client.runTurn({
        prompt: 'push',
        sandbox: 'workspace-write',
        approvalPolicy: 'on-request',
        approvalContext: {
          approvalBroker: broker,
          ownerUserId: 'u1',
          channel: 'telegram',
          chatKey: 'tg:1',
          taskKey: 'tg:1',
          source: 'user',
          workspaceDir: '/ws',
          sendPromptFn: async (rec, text) => {
            prompts.push({ rec, text });
            return true;
          },
        },
      }),
    /已退出|codex/i,
  );

  const unknownErr = fake.serverReplies.find((r) => r.id === 77);
  assert.ok(unknownErr?.error);
  assert.equal(prompts.length, 1);
  assert.equal(store.get(prompts[0].rec.approvalId).status, APPROVAL_STATUS.DISCONNECTED_EXPIRED);
});
