import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, GATEWAY_DIR } from '../config.js';
import { MessageDeduplicator } from '../message.js';
import { ChatMessageCoalescer } from '../chat-queue.js';
import { dispatchChannelMessage } from '../dispatcher.js';
import {
  DEFAULT_LONG_REPLY_THRESHOLD,
  DEFAULT_WEIXIN_DELIVERABLES_DIR,
  DEFAULT_WEIXIN_INBOX_DIR,
  DEFAULT_WORKSPACE_ROOT,
  buildWeixinSummaryAndMarkdown,
  downloadWeixinMedia,
  extractMediaDescriptors,
  extractOutboundLocalFiles,
  uploadWeixinMedia,
} from './weixin-media.js';
import { DEFAULT_BRAIN_DIR } from '../monitor.js';

export const DEFAULT_WEIXIN_BASE_URL = 'https://ilinkai.weixin.qq.com';
export const DEFAULT_WEIXIN_CURSOR_PATH = path.join(DATA_DIR, 'weixin-cursor.json');
const CHANNEL_VERSION = '1.0.0';
const MAX_WEIXIN_TEXT_CHUNK = 2000;

export function getActiveWeixinAccounts(config) {
  const wx = config?.weixin;
  if (!wx?.enabled) return [];
  const accounts = Array.isArray(wx.accounts) ? wx.accounts : [];
  return accounts.filter((acc) => acc && acc.enabled && Boolean(acc.botToken));
}

export function isWeixinConfigured(config) {
  return getActiveWeixinAccounts(config).length > 0;
}

export function sanitizeAccountId(accountId) {
  return String(accountId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_');
}

export function getWeixinCursorPath(accountId, baseDir = DATA_DIR) {
  const safe = sanitizeAccountId(accountId);
  return path.join(baseDir, `weixin-cursor-${safe}.json`);
}

export function generateWechatUinHeader() {
  const num = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(num), 'utf8').toString('base64');
}

export function buildIlinkHeaders(botToken = '') {
  const headers = {
    'Content-Type': 'application/json',
    'X-WECHAT-UIN': generateWechatUinHeader(),
  };
  if (botToken) {
    headers.AuthorizationType = 'ilink_bot_token';
    headers.Authorization = `Bearer ${botToken}`;
  }
  return headers;
}

