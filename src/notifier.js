import { isTelegramConfigured, sendTelegramReply } from './channels/telegram.js';

const DEFAULT_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 6 hours per alert key

/**
 * Cross-channel proactive outage notifier.
 * When one channel hits a fatal auth error (e.g. WeChat iLink `errcode=-14` expiry),
 * automatically alerts the owner via another healthy channel (Feishu or Telegram) with rate limiting.
 */
export function createCrossChannelNotifier({
  getConfig,
  getFeishuClient = () => null,
  fetchImpl = fetch,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  nowFn = () => Date.now(),
  log = () => {},
} = {}) {
  const lastSentByKey = new Map();

  async function notify(alertKey, text, { excludeChannel = '' } = {}) {
    const now = nowFn();
    const prevTs = lastSentByKey.get(alertKey) || 0;
    if (prevTs > 0 && now - prevTs < cooldownMs) {
      return { sent: false, reason: 'cooldown' };
    }

    const config = getConfig();
    const deliveredVia = [];

    // Try Feishu first (if not excluded, client ready, and owner open_id configured)
    if (excludeChannel !== 'feishu' && config.allowedOpenIds?.length > 0) {
      const feishuClient = getFeishuClient();
      if (feishuClient?.im?.message?.create) {
        try {
          await feishuClient.im.message.create({
            params: { receive_id_type: 'open_id' },
            data: {
              receive_id: config.allowedOpenIds[0],
              msg_type: 'text',
              content: JSON.stringify({ text }),
            },
          });
          deliveredVia.push('feishu');
        } catch (err) {
          log('warn', `[notifier] Failed to send Feishu alert: ${err?.message || err}`);
        }
      }
    }

    // Try Telegram if Feishu didn't deliver (or as backup)
    if (
      deliveredVia.length === 0 &&
      excludeChannel !== 'telegram' &&
      isTelegramConfigured(config) &&
      config.telegram.allowedUserIds?.length > 0
    ) {
      try {
        await sendTelegramReply(
          {
            botToken: config.telegram.botToken,
            apiBaseUrl: config.telegram.apiBaseUrl,
            chatId: config.telegram.allowedUserIds[0],
            text,
          },
          fetchImpl,
        );
        deliveredVia.push('telegram');
      } catch (err) {
        log('warn', `[notifier] Failed to send Telegram alert: ${err?.message || err}`);
      }
    }

    if (deliveredVia.length > 0) {
      lastSentByKey.set(alertKey, now);
      log('info', `[notifier] Delivered alert "${alertKey}" via ${deliveredVia.join(',')}`);
      return { sent: true, channels: deliveredVia };
    }

    return { sent: false, reason: 'no_backup_channel' };
  }

  return { notify };
}
