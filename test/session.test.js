import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SessionStore } from '../src/session.js';
import { buildConversationPayload, parseUserCommand } from '../src/message.js';

test('parseUserCommand detects /new, /reset, /新对话 with or without text', () => {
  assert.deepEqual(parseUserCommand('确认'), { action: 'message', forceNew: false, agent: '', text: '确认' });
  assert.deepEqual(parseUserCommand('/new'), { action: 'message', forceNew: true, agent: '', text: '' });
  assert.deepEqual(parseUserCommand('/new 查一下195环境'), { action: 'message', forceNew: true, agent: '', text: '查一下195环境' });
  assert.deepEqual(parseUserCommand('/新对话 重来'), { action: 'message', forceNew: true, agent: '', text: '重来' });
});

test('SessionStore continues recent DM thread, expires after timeout, and honors quote-reply forever', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-session-test-'));
  const filePath = path.join(tmpDir, '.sessions.json');
  try {
    let fakeNow = 10_000;
    const store = new SessionStore({
      filePath,
      sessionTimeoutMs: 15 * 60 * 1000,
      nowFn: () => fakeNow,
    });

    const thread = store.recordUserTurn({
      chatId: 'oc_dm_1',
      userMessageId: 'om_user_1',
      conversationId: 'conv_1',
      userText: '绘图前端 release-test-81分支 发一遍81环境',
    });
    store.linkMessage('om_bot_reply_1', thread.id);
    store.recordAssistantReply({
      threadId: thread.id,
      conversationId: 'conv_1',
      userMessageId: 'om_user_1',
      assistantText: '已完成预检，请确认是否立即触发 test-81-绘图-前端 发版？',
    });

    // 1. Direct follow-up within 15 minutes resolves same thread
    fakeNow += 60_000;
    const resolvedDirect = store.resolveThread({ chatId: 'oc_dm_1' });
    assert.equal(resolvedDirect.id, thread.id);
    assert.equal(resolvedDirect.turns.length, 1);
    assert.match(resolvedDirect.turns[0].assistantText, /test-81-绘图-前端/);

    // 2. forceNew (/new) ignores prior thread
    assert.equal(store.resolveThread({ chatId: 'oc_dm_1', forceNew: true }), null);

    // 3. After timeout, direct message starts fresh, BUT quote-replying bot message still resolves!
    fakeNow += 20 * 60 * 1000;
    assert.equal(store.resolveThread({ chatId: 'oc_dm_1' }), null);
    const resolvedQuote = store.resolveThread({
      chatId: 'oc_dm_1',
      parentId: 'om_bot_reply_1',
    });
    assert.equal(resolvedQuote.id, thread.id);

    // 4. Reload from disk preserves thread & links
    const reloaded = new SessionStore({
      filePath,
      sessionTimeoutMs: 15 * 60 * 1000,
      nowFn: () => fakeNow,
    });
    assert.equal(reloaded.resolveThread({ chatId: 'oc_dm_1', parentId: 'om_bot_reply_1' }).id, thread.id);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildConversationPayload injects prior turns clearly when continuing a thread', () => {
  const payload = buildConversationPayload({
    text: '确认',
    chatId: 'oc_dm_1',
    messageId: 'om_user_2',
    openId: 'ou_me',
    projectId: 'proj-1',
    model: 'flash',
    replyScriptPath: '/abs/reply.mjs',
    priorThread: {
      id: 'om_user_1',
      lastConversationId: 'conv_prev_1',
      turns: [
        {
          userText: '绘图前端 release-test-81分支 发一遍81环境',
          assistantText: '已完成预检，请确认是否立即执行触发 test-81-绘图-前端 发版？',
        },
      ],
    },
  });

  assert.equal(payload.title, '飞书(续): 确认');
  assert.match(payload.prompt[0].text, /延续上一个飞书对话（上轮对话 ID: conv_prev_1）/);
  assert.match(payload.prompt[0].text, /test-81-绘图-前端/);
  assert.match(payload.prompt[0].text, /【用户最新回复】\n\n确认/);
});