export function chunkWeixinText(text, maxLen = MAX_WEIXIN_TEXT_CHUNK) {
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
 * Evaluate whether an inbound iLink WeChat message is authorized under strict whitelist policy.
 */
export function evaluateWeixinAccess(msg, allowedUserIds = []) {
  if (!msg || typeof msg !== 'object') {
    return { allowed: false, reason: 'invalid_message', userId: '', messageId: '', contextToken: '' };
  }

  const messageType = Number(msg.message_type);
  const userId = String(msg.from_user_id || '').trim();
  const messageId = String(msg.message_id || msg.msg_id || msg.seq || msg.client_id || '').trim();
  const contextToken = String(msg.context_token || '').trim();

  // iLink message_type: 1 = USER, 2 = BOT
  if (messageType !== 1) {
    return { allowed: false, reason: 'non_user_message', userId, messageId, contextToken };
  }

  if (!userId) {
    return { allowed: false, reason: 'missing_user_id', userId, messageId, contextToken };
  }

  const normalizedWhitelist = Array.isArray(allowedUserIds)
    ? allowedUserIds.map((id) => String(id).trim()).filter(Boolean)
    : [];

  if (normalizedWhitelist.length === 0) {
    return { allowed: false, reason: 'whitelist_empty', userId, messageId, contextToken };
  }

  if (!normalizedWhitelist.includes(userId)) {
    return { allowed: false, reason: 'unauthorized_sender', userId, messageId, contextToken };
  }

  return {
    allowed: true,
    userId,
    messageId: messageId || `wx_${Date.now()}`,
    contextToken,
  };
}

function extractQuoteFromRef(ref) {
  if (!ref || typeof ref !== 'object') return { quotedText: '', refMsgId: '' };
  const textCandidates = [
    ref.message_item?.text_item?.text,
    ref.message_item?.voice_item?.text,
    ref.text_item?.text,
    ref.content,
    ref.text,
    ref.title,
  ];
  let quotedText = '';
  for (const cand of textCandidates) {
    if (typeof cand === 'string' && cand.trim()) {
      quotedText = cand.trim();
      break;
    }
  }
  const idCandidates = [
    ref.svr_id,
    ref.message_id,
    ref.msg_id,
    ref.id,
    ref.message_item?.svr_id,
    ref.message_item?.message_id,
    ref.message_item?.msg_id,
  ];
  let refMsgId = '';
  for (const id of idCandidates) {
    if (id !== undefined && id !== null && String(id).trim() && String(id).trim() !== '0') {
      refMsgId = String(id).trim();
      break;
    }
  }
  return { quotedText, refMsgId };
}

/**
 * Extract both quoted text and referenced server message ID across all known WeChat iLink ref_msg shapes.
 */
export function extractWeixinQuotedInfo(msg) {
  let quotedText = '';
  let refMsgId = '';

  const refObjects = [];
  const items = Array.isArray(msg?.item_list) ? msg.item_list : [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.ref_msg) refObjects.push(item.ref_msg);
    if (item.text_item?.ref_msg) refObjects.push(item.text_item.ref_msg);
    if (item.voice_item?.ref_msg) refObjects.push(item.voice_item.ref_msg);
  }
  if (msg?.ref_msg) refObjects.push(msg.ref_msg);
  if (msg?.quote_msg) refObjects.push(msg.quote_msg);
  if (msg?.quoted_msg) refObjects.push(msg.quoted_msg);

  for (const ref of refObjects) {
    const info = extractQuoteFromRef(ref);
    if (!quotedText && info.quotedText) quotedText = info.quotedText;
    if (!refMsgId && info.refMsgId) refMsgId = info.refMsgId;
  }

  if (!refMsgId) {
    for (const topId of [msg?.ref_msg_id, msg?.reply_to_msg_id, msg?.refer_msg_id]) {
      if (topId !== undefined && topId !== null && String(topId).trim() && String(topId).trim() !== '0') {
        refMsgId = String(topId).trim();
        break;
      }
    }
  }

  return { quotedText, refMsgId };
}

/**
 * Sanitized diagnostic summary of an inbound iLink message payload (redacts secrets/tokens).
 */
export function summarizeInboundWeixinPayload(msg) {
  const REDACT_KEYS = new Set(['context_token', 'aes_key', 'aeskey', 'encrypt_query_param', 'encrypted_query_param', 'bot_token']);
  const sanitize = (val, depth = 0) => {
    if (val === null || val === undefined) return val;
    if (typeof val === 'string') return val.length > 100 ? `${val.slice(0, 100)}…(${val.length})` : val;
    if (typeof val !== 'object') return val;
    if (depth >= 8) return '[depth-limit]';
    if (Array.isArray(val)) return val.slice(0, 6).map((v) => sanitize(v, depth + 1));
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (REDACT_KEYS.has(k.toLowerCase())) {
        out[k] = '<redacted>';
      } else {
        out[k] = sanitize(v, depth + 1);
      }
    }
    return out;
  };
  try {
    return JSON.stringify(sanitize(msg));
  } catch {
    return '(unserializable)';
  }
}

/**
 * Extract readable text (and optional quoted reference context) from an iLink message's item_list.
 */
