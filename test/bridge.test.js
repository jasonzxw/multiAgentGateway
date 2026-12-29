import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MessageDeduplicator,
  buildConversationPayload,
  evaluateAccess,
  extractMessageText,
} from '../src/message.js';
import { createConversation, sendMessageToConversation } from '../src/antigravity.js';
import { createConfigReloader, normalizeOpenIds } from '../src/config.js';

test('evaluateAccess allows whitelisted private user DM', () => {
  const event = {
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
    message: { chat_type: 'p2p', chat_id: 'oc_1', message_id: 'om_1' },
  };
  const res = evaluateAccess(event, ['ou_owner_1']);
  assert.deepEqual(res, {
    allowed: true,
    openId: 'ou_owner_1',
    chatId: 'oc_1',
    messageId: 'om_1',
  });
});

test('evaluateAccess rejects group chats even from whitelisted user', () => {
  const event = {
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
    message: { chat_type: 'group', chat_id: 'oc_grp', message_id: 'om_2' },
  };
  const res = evaluateAccess(event, ['ou_owner_1']);
  assert.equal(res.allowed, false);
  assert.equal(res.reason, 'non_private_chat');
});

test('evaluateAccess fails closed when whitelist is empty and returns openId', () => {
  const event = {
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_first_user' } },
    message: { chat_type: 'p2p', chat_id: 'oc_1', message_id: 'om_3' },
  };
  const res = evaluateAccess(event, []);
  assert.equal(res.allowed, false);
  assert.equal(res.reason, 'whitelist_empty');
  assert.equal(res.openId, 'ou_first_user');
});

test('evaluateAccess rejects unauthorized private user and non-user senders', () => {
  const otherUser = {
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_stranger' } },
    message: { chat_type: 'p2p', chat_id: 'oc_2', message_id: 'om_4' },
  };
  assert.equal(evaluateAccess(otherUser, ['ou_owner_1']).reason, 'unauthorized_sender');

  const botSender = {
    sender: { sender_type: 'app', sender_id: { open_id: 'ou_owner_1' } },
    message: { chat_type: 'p2p', chat_id: 'oc_1', message_id: 'om_5' },
  };
  assert.equal(evaluateAccess(botSender, ['ou_owner_1']).reason, 'non_user_sender');
});

test('MessageDeduplicator deduplicates within TTL and expires after TTL', () => {
  const dedup = new MessageDeduplicator({ maxSize: 3, ttlMs: 1000 });
  assert.equal(dedup.hasOrAdd('om_1', 100), false);
  assert.equal(dedup.hasOrAdd('om_1', 500), true);
  assert.equal(dedup.hasOrAdd('om_1', 1200), false);
});

test('extractMessageText parses text, post, and rejects unsupported types', () => {
  assert.deepEqual(
    extractMessageText({ message_type: 'text', content: JSON.stringify({ text: '  帮我查一下195环境谁发的  ' }) }),
    { ok: true, text: '帮我查一下195环境谁发的' },
  );

  assert.deepEqual(
    extractMessageText({
      message_type: 'post',
      content: JSON.stringify({
        zh_cn: {
          title: '修复登录页',
          content: [[{ tag: 'text', text: '按钮点击没反应' }]],
        },
      }),
    }),
    { ok: true, text: '修复登录页\n按钮点击没反应' },
  );

  const imgRes = extractMessageText({ message_type: 'image', content: '{}' });
  assert.equal(imgRes.ok, false);
  assert.match(imgRes.reason, /image/);
});

test('buildConversationPayload constructs expected CreateConversation request', () => {
  const payload = buildConversationPayload({
    text: '检查 backend 目录 git status 并告诉我结果',
    chatId: 'oc_chat_1',
    messageId: 'om_msg_1',
    openId: 'ou_me',
    projectId: 'proj-123',
    model: 'flash',
    replyScriptPath: '/abs/reply.mjs',
  });

  assert.equal(payload.projectId, 'proj-123');
  assert.equal(payload.model, 'flash');
  assert.deepEqual(payload.tags, ['feishu']);
  assert.equal(payload.title, '飞书: 检查 backend 目录 git status 并告诉我结果');
  assert.match(payload.prompt[0].text, /message_id: om_msg_1/);
  assert.doesNotMatch(payload.prompt[0].text, /chat_id:/);
  assert.doesNotMatch(payload.prompt[0].text, /sender_id:/);
  assert.match(payload.prompt[0].text, /Sidecar 会在本轮对话结束后自动把你的最终回复发回飞书/);
  assert.match(payload.prompt[0].text, /\/abs\/reply\.mjs/);
});

