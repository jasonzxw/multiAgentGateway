import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { ChatSerialQueue, ChatMessageCoalescer } from '../src/chat-queue.js';
import { pruneOldFiles, rotateLogIfOversized, runHousekeepingOnce } from '../src/housekeeping.js';
import { createCrossChannelNotifier } from '../src/notifier.js';
import { extractPendingActivityHint } from '../src/monitor.js';
import {
  extractFeishuMediaDescriptor,
  extractFeishuMediaDescriptors,
  downloadFeishuMedia,
} from '../src/channels/feishu.js';
import {
  extractTelegramMediaDescriptor,
  downloadTelegramMedia,
  sendTelegramMediaFile,
} from '../src/channels/telegram.js';
import { extractOutboundLocalFiles } from '../src/channels/weixin-media.js';
import { parseIlinkJson, extractWeixinQuotedInfo, sendWeixinReply } from '../src/channels/weixin.js';
import { parseUserCommand } from '../src/message.js';
import { SessionStore } from '../src/session.js';
import { dispatchChannelMessage } from '../src/dispatcher.js';
import { buildAgentRegistry } from '../src/agents.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('ChatSerialQueue executes per-chat tasks strictly in order while allowing cross-chat concurrency', async () => {
  const queue = new ChatSerialQueue();
  const events = [];

  const p1 = queue.enqueue('chat-a', async () => {
    events.push('a1-start');
    await new Promise((r) => setTimeout(r, 30));
    events.push('a1-end');
    return 'a1';
  });
  const p2 = queue.enqueue('chat-a', async () => {
    events.push('a2-start');
    events.push('a2-end');
    return 'a2';
  });
  const p3 = queue.enqueue('chat-b', async () => {
    events.push('b1');
    return 'b1';
  });

  const results = await Promise.all([p1, p2, p3]);
  assert.deepEqual(results, ['a1', 'a2', 'b1']);
  assert.ok(events.indexOf('a1-end') < events.indexOf('a2-start'));
});

test('ChatMessageCoalescer merges rapid text+image messages and flushes slash commands immediately', async () => {
  const batches = [];
  const coalescer = new ChatMessageCoalescer({
    windowMs: 60,
    onFlush: async (items) => {
      batches.push(items.map((x) => x.text));
    },
  });

  try {
    const p1 = coalescer.push('wx:u1', { text: '看下这个报错' });
    const p2 = coalescer.push('wx:u1', { text: '截图路径 /tmp/a.png' });
    await Promise.all([p1, p2]);
    assert.deepEqual(batches, [['看下这个报错', '截图路径 /tmp/a.png']]);

    // Slash command flushes any pending item first, then executes immediately in its own batch
    const p3 = coalescer.push('wx:u1', { text: '先发一段文字' });
    const p4 = coalescer.push('wx:u1', { text: '/stop' });
    await Promise.all([p3, p4]);
    assert.deepEqual(batches, [
      ['看下这个报错', '截图路径 /tmp/a.png'],
      ['先发一段文字'],
      ['/stop'],
    ]);
  } finally {
    coalescer.dispose();
  }
});