export function extractWeixinText(msg) {
  const items = Array.isArray(msg?.item_list) ? msg.item_list : [];
  const parts = [];
  const topQuote = extractQuoteFromRef(msg?.ref_msg || msg?.quote_msg || msg?.quoted_msg).quotedText;
  let appliedQuote = false;

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    // type 1 = text
    if (item.type === 1 && item.text_item?.text) {
      let text = String(item.text_item.text).trim();
      const itemQuote = extractQuoteFromRef(item.ref_msg || item.text_item?.ref_msg).quotedText;
      const quote = itemQuote || (!appliedQuote ? topQuote : '');
      if (quote) {
        appliedQuote = true;
        text = `[引用消息: ${quote.slice(0, 200)}]\n${text}`;
      }
      if (text) parts.push(text);
    } else if (item.type === 3 && item.voice_item?.text) {
      // type 3 = voice with ASR transcript
      let asr = String(item.voice_item.text).trim();
      const itemQuote = extractQuoteFromRef(item.ref_msg || item.voice_item?.ref_msg).quotedText;
      const quote = itemQuote || (!appliedQuote ? topQuote : '');
      if (quote) {
        appliedQuote = true;
        asr = `[引用消息: ${quote.slice(0, 200)}]\n${asr}`;
      }
      if (asr) parts.push(asr);
    }
  }

  const joined = parts.join('\n').trim();
  if (!joined) {
    return { ok: false, reason: '暂不支持该消息类型（请发送文字、图片、文件或带转写语音）。' };
  }

  return { ok: true, text: joined };
}

/**
 * Extract raw quoted text from an iLink message's `ref_msg` (for matching historical threads).
 */
export function extractWeixinQuotedText(msg) {
  return extractWeixinQuotedInfo(msg).quotedText;
}

/**
 * Combine inbound text + downloaded WeChat attachments into a clean Antigravity prompt input.
 */
export function composeWeixinPromptText(text, savedAttachments = [], failedAttachments = []) {
  const blocks = [];
  if (text) {
    blocks.push(text);
  }
  if (savedAttachments.length > 0) {
    const lines = [
      '【用户通过微信发送了以下本地附件（已自动下载并解密，请直接使用 read_file 或对应 Skill 读取处理）】',
      ...savedAttachments.map(
        (att) => `- [${att.label}] ${att.originalName} (${att.sizeLabel}) -> ${att.savedPath}`,
      ),
    ];
    if (!text) {
      lines.push(
        '（用户暂未附加额外文字说明：请先查看该文件内容/截图并简要总结，等待用户进一步指令，或若当前属于同一会话的延续则直接结合上下文处理。）',
      );
    }
    blocks.push(lines.join('\n'));
  }
  if (failedAttachments.length > 0) {
    blocks.push(
      `【以下微信附件下载/解密失败】\n${failedAttachments.map((f) => `- ${f}`).join('\n')}`,
    );
  }
  return blocks.join('\n\n').trim();
}

export function loadWeixinCursor(cursorPath = DEFAULT_WEIXIN_CURSOR_PATH, legacyFallbackPath = '') {
  const candidates = [cursorPath, legacyFallbackPath].filter(Boolean);
  for (const p of candidates) {
    try {
      if (!fs.existsSync(p)) continue;
      const data = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (typeof data?.get_updates_buf === 'string' && data.get_updates_buf) {
        return data.get_updates_buf;
      }
    } catch {
      // Ignore corrupt cursor file
    }
  }
  return '';
}

export function saveWeixinCursor(cursor, cursorPath = DEFAULT_WEIXIN_CURSOR_PATH) {
  if (typeof cursor !== 'string') return;
  try {
    fs.mkdirSync(path.dirname(cursorPath), { recursive: true });
    fs.writeFileSync(
      cursorPath,
      JSON.stringify({ get_updates_buf: cursor, updatedAt: new Date().toISOString() }, null, 2) + '\n',
      'utf8',
    );
  } catch {
    // Best-effort persistence.
  }
}

/**
 * Parse iLink JSON while preserving 64-bit integer message IDs (> Number.MAX_SAFE_INTEGER)
 * as exact strings so quote-reply `ref_msg.message_item.msg_id` matches `message_id` bit-for-bit.
 */
export function parseIlinkJson(raw) {
  if (!raw) return {};
  const safeRaw = String(raw).replace(
    /("(?:message_id|msg_id|svr_id|root_id|parent_id)"\s*:\s*)(-?\d{16,})\b/g,
    '$1"$2"',
  );
  return JSON.parse(safeRaw);
}

