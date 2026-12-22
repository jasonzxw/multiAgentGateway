import * as lark from '@larksuiteoapi/node-sdk';
import {
  MessageDeduplicator,
  evaluateAccess,
  extractMessageText,
} from '../message.js';
import { dispatchChannelMessage } from '../dispatcher.js';

export function isFeishuConfigured(config) {
  const appId = config?.appId || '';
  const appSecret = config?.appSecret || '';
  return (
    Boolean(appId) &&
    Boolean(appSecret) &&
    !/^cli_x+$/i.test(appId) &&
    !/^x+$/i.test(appSecret)
  );
}

async function replyFeishuText(client, messageId, text, log) {
  try {
    const res = await client.im.message.reply({
      path: { message_id: messageId },
      data: {
        msg_type: 'text',
        content: JSON.stringify({ text }),
      },
    });
    return res?.data?.message_id || '';
  } catch (err) {
    log('error', `[feishu] Failed to reply to message ${messageId}:`, err?.message || String(err));
    return '';
  }
}

export function startFeishuChannel({
  getConfig,
  getSessionStore,
  activeWatchers,
  log,
}) {
  const initialConfig = getConfig();
  if (!isFeishuConfigured(initialConfig)) {
    log('info', '[feishu] Not configured (missing appId/appSecret); skipping Feishu channel.');
    return null;
  }

  const dedup = new MessageDeduplicator();
  const domain = initialConfig.domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu;

  const client = new lark.Client({
    appId: initialConfig.appId,
    appSecret: initialConfig.appSecret,
    domain,
    loggerLevel: lark.LoggerLevel.warn,
  });

  const wsClient = new lark.WSClient({
    appId: initialConfig.appId,
    appSecret: initialConfig.appSecret,
    domain,
    loggerLevel: lark.LoggerLevel.info,
  });

  async function handleIncomingEvent(event) {
    const config = getConfig();
    const access = evaluateAccess(event, config.allowedOpenIds);

    if (!access.allowed) {
      if (access.reason === 'whitelist_empty' && access.messageId && access.openId) {
        log(
          'warn',
          `[feishu] Whitelist is empty. Rejected DM from open_id=${access.openId}. Sent onboarding reply.`,
        );
        await replyFeishuText(
          client,
          access.messageId,
          [
            '⚠️ 安全拦截：尚未配置白名单，已拒绝执行。',
            `你的 open_id 是：${access.openId}`,
            `请将它填入 ${config.configPath} 的 allowedOpenIds 数组后再次发送指令（修改后自动生效，无需重启）。`,
          ].join('\n'),
          log,
        );
        return;
      }

      log(
        'info',
        `[feishu] Ignored event (reason=${access.reason}, open_id=${access.openId || 'n/a'}, chat_id=${access.chatId || 'n/a'})`,
      );
      return;
    }

    const extracted = extractMessageText(event.message);
    if (!extracted.ok) {
      await replyFeishuText(client, access.messageId, `⚠️ ${extracted.reason}`, log);
      return;
    }

    if (!extracted.text) {
      return;
    }

    const sessions = getSessionStore(config.sessionTimeoutMinutes);
    await dispatchChannelMessage({
      channel: 'feishu',
      // Keep Feishu keys bare for 100% compatibility with existing .sessions.json & .replied/
      chatKey: access.chatId,
      messageKey: access.messageId,
      parentMessageKey: event?.message?.parent_id || '',
      rootMessageKey: event?.message?.root_id || '',
      rawChatId: access.chatId,
      rawMessageId: access.messageId,
      senderId: access.openId,
      text: extracted.text,
      replyFn: (replyTextBody) => replyFeishuText(client, access.messageId, replyTextBody, log),
      config,
      sessions,
      activeWatchers,
      log,
    });
  }

  const eventDispatcher = new lark.EventDispatcher({}).register({
    'im.message.receive_v1': async (data) => {
      const messageId = data?.message?.message_id;
      if (dedup.hasOrAdd(messageId)) {
        log('info', `[feishu] Skipped duplicate message_id=${messageId}`);
        return;
      }

      // Fire-and-forget so Feishu receives fast event ACK within 3 seconds.
      void handleIncomingEvent(data).catch((err) => {
        log('error', '[feishu] Unhandled error in handleIncomingEvent:', err?.message || String(err));
      });
    },
  });

  log(
    'info',
    `[feishu] Starting WebSocket bridge (domain=${initialConfig.domain}, whitelistCount=${initialConfig.allowedOpenIds.length})`,
  );

  wsClient.start({ eventDispatcher });
  return { client, wsClient };
}
