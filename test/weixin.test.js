import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  composeWeixinPromptText,
  evaluateWeixinAccess,
  extractWeixinText,
  getActiveWeixinAccounts,
  getWeixinCursorPath,
  getWeixinUpdates,
  loadWeixinCursor,
  saveWeixinCursor,
  sendWeixinMediaFile,
  sendWeixinReply,
} from '../src/channels/weixin.js';
import {
  decryptAes128Ecb,
  downloadWeixinMedia,
  encryptAes128Ecb,
  extractMediaDescriptors,
  extractOutboundLocalFiles,
  parseIlinkAesKey,
} from '../src/channels/weixin-media.js';
import { upsertWeixinAccount } from '../src/login-weixin.mjs';
import { dispatchChannelMessage } from '../src/dispatcher.js';
import { SessionStore } from '../src/session.js';
import { loadConfig } from '../src/config.js';

test('evaluateWeixinAccess filters bot messages and enforces user_id whitelist', () => {
  const userMsg = {
    message_type: 1,
    from_user_id: 'o9cq800kum_abc@im.wechat',
    message_id: '10001',
    context_token: 'ctx_tok_1',
  };

  assert.equal(evaluateWeixinAccess(userMsg, []).reason, 'whitelist_empty');
  assert.equal(evaluateWeixinAccess(userMsg, []).userId, 'o9cq800kum_abc@im.wechat');
  assert.equal(evaluateWeixinAccess(userMsg, ['other@im.wechat']).reason, 'unauthorized_sender');

  const ok = evaluateWeixinAccess(userMsg, ['o9cq800kum_abc@im.wechat']);
  assert.equal(ok.allowed, true);
  assert.equal(ok.contextToken, 'ctx_tok_1');

  const botMsg = { ...userMsg, message_type: 2 };
  assert.equal(evaluateWeixinAccess(botMsg, ['o9cq800kum_abc@im.wechat']).reason, 'non_user_message');
});

test('extractWeixinText handles text, quoted ref_msg, voice ASR, and unsupported media', () => {
  assert.deepEqual(
    extractWeixinText({
      item_list: [{ type: 1, text_item: { text: '查一下 81 环境谁发的' } }],
    }),
    { ok: true, text: '查一下 81 环境谁发的' },
  );

  const quoted = extractWeixinText({
    item_list: [
      {
        type: 1,
        text_item: { text: '确认' },
        ref_msg: { message_item: { text_item: { text: '请确认是否触发 test-81 发版？' } } },
      },
    ],
  });
  assert.equal(quoted.ok, true);
  assert.match(quoted.text, /引用消息: 请确认是否触发 test-81 发版/);
  assert.match(quoted.text, /确认$/);

  assert.deepEqual(
    extractWeixinText({
      item_list: [{ type: 3, voice_item: { text: '语音转文字测试' } }],
    }),
    { ok: true, text: '语音转文字测试' },
  );

  assert.equal(extractWeixinText({ item_list: [{ type: 2 }] }).ok, false);
});

test('getWeixinUpdates and sendWeixinReply send exact iLink headers and payload schema', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => JSON.stringify({ ret: 0, get_updates_buf: 'buf_next', msgs: [] }),
    };
  };

  const pollRes = await getWeixinUpdates(
    { botToken: 'tok_123', getUpdatesBuf: 'buf_prev' },
    mockFetch,
  );
  assert.equal(pollRes.get_updates_buf, 'buf_next');
  assert.equal(calls[0].url, 'https://ilinkai.weixin.qq.com/ilink/bot/getupdates');
  assert.equal(calls[0].headers.AuthorizationType, 'ilink_bot_token');
  assert.equal(calls[0].headers.Authorization, 'Bearer tok_123');
  assert.ok(calls[0].headers['X-WECHAT-UIN']);
  assert.equal(calls[0].body.get_updates_buf, 'buf_prev');
  assert.ok(calls[0].body.base_info.channel_version);

  const sentKey = await sendWeixinReply(
    {
      botToken: 'tok_123',
      toUserId: 'user@im.wechat',
      contextToken: 'ctx_999',
      text: `${'a'.repeat(1600)}\n${'b'.repeat(1600)}`,
    },
    mockFetch,
  );

  assert.equal(calls.length, 3); // 1 getupdates + 2 chunked sendmessage
  assert.equal(calls[1].url, 'https://ilinkai.weixin.qq.com/ilink/bot/sendmessage');
  assert.equal(calls[1].body.msg.to_user_id, 'user@im.wechat');
  assert.equal(calls[1].body.msg.context_token, 'ctx_999');
  assert.equal(calls[1].body.msg.message_type, 2);
  assert.equal(calls[1].body.msg.message_state, 2);
  assert.equal(calls[1].body.msg.item_list[0].type, 1);
  assert.match(sentKey, /^wx:user@im\.wechat:agy-wx-/);
});

