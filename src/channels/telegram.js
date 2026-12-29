import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GATEWAY_DIR } from '../config.js';
import { dispatchChannelMessage } from '../dispatcher.js';
import { ChatMessageCoalescer } from '../chat-queue.js';
import { DEFAULT_BRAIN_DIR } from '../monitor.js';
import {
  DEFAULT_WORKSPACE_ROOT,
  classifyOutboundMedia,
  detectExtensionFromMagic,
  extractOutboundLocalFiles,
  formatBytes,
  sanitizeFilename,
} from './weixin-media.js';

const MAX_TELEGRAM_TEXT_CHUNK = 3800;

export const TELEGRAM_QUICK_BUTTONS = {
  inline_keyboard: [
    [
      { text: '✅ 确认', callback_data: 'quick:confirm' },
      { text: '🆕 新会话', callback_data: 'quick:new' },
    ],
  ],
};

/**
 * Out-of-band approval keyboard strictly separated from normal dialogue quick buttons.
 */
export function buildTelegramApprovalButtons(approvalId) {
  const id = String(approvalId || '').trim();
  return {
    inline_keyboard: [
      [
        { text: '✅ 本次允许', callback_data: `apr:${id}:allow` },
        { text: '❌ 拒绝', callback_data: `apr:${id}:deny` },
        { text: '🛑 中止本轮', callback_data: `apr:${id}:cancel` },
      ],
    ],
  };
}

export function isTelegramConfigured(config) {
  const tg = config?.telegram;
  return Boolean(tg?.enabled && tg?.botToken && tg.botToken.includes(':'));
}