test('housekeeping prunes expired files, removes empty subdirs, and copy-truncates oversized logs', () => {
  const tmp = makeTempDir('gw-hk-');
  try {
    const subDir = path.join(tmp, '20260101');
    fs.mkdirSync(subDir, { recursive: true });
    const oldFile = path.join(subDir, 'old.png');
    const freshFile = path.join(tmp, 'fresh.md');
    fs.writeFileSync(oldFile, 'old-data');
    fs.writeFileSync(freshFile, 'fresh-data');

    const nowMs = Date.now();
    const oldSec = (nowMs - 20 * 24 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(oldFile, oldSec, oldSec);

    const logFile = path.join(tmp, 'gateway.stdout.log');
    fs.writeFileSync(logFile, 'A'.repeat(2048));

    const removed = pruneOldFiles(tmp, { maxAgeMs: 14 * 24 * 60 * 60 * 1000, nowMs });
    assert.equal(removed, 1);
    assert.equal(fs.existsSync(oldFile), false);
    assert.equal(fs.existsSync(subDir), false);
    assert.equal(fs.existsSync(freshFile), true);

    const rotated = rotateLogIfOversized(logFile, { maxBytes: 1024 });
    assert.equal(rotated, true);
    assert.equal(fs.statSync(logFile).size, 0);
    assert.equal(fs.statSync(`${logFile}.1`).size, 2048);

    const summary = runHousekeepingOnce({
      pruneDirs: [tmp],
      logFiles: [logFile],
      retentionDays: 14,
      maxLogBytes: 1024,
      nowMs,
    });
    assert.deepEqual(summary, { totalRemoved: 0, rotatedCount: 0 });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('createCrossChannelNotifier alerts via Feishu, falls back to Telegram, and enforces cooldown', async () => {
  let now = 1_000_000;
  const feishuSent = [];
  const telegramSent = [];

  const mockFeishuClient = {
    im: {
      message: {
        create: async (payload) => {
          feishuSent.push(payload);
          return { data: { message_id: 'om_alert' } };
        },
      },
    },
  };

  const notifier = createCrossChannelNotifier({
    getConfig: () => ({
      allowedOpenIds: ['ou_owner_1'],
      telegram: {
        enabled: true,
        botToken: '12345:TEST_TOKEN',
        apiBaseUrl: 'https://api.telegram.org',
        allowedUserIds: ['778899'],
      },
    }),
    getFeishuClient: () => mockFeishuClient,
    cooldownMs: 60_000,
    nowFn: () => now,
  });

  const first = await notifier.notify('wx-expired:acc1', '微信会话过期', { excludeChannel: 'weixin' });
  assert.deepEqual(first, { sent: true, channels: ['feishu'] });
  assert.equal(feishuSent.length, 1);
  assert.equal(feishuSent[0].data.receive_id, 'ou_owner_1');

  // Cooldown suppresses duplicate alert
  now += 10_000;
  const dup = await notifier.notify('wx-expired:acc1', '微信会话过期', { excludeChannel: 'weixin' });
  assert.deepEqual(dup, { sent: false, reason: 'cooldown' });

  // After cooldown, fallback to Telegram when Feishu client is unavailable
  const fallbackNotifier = createCrossChannelNotifier({
    getConfig: () => ({
      allowedOpenIds: [],
      telegram: {
        enabled: true,
        botToken: '12345:TEST_TOKEN',
        apiBaseUrl: 'https://api.telegram.org',
        allowedUserIds: ['778899'],
      },
    }),
    getFeishuClient: () => null,
    fetchImpl: async (url, init) => {
      telegramSent.push({ url, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { message_id: 99 } }),
      };
    },
  });

  const tgRes = await fallbackNotifier.notify('wx-expired:acc2', '请重新扫码', { excludeChannel: 'weixin' });
  assert.deepEqual(tgRes, { sent: true, channels: ['telegram'] });
  assert.equal(telegramSent.length, 1);
  assert.equal(telegramSent[0].body.chat_id, '778899');
});

test('extractPendingActivityHint reads pending command or tool call from transcript.jsonl', () => {
  const brainDir = makeTempDir('gw-brain-');
  try {
    const convId = 'conv-hint-1';
    const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });

    fs.writeFileSync(
      path.join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 1, type: 'USER_INPUT' }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          plannerResponse: {
            toolCalls: [
              {
                name: 'run_command',
                argumentsJson: JSON.stringify({ toolSummary: 'Deploy test-195 pipeline' }),
              },
            ],
          },
        }),
      ].join('\n'),
    );

    assert.equal(
      extractPendingActivityHint(convId, brainDir),
      '工具 run_command（Deploy test-195 pipeline）',
    );

    fs.appendFileSync(
      path.join(logsDir, 'transcript.jsonl'),
      '\n' +
        JSON.stringify({
          step_index: 3,
          type: 'RUN_COMMAND',
          runCommand: { commandLine: 'python3 deploy_test.py --env test-195' },
        }),
    );

    assert.equal(
      extractPendingActivityHint(convId, brainDir),
      '终端命令：python3 deploy_test.py --env test-195',
    );
  } finally {
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});

test('Feishu media descriptor and downloadFeishuMedia save inbound image/file', async () => {
  const inboxDir = makeTempDir('gw-feishu-inbox-');
  try {
    const imgDesc = extractFeishuMediaDescriptor({
      message_type: 'image',
      content: JSON.stringify({ image_key: 'img_v3_abc' }),
    });
    assert.equal(imgDesc.kind, 'image');
    assert.equal(imgDesc.fileKey, 'img_v3_abc');

    const fileDesc = extractFeishuMediaDescriptor({
      message_type: 'file',
      content: JSON.stringify({ file_key: 'file_v3_xyz', file_name: 'prd.pdf' }),
    });
    assert.equal(fileDesc.kind, 'file');
    assert.equal(fileDesc.fileName, 'prd.pdf');

    const postDescs = extractFeishuMediaDescriptors({
      message_type: 'post',
      content: JSON.stringify({
        zh_cn: {
          title: '',
          content: [
            [
              { tag: 'img', image_key: 'img_v3_post_1' },
              { tag: 'text', text: '图片里都有什么？' },
            ],
            [{ tag: 'img', image_key: 'img_v3_post_2' }],
          ],
        },
      }),
    });
    assert.equal(postDescs.length, 2);
    assert.equal(postDescs[0].fileKey, 'img_v3_post_1');
    assert.equal(postDescs[1].fileKey, 'img_v3_post_2');

    const mockClient = {
      im: {
        messageResource: {
          get: async () => ({
            getReadableStream: () => Readable.from([Buffer.from('PDF-CONTENT')]),
          }),
        },
      },
    };

    const saved = await downloadFeishuMedia({
      client: mockClient,
      messageId: 'om_123',
      descriptor: fileDesc,
      inboxDir,
      now: new Date('2026-12-22T10:20:30Z'),
    });
    assert.equal(saved.kind, 'file');
    assert.equal(fs.readFileSync(saved.savedPath, 'utf8'), 'PDF-CONTENT');
  } finally {
    fs.rmSync(inboxDir, { recursive: true, force: true });
  }
});

