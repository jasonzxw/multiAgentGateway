import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as lark from '@larksuiteoapi/node-sdk';
import {
  MessageDeduplicator,
  evaluateAccess,
  extractMessageText,
} from '../message.js';
import { dispatchChannelMessage } from '../dispatcher.js';
import { ChatMessageCoalescer } from '../chat-queue.js';
import {
  detectExtensionFromMagic,
  formatBytes,
  sanitizeFilename,
} from './weixin-media.js';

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

/**
 * Inspect a Feishu message payload for all inbound `image`, `file`, or `post` rich-text embedded `img` attachments.
 */
export function extractFeishuMediaDescriptors(message) {
  const messageType = String(message?.message_type || '').trim();
  const rawContent = String(message?.content || '').trim();
  if (!rawContent) return [];

  let parsed = null;
  try {
    parsed = JSON.parse(rawContent);
  } catch {
    return [];
  }

  if (messageType === 'image' && parsed?.image_key) {
    return [
      {
        kind: 'image',
        resourceType: 'image',
        label: '图片',
        fileKey: String(parsed.image_key).trim(),
        fileName: 'image.png',
        defaultExt: '.png',
      },
    ];
  }

  if (messageType === 'file' && parsed?.file_key) {
    return [
      {
        kind: 'file',
        resourceType: 'file',
        label: '文件',
        fileKey: String(parsed.file_key).trim(),
        fileName: String(parsed.file_name || 'file.bin').trim(),
        defaultExt: '.bin',
      },
    ];
  }

  if (messageType === 'post') {
    const localeBody = parsed?.zh_cn || parsed?.en_us || parsed;
    const paragraphs = Array.isArray(localeBody?.content) ? localeBody.content : [];
    const found = [];
    const seenKeys = new Set();
    let idx = 1;
    for (const paragraph of paragraphs) {
      if (!Array.isArray(paragraph)) continue;
      for (const node of paragraph) {
        if (!node || typeof node !== 'object') continue;
        if (node.tag === 'img' && node.image_key) {
          const key = String(node.image_key).trim();
          if (key && !seenKeys.has(key)) {
            seenKeys.add(key);
            found.push({
              kind: 'image',
              resourceType: 'image',
              label: '图片',
              fileKey: key,
              fileName: `post-image-${idx}.png`,
              defaultExt: '.png',
            });
            idx += 1;
          }
        }
      }
    }
    return found;
  }

  return [];
}

/**
 * Inspect a Feishu message payload for the first inbound `image` or `file` attachment.
 */
export function extractFeishuMediaDescriptor(message) {
  return extractFeishuMediaDescriptors(message)[0] || null;
}

