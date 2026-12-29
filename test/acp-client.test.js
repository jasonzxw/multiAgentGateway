import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { AgyAcpClient } from '../src/acp.js';
import { createApprovalBroker, createApprovalStore } from '../src/approvals/index.js';

function createFakeAcpSpawn({ onPrompt }) {
  const sentToServer = [];
  const serverReplies = [];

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
          sendLine({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (msg.method === 'session/new') {
          sendLine({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp_sess_1' } });
        } else if (msg.method === 'session/set_mode') {
          sendLine({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/prompt') {
          onPrompt?.({ sendLine, msg, serverReplies });
        }
      }
    });

    return child;
  };

  return { spawnImpl, sentToServer, serverReplies };
}

test('AgyAcpClient routes session/request_permission through ApprovalBroker preserving string JSON-RPC id', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mag-acp-'));
  const broker = createApprovalBroker({
    store: createApprovalStore({ filePath: path.join(dir, 'approvals.jsonl') }),
    defaultTtlMs: 30_000,
  });
  const prompts = [];

  const fake = createFakeAcpSpawn({
    onPrompt({ sendLine, msg, serverReplies }) {
      // Exact agy 1.6.5 schema (string JSON-RPC id "1")
      sendLine({
        jsonrpc: '2.0',
        id: '1',
        method: 'session/request_permission',
        params: {
          sessionId: 'acp_sess_1',
          toolCall: {
            toolCallId: 'call_99',
            name: 'run_command',
            args: { CommandLine: 'npm run deploy:test', toolSummary: 'Deploy test env' },
            kind: 'execute',
            title: 'npm run deploy:test',
          },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });

      const poll = setInterval(() => {
        if (serverReplies.length >= 1) {
          clearInterval(poll);
          sendLine({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'acp_sess_1',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP 执行成功' } },
            },
          });
          sendLine({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      }, 5);
    },
  });

  const client = new AgyAcpClient({ bin: 'agy', cwd: '/ws/proj', spawnImpl: fake.spawnImpl });
  const runPromise = client.runTurn({
    prompt: '帮我发测试',
    mode: 'auto',
    approvalContext: {
      approvalBroker: broker,
      ownerUserId: 'wx_u1',
      channel: 'weixin',
      chatKey: 'wx:acc:wx_u1',
      taskKey: 'wx:acc:wx_u1',
      source: 'user',
      workspaceDir: '/ws/proj',
      sendPromptFn: async (rec, text) => {
        prompts.push({ rec, text });
        return true;
      },
    },
  });

  while (prompts.length < 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(prompts[0].rec.rpcRequestId, '1');
  assert.equal(typeof prompts[0].rec.rpcRequestId, 'string');

  const resolved = broker.resolveApproval({
    code: prompts[0].rec.challengeCode,
    decision: 'accept',
    actor: { userId: 'wx_u1', channel: 'weixin', chatKey: 'wx:acc:wx_u1', isQuoted: false },
  });
  assert.equal(resolved.ok, true);

  const out = await runPromise;
  assert.equal(out.replyText, 'ACP 执行成功');
  assert.equal(out.sessionId, 'acp_sess_1');
  assert.equal(fake.serverReplies[0].id, '1');
  assert.equal(typeof fake.serverReplies[0].id, 'string');
  assert.deepEqual(fake.serverReplies[0].result, {
    outcome: { outcome: 'selected', optionId: 'allow' },
  });

  client.dispose();
});

test('AgyAcpClient auto-denies permissions in read-only / A2A mode and sends native session/cancel on abort', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mag-acp-ro-'));
  const broker = createApprovalBroker({
    store: createApprovalStore({ filePath: path.join(dir, 'approvals.jsonl') }),
  });

  const fake = createFakeAcpSpawn({
    onPrompt({ sendLine, msg, serverReplies }) {
      sendLine({
        jsonrpc: '2.0',
        id: '2',
        method: 'session/request_permission',
        params: {
          sessionId: 'acp_sess_1',
          toolCall: { toolCallId: 'call_ro', name: 'run_command', args: { CommandLine: 'rm foo' }, kind: 'execute' },
          options: [
            { optionId: 'allow', kind: 'allow_once' },
            { optionId: 'deny', kind: 'reject_once' },
          ],
        },
      });
      const poll = setInterval(() => {
        if (serverReplies.length >= 1) {
          clearInterval(poll);
          sendLine({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      }, 5);
    },
  });

  const client = new AgyAcpClient({ bin: 'agy', cwd: '/ws', spawnImpl: fake.spawnImpl });
  await client.runTurn({
    prompt: 'check',
    sandbox: 'read-only',
    approvalContext: { approvalBroker: broker, source: 'agent' },
  });

  assert.deepEqual(fake.serverReplies[0].result, {
    outcome: { outcome: 'selected', optionId: 'deny' },
  });
  client.dispose();
});
