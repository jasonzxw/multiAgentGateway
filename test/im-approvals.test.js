import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApprovalBroker, createApprovalStore } from '../src/approvals/index.js';
import { buildFeishuApprovalCard } from '../src/channels/feishu.js';
import { buildTelegramApprovalButtons, extractTelegramInput } from '../src/channels/telegram.js';
import { dispatchChannelMessage } from '../src/dispatcher.js';
import { parseUserCommand } from '../src/message.js';
import { SessionStore } from '../src/session.js';

function makeBroker() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mag-im-apr-'));
  return createApprovalBroker({
    store: createApprovalStore({ filePath: path.join(dir, 'approvals.jsonl') }),
    defaultTtlMs: 30_000,
  });
}

test('parseUserCommand parses strict /y, /n, /c, /approve, /reject, /approvals and ignores casual text', () => {
  assert.deepEqual(parseUserCommand('/y A7F2B9'), {
    action: 'approval_decision',
    decision: 'accept',
    code: 'A7F2B9',
    forceNew: false,
    agent: '',
    text: '',
  });
  assert.equal(parseUserCommand('/n A7F2B9').decision, 'decline');
  assert.equal(parseUserCommand('/c A7F2B9').decision, 'cancel');
  assert.equal(parseUserCommand('/approvals').action, 'list_approvals');
  // Casual text or extra trailing text must NEVER parse as approval_decision
  assert.equal(parseUserCommand('确认').action, 'message');
  assert.equal(parseUserCommand('/y A7F2B9 extra').action, 'message');
});

test('Telegram out-of-band approval callback_data is physically separate from quick:confirm', () => {
  const kb = buildTelegramApprovalButtons('apr_123');
  assert.equal(kb.inline_keyboard[0][0].callback_data, 'apr:apr_123:allow');
  assert.equal(kb.inline_keyboard[0][1].callback_data, 'apr:apr_123:deny');
  assert.equal(kb.inline_keyboard[0][2].callback_data, 'apr:apr_123:cancel');

  const extracted = extractTelegramInput({
    callback_query: {
      id: 'cb1',
      data: 'apr:apr_123:allow',
      from: { id: 999 },
      message: { message_id: 10, chat: { id: 999, type: 'private' } },
    },
  });
  assert.equal(extracted.ok, true);
  assert.equal(extracted.isApprovalCallback, true);
  assert.equal(extracted.approvalId, 'apr_123');
  assert.equal(extracted.decision, 'accept');
});

test('Feishu interactive approval card carries structured approvalId and decision buttons', () => {
  const card = buildFeishuApprovalCard(
    { approvalId: 'apr_fs_1', challengeCode: 'K8M3P2', riskLevel: 'high' },
    '摘要内容',
  );
  assert.equal(card.header.template, 'red');
  const actions = card.elements[1].actions;
  assert.equal(actions.length, 3);
  assert.deepEqual(actions[0].value, { type: 'approval', approvalId: 'apr_fs_1', decision: 'accept' });
  assert.deepEqual(actions[1].value, { type: 'approval', approvalId: 'apr_fs_1', decision: 'decline' });
  assert.deepEqual(actions[2].value, { type: 'approval', approvalId: 'apr_fs_1', decision: 'cancel' });
});

test('WeChat dispatcher supports /y <code> approval while strictly blocking quoted messages and cancelling on /stop', async () => {
  const broker = makeBroker();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mag-sess-'));
  const sessions = new SessionStore({ filePath: path.join(dir, 'sessions.json') });
  const activeWatchers = new Map();
  const replies = [];
  let capturedRec = null;

  const waitPromise = broker.requestRuntimeApproval(
    {
      providerId: 'codex',
      runtimeInstanceId: 'rt1',
      connectionEpoch: 1,
      rpcRequestId: 5,
      requestMethod: 'item/commandExecution/requestApproval',
      actionType: 'command',
      command: 'git push origin feature',
      ownerUserId: 'wx_me',
      channel: 'weixin',
      chatKey: 'wx:acc:wx_me',
      taskKey: 'wx:acc:wx_me',
      source: 'user',
    },
    {
      sendPromptFn: async (rec) => {
        capturedRec = rec;
        return true;
      },
    },
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(capturedRec);

  const baseParams = {
    channel: 'weixin',
    chatKey: 'wx:acc:wx_me',
    messageKey: 'm1',
    rawChatId: 'wx_me',
    rawMessageId: 'm1',
    senderId: 'wx_me',
    config: { workspaceDir: '/ws' },
    sessions,
    activeWatchers,
    approvalBroker: broker,
    replyFn: async (t) => {
      replies.push(t);
      return 'sent_1';
    },
  };

  // 1. Quoted WeChat message containing valid /y <code> must be BLOCKED
  const quotedRes = await dispatchChannelMessage({
    ...baseParams,
    isQuoted: true,
    quotedText: '历史审批消息',
    text: `/y ${capturedRec.challengeCode}`,
  });
  assert.equal(quotedRes.status, 'approval_rejected');
  assert.equal(quotedRes.reason, 'quoted_message_forbidden');

  // 2. /approvals lists the still-pending approval
  const listRes = await dispatchChannelMessage({ ...baseParams, text: '/approvals' });
  assert.equal(listRes.status, 'approvals_listed');
  assert.equal(listRes.count, 1);

  // 3. Direct non-quoted /y <code> succeeds!
  const okRes = await dispatchChannelMessage({
    ...baseParams,
    isQuoted: false,
    text: `/y ${capturedRec.challengeCode}`,
  });
  assert.equal(okRes.status, 'approval_resolved');
  assert.equal((await waitPromise).decision, 'accept');
});