export async function callIlinkApi(
  {
    baseUrl = DEFAULT_WEIXIN_BASE_URL,
    botToken = '',
    endpoint,
    method = 'POST',
    body = null,
    timeoutMs = 45_000,
    extraHeaders = {},
  },
  fetchImpl = fetch,
) {
  const url = `${baseUrl.replace(/\/+$/, '')}${endpoint}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const init = {
      method,
      headers: {
        ...buildIlinkHeaders(botToken),
        ...extraHeaders,
      },
      signal: controller.signal,
    };
    if (body !== null && method !== 'GET') {
      init.body = JSON.stringify(body);
    }

    const res = await fetchImpl(url, init);
    const raw = await res.text();
    let data = {};
    try {
      data = raw ? parseIlinkJson(raw) : {};
    } catch {
      data = { raw };
    }

    if (!res.ok) {
      throw new Error(`iLink ${endpoint} 失败 (HTTP ${res.status}): ${data?.errmsg || raw || res.statusText}`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

export async function getWeixinUpdates(
  { baseUrl = DEFAULT_WEIXIN_BASE_URL, botToken, getUpdatesBuf = '', timeoutMs = 40_000 },
  fetchImpl = fetch,
) {
  return callIlinkApi(
    {
      baseUrl,
      botToken,
      endpoint: '/ilink/bot/getupdates',
      method: 'POST',
      body: {
        get_updates_buf: getUpdatesBuf,
        base_info: { channel_version: CHANNEL_VERSION },
      },
      timeoutMs,
    },
    fetchImpl,
  );
}

export async function sendWeixinReply(
  { baseUrl = DEFAULT_WEIXIN_BASE_URL, botToken, toUserId, contextToken, text, onSentKey = null },
  fetchImpl = fetch,
) {
  const chunks = chunkWeixinText(text);
  if (chunks.length === 0) return '';

  let lastClientId = '';
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks.length > 1 ? `(${i + 1}/${chunks.length})\n${chunks[i]}` : chunks[i];
    const clientId = `agy-wx-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const body = {
      msg: {
        from_user_id: '',
        to_user_id: toUserId,
        client_id: clientId,
        message_type: 2, // BOT
        message_state: 2, // FINISH
        context_token: contextToken || '',
        item_list: [
          {
            type: 1,
            text_item: { text: chunk },
          },
        ],
      },
      base_info: { channel_version: CHANNEL_VERSION },
    };

    const res = await callIlinkApi(
      {
        baseUrl,
        botToken,
        endpoint: '/ilink/bot/sendmessage',
        method: 'POST',
        body,
        timeoutMs: 15_000,
      },
      fetchImpl,
    );

    if (res?.ret && res.ret !== 0) {
      throw new Error(`iLink sendmessage 返回错误 ret=${res.ret} errcode=${res.errcode || ''} errmsg=${res.errmsg || ''}`);
    }
    const serverMsgId =
      res?.message_id ||
      res?.msg_id ||
      res?.svr_id ||
      res?.data?.message_id ||
      res?.data?.msg_id ||
      res?.data?.svr_id ||
      '';
    lastClientId = `wx:${toUserId}:${serverMsgId || clientId}`;
    if (typeof onSentKey === 'function') {
      try {
        onSentKey(lastClientId);
      } catch {
        // ignore
      }
    }
  }
  return lastClientId;
}