export function chunkTelegramText(text, maxLen = MAX_TELEGRAM_TEXT_CHUNK) {
  const clean = String(text || '').trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];

  const chunks = [];
  let remaining = clean;
  while (remaining.length > maxLen) {
    let splitAt = remaining.lastIndexOf('\n', maxLen);
    if (splitAt < Math.floor(maxLen * 0.5)) {
      splitAt = maxLen;
    }
    chunks.push(remaining.slice(0, splitAt).trim());
    remaining = remaining.slice(splitAt).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

/**
 * Evaluate whether an incoming Telegram update (private message or inline button callback)
 * is authorized under the strict private-DM + allowedUserIds whitelist policy.
 */
export function evaluateTelegramAccess(update, allowedUserIds = []) {
  const isCallback = Boolean(update?.callback_query);
  const message = isCallback ? update.callback_query.message : update?.message;
  const from = isCallback ? update.callback_query.from : message?.from;
  const chat = message?.chat;

  const userId = from?.id !== undefined ? String(from.id) : '';
  const chatId = chat?.id !== undefined ? String(chat.id) : '';
  const messageId = message?.message_id !== undefined ? String(message.message_id) : '';
  const callbackQueryId = isCallback ? String(update.callback_query.id || '') : '';

  if (!message || !from || !chat) {
    return { allowed: false, reason: 'unsupported_update', userId, chatId, messageId, callbackQueryId };
  }

  if (from.is_bot) {
    return { allowed: false, reason: 'bot_sender', userId, chatId, messageId, callbackQueryId };
  }

  if (chat.type !== 'private') {
    return { allowed: false, reason: 'non_private_chat', userId, chatId, messageId, callbackQueryId };
  }

  if (!userId) {
    return { allowed: false, reason: 'missing_user_id', userId, chatId, messageId, callbackQueryId };
  }

  const normalizedWhitelist = Array.isArray(allowedUserIds)
    ? allowedUserIds.map((id) => String(id).trim()).filter(Boolean)
    : [];

  if (normalizedWhitelist.length === 0) {
    return { allowed: false, reason: 'whitelist_empty', userId, chatId, messageId, callbackQueryId };
  }

  if (!normalizedWhitelist.includes(userId)) {
    return { allowed: false, reason: 'unauthorized_sender', userId, chatId, messageId, callbackQueryId };
  }

  return {
    allowed: true,
    isCallback,
    userId,
    chatId,
    messageId,
    callbackQueryId,
  };
}

/**
 * Extract readable text and reply parent metadata from a Telegram update.
 */
export function extractTelegramInput(update) {
  if (update?.callback_query) {
    const data = String(update.callback_query.data || '').trim();
    const msg = update.callback_query.message;
    const chatId = msg?.chat?.id !== undefined ? String(msg.chat.id) : '';
    const sourceMsgId = msg?.message_id !== undefined ? String(msg.message_id) : '';
    const parentMessageKey = chatId && sourceMsgId ? `tg:${chatId}:${sourceMsgId}` : '';

    const aprMatch = data.match(/^apr:([^:]+):(allow|deny|cancel)$/);
    if (aprMatch) {
      return {
        ok: true,
        isApprovalCallback: true,
        approvalId: String(aprMatch[1] || '').trim(),
        decision: aprMatch[2] === 'allow' ? 'accept' : aprMatch[2] === 'cancel' ? 'cancel' : 'decline',
        text: '',
        parentMessageKey,
        replyToMessageId: sourceMsgId,
        isStart: false,
      };
    }

    if (data === 'quick:confirm') {
      return {
        ok: true,
        text: '确认',
        parentMessageKey,
        replyToMessageId: sourceMsgId,
        isStart: false,
      };
    }
    if (data === 'quick:new') {
      return {
        ok: true,
        text: '/new',
        parentMessageKey: '',
        replyToMessageId: sourceMsgId,
        isStart: false,
      };
    }
    return { ok: false, reason: `未知按钮指令: ${data || '(empty)'}` };
  }

  const msg = update?.message;
  const text = String(msg?.text || msg?.caption || '').trim();
  const chatId = msg?.chat?.id !== undefined ? String(msg.chat.id) : '';
  const replyToId = msg?.reply_to_message?.message_id !== undefined
    ? String(msg.reply_to_message.message_id)
    : '';
  const parentMessageKey = chatId && replyToId ? `tg:${chatId}:${replyToId}` : '';

  if (!text) {
    return { ok: false, reason: '暂不支持非文字消息，请直接发送文字指令。' };
  }

  if (/^\/start(?:@\w+)?$/i.test(text)) {
    return {
      ok: true,
      text: '',
      parentMessageKey: '',
      replyToMessageId: String(msg?.message_id || ''),
      isStart: true,
    };
  }

  return {
    ok: true,
    text,
    parentMessageKey,
    replyToMessageId: String(msg?.message_id || ''),
    isStart: false,
  };
}

/**
 * Extract downloadable photo/document/voice/audio descriptor from a Telegram message update.
 */
export function extractTelegramMediaDescriptor(update) {
  const msg = update?.message;
  if (!msg || typeof msg !== 'object') return null;

  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    const largest = msg.photo[msg.photo.length - 1];
    if (largest?.file_id) {
      return {
        kind: 'image',
        label: '图片',
        fileId: String(largest.file_id),
        fileName: 'photo.jpg',
        defaultExt: '.jpg',
      };
    }
  }

  if (msg.document?.file_id) {
    return {
      kind: 'file',
      label: '文件',
      fileId: String(msg.document.file_id),
      fileName: String(msg.document.file_name || 'document.bin'),
      defaultExt: '.bin',
    };
  }

  if (msg.voice?.file_id) {
    return {
      kind: 'voice',
      label: '语音',
      fileId: String(msg.voice.file_id),
      fileName: 'voice.ogg',
      defaultExt: '.ogg',
    };
  }

  if (msg.audio?.file_id) {
    return {
      kind: 'audio',
      label: '音频',
      fileId: String(msg.audio.file_id),
      fileName: String(msg.audio.file_name || 'audio.mp3'),
      defaultExt: '.mp3',
    };
  }

  return null;
}

