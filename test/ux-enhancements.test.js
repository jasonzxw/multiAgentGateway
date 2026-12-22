import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  formatCommandsHelpText,
  formatReplyBadge,
  parseUserCommand,
  stripReplyBadge,
} from '../src/message.js';
import { SessionStore } from '../src/session.js';
import { dispatchChannelMessage } from '../src/dispatcher.js';
import { buildAgentRegistry, BUNDLED_CHATGPT_CODEX_BIN } from '../src/agents.js';
import { extractWeixinQuotedText } from '../src/channels/weixin.js';
import { buildWeixinSummaryAndMarkdown } from '../src/channels/weixin-media.js';

function createRegistry() {
  return buildAgentRegistry(
    { defaultAgent: 'antigravity' },
    {
      workspaceDir: '/tmp/workspace',
      existsFn: (p) => p === BUNDLED_CHATGPT_CODEX_BIN,
      findInPathFn: () => '',
    },
  );
}

test('parseUserCommand handles /order, /help, /ls, /t, and nested /t <topic> /gpt <prompt>', () => {
  const reg = createRegistry();

  assert.equal(parseUserCommand('/order', reg).action, 'list_commands');
  assert.equal(parseUserCommand('/help', reg).action, 'list_commands');
  assert.equal(parseUserCommand('/ls', reg).action, 'list_topics');
  assert.equal(parseUserCommand('/topics', reg).action, 'list_topics');
  assert.equal(parseUserCommand('/t', reg).action, 'list_topics');

  const t1 = parseUserCommand('/t 绘图bug', reg);
  assert.equal(t1.action, 'topic');
  assert.equal(t1.topic, '绘图bug');
  assert.equal(t1.text, '');

  const t2 = parseUserCommand('/t 调研 /gpt 总结这篇论文', reg);
  assert.equal(t2.action, 'topic');
  assert.equal(t2.topic, '调研');
  assert.equal(t2.agent, 'codex');
  assert.equal(t2.text, '总结这篇论文');

  const helpText = formatCommandsHelpText(reg);
  assert.match(helpText, /\/order/);
  assert.match(helpText, /\/t <话题名>/);
  assert.match(helpText, /\/ls/);
  assert.match(helpText, /\/gpt/);

  assert.equal(formatReplyBadge({ agentId: 'antigravity', topic: '绘图bug' }), '[AG · 绘图bug]');
  assert.equal(formatReplyBadge({ agentId: 'codex' }), '[GPT]');
  assert.equal(stripReplyBadge('[AG · 绘图bug]\n已修好按钮样式'), '已修好按钮样式');
});