async function readResourceStreamToBuffer(res) {
  if (!res) return Buffer.alloc(0);
  if (Buffer.isBuffer(res)) return res;
  if (typeof res.getReadableStream === 'function') {
    const stream = res.getReadableStream();
    const chunks = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  if (typeof res[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    for await (const chunk of res) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  if (res.data && Buffer.isBuffer(res.data)) return res.data;
  throw new Error('无法读取飞书附件流');
}

export async function downloadFeishuMedia({ client, messageId, descriptor, inboxDir, now = new Date() }) {
  const res = await client.im.messageResource.get({
    path: {
      message_id: messageId,
      file_key: descriptor.fileKey,
    },
    params: {
      type: descriptor.resourceType,
    },
  });
  const buf = await readResourceStreamToBuffer(res);
  if (!buf || buf.length === 0) {
    throw new Error('飞书附件内容为空');
  }

  const yyyy = String(now.getFullYear());
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const mi = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  const rand = crypto.randomBytes(2).toString('hex');

  const safeOrig = sanitizeFilename(descriptor.fileName, descriptor.kind);
  const hasExt = Boolean(path.extname(safeOrig));
  const ext = hasExt ? '' : detectExtensionFromMagic(buf, descriptor.defaultExt);
  const finalName = `${hh}${mi}${ss}-${rand}-${safeOrig}${ext}`;
  const dayDir = path.join(inboxDir, `${yyyy}${mm}${dd}`);
  fs.mkdirSync(dayDir, { recursive: true });
  const savedPath = path.join(dayDir, finalName);
  fs.writeFileSync(savedPath, buf);

  return {
    kind: descriptor.kind,
    label: descriptor.label,
    originalName: safeOrig,
    sizeLabel: formatBytes(buf.length),
    savedPath,
  };
}

export function buildFeishuApprovalCard(record, summaryText) {
  const approvalId = String(record?.approvalId || '').trim();
  const code = String(record?.challengeCode || '').trim();
  const isHigh = record?.riskLevel === 'high' || record?.riskLevel === 'critical';
  return {
    config: { wide_screen_mode: true },
    header: {
      template: isHigh ? 'red' : 'orange',
      title: {
        tag: 'plain_text',
        content: `${isHigh ? '🔴 高危待审批' : '🟠 待审批'} [#${code}]`,
      },
    },
    elements: [
      {
        tag: 'markdown',
        content: String(summaryText || ''),
      },
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            type: 'primary',
            text: { tag: 'plain_text', content: '✅ 本次允许' },
            value: { type: 'approval', approvalId, decision: 'accept' },
          },
          {
            tag: 'button',
            type: 'default',
            text: { tag: 'plain_text', content: '❌ 拒绝' },
            value: { type: 'approval', approvalId, decision: 'decline' },
          },
          {
            tag: 'button',
            type: 'danger',
            text: { tag: 'plain_text', content: '🛑 中止本轮' },
            value: { type: 'approval', approvalId, decision: 'cancel' },
          },
        ],
      },
    ],
  };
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

async function replyFeishuApprovalCard(client, messageId, record, summaryText, log) {
  try {
    const card = buildFeishuApprovalCard(record, summaryText);
    const res = await client.im.message.reply({
      path: { message_id: messageId },
      data: {
        msg_type: 'interactive',
        content: JSON.stringify(card),
      },
    });
    return res?.data?.message_id || '';
  } catch (err) {
    log('warn', `[feishu] Interactive approval card failed, falling back to text:`, err?.message || String(err));
    return replyFeishuText(client, messageId, summaryText, log);
  }
}

export function startFeishuChannel({
  getConfig,
  getSessionStore,
  activeWatchers,
  communication = null,
  approvalBroker = null,
  onReloadRequested = null,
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

  const coalescer = new ChatMessageCoalescer({
    windowMs: initialConfig.coalesceWindowMs ?? 1500,
    onFlush: async (batch) => {
      if (!batch || batch.length === 0) return;
      const last = batch[batch.length - 1];
      const mergedText = batch.map((item) => item.text).filter(Boolean).join('\n\n');
      const parentKey = batch.find((item) => item.parentMessageKey)?.parentMessageKey || '';
      const rootKey = batch.find((item) => item.rootMessageKey)?.rootMessageKey || '';
      const freshConfig = getConfig();
      const sessions = getSessionStore(freshConfig.sessionTimeoutMinutes);

      await dispatchChannelMessage({
        channel: 'feishu',
        chatKey: last.chatId,
        messageKey: last.messageId,
        parentMessageKey: parentKey,
        rootMessageKey: rootKey,
        rawChatId: last.chatId,
        rawMessageId: last.messageId,
        senderId: last.openId,
        text: mergedText,
        replyFn: (replyTextBody, options = {}) => {
          if (options?.kind === 'approval' && options?.record) {
            return replyFeishuApprovalCard(client, last.messageId, options.record, replyTextBody, log);
          }
          return replyFeishuText(client, last.messageId, replyTextBody, log);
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

  async function handleIncomingEvent(event) {
    const config = getConfig();
    coalescer.windowMs = config.coalesceWindowMs ?? 1500;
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

    const mediaDescs = extractFeishuMediaDescriptors(event.message);
    const savedAttachments = [];
    const failedAttachments = [];
    for (const mediaDesc of mediaDescs) {
      try {
        const saved = await downloadFeishuMedia({
          client,
          messageId: access.messageId,
          descriptor: mediaDesc,
          inboxDir: config.feishuInboxDir,
        });
        savedAttachments.push(saved);
        log('info', `[feishu] Saved ${saved.label} "${saved.originalName}" (${saved.sizeLabel}) -> ${saved.savedPath}`);
      } catch (err) {
        const reason = `${mediaDesc.label}(${mediaDesc.fileName}): ${err?.message || err}`;
        failedAttachments.push(reason);
        log('error', `[feishu] Failed to download ${reason}`);
      }
    }

    const extracted =
      event?.message?.message_type === 'image' || event?.message?.message_type === 'file'
        ? { ok: false, text: '', reason: '' }
        : extractMessageText(event.message);

    const textBlocks = [];
    if (extracted.ok && extracted.text) {
      textBlocks.push(extracted.text);
    }
    if (savedAttachments.length > 0) {
      const lines = [
        '【用户通过飞书发送了以下本地附件（已自动下载，请直接使用 read_file 或对应 Skill 读取处理）】',
        ...savedAttachments.map(
          (saved) => `- [${saved.label}] ${saved.originalName} (${saved.sizeLabel}) -> ${saved.savedPath}`,
        ),
      ];
      if (!extracted.ok || !extracted.text) {
        lines.push('（用户暂未附加文字说明：请先查看该文件内容/截图并简要总结，或结合当前会话上下文继续处理。）');
      }
      textBlocks.push(lines.join('\n'));
    }
    if (failedAttachments.length > 0) {
      if (textBlocks.length === 0) {
        await replyFeishuText(
          client,
          access.messageId,
          `❌ 飞书附件下载失败（请确认飞书应用已开通 im:resource / 获取消息资源权限）：\n${failedAttachments.join('\n')}`,
          log,
        );
        return;
      }
      textBlocks.push(`【以下飞书附件下载失败】\n${failedAttachments.map((r) => `- ${r}`).join('\n')}`);
    }

    const finalText = textBlocks.join('\n\n').trim();
    if (!finalText) {
      if (!extracted.ok && extracted.reason) {
        await replyFeishuText(client, access.messageId, `⚠️ ${extracted.reason}`, log);
      }
      return;
    }

    await coalescer.push(access.chatId, {
      chatId: access.chatId,
      messageId: access.messageId,
      openId: access.openId,
      parentMessageKey: event?.message?.parent_id || '',
      rootMessageKey: event?.message?.root_id || '',
      text: finalText,
    });
  }

  const eventDispatcher = new lark.EventDispatcher({}).register({
    'im.message.receive_v1': async (data) => {
      const messageId = data?.message?.message_id;
      if (dedup.hasOrAdd(messageId)) {
        log('info', `[feishu] Skipped duplicate message_id=${messageId}`);
        return;
      }

      void handleIncomingEvent(data).catch((err) => {
        log('error', '[feishu] Unhandled error in handleIncomingEvent:', err?.message || String(err));
      });
    },
    'card.action.trigger': async (data) => {
      const config = getConfig();
      const openId = String(data?.operator?.open_id || '').trim();
      const chatId = String(data?.context?.open_chat_id || '').trim();
      const val = data?.action?.value || {};
      if (!openId || !Array.isArray(config.allowedOpenIds) || !config.allowedOpenIds.includes(openId)) {
        return { toast: { type: 'error', content: '未授权的操作人' } };
      }
      if (val?.type !== 'approval' || !val?.approvalId || !approvalBroker) {
        return { toast: { type: 'info', content: '无效或未启用的审批动作' } };
      }
      const res = approvalBroker.resolveApproval({
        approvalId: String(val.approvalId),
        decision: String(val.decision || 'decline'),
        actor: {
          userId: openId,
          channel: 'feishu',
          chatKey: chatId,
          source: 'user',
          isQuoted: false,
          isDirectUserMessage: true,
        },
      });
      return {
        toast: {
          type: res.ok ? 'success' : 'warning',
          content: res.message || (res.ok ? '已处理' : '处理失败'),
        },
      };
    },
  });

  log(
    'info',
    `[feishu] Starting WebSocket bridge (domain=${initialConfig.domain}, whitelistCount=${initialConfig.allowedOpenIds.length})`,
  );

  wsClient.start({ eventDispatcher });
  return {
    client,
    wsClient,
    stop() {
      coalescer.dispose();
    },
  };
}