export async function downloadTelegramMedia(
  { botToken, apiBaseUrl = 'https://api.telegram.org', descriptor, inboxDir, now = new Date() },
  fetchImpl = fetch,
) {
  const fileMeta = await callTelegramApi(
    { botToken, apiBaseUrl, method: 'getFile', body: { file_id: descriptor.fileId } },
    fetchImpl,
  );
  const remotePath = String(fileMeta?.file_path || '').trim();
  if (!remotePath) {
    throw new Error('Telegram getFile 未返回 file_path');
  }
  const downloadUrl = `${apiBaseUrl.replace(/\/+$/, '')}/file/bot${botToken}/${remotePath.replace(/^\/+/, '')}`;
  const resp = await fetchImpl(downloadUrl, { method: 'GET' });
  if (!resp.ok) {
    throw new Error(`下载 Telegram 附件失败 (HTTP ${resp.status})`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length === 0) {
    throw new Error('Telegram 附件内容为空');
  }

  const yyyy = String(now.getFullYear());
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const mi = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  const rand = crypto.randomBytes(2).toString('hex');

  const safeOrig = sanitizeFilename(descriptor.fileName || path.basename(remotePath), descriptor.kind);
  const hasExt = Boolean(path.extname(safeOrig));
  const ext = hasExt ? '' : detectExtensionFromMagic(buf, descriptor.defaultExt);
  const dayDir = path.join(inboxDir, `${yyyy}${mm}${dd}`);
  fs.mkdirSync(dayDir, { recursive: true });
  const savedPath = path.join(dayDir, `${hh}${mi}${ss}-${rand}-${safeOrig}${ext}`);
  fs.writeFileSync(savedPath, buf);

  return {
    kind: descriptor.kind,
    label: descriptor.label,
    originalName: safeOrig,
    sizeLabel: formatBytes(buf.length),
    savedPath,
  };
}

export async function sendTelegramMediaFile(
  { botToken, apiBaseUrl = 'https://api.telegram.org', chatId, replyToMessageId = '', filePath },
  fetchImpl = fetch,
) {
  const resolved = path.resolve(filePath);
  const buf = fs.readFileSync(resolved);
  const fileName = path.basename(resolved);
  const mediaKind = classifyOutboundMedia(resolved).kind;
  const method = mediaKind === 'image' ? 'sendPhoto' : 'sendDocument';
  const fieldName = mediaKind === 'image' ? 'photo' : 'document';

  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (replyToMessageId) {
    form.append('reply_to_message_id', String(replyToMessageId));
  }
  form.append(fieldName, new Blob([buf]), fileName);

  const url = `${apiBaseUrl.replace(/\/+$/, '')}/bot${botToken}/${method}`;
  const res = await fetchImpl(url, { method: 'POST', body: form });
  const data = await res.json();
  if (!res.ok || !data?.ok) {
    throw new Error(`Telegram ${method} 失败: ${data?.description || res.statusText} (HTTP ${res.status})`);
  }
  return { ok: true, kind: mediaKind, fileName, messageId: data.result?.message_id };
}

export async function callTelegramApi(
  { botToken, apiBaseUrl = 'https://api.telegram.org', method, body = null },
  fetchImpl = fetch,
) {
  const url = `${apiBaseUrl.replace(/\/+$/, '')}/bot${botToken}/${method}`;
  const init = body
    ? {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }
    : { method: 'GET' };

  const res = await fetchImpl(url, init);
  const data = await res.json();
  if (!res.ok || !data?.ok) {
    throw new Error(`Telegram ${method} 失败: ${data?.description || res.statusText} (HTTP ${res.status})`);
  }
  return data.result;
}

export async function sendTelegramReply(
  {
    botToken,
    apiBaseUrl = 'https://api.telegram.org',
    chatId,
    text,
    replyToMessageId = '',
    replyMarkup = null,
  },
  fetchImpl = fetch,
) {
  const chunks = chunkTelegramText(text);
  if (chunks.length === 0) return '';

  let lastSentKey = '';
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks.length > 1 ? `(${i + 1}/${chunks.length})\n${chunks[i]}` : chunks[i];
    const isLast = i === chunks.length - 1;
    const body = {
      chat_id: chatId,
      text: chunk,
    };
    if (replyToMessageId && i === 0) {
      body.reply_parameters = {
        message_id: Number(replyToMessageId),
        allow_sending_without_reply: true,
      };
    }
    if (isLast && replyMarkup) {
      body.reply_markup = replyMarkup;
    }

    const result = await callTelegramApi(
      { botToken, apiBaseUrl, method: 'sendMessage', body },
      fetchImpl,
    );
    if (result?.message_id !== undefined) {
      lastSentKey = `tg:${chatId}:${result.message_id}`;
    }
  }
  return lastSentKey;
}