test('named topics (/t, /ls), compact acks, result badges, and WeChat quote-reply restoration work end-to-end', async () => {
  let fakeNow = 1_000_000;
  const sessions = new SessionStore({
    filePath: path.join(os.tmpdir(), `gw-ux-test-${Date.now()}.json`),
    sessionTimeoutMs: 15 * 60 * 1000,
    nowFn: () => fakeNow,
  });
  const activeWatchers = new Map();
  const replies = [];
  const sentToAg = [];
  const sentToCodex = [];
  let agConvSeq = 0;

  const config = {
    workspaceDir: '/tmp/workspace',
    projectId: 'proj-1',
    model: 'flash',
    replyScriptPath: '',
    stallAlertSeconds: 60,
    compactAck: true,
    lsAddress: '127.0.0.1:5000',
    csrfToken: 'csrf',
    agents: createRegistry(),
  };

  const replyFn = async (text, opts = {}) => {
    replies.push({ text, opts });
    return `bot_${replies.length}`;
  };

  const deps = {
    createConversationFn: async (payload) => {
      agConvSeq += 1;
      const id = `ag-conv-${agConvSeq}`;
      sentToAg.push({ type: 'create', id, title: payload.title });
      return { conversation: { id } };
    },
    sendMessageToConversationFn: async ({ conversationId, content }) => {
      sentToAg.push({ type: 'in-place', id: conversationId, content });
      return { ok: true };
    },
    monitorFn: async ({ conversationId, sendReplyFn, onFinalReply }) => {
      const reply = `Antigravity 完成回复 (${conversationId}): 按钮 hover 颜色已修复完成`;
      onFinalReply(reply);
      await sendReplyFn('m', reply);
    },
    runExternalAgentFn: async (_agent, params) => {
      const sid = params.sessionId || 'codex-thread-1';
      sentToCodex.push({ sid, prompt: params.prompt });
      return {
        replyText: `Codex 调研结论 (${sid}): 竞品采用三栏布局方案`,
        sessionId: sid,
        resumed: Boolean(params.sessionId),
        generatedFiles: [],
      };
    },
  };

  // 1. /order lists commands
  const rOrder = await dispatchChannelMessage({
    channel: 'weixin',
    chatKey: 'wx:u1',
    messageKey: 'm0',
    rawChatId: 'u1',
    rawMessageId: 'm0',
    senderId: 'u1',
    text: '/order',
    replyFn,
    config,
    sessions,
    activeWatchers,
    deps,
  });
  assert.equal(rOrder.status, 'commands_listed');
  assert.match(replies.at(-1).text, /当前支持的快捷指令/);

  // 2. /t 绘图bug + prompt -> starts Antigravity thread with topic 绘图bug & compact ack + badge
  const r1 = await dispatchChannelMessage({
    channel: 'weixin',
    chatKey: 'wx:u1',
    messageKey: 'm1',
    rawChatId: 'u1',
    rawMessageId: 'm1',
    senderId: 'u1',
    text: '/t 绘图bug 修复生图菜单 hover',
    replyFn,
    config,
    sessions,
    activeWatchers,
    deps,
  });
  assert.equal(r1.topic, '绘图bug');
  assert.equal(r1.agent, 'antigravity');
  await new Promise((r) => setImmediate(r));
  assert.ok(replies.some((r) => r.opts.kind === 'ack' && r.text.includes('⏳ [AG · 绘图bug]')));
  assert.ok(replies.some((r) => r.opts.kind === 'result' && r.text.startsWith('[AG · 绘图bug]\n')));

  // 3. /t 调研 /gpt 查竞品 -> starts separate Codex thread under topic 调研
  fakeNow += 5000;
  const r2 = await dispatchChannelMessage({
    channel: 'weixin',
    chatKey: 'wx:u1',
    messageKey: 'm2',
    rawChatId: 'u1',
    rawMessageId: 'm2',
    senderId: 'u1',
    text: '/t 调研 /gpt 查一下竞品布局',
    replyFn,
    config,
    sessions,
    activeWatchers,
    deps,
  });
  assert.equal(r2.topic, '调研');
  assert.equal(r2.agent, 'codex');
  await r2.completionPromise;
  assert.ok(replies.some((r) => r.opts.kind === 'result' && r.text.startsWith('[GPT · 调研]\n')));

  // 4. /ls lists both topics (#1 调研, #2 绘图bug)
  const rLs = await dispatchChannelMessage({
    channel: 'weixin',
    chatKey: 'wx:u1',
    messageKey: 'm3',
    rawChatId: 'u1',
    rawMessageId: 'm3',
    senderId: 'u1',
    text: '/ls',
    replyFn,
    config,
    sessions,
    activeWatchers,
    deps,
  });
  assert.equal(rLs.status, 'topics_listed');
  assert.equal(rLs.count, 2);
  assert.match(replies.at(-1).text, /1\. \[GPT · 调研\]/);
  assert.match(replies.at(-1).text, /2\. \[AG · 绘图bug\]/);

  // 5. Switch back to #2 (绘图bug) by index and send follow-up -> resumes ag-conv-1 in-place!
  fakeNow += 5000;
  const rSwitch = await dispatchChannelMessage({
    channel: 'weixin',
    chatKey: 'wx:u1',
    messageKey: 'm4',
    rawChatId: 'u1',
    rawMessageId: 'm4',
    senderId: 'u1',
    text: '/t 2 顺便把图标颜色也改一下',
    replyFn,
    config,
    sessions,
    activeWatchers,
    deps,
  });
  assert.equal(rSwitch.agent, 'antigravity');
  assert.equal(rSwitch.usedInPlace, true);
  assert.equal(rSwitch.conversationId, 'ag-conv-1');

  // 6. Two hours later (well past 15-min timeout!), WeChat quote-replying Codex's old message jumps right back to codex-thread-1!
  fakeNow += 2 * 60 * 60 * 1000;
  const quoted = extractWeixinQuotedText({
    item_list: [
      {
        type: 1,
        text_item: { text: '展开说说第三栏' },
        ref_msg: {
          message_item: {
            text_item: { text: '[GPT · 调研]\nCodex 调研结论 (codex-thread-1): 竞品采用三栏布局方案' },
          },
        },
      },
    ],
  });
  assert.match(quoted, /竞品采用三栏布局方案/);

  const rQuote = await dispatchChannelMessage({
    channel: 'weixin',
    chatKey: 'wx:u1',
    messageKey: 'm5',
    quotedText: quoted,
    rawChatId: 'u1',
    rawMessageId: 'm5',
    senderId: 'u1',
    text: '展开说说第三栏',
    replyFn,
    config,
    sessions,
    activeWatchers,
    deps,
  });
  assert.equal(rQuote.agent, 'codex');
  assert.equal(rQuote.topic, '调研');
  assert.equal(rQuote.usedInPlace, true);
  await rQuote.completionPromise;
  assert.equal(sentToCodex.at(-1).sid, 'codex-thread-1');
});

test('buildWeixinSummaryAndMarkdown folds long replies into a summary bubble + .md file deliverable', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-fold-test-'));
  try {
    const shortRes = buildWeixinSummaryAndMarkdown('[AG]\n短回复测试', {
      threshold: 1500,
      outDir: tmpDir,
    });
    assert.equal(shortRes.folded, false);
    assert.equal(shortRes.mdFilePath, '');

    const longBody = [
      '[AG · 技术方案]',
      '# 技术方案总览',
      '- 核心目标：实现独立多 Agent 网关与话题分屏',
      '- 兼容渠道：微信、飞书、Telegram',
      '```js',
      'console.log("x".repeat(2000));',
      '```',
      '详细说明：' + '这是一段非常详细的架构设计内容。'.repeat(120),
    ].join('\n');

    const folded = buildWeixinSummaryAndMarkdown(longBody, {
      threshold: 500,
      outDir: tmpDir,
      topic: '技术方案',
      agent: 'antigravity',
    });
    assert.equal(folded.folded, true);
    assert.ok(folded.mdFilePath.endsWith('.md'));
    assert.ok(fs.existsSync(folded.mdFilePath));
    assert.ok(folded.text.startsWith('[AG · 技术方案]\n'));
    assert.match(folded.text, /已打包为附件/);
    assert.ok(folded.text.length < longBody.length);

    const savedMd = fs.readFileSync(folded.mdFilePath, 'utf8');
    assert.match(savedMd, /# 技术方案总览/);
    assert.match(savedMd, /console\.log/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
