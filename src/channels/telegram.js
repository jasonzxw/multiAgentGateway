import { dispatchChannelMessage } from '../dispatcher.js';

const MAX_TELEGRAM_TEXT_CHUNK = 3800;

export const TELEGRAM_QUICK_BUTTONS = {
  inline_keyboard: [
    [
      { text: '✅ 确认', callback_data: 'quick:confirm' },
      { text: '🆕 新会话', callback_data: 'quick:new' },
    ],
  ],
};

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

  async function handleUpdate(update) {
    const config = getConfig();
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

    const extracted = extractTelegramInput(update);
    if (!extracted.ok) {
      await safeReply({
        tgConfig,
        chatId: access.chatId,
        replyToMessageId: access.messageId,
        text: `⚠️ ${extracted.reason}`,
      });
      return;
    }

    if (extracted.isStart) {
      await safeReply({
        tgConfig,
        chatId: access.chatId,
        replyToMessageId: access.messageId,
        text: [
          '👋 Antigravity Telegram 桥接已就绪！',
          '- 直接发送文字即可触发 Antigravity 执行；',
          '- 15 分钟内直接回复（或引用历史消息）会自动发进同一个原会话继续执行；',
          '- 发 /new 或点「🆕 新会话」开启全新对话。',
        ].join('\n'),
      });
      return;
    }

    const sessions = getSessionStore(config.sessionTimeoutMinutes);
    const uniqueMessageId = access.isCallback
      ? `cb_${update.update_id}`
      : access.messageId;
    const messageKey = `tg:${access.chatId}:${uniqueMessageId}`;
    const chatKey = `tg:${access.chatId}`;

    await dispatchChannelMessage({
      channel: 'telegram',
      chatKey,
      messageKey,
      parentMessageKey: extracted.parentMessageKey,
      rootMessageKey: '',
      rawChatId: access.chatId,
      rawMessageId: uniqueMessageId,
      senderId: access.userId,
      text: extracted.text,
      replyFn: (replyTextBody, options = {}) =>
        safeReply({
          tgConfig,
          chatId: access.chatId,
          replyToMessageId: extracted.replyToMessageId,
          text: replyTextBody,
          replyMarkup: options.kind === 'result' ? TELEGRAM_QUICK_BUTTONS : null,
        }),
      config,
      sessions,
      activeWatchers,
      log,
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
    },
  };
}