test('Telegram media helpers download inbound photo and upload outbound photo/document', async () => {
  const tmpDir = makeTempDir('gw-tg-media-');
  try {
    const desc = extractTelegramMediaDescriptor({
      message: {
        photo: [
          { file_id: 'small_id', width: 100 },
          { file_id: 'large_id', width: 800 },
        ],
      },
    });
    assert.equal(desc.kind, 'image');
    assert.equal(desc.fileId, 'large_id');

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const saved = await downloadTelegramMedia(
      {
        botToken: '123:ABC',
        descriptor: desc,
        inboxDir: tmpDir,
      },
      async (url) => {
        if (url.includes('/getFile')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, result: { file_path: 'photos/file_1.jpg' } }),
          };
        }
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => pngBytes,
        };
      },
    );
    assert.equal(fs.existsSync(saved.savedPath), true);

    const calls = [];
    const uploadRes = await sendTelegramMediaFile(
      {
        botToken: '123:ABC',
        chatId: '778899',
        replyToMessageId: '42',
        filePath: saved.savedPath,
      },
      async (url, init) => {
        calls.push({ url, method: init.method, isFormData: init.body instanceof FormData });
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, result: { message_id: 101 } }),
        };
      },
    );
    assert.equal(uploadRes.ok, true);
    assert.equal(uploadRes.kind, 'image');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.endsWith('/sendPhoto'));
    assert.equal(calls[0].isFormData, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractOutboundLocalFiles detects backtick-quoted absolute deliverables while blocking secrets/inbox', () => {
  const ws = makeTempDir('gw-ws-');
  try {
    const inboxDir = path.join(ws, '.agents', 'inbox', 'weixin');
    fs.mkdirSync(inboxDir, { recursive: true });
    const reportPath = path.join(ws, 'summary-report.md');
    const secretPath = path.join(ws, '.env');
    const inboxFile = path.join(inboxDir, 'inbound.png');
    fs.writeFileSync(reportPath, '# Report');
    fs.writeFileSync(secretPath, 'SECRET=1');
    fs.writeFileSync(inboxFile, 'PNG');

    const reply = `已生成报告 \`${reportPath}\`，忽略 \`${secretPath}\` 和 \`${inboxFile}\`。`;
    const found = extractOutboundLocalFiles(reply, { allowedRoots: [ws], inboxDir });
    assert.deepEqual(found, [reportPath]);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('parseUserCommand & dispatcher handle /stop, /reload, /rename, and /del', async () => {
  assert.equal(parseUserCommand('/stop').action, 'stop');
  assert.equal(parseUserCommand('/cancel').action, 'stop');
  assert.equal(parseUserCommand('/reload').action, 'reload');
  assert.equal(parseUserCommand('/rename 新需求').action, 'rename_topic');
  assert.equal(parseUserCommand('/rename 新需求').topic, '新需求');
  assert.equal(parseUserCommand('/del 1').action, 'delete_topic');
  assert.equal(parseUserCommand('/del 1').topic, '1');

  const tmp = makeTempDir('gw-disp-');
  try {
    const sessions = new SessionStore({
      filePath: path.join(tmp, 'sessions.json'),
      sessionTimeoutMs: 15 * 60 * 1000,
    });
    const chatKey = 'wx:acc1:user1';
    sessions.recordUserTurn({
      threadId: 'thread-1',
      chatId: chatKey,
      userMessageId: 'm0',
      conversationId: 'conv-1',
      userText: '帮我看下代码',
      agent: 'antigravity',
      topic: '旧话题',
    });

    const config = {
      workspaceDir: tmp,
      agents: buildAgentRegistry({}, { workspaceDir: tmp }),
    };

    const replies = [];
    const replyFn = async (text) => {
      replies.push(text);
      return `msg-${replies.length}`;
    };

    // 1. /rename
    await dispatchChannelMessage({
      channel: 'weixin',
      chatKey,
      messageKey: 'm1',
      text: '/rename 支付重构',
      replyFn,
      config,
      sessions,
      activeWatchers: new Map(),
      log: () => {},
    });
    assert.match(replies[0], /已将当前会话重命名为 \[AG · 支付重构\]/);
    assert.equal(sessions.findThreadByTopic(chatKey, '支付重构')?.lastConversationId, 'conv-1');
    assert.equal(sessions.findThreadByTopic(chatKey, '旧话题'), null);

    // 2. /stop aborts active watcher for this chatKey only
    let abortedA = false;
    let abortedB = false;
    const ctrlA = { __chatKey: chatKey, abort: () => { abortedA = true; } };
    const ctrlB = { __chatKey: 'wx:acc1:other', abort: () => { abortedB = true; } };
    const activeWatchers = new Map([
      ['conv-1', ctrlA],
      ['conv-2', ctrlB],
    ]);

    await dispatchChannelMessage({
      channel: 'weixin',
      chatKey,
      messageKey: 'm2',
      text: '/stop',
      replyFn,
      config,
      sessions,
      activeWatchers,
      log: () => {},
    });
    assert.equal(abortedA, true);
    assert.equal(abortedB, false);
    assert.match(replies[1], /已中止当前会话正在执行的 1 个任务/);

    // 3. /del removes topic
    await dispatchChannelMessage({
      channel: 'weixin',
      chatKey,
      messageKey: 'm3',
      text: '/del 支付重构',
      replyFn,
      config,
      sessions,
      activeWatchers,
      log: () => {},
    });
    assert.match(replies[2], /已删除话题「支付重构」/);
    assert.equal(sessions.findThreadByTopic(chatKey, '支付重构'), null);

    // 4. /reload triggers onReloadRequested callback
    let reloadTriggered = false;
    await dispatchChannelMessage({
      channel: 'weixin',
      chatKey,
      messageKey: 'm4',
      text: '/reload',
      replyFn,
      config,
      sessions,
      activeWatchers,
      onReloadRequested: () => { reloadTriggered = true; },
      log: () => {},
    });
    assert.match(replies[3], /正在平滑重启独立网关/);
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(reloadTriggered, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('parseIlinkJson preserves 64-bit message_id strings and restores WeChat ID-only ref_msg quotes', async () => {
  const rawResp = '{"message_id":7541098646010687624}';
  const parsed = parseIlinkJson(rawResp);
  assert.equal(parsed.message_id, '7541098646010687624');

  const sentKey = await sendWeixinReply(
    {
      botToken: 'tok_test',
      toUserId: 'user1@im.wechat',
      contextToken: 'ctx_1',
      text: '明天南京多云转阴 2~11℃',
    },
    async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => rawResp,
    }),
  );
  assert.equal(sentKey, 'wx:user1@im.wechat:7541098646010687624');

  const inboundQuoteMsg = {
    message_id: '7541106854610499111',
    from_user_id: 'user1@im.wechat',
    item_list: [
      {
        type: 1,
        text_item: { text: '后天天气怎么样' },
        ref_msg: {
          message_item: {
            type: 0,
            msg_id: '7541098646010687624',
          },
        },
      },
    ],
  };

  const qInfo = extractWeixinQuotedInfo(inboundQuoteMsg);
  assert.equal(qInfo.refMsgId, '7541098646010687624');
  assert.equal(qInfo.quotedText, '');

  const tmp = makeTempDir('gw-wx-quote-');
  try {
    const sessions = new SessionStore({
      filePath: path.join(tmp, 'sessions.json'),
      sessionTimeoutMs: 15 * 60 * 1000,
    });
    const chatKey = 'wx:acc1:user1@im.wechat';
    const threadA = sessions.recordUserTurn({
      chatId: chatKey,
      userMessageId: 'wx:acc1:user1@im.wechat:7541098646010687001',
      conversationId: 'conv-nanjing-weather',
      userText: '明天南京天气怎么样',
      agent: 'antigravity',
    });
    sessions.linkMessage(sentKey, threadA.id);

    // Start a completely different newer thread B
    const threadB = sessions.recordUserTurn({
      chatId: chatKey,
      userMessageId: 'wx:acc1:user1@im.wechat:7541104094825576111',
      conversationId: 'conv-other-topic',
      userText: '你是谁',
      agent: 'antigravity',
    });
    assert.notEqual(threadA.id, threadB.id);

    // Quote thread A's bot message by ID-only ref_msg -> must resolve back to thread A!
    const resolved = sessions.resolveThread({
      chatId: chatKey,
      parentId: `wx:acc1:user1@im.wechat:${qInfo.refMsgId}`,
      rootId: `wx:user1@im.wechat:${qInfo.refMsgId}`,
      quotedText: qInfo.quotedText,
    });
    assert.equal(resolved?.id, threadA.id);
    assert.equal(resolved?.lastConversationId, 'conv-nanjing-weather');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