export function startTelegramChannel({
  getConfig,
  getSessionStore,
  activeWatchers,
  communication = null,
  approvalBroker = null,
  onReloadRequested = null,
  log,
  fetchImpl = fetch,
}) {
  const initialConfig = getConfig();
  if (!isTelegramConfigured(initialConfig)) {
    log('info', '[telegram] Not enabled or missing botToken; skipping Telegram channel.');
    return null;
  }

  let stopped = false;
  let nextOffset = 0;
  const startupEpochSec = Math.floor(Date.now() / 1000);

  async function safeReply({ tgConfig, chatId, text, replyToMessageId = '', replyMarkup = null }) {
    try {
      return await sendTelegramReply(
        {
          botToken: tgConfig.botToken,
          apiBaseUrl: tgConfig.apiBaseUrl,
          chatId,
          text,
          replyToMessageId,
          replyMarkup,
        },
        fetchImpl,
      );
    } catch (err) {
      log('error', `[telegram] Failed to send message to chat ${chatId}:`, err?.message || String(err));
      return '';
    }
  }

  const coalescer = new ChatMessageCoalescer({
    windowMs: initialConfig.coalesceWindowMs ?? 1500,
    onFlush: async (batch) => {
      if (!batch || batch.length === 0) return;
      const last = batch[batch.length - 1];
      const mergedText = batch.map((it) => it.text).filter(Boolean).join('\n\n');
      const parentKey = batch.find((it) => it.parentMessageKey)?.parentMessageKey || '';
      const freshConfig = getConfig();
      const freshTg = freshConfig.telegram;
      const sessions = getSessionStore(freshConfig.sessionTimeoutMinutes);

      await dispatchChannelMessage({
        channel: 'telegram',
        chatKey: last.chatKey,
        messageKey: last.messageKey,
        parentMessageKey: parentKey,
        rootMessageKey: '',
        rawChatId: last.chatId,
        rawMessageId: last.uniqueMessageId,
        senderId: last.userId,
        text: mergedText,
        replyFn: async (replyTextBody, options = {}) => {
          const replyMarkup =
            options.kind === 'approval' && options.approvalId
              ? buildTelegramApprovalButtons(options.approvalId)
              : options.kind === 'result'
                ? TELEGRAM_QUICK_BUTTONS
                : null;
          const sentKey = await safeReply({
            tgConfig: freshTg,
            chatId: last.chatId,
            replyToMessageId: last.replyToMessageId,
            text: replyTextBody,
            replyMarkup,
          });

          if (options?.kind === 'result') {
            const allowedRoots = [freshConfig.workspaceDir || DEFAULT_WORKSPACE_ROOT, GATEWAY_DIR];
            if (options.conversationId) {
              allowedRoots.push(path.join(DEFAULT_BRAIN_DIR, options.conversationId));
            }
            const filesToSend = extractOutboundLocalFiles(replyTextBody, {
              allowedRoots,
              inboxDir: freshConfig.telegramInboxDir,
            });
            if (Array.isArray(options.generatedFiles)) {
              for (const f of options.generatedFiles) {
                if (f && !filesToSend.includes(f) && fs.existsSync(f)) {
                  filesToSend.push(f);
                }
              }
            }
            for (const localFile of filesToSend) {
              try {
                await sendTelegramMediaFile(
                  {
                    botToken: freshTg.botToken,
                    apiBaseUrl: freshTg.apiBaseUrl,
                    chatId: last.chatId,
                    replyToMessageId: last.replyToMessageId,
                    filePath: localFile,
                  },
                  fetchImpl,
                );
              } catch (err) {
                log('error', `[telegram] Failed to upload outbound file "${localFile}":`, err?.message || String(err));
              }
            }
          }
          return sentKey;
        },
        config: freshConfig,
        getConfig,
        sessions,
        activeWatchers,
        communication,
        approvalBroker,
        onReloadRequested,
        log,
      });
    },
  });

  async function handleUpdate(update) {
    const config = getConfig();
    coalescer.windowMs = config.coalesceWindowMs ?? 1500;
    const tgConfig = config.telegram;
    if (!isTelegramConfigured(config)) return;

    // Ignore ancient backlog (> 5 minutes old before startup) while keeping recent messages.
    const msgDate = update?.message?.date || update?.callback_query?.message?.date || 0;
    if (msgDate > 0 && msgDate < startupEpochSec - 300) {
      log('info', `[telegram] Skipped stale update_id=${update.update_id}`);
      return;
    }

    const access = evaluateTelegramAccess(update, tgConfig.allowedUserIds);

    if (access.callbackQueryId) {
      void callTelegramApi(
        {
          botToken: tgConfig.botToken,
          apiBaseUrl: tgConfig.apiBaseUrl,
          method: 'answerCallbackQuery',
          body: {
            callback_query_id: access.callbackQueryId,
            text: access.allowed ? '已收到' : '未授权',
          },
        },
        fetchImpl,
      ).catch(() => {});
    }

    if (!access.allowed) {
      if (access.reason === 'whitelist_empty' && access.chatId && access.userId) {
        log(
          'warn',
          `[telegram] Whitelist is empty. Rejected DM from user_id=${access.userId}. Sent onboarding reply.`,
        );
        await safeReply({
          tgConfig,
          chatId: access.chatId,
          replyToMessageId: access.messageId,
          text: [
            '⚠️ 安全拦截：尚未配置 Telegram 白名单，已拒绝执行。',
            `你的 Telegram user_id 是：${access.userId}`,
            `请将它填入 ${config.configPath} 的 telegram.allowedUserIds 数组后再次发送指令（修改后自动生效，无需重启）。`,
          ].join('\n'),
        });
        return;
      }

      log(
        'info',
        `[telegram] Ignored update (reason=${access.reason}, user_id=${access.userId || 'n/a'}, chat_id=${access.chatId || 'n/a'})`,
      );
      return;
    }

    const mediaDesc = !access.isCallback ? extractTelegramMediaDescriptor(update) : null;
    const extracted = extractTelegramInput(update);

    // Out-of-band approval callback bypasses text coalescer and dialogue flow completely!
    if (extracted.ok && extracted.isApprovalCallback) {
      const chatKey = `tg:${access.chatId}`;
      if (!approvalBroker) {
        await safeReply({
          tgConfig,
          chatId: access.chatId,
          replyToMessageId: access.messageId,
          text: '⚠️ 当前未启用远程审批服务。',
        });
        return;
      }
      const res = approvalBroker.resolveApproval({
        approvalId: extracted.approvalId,
        decision: extracted.decision,
        actor: {
          userId: String(access.userId || ''),
          channel: 'telegram',
          chatKey,
          source: 'user',
          isQuoted: false,
          isDirectUserMessage: true,
        },
      });
      await safeReply({
        tgConfig,
        chatId: access.chatId,
        replyToMessageId: access.messageId,
        text: res.message,
      });
      return;
    }

    if (extracted.ok && extracted.isStart) {
      await safeReply({
        tgConfig,
        chatId: access.chatId,
        replyToMessageId: access.messageId,
        text: [
          '👋 Multi-Agent Gateway Telegram 桥接已就绪！',
          '- 直接发送文字、图片或文件即可执行；',
          '- 发 /order 查看全部快捷指令（话题分屏 /t、切 Codex /gpt、中止 /stop 等）。',
        ].join('\n'),
      });
      return;
    }

    const textBlocks = [];
    if (extracted.ok && extracted.text) {
      textBlocks.push(extracted.text);
    }

    if (mediaDesc) {
      try {
        const saved = await downloadTelegramMedia(
          {
            botToken: tgConfig.botToken,
            apiBaseUrl: tgConfig.apiBaseUrl,
            descriptor: mediaDesc,
            inboxDir: config.telegramInboxDir,
          },
          fetchImpl,
        );
        log('info', `[telegram] Saved ${saved.label} "${saved.originalName}" (${saved.sizeLabel}) -> ${saved.savedPath}`);
        textBlocks.push(
          [
            '【用户通过 Telegram 发送了以下本地附件（已自动下载，请直接使用 read_file 或对应 Skill 读取处理）】',
            `- [${saved.label}] ${saved.originalName} (${saved.sizeLabel}) -> ${saved.savedPath}`,
          ].join('\n'),
        );
      } catch (err) {
        log('error', `[telegram] Failed to download ${mediaDesc.label}:`, err?.message || String(err));
        await safeReply({
          tgConfig,
          chatId: access.chatId,
          replyToMessageId: access.messageId,
          text: `❌ Telegram ${mediaDesc.label}下载失败：${err?.message || err}`,
        });
        return;
      }
    }

    const combinedText = textBlocks.join('\n\n').trim();
    if (!combinedText) {
      await safeReply({
        tgConfig,
        chatId: access.chatId,
        replyToMessageId: access.messageId,
        text: `⚠️ ${extracted.reason || '暂不支持该消息类型'}`,
      });
      return;
    }

    const uniqueMessageId = access.isCallback
      ? `cb_${update.update_id}`
      : access.messageId;
    const messageKey = `tg:${access.chatId}:${uniqueMessageId}`;
    const chatKey = `tg:${access.chatId}`;

    await coalescer.push(chatKey, {
      chatKey,
      messageKey,
      parentMessageKey: extracted.ok ? extracted.parentMessageKey : '',
      chatId: access.chatId,
      uniqueMessageId,
      userId: access.userId,
      replyToMessageId: extracted.ok ? extracted.replyToMessageId : access.messageId,
      text: combinedText,
    });
  }

  async function pollLoop() {
    let backoffMs = 2000;

    try {
      const tg = getConfig().telegram;
      const me = await callTelegramApi(
        { botToken: tg.botToken, apiBaseUrl: tg.apiBaseUrl, method: 'getMe' },
        fetchImpl,
      );
      log(
        'info',
        `[telegram] Bot ready: @${me.username || me.first_name} (id=${me.id}, whitelistCount=${tg.allowedUserIds.length})`,
      );
    } catch (err) {
      log(
        'error',
        `[telegram] Initial getMe failed (${err?.message || err}); will keep retrying long polling.`,
      );
    }

    while (!stopped) {
      const config = getConfig();
      const tg = config.telegram;
      if (!isTelegramConfigured(config)) {
        await new Promise((resolve) => setTimeout(resolve, 5000));
        continue;
      }

      try {
        const updates = await callTelegramApi(
          {
            botToken: tg.botToken,
            apiBaseUrl: tg.apiBaseUrl,
            method: 'getUpdates',
            body: {
              offset: nextOffset,
              timeout: tg.pollTimeoutSeconds,
              allowed_updates: ['message', 'callback_query'],
            },
          },
          fetchImpl,
        );

        backoffMs = 2000;
        if (Array.isArray(updates)) {
          for (const update of updates) {
            if (typeof update?.update_id === 'number' && update.update_id >= nextOffset) {
              nextOffset = update.update_id + 1;
            }
            void handleUpdate(update).catch((err) => {
              log('error', '[telegram] Unhandled error in handleUpdate:', err?.message || String(err));
            });
          }
        }
      } catch (err) {
        log('error', `[telegram] getUpdates error (retry in ${backoffMs / 1000}s):`, err?.message || String(err));
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        backoffMs = Math.min(backoffMs * 2, 30_000);
      }
    }
  }

  log('info', '[telegram] Starting Long Polling bridge...');
  void pollLoop();

  return {
    stop() {
      stopped = true;
      coalescer.dispose();
    },
  };
}