test('buildConversationPayload hides routing IDs for weixin and telegram while keeping auto-reply guidance', () => {
  for (const [channel, label] of [
    ['weixin', '微信'],
    ['telegram', 'Telegram'],
  ]) {
    const payload = buildConversationPayload({
      text: '查一下状态',
      chatId: 'chat_123',
      messageId: 'msg_456',
      openId: 'user_789',
      projectId: 'proj-123',
      model: 'flash',
      replyScriptPath: '/abs/reply.mjs',
      channel,
    });

    const promptText = payload.prompt[0].text;
    assert.doesNotMatch(promptText, /message_id:/);
    assert.doesNotMatch(promptText, /chat_id:/);
    assert.doesNotMatch(promptText, /sender_id:/);
    assert.doesNotMatch(promptText, /msg_456|chat_123|user_789/);
    assert.doesNotMatch(promptText, /\/abs\/reply\.mjs/);
    assert.match(
      promptText,
      new RegExp(`Sidecar 会在本轮对话结束后自动把你的最终回复发回${label}`),
    );
  }
});

test('createConversation sends exact Connect headers and JSON body', async () => {
  let receivedHeaders = null;
  let receivedBody = null;
  let receivedUrl = null;

  const mockFetch = async (url, init) => {
    receivedUrl = url;
    receivedHeaders = init.headers;
    receivedBody = JSON.parse(init.body);
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => JSON.stringify({ conversation: { id: 'conv-abc-123' } }),
    };
  };

  const result = await createConversation(
    { title: '测试', prompt: [{ text: 'hello' }] },
    { lsAddress: '127.0.0.1:12345', csrfToken: 'test-csrf-token', fetchImpl: mockFetch },
  );

  assert.equal(result.conversation.id, 'conv-abc-123');
  assert.equal(receivedUrl, 'http://127.0.0.1:12345/product.v1.ConversationService/CreateConversation');
  assert.equal(receivedHeaders['Connect-Protocol-Version'], '1');
  assert.equal(receivedHeaders['x-antigravity-csrf-token'], 'test-csrf-token');
  assert.equal(receivedHeaders['Content-Type'], 'application/json');
  assert.deepEqual(receivedBody, { title: '测试', prompt: [{ text: 'hello' }] });
});

test('sendMessageToConversation calls agentapi send-message --as-user cleanly', async () => {
  let calledBin = '';
  let calledArgs = [];

  const mockExecFile = async (bin, args) => {
    calledBin = bin;
    calledArgs = args;
    return { stdout: 'Message sent', stderr: '' };
  };

  const res = await sendMessageToConversation(
    { conversationId: 'conv-existing-1', content: '确认', model: 'flash' },
    { agentApiBin: '/fake/agentapi', execFileImpl: mockExecFile },
  );

  assert.equal(res.ok, true);
  assert.equal(calledBin, '/fake/agentapi');
  assert.deepEqual(calledArgs, ['send-message', '--as-user', '--model=flash', 'conv-existing-1', '确认']);
});

test('createConfigReloader hot-reloads allowedOpenIds when file changes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-bridge-test-'));
  const cfgPath = path.join(tmpDir, '.feishu.local.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ appId: 'cli_a', appSecret: 'sec', allowedOpenIds: [] }));

  const getConfig = createConfigReloader({ configPath: cfgPath, env: {} });
  assert.deepEqual(getConfig().allowedOpenIds, []);

  // Update file with a newer mtime
  fs.writeFileSync(cfgPath, JSON.stringify({ appId: 'cli_a', appSecret: 'sec', allowedOpenIds: ['ou_123'] }));
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(cfgPath, future, future);

  assert.deepEqual(getConfig().allowedOpenIds, ['ou_123']);
  assert.deepEqual(normalizeOpenIds('ou_1, ou_2 '), ['ou_1', 'ou_2']);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