test('dispatchChannelMessage supports WeChat create -> in-place continuation -> /new reset', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-dispatch-test-'));
  try {
    const sessions = new SessionStore({ filePath: path.join(tmpDir, '.sessions.json') });
    const activeWatchers = new Map();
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
        return { conversation: { id: 'conv-wx-1' } };
      },
      sendMessageToConversationFn: async (args) => {
        inPlaceCalls.push(args);
        return { ok: true };
      },
      getMaxStepFn: () => 8,
      extractReplyFn: () => '',
      monitorFn: async () => ({ status: 'completed', relayedTurns: 1 }),
    };

    const r1 = await dispatchChannelMessage({
      channel: 'weixin',
      chatKey: 'wx:u1@im.wechat',
      messageKey: 'wx:u1@im.wechat:m1',
      rawChatId: 'u1@im.wechat',
      rawMessageId: 'm1',
      senderId: 'u1@im.wechat',
      text: '查一下绘图后端分支',
      replyFn: async () => 'wx:u1@im.wechat:ack1',
      config,
      sessions,
      activeWatchers,
      deps,
    });
    assert.equal(r1.status, 'dispatched');
    assert.equal(createdPayloads[0].title, 'WX: 查一下绘图后端分支');
    assert.deepEqual(createdPayloads[0].tags, ['weixin']);

    const r2 = await dispatchChannelMessage({
      channel: 'weixin',
      chatKey: 'wx:u1@im.wechat',
      messageKey: 'wx:u1@im.wechat:m2',
      rawChatId: 'u1@im.wechat',
      rawMessageId: 'm2',
      senderId: 'u1@im.wechat',
      text: '确认',
      replyFn: async () => 'wx:u1@im.wechat:ack2',
      config,
      sessions,
      activeWatchers,
      deps,
    });
    assert.equal(r2.usedInPlace, true);
    assert.deepEqual(inPlaceCalls[0], {
      conversationId: 'conv-wx-1',
      content: '确认',
      model: 'flash',
    });

    const r3 = await dispatchChannelMessage({
      channel: 'weixin',
      chatKey: 'wx:u1@im.wechat',
      messageKey: 'wx:u1@im.wechat:m3',
      rawChatId: 'u1@im.wechat',
      rawMessageId: 'm3',
      senderId: 'u1@im.wechat',
      text: '/new',
      replyFn: async () => 'wx:u1@im.wechat:ack3',
      config,
      sessions,
      activeWatchers,
      deps,
    });
    assert.equal(r3.status, 'reset');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('loadConfig reads weixin section and cursor persists across reloads', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-cfg-test-'));
  try {
    const cfgPath = path.join(tmpDir, '.feishu.local.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        weixin: {
          enabled: true,
          botToken: 'ilink_tok_abc',
          botId: 'bot@im.bot',
          allowedUserIds: ['u1@im.wechat'],
        },
      }),
    );
    const cfg = loadConfig({ configPath: cfgPath, env: {} });
    assert.equal(cfg.weixin.enabled, true);
    assert.equal(cfg.weixin.botToken, 'ilink_tok_abc');
    assert.equal(cfg.weixin.baseUrl, 'https://ilinkai.weixin.qq.com');
    assert.deepEqual(cfg.weixin.allowedUserIds, ['u1@im.wechat']);

    const cursorFile = path.join(tmpDir, '.weixin-cursor.json');
    assert.equal(loadWeixinCursor(cursorFile), '');
    saveWeixinCursor('cursor_xyz', cursorFile);
    assert.equal(loadWeixinCursor(cursorFile), 'cursor_xyz');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('multi-account WeChat config, upsert migration, and per-account cursor paths', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-multi-test-'));
  try {
    // 1. Legacy single account migrates cleanly when adding a 2nd account
    const legacyCfg = {
      appId: 'cli_feishu',
      weixin: {
        enabled: true,
        botToken: 'tok_acc1',
        botId: 'bot1@im.bot',
        allowedUserIds: ['u1@im.wechat'],
      },
    };
    const added = upsertWeixinAccount(legacyCfg, {
      name: '副号',
      botToken: 'tok_acc2',
      botId: 'bot2@im.bot',
      userId: 'u2@im.wechat',
    });
    assert.equal(added.action, 'added');
    assert.equal(added.totalAccounts, 2);
    assert.equal(added.config.weixin.accounts[0].botToken, 'tok_acc1');
    assert.equal(added.config.weixin.accounts[1].name, '副号');
    assert.equal(added.config.weixin.accounts[1].botToken, 'tok_acc2');
    assert.deepEqual(added.config.weixin.accounts[1].allowedUserIds, ['u2@im.wechat']);

    // 2. Re-scanning same botId refreshes token in-place without duplicating
    const refreshed = upsertWeixinAccount(added.config, {
      name: '副号',
      botToken: 'tok_acc2_new',
      botId: 'bot2@im.bot',
      userId: 'u2@im.wechat',
    });
    assert.equal(refreshed.action, 'updated');
    assert.equal(refreshed.totalAccounts, 2);
    assert.equal(refreshed.config.weixin.accounts[1].botToken, 'tok_acc2_new');

    // 3. loadConfig + getActiveWeixinAccounts honors per-account enabled flag
    const cfgPath = path.join(tmpDir, '.feishu.local.json');
    refreshed.config.weixin.accounts.push({
      name: '停用号',
      enabled: false,
      botToken: 'tok_disabled',
      botId: 'bot3@im.bot',
      allowedUserIds: ['u3@im.wechat'],
    });
    fs.writeFileSync(cfgPath, JSON.stringify(refreshed.config));

    const loaded = loadConfig({ configPath: cfgPath, env: {} });
    const active = getActiveWeixinAccounts(loaded);
    assert.equal(loaded.weixin.accounts.length, 3);
    assert.equal(active.length, 2);
    assert.deepEqual(
      active.map((a) => a.botId),
      ['bot1@im.bot', 'bot2@im.bot'],
    );

    // 4. Cursor paths are isolated per account
    const p1 = getWeixinCursorPath('bot1@im.bot', tmpDir);
    const p2 = getWeixinCursorPath('bot2@im.bot', tmpDir);
    assert.notEqual(p1, p2);
    assert.match(p1, /weixin-cursor-bot1_im\.bot\.json$/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseIlinkAesKey handles raw hex, base64 raw bytes, and base64-encoded hex', () => {
  const hexKey = '00112233445566778899aabbccddeeff';
  const rawBuf = Buffer.from(hexKey, 'hex');
  const b64Raw = rawBuf.toString('base64');
  const b64Hex = Buffer.from(hexKey, 'ascii').toString('base64');

  assert.deepEqual(parseIlinkAesKey(hexKey), rawBuf);
  assert.deepEqual(parseIlinkAesKey(b64Raw), rawBuf);
  assert.deepEqual(parseIlinkAesKey(b64Hex), rawBuf);
});

test('extractMediaDescriptors and downloadWeixinMedia decrypt file_item, image_item, and quoted files', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-media-test-'));
  try {
    const hexKey = '0123456789abcdef0123456789abcdef';
    const b64Key = Buffer.from(hexKey, 'hex').toString('base64');

    const mdContent = Buffer.from('# PRD 需求文档\n实现微信发文件功能\n', 'utf8');
    const encryptedMd = encryptAes128Ecb(mdContent, b64Key);

    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const encryptedPng = encryptAes128Ecb(pngHeader, hexKey);

    const msg = {
      item_list: [
        {
          type: 4,
          file_item: {
            file_name: '../需求文档.md',
            media: { encrypt_query_param: 'file_param_1', aes_key: b64Key },
          },
        },
        {
          type: 1,
          text_item: { text: '帮我看下引用的截图' },
          ref_msg: {
            message_item: {
              type: 2,
              image_item: {
                aeskey: hexKey,
                media: { encrypt_query_param: 'img_param_2' },
              },
            },
          },
        },
      ],
    };

    const descs = extractMediaDescriptors(msg);
    assert.equal(descs.length, 2);
    assert.equal(descs[0].kind, 'file');
    assert.equal(descs[0].fileName, '../需求文档.md');
    assert.match(descs[0].url, /encrypted_query_param=file_param_1/);
    assert.equal(descs[1].kind, 'image');
    assert.equal(descs[1].fromQuote, true);

    const mockFetch = async (url) => {
      const payload = url.includes('file_param_1') ? encryptedMd : encryptedPng;
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        arrayBuffer: async () => payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength),
      };
    };

    const savedFile = await downloadWeixinMedia(descs[0], { inboxDir: tmpDir, fetchImpl: mockFetch });
    assert.ok(savedFile.savedPath.endsWith('-需求文档.md'));
    assert.equal(fs.readFileSync(savedFile.savedPath, 'utf8'), mdContent.toString('utf8'));

    const savedImg = await downloadWeixinMedia(descs[1], { inboxDir: tmpDir, fetchImpl: mockFetch });
    assert.ok(savedImg.savedPath.endsWith('-image.png'));
    assert.deepEqual(fs.readFileSync(savedImg.savedPath), pngHeader);

    const prompt = composeWeixinPromptText('', [savedFile]);
    assert.match(prompt, /需求文档\.md/);
    assert.match(prompt, /请先查看该文件内容/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractOutboundLocalFiles picks safe deliverables/artifacts and blocks secrets, code, and inbox echoes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-outbound-filter-'));
  try {
    const wsRoot = path.join(tmpDir, 'ws');
    const brainDir = path.join(tmpDir, 'brain/conv-1');
    const inboxDir = path.join(wsRoot, '.agents/inbox/weixin');
    const outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(inboxDir, { recursive: true });
    fs.mkdirSync(brainDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const planMd = path.join(brainDir, 'Agent学习计划.md');
    const chartPng = path.join(wsRoot, 'chart.png');
    const secretFile = path.join(wsRoot, '.feishu.local.json');
    const codeFile = path.join(wsRoot, 'index.js');
    const inboxFile = path.join(inboxDir, 'received.md');
    const outsideFile = path.join(outsideDir, 'other.md');

    fs.writeFileSync(planMd, '# 学习计划\n', 'utf8');
    fs.writeFileSync(chartPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(secretFile, '{"secret":1}', 'utf8');
    fs.writeFileSync(codeFile, 'console.log(1);', 'utf8');
    fs.writeFileSync(inboxFile, '# inbox', 'utf8');
    fs.writeFileSync(outsideFile, '# outside', 'utf8');

    const replyText = [
      `- 文档：[Agent学习计划.md](file://${encodeURI(planMd)}#L1-L10)`,
      `- 图表：[chart.png](file://${chartPng})`,
      `- 敏感：[secret](file://${secretFile})`,
      `- 代码：[index.js](file://${codeFile})`,
      `- 收件箱：[received.md](file://${inboxFile})`,
      `- 越界：[other.md](file://${outsideFile})`,
    ].join('\n');

    const picked = extractOutboundLocalFiles(replyText, {
      allowedRoots: [wsRoot, brainDir],
      inboxDir,
    });

    assert.deepEqual(picked, [path.resolve(planMd), path.resolve(chartPng)]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sendWeixinMediaFile encrypts, uploads via getuploadurl -> CDN, and sends file_item / image_item', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-upload-test-'));
  try {
    const mdFile = path.join(tmpDir, 'Agent学习计划.md');
    const mdBytes = Buffer.from('# Agent 学习计划\n短期/中期/长期\n', 'utf8');
    fs.writeFileSync(mdFile, mdBytes);

    const calls = [];
    let uploadedCiphertext = null;
    let requestedAesKeyHex = '';

    const mockFetch = async (url, init) => {
      if (url.endsWith('/ilink/bot/getuploadurl')) {
        const body = JSON.parse(init.body);
        calls.push({ step: 'getuploadurl', body });
        requestedAesKeyHex = body.aeskey;
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          text: async () => JSON.stringify({ ret: 0, upload_param: 'up_param_abc' }),
        };
      }
      if (url.includes('/c2c/upload')) {
        calls.push({ step: 'cdn_upload', url, contentType: init.headers['Content-Type'] });
        uploadedCiphertext = Buffer.from(init.body);
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: new Headers({ 'x-encrypted-param': 'enc_dl_token_999' }),
          text: async () => '',
        };
      }
      if (url.endsWith('/ilink/bot/sendmessage')) {
        const body = JSON.parse(init.body);
        calls.push({ step: 'sendmessage', body });
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          text: async () => JSON.stringify({ ret: 0 }),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const res = await sendWeixinMediaFile(
      {
        botToken: 'tok_test',
        toUserId: 'u1@im.wechat',
        contextToken: 'ctx_123',
        filePath: mdFile,
      },
      mockFetch,
    );

    assert.equal(res.kind, 'file');
    assert.equal(res.fileName, 'Agent学习计划.md');
    assert.equal(calls.length, 3);

    // Verify getuploadurl used UploadMediaType.FILE = 3
    assert.equal(calls[0].body.media_type, 3);
    assert.equal(calls[0].body.rawsize, mdBytes.length);
    assert.equal(calls[0].body.no_need_thumb, true);

    // Verify uploaded ciphertext decrypts back to exact original file bytes
    assert.equal(calls[1].contentType, 'application/octet-stream');
    assert.deepEqual(decryptAes128Ecb(uploadedCiphertext, requestedAesKeyHex), mdBytes);

    // Verify sendmessage used MessageItemType.FILE = 4 and valid media payload
    const sentItem = calls[2].body.msg.item_list[0];
    assert.equal(sentItem.type, 4);
    assert.equal(sentItem.file_item.file_name, 'Agent学习计划.md');
    assert.equal(sentItem.file_item.len, String(mdBytes.length));
    assert.equal(sentItem.file_item.media.encrypt_query_param, 'enc_dl_token_999');
    assert.equal(sentItem.file_item.media.encrypt_type, 1);
    assert.deepEqual(parseIlinkAesKey(sentItem.file_item.media.aes_key), Buffer.from(requestedAesKeyHex, 'hex'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
