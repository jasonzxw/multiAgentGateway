import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  TELEGRAM_QUICK_BUTTONS,
  evaluateTelegramAccess,
  extractTelegramInput,
  sendTelegramReply,
} from '../src/channels/telegram.js';
import { dispatchChannelMessage } from '../src/dispatcher.js';
import { SessionStore } from '../src/session.js';
import { loadConfig } from '../src/config.js';

test('evaluateTelegramAccess enforces private DM + numeric/string user_id whitelist', () => {
  const dmUpdate = {
    update_id: 1,
    message: {
      message_id: 10,
      from: { id: 5123456, is_bot: false },
      chat: { id: 5123456, type: 'private' },
      text: '你好',
    },
  };

  assert.equal(evaluateTelegramAccess(dmUpdate, []).reason, 'whitelist_empty');
  assert.equal(evaluateTelegramAccess(dmUpdate, []).userId, '5123456');
  assert.equal(evaluateTelegramAccess(dmUpdate, ['99999']).reason, 'unauthorized_sender');

  const ok = evaluateTelegramAccess(dmUpdate, [5123456]);
  assert.equal(ok.allowed, true);
  assert.equal(ok.userId, '5123456');
  assert.equal(ok.chatId, '5123456');

  const groupUpdate = {
    update_id: 2,
    message: {
      message_id: 11,
      from: { id: 5123456, is_bot: false },
      chat: { id: -100123, type: 'supergroup' },
      text: 'hi',
    },
  };
  assert.equal(evaluateTelegramAccess(groupUpdate, ['5123456']).reason, 'non_private_chat');
});

test('extractTelegramInput parses text, /start, reply_to_message, and inline quick buttons', () => {
  assert.equal(
    extractTelegramInput({
      message: { message_id: 1, chat: { id: 42 }, text: '/start' },
    }).isStart,
    true,
  );

  const quoted = extractTelegramInput({
    message: {
      message_id: 20,
      chat: { id: 42 },
      text: '继续改一下',
      reply_to_message: { message_id: 15 },
    },
  });
  assert.equal(quoted.ok, true);
  assert.equal(quoted.text, '继续改一下');
  assert.equal(quoted.parentMessageKey, 'tg:42:15');

  const confirmBtn = extractTelegramInput({
    callback_query: {
      id: 'cbq_1',
      from: { id: 42, is_bot: false },
      data: 'quick:confirm',
      message: { message_id: 18, chat: { id: 42, type: 'private' } },
    },
  });
  assert.equal(confirmBtn.ok, true);
  assert.equal(confirmBtn.text, '确认');
  assert.equal(confirmBtn.parentMessageKey, 'tg:42:18');

  const newBtn = extractTelegramInput({
    callback_query: {
      id: 'cbq_2',
      from: { id: 42, is_bot: false },
      data: 'quick:new',
      message: { message_id: 18, chat: { id: 42, type: 'private' } },
    },
  });
  assert.equal(newBtn.ok, true);
  assert.equal(newBtn.text, '/new');
});

test('sendTelegramReply chunks long text and attaches inline buttons to last message', async () => {
  const requests = [];
  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, body });
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({ ok: true, result: { message_id: 100 + requests.length } }),
    };
  };

  const sentKey = await sendTelegramReply(
    {
      botToken: '123:abc',
      chatId: '42',
      text: `${'a'.repeat(3000)}\n${'b'.repeat(3000)}`,
      replyToMessageId: '10',
      replyMarkup: TELEGRAM_QUICK_BUTTONS,
    },
    mockFetch,
  );

  assert.equal(requests.length, 2);
  assert.equal(requests[0].body.reply_parameters.message_id, 10);
  assert.equal(requests[0].body.reply_markup, undefined);
  assert.deepEqual(requests[1].body.reply_markup, TELEGRAM_QUICK_BUTTONS);
  assert.equal(sentKey, 'tg:42:102');
});

test('dispatchChannelMessage supports Telegram create -> in-place continuation -> /new reset', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-dispatch-test-'));
  try {
    const sessions = new SessionStore({ filePath: path.join(tmpDir, '.sessions.json') });
    const activeWatchers = new Map();
    const sentMessages = [];
    const createdPayloads = [];
    const inPlaceCalls = [];

    const config = {
      projectId: 'proj-1',
      model: 'flash',
      replyScriptPath: '/abs/reply.mjs',
      stallAlertSeconds: 60,
      lsAddress: '127.0.0.1:9999',
      csrfToken: 'csrf',
    };

    const deps = {
      createConversationFn: async (payload) => {
        createdPayloads.push(payload);
        return { conversation: { id: 'conv-tg-1' } };
      },
      sendMessageToConversationFn: async (args) => {
        inPlaceCalls.push(args);
        return { ok: true };
      },
      getMaxStepFn: () => 12,
      extractReplyFn: () => '',
      monitorFn: async () => ({ status: 'completed', relayedTurns: 1 }),
    };

    // Turn 1: creates new TG conversation
    const r1 = await dispatchChannelMessage({
      channel: 'telegram',
      chatKey: 'tg:42',
      messageKey: 'tg:42:1',
      rawChatId: '42',
      rawMessageId: '1',
      senderId: '42',
      text: '帮我查一下 git status',
      replyFn: async (text) => {
        sentMessages.push(text);
        return `tg:42:${100 + sentMessages.length}`;
      },
      config,
      sessions,
      activeWatchers,
      deps,
    });
    assert.equal(r1.status, 'dispatched');
    assert.equal(r1.usedInPlace, false);
    assert.equal(createdPayloads[0].title, 'TG: 帮我查一下 git status');
    assert.deepEqual(createdPayloads[0].tags, ['telegram']);

    // Turn 2: follow-up sends in-place via agentapi
    const r2 = await dispatchChannelMessage({
      channel: 'telegram',
      chatKey: 'tg:42',
      messageKey: 'tg:42:2',
      rawChatId: '42',
      rawMessageId: '2',
      senderId: '42',
      text: '确认',
      replyFn: async (text) => {
        sentMessages.push(text);
        return `tg:42:${100 + sentMessages.length}`;
      },
      config,
      sessions,
      activeWatchers,
      deps,
    });
    assert.equal(r2.status, 'dispatched');
    assert.equal(r2.usedInPlace, true);
    assert.deepEqual(inPlaceCalls[0], {
      conversationId: 'conv-tg-1',
      content: '确认',
      model: 'flash',
    });

    // Turn 3: /new resets session
    const r3 = await dispatchChannelMessage({
      channel: 'telegram',
      chatKey: 'tg:42',
      messageKey: 'tg:42:3',
      rawChatId: '42',
      rawMessageId: '3',
      senderId: '42',
      text: '/new',
      replyFn: async (text) => {
        sentMessages.push(text);
        return `tg:42:${100 + sentMessages.length}`;
      },
      config,
      sessions,
      activeWatchers,
      deps,
    });
    assert.equal(r3.status, 'reset');
    assert.equal(sessions.resolveThread({ chatId: 'tg:42' }), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('loadConfig reads telegram section cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cfg-test-'));
  const cfgPath = path.join(tmpDir, '.feishu.local.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      appId: 'cli_a',
      appSecret: 'sec',
      telegram: { enabled: true, botToken: '123:xyz', allowedUserIds: [111, '222'] },
    }),
  );
  try {
    const cfg = loadConfig({ configPath: cfgPath, env: {} });
    assert.equal(cfg.telegram.enabled, true);
    assert.equal(cfg.telegram.botToken, '123:xyz');
    assert.deepEqual(cfg.telegram.allowedUserIds, ['111', '222']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