export async function sendWeixinMediaFile(
  { baseUrl = DEFAULT_WEIXIN_BASE_URL, botToken, toUserId, contextToken, filePath },
  fetchImpl = fetch,
) {
  const uploaded = await uploadWeixinMedia(filePath, {
    baseUrl,
    botToken,
    toUserId,
    callIlinkApiFn: callIlinkApi,
    channelVersion: CHANNEL_VERSION,
    fetchImpl,
  });

  const clientId = `agy-wx-media-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const res = await callIlinkApi(
    {
      baseUrl,
      botToken,
      endpoint: '/ilink/bot/sendmessage',
      method: 'POST',
      body: {
        msg: {
          from_user_id: '',
          to_user_id: toUserId,
          client_id: clientId,
          message_type: 2, // BOT
          message_state: 2, // FINISH
          context_token: contextToken || '',
          item_list: [uploaded.item],
        },
        base_info: { channel_version: CHANNEL_VERSION },
      },
      timeoutMs: 20_000,
    },
    fetchImpl,
  );

  if (res?.ret && res.ret !== 0) {
    throw new Error(`iLink sendmessage(media) 返回错误 ret=${res.ret} errcode=${res.errcode || ''} errmsg=${res.errmsg || ''}`);
  }
  const serverMsgId =
    res?.message_id ||
    res?.msg_id ||
    res?.svr_id ||
    res?.data?.message_id ||
    res?.data?.msg_id ||
    res?.data?.svr_id ||
    '';
  return {
    messageKey: `wx:${toUserId}:${serverMsgId || clientId}`,
    fileName: uploaded.fileName,
    kind: uploaded.kind,
  };
}

function startWeixinAccountPoller({
  accountId,
  initialAccount,
  isFirstAccount,
  getConfig,
  getSessionStore,
  activeWatchers,
  communication = null,
  approvalBroker = null,
  onReloadRequested = null,
  notifier = null,
  log,
  fetchImpl,
  cursorBaseDir,
}) {
  let stopped = false;
  const cursorPath = getWeixinCursorPath(accountId, cursorBaseDir);
  const legacyFallback = isFirstAccount ? path.join(cursorBaseDir, '.weixin-cursor.json') : '';
  let cursor = loadWeixinCursor(cursorPath, legacyFallback);
  const dedup = new MessageDeduplicator();
  const latestContextTokens = new Map();

  function getFreshAccount(config) {
    const accounts = getActiveWeixinAccounts(config);
    return accounts.find((acc) => acc.id === accountId) || null;
  }

  async function safeReply({ account, toUserId, contextToken, text, onSentKey = null }) {
    const effectiveToken = contextToken || latestContextTokens.get(toUserId) || '';
    try {
      return await sendWeixinReply(
        {
          baseUrl: account.baseUrl,
          botToken: account.botToken,
          toUserId,
          contextToken: effectiveToken,
          text,
          onSentKey,
        },
        fetchImpl,
      );
    } catch (err) {
      log('error', `[weixin:${account.name}] Failed to send reply to ${toUserId}:`, err?.message || String(err));
      return '';
    }
  }

  const coalescer = new ChatMessageCoalescer({
    windowMs: getConfig().coalesceWindowMs ?? 1500,
    onFlush: async (items) => {
      if (!items || items.length === 0) return;
      const config = getConfig();
      const account = getFreshAccount(config);
      if (!account) return;

      const last = items[items.length - 1];
      const combinedText = items.map((it) => it.text).filter(Boolean).join('\n\n');
      const firstQuoted = items.find((it) => it.quotedText)?.quotedText || '';
      const hasAnyQuoted = items.some((it) => Boolean(it.isQuoted || it.quotedText || it.parentMessageKey));
      const firstParentKey = items.find((it) => it.parentMessageKey)?.parentMessageKey || '';
      const firstRootKey = items.find((it) => it.rootMessageKey)?.rootMessageKey || '';
      const weixinInboxDir = config?.weixin?.inboxDir || DEFAULT_WEIXIN_INBOX_DIR;
      const sessions = getSessionStore(config.sessionTimeoutMinutes);

      if (items.length > 1) {
        log('info', `[weixin:${account.name}] Coalesced ${items.length} consecutive messages for ${last.chatKey}`);
      }

      await dispatchChannelMessage({
        channel: 'weixin',
        chatKey: last.chatKey,
        messageKey: last.messageKey,
        parentMessageKey: firstParentKey,
        rootMessageKey: firstRootKey,
        quotedText: firstQuoted,
        isQuoted: hasAnyQuoted,
        rawChatId: last.rawChatId,
        rawMessageId: last.rawMessageId,
        senderId: last.senderId,
        text: combinedText,
        replyFn: async (replyTextBody, options = {}) => {
          let textToSend = replyTextBody;
          let foldedMdPath = '';

          if (options?.kind === 'result') {
            const threshold =
              config?.weixin?.longReplyThreshold !== undefined
                ? config.weixin.longReplyThreshold
                : DEFAULT_LONG_REPLY_THRESHOLD;
            const deliverablesDir = config?.weixin?.deliverablesDir || DEFAULT_WEIXIN_DELIVERABLES_DIR;
            const folded = buildWeixinSummaryAndMarkdown(replyTextBody, {
              threshold,
              outDir: deliverablesDir,
              topic: options.topic || '',
              agent: options.agent || '',
            });
            if (folded.folded) {
              textToSend = folded.text;
              foldedMdPath = folded.mdFilePath;
            }
          }

          const linkKey = (k) => {
            if (options?.threadId && k) {
              sessions.linkMessage(k, options.threadId);
            }
          };

          const sentKey = await safeReply({
            account,
            toUserId: last.rawChatId,
            contextToken: last.contextToken,
            text: textToSend,
            onSentKey: linkKey,
          });

          // Automatically upload and push local generated files/images referenced in final replies!
          if (options?.kind === 'result') {
            const allowedRoots = [config.workspaceDir || DEFAULT_WORKSPACE_ROOT, GATEWAY_DIR];
            if (options.conversationId) {
              allowedRoots.push(path.join(DEFAULT_BRAIN_DIR, options.conversationId));
            }
            const filesToSend = extractOutboundLocalFiles(replyTextBody, {
              allowedRoots,
              inboxDir: weixinInboxDir,
            });
            if (foldedMdPath && !filesToSend.includes(foldedMdPath) && fs.existsSync(foldedMdPath)) {
              filesToSend.unshift(foldedMdPath);
            }
            // Also include media/files generated directly by external agents (e.g. Codex generated_images)
            if (Array.isArray(options.generatedFiles) && options.generatedFiles.length > 0) {
              for (const extraFile of options.generatedFiles) {
                if (extraFile && !filesToSend.includes(extraFile) && fs.existsSync(extraFile)) {
                  filesToSend.push(extraFile);
                }
              }
            }
            for (const localFile of filesToSend) {
              try {
                const sentMedia = await sendWeixinMediaFile(
                  {
                    baseUrl: account.baseUrl,
                    botToken: account.botToken,
                    toUserId: last.rawChatId,
                    contextToken: last.contextToken || latestContextTokens.get(last.rawChatId) || '',
                    filePath: localFile,
                  },
                  fetchImpl,
                );
                linkKey(sentMedia.messageKey);
                log(
                  'info',
                  `[weixin:${account.name}] Auto-uploaded ${sentMedia.kind} "${sentMedia.fileName}" -> ${last.rawChatId}`,
                );
              } catch (err) {
                log(
                  'error',
                  `[weixin:${account.name}] Failed to auto-upload "${localFile}":`,
                  err?.message || String(err),
                );
                await safeReply({
                  account,
                  toUserId: last.rawChatId,
                  contextToken: last.contextToken,
                  text: `⚠️ 文件「${path.basename(localFile)}」自动回传微信失败：${err?.message || err}`,
                });
              }
            }
          }

          return sentKey;
        },
        config,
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

  async function handleInboundMessage(msg) {
    const config = getConfig();
    const account = getFreshAccount(config);
    if (!account) return;

    const access = evaluateWeixinAccess(msg, account.allowedUserIds);
    if (access.userId && access.contextToken) {
      latestContextTokens.set(access.userId, access.contextToken);
    }

    if (!access.allowed) {
      if (access.reason === 'whitelist_empty' && access.userId && access.contextToken) {
        log(
          'warn',
          `[weixin:${account.name}] Whitelist is empty. Rejected DM from user_id=${access.userId}. Sent onboarding reply.`,
        );
        await safeReply({
          account,
          toUserId: access.userId,
          contextToken: access.contextToken,
          text: [
            `⚠️ 安全拦截：微信账号「${account.name}」尚未配置白名单，已拒绝执行。`,
            `你的微信 user_id 是：${access.userId}`,
            `请将它填入 ${config.configPath} 中对应账号的 allowedUserIds 数组后再次发送指令（热加载，无需重启）。`,
          ].join('\n'),
        });
        return;
      }

      if (access.reason !== 'non_user_message') {
        log('info', `[weixin:${account.name}] Ignored message (reason=${access.reason}, user_id=${access.userId || 'n/a'})`);
      }
      return;
    }

    if (dedup.hasOrAdd(access.messageId)) {
      log('info', `[weixin:${account.name}] Skipped duplicate message_id=${access.messageId}`);
      return;
    }

    const extracted = extractWeixinText(msg);
    const quoteInfo = extractWeixinQuotedInfo(msg);
    const quotedText = quoteInfo.quotedText;
    if (quoteInfo.refMsgId || quotedText) {
      log(
        'info',
        `[weixin:${account.name}] Quote-reply detected (refMsgId=${quoteInfo.refMsgId || '-'}, hasText=${Boolean(quotedText)})`,
      );
    }
    const mediaDescriptors = extractMediaDescriptors(msg);
    const savedAttachments = [];
    const failedAttachments = [];

    const weixinInboxDir = config?.weixin?.inboxDir || DEFAULT_WEIXIN_INBOX_DIR;
    for (const desc of mediaDescriptors) {
      try {
        const saved = await downloadWeixinMedia(desc, {
          inboxDir: weixinInboxDir,
          fetchImpl,
        });
        savedAttachments.push(saved);
        log(
          'info',
          `[weixin:${account.name}] Saved ${saved.label} "${saved.originalName}" (${saved.sizeLabel}) -> ${saved.savedPath}`,
        );
      } catch (err) {
        const reason = `${desc.fileName || desc.label}: ${err?.message || err}`;
        failedAttachments.push(reason);
        log('error', `[weixin:${account.name}] Failed to download/decrypt attachment (${reason})`);
      }
    }

    const composedText = composeWeixinPromptText(
      extracted.ok ? extracted.text : '',
      savedAttachments,
      failedAttachments,
    );

    if (!composedText) {
      await safeReply({
        account,
        toUserId: access.userId,
        contextToken: access.contextToken,
        text: `⚠️ ${extracted.reason}`,
      });
      return;
    }

    if (savedAttachments.length === 0 && !extracted.ok && failedAttachments.length > 0) {
      await safeReply({
        account,
        toUserId: access.userId,
        contextToken: access.contextToken,
        text: `❌ 微信附件下载/解密失败：\n${failedAttachments.join('\n')}`,
      });
      return;
    }

    const safeAcc = sanitizeAccountId(account.id);
    const chatKey = `wx:${safeAcc}:${access.userId}`;
    const messageKey = `wx:${safeAcc}:${access.userId}:${access.messageId}`;
    const parentMessageKey = quoteInfo.refMsgId ? `wx:${safeAcc}:${access.userId}:${quoteInfo.refMsgId}` : '';
    const rootMessageKey = quoteInfo.refMsgId ? `wx:${access.userId}:${quoteInfo.refMsgId}` : '';

    coalescer.windowMs = config.coalesceWindowMs ?? 1500;
    await coalescer.push(chatKey, {
      chatKey,
      messageKey,
      parentMessageKey,
      rootMessageKey,
      quotedText,
      isQuoted: Boolean(quoteInfo.refMsgId || quotedText),
      rawChatId: access.userId,
      rawMessageId: access.messageId,
      senderId: access.userId,
      contextToken: access.contextToken,
      text: composedText,
    });
  }

  async function pollLoop() {
    let backoffMs = 2000;
    let pollTimeoutMs = 40_000;

    while (!stopped) {
      const config = getConfig();
      const account = getFreshAccount(config);
      if (!account) {
        await new Promise((resolve) => setTimeout(resolve, 10_000));
        continue;
      }

      try {
        const resp = await getWeixinUpdates(
          {
            baseUrl: account.baseUrl,
            botToken: account.botToken,
            getUpdatesBuf: cursor,
            timeoutMs: pollTimeoutMs,
          },
          fetchImpl,
        );

        if (resp?.errcode === -14) {
          log(
            'error',
            `[weixin:${account.name}] iLink 会话已过期 (errcode=-14)，请运行 \`npm run login:weixin -- --name "${account.name}"\` 重新扫码。暂停 60 秒后重试。`,
          );
          void notifier?.notify(
            `weixin-expired:${account.id}`,
            `⚠️ 微信账号「${account.name}」iLink 会话已过期 (errcode=-14)，请在本机终端运行 \`npm run login:weixin -- --name "${account.name}"\` 重新扫码刷新。`,
            { excludeChannel: 'weixin' },
          );
          await new Promise((resolve) => setTimeout(resolve, 60_000));
          continue;
        }

        if (resp?.ret && resp.ret !== 0 && resp.errcode) {
          throw new Error(`iLink getupdates error ret=${resp.ret} errcode=${resp.errcode} errmsg=${resp.errmsg || ''}`);
        }

        backoffMs = 2000;
        if (typeof resp?.longpolling_timeout_ms === 'number' && resp.longpolling_timeout_ms >= 5000) {
          pollTimeoutMs = Math.min(resp.longpolling_timeout_ms + 10_000, 90_000);
        }

        if (typeof resp?.get_updates_buf === 'string' && resp.get_updates_buf !== cursor) {
          cursor = resp.get_updates_buf;
          saveWeixinCursor(cursor, cursorPath);
        }

        const msgs = Array.isArray(resp?.msgs) ? resp.msgs : [];
        for (const msg of msgs) {
          void handleInboundMessage(msg).catch((err) => {
            log('error', `[weixin:${account.name}] Unhandled error in handleInboundMessage:`, err?.message || String(err));
          });
        }
      } catch (err) {
        if (err?.name === 'AbortError') {
          continue;
        }
        log('error', `[weixin:${account.name}] getupdates error (retry in ${backoffMs / 1000}s):`, err?.message || String(err));
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        backoffMs = Math.min(backoffMs * 2, 30_000);
      }
    }
  }

  log(
    'info',
    `[weixin:${initialAccount.name}] Starting iLink Long Polling (id=${accountId}, baseUrl=${initialAccount.baseUrl}, whitelistCount=${initialAccount.allowedUserIds.length})`,
  );
  void pollLoop();

  return {
    stop() {
      stopped = true;
      coalescer.dispose();
    },
  };
}

export function startWeixinChannel({
  getConfig,
  getSessionStore,
  activeWatchers,
  communication = null,
  approvalBroker = null,
  onReloadRequested = null,
  notifier = null,
  log,
  fetchImpl = fetch,
  cursorBaseDir = DATA_DIR,
}) {
  const initialAccounts = getActiveWeixinAccounts(getConfig());
  if (initialAccounts.length === 0) {
    log('info', '[weixin] Not enabled or no active accounts; skipping WeChat iLink channel.');
    return null;
  }

  const pollers = new Map();

  function syncAccounts() {
    const accounts = getActiveWeixinAccounts(getConfig());
    for (let i = 0; i < accounts.length; i += 1) {
      const acc = accounts[i];
      if (!pollers.has(acc.id)) {
        const poller = startWeixinAccountPoller({
          accountId: acc.id,
          initialAccount: acc,
          isFirstAccount: i === 0 && pollers.size === 0,
          getConfig,
          getSessionStore,
          activeWatchers,
          communication,
          approvalBroker,
          onReloadRequested,
          notifier,
          log,
          fetchImpl,
          cursorBaseDir,
        });
        pollers.set(acc.id, poller);
      }
    }
  }

  syncAccounts();
  // Hot-discover newly scanned WeChat accounts added via `npm run login:weixin` without restart!
  const discoveryTimer = setInterval(syncAccounts, 10_000);
  if (typeof discoveryTimer.unref === 'function') {
    discoveryTimer.unref();
  }

  log('info', `[weixin] Started ${pollers.size} WeChat iLink account poller(s).`);

  return {
    stop() {
      clearInterval(discoveryTimer);
      for (const poller of pollers.values()) {
        poller.stop();
      }
      pollers.clear();
    },
  };
}
