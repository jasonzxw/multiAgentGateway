/**
 * Simple bounded TTL deduplicator for Feishu message_id redeliveries.
 */
export class MessageDeduplicator {
  constructor({ maxSize = 500, ttlMs = 10 * 60 * 1000 } = {}) {
    this.maxSize = maxSize;
    this.ttlMs = ttlMs;
    this.seen = new Map();
  }

  hasOrAdd(messageId, now = Date.now()) {
    if (!messageId) return false;
    this.#prune(now);
    const existing = this.seen.get(messageId);
    if (existing !== undefined && now - existing < this.ttlMs) {
      return true;
    }
    this.seen.set(messageId, now);
    if (this.seen.size > this.maxSize) {
      const oldestKey = this.seen.keys().next().value;
      this.seen.delete(oldestKey);
    }
    return false;
  }

  #prune(now) {
    for (const [id, ts] of this.seen.entries()) {
      if (now - ts >= this.ttlMs) {
        this.seen.delete(id);
      }
    }
  }
}

/**
 * Evaluate whether an incoming Feishu im.message.receive_v1 event is authorized
 * under the strict private-DM + open_id whitelist policy.
 *
 * Returns one of:
 * - { allowed: true, openId, chatId, messageId }
 * - { allowed: false, reason: 'non_user_sender' | 'non_private_chat' | 'missing_open_id' | 'whitelist_empty' | 'unauthorized_sender', openId?, chatId?, messageId? }
 */
export function evaluateAccess(event, allowedOpenIds = []) {
  const sender = event?.sender || {};
  const message = event?.message || {};
  const openId = sender?.sender_id?.open_id || '';
  const chatId = message?.chat_id || '';
  const messageId = message?.message_id || '';

  if (sender.sender_type && sender.sender_type !== 'user') {
    return { allowed: false, reason: 'non_user_sender', openId, chatId, messageId };
  }

  if (message.chat_type !== 'p2p') {
    return { allowed: false, reason: 'non_private_chat', openId, chatId, messageId };
  }

  if (!openId) {
    return { allowed: false, reason: 'missing_open_id', openId, chatId, messageId };
  }

  if (!Array.isArray(allowedOpenIds) || allowedOpenIds.length === 0) {
    return { allowed: false, reason: 'whitelist_empty', openId, chatId, messageId };
  }

  if (!allowedOpenIds.includes(openId)) {
    return { allowed: false, reason: 'unauthorized_sender', openId, chatId, messageId };
  }

  return { allowed: true, openId, chatId, messageId };
}

/**
 * Extract readable text from Feishu message content (supports text and post).
 */
export function extractMessageText(message) {
  const messageType = message?.message_type || '';
  const rawContent = message?.content || '';

  if (messageType === 'text') {
    try {
      const parsed = JSON.parse(rawContent);
      return { ok: true, text: String(parsed.text || '').trim() };
    } catch {
      return { ok: true, text: String(rawContent).trim() };
    }
  }

  if (messageType === 'post') {
    try {
      const parsed = JSON.parse(rawContent);
      const localeBody = parsed.zh_cn || parsed.en_us || parsed;
      const lines = [];
      if (localeBody.title) {
        lines.push(String(localeBody.title).trim());
      }
      if (Array.isArray(localeBody.content)) {
        for (const paragraph of localeBody.content) {
          if (!Array.isArray(paragraph)) continue;
          const line = paragraph
            .map((node) => {
              if (!node || typeof node !== 'object') return '';
              if (node.tag === 'text') return node.text || '';
              if (node.tag === 'a') return node.href ? `${node.text || node.href} (${node.href})` : (node.text || '');
              if (node.tag === 'at') return `@${node.user_name || node.user_id || ''}`;
              return '';
            })
            .join('')
            .trim();
          if (line) lines.push(line);
        }
      }
      return { ok: true, text: lines.join('\n').trim() };
    } catch {
      return { ok: false, reason: `无法解析富文本消息 (${messageType})` };
    }
  }

  return {
    ok: false,
    reason: `暂不支持 ${messageType || '未知'} 类型消息，请直接发送文字指令。`,
  };
}

/**
 * Parse bridge slash commands at the start of text:
 * - /new, /reset, /新对话, 新对话 (+ optional prompt) -> forceNew
 * - /agents (or bare /agent) -> list_agents
 * - /use <agent> or /switch <agent> -> use_agent
 * - /agent <name> <prompt> -> message routed to <name>
 * - /<agentAlias> [prompt] (when alias exists in agentRegistry) -> message routed to agent (or use_agent if no prompt)
 */
export function parseUserCommand(rawText, agentRegistry = null) {
  const trimmed = String(rawText || '').trim();

  const newMatch = trimmed.match(/^(\/(?:new|reset|新对话)|新对话)(?:\s+([\s\S]*))?$/i);
  if (newMatch) {
    return {
      action: 'message',
      forceNew: true,
      agent: '',
      text: String(newMatch[2] || '').trim(),
    };
  }

  if (/^\/(?:agents|agent)$/i.test(trimmed)) {
    return {
      action: 'list_agents',
      forceNew: false,
      agent: '',
      text: '',
    };
  }

  if (/^\/status$/i.test(trimmed)) {
    return {
      action: 'status',
      forceNew: false,
      agent: '',
      text: '',
    };
  }

  const useMatch = trimmed.match(/^\/(?:use|switch)\s+([a-zA-Z0-9._-]+)(?:\s+([\s\S]*))?$/i);
  if (useMatch) {
    const requested = String(useMatch[1] || '').trim().toLowerCase();
    const trailing = String(useMatch[2] || '').trim();
    const resolved = agentRegistry?.aliasToId?.[requested] || requested;
    if (trailing) {
      return {
        action: 'message',
        forceNew: false,
        agent: resolved,
        rawAgent: requested,
        text: trailing,
      };
    }
    return {
      action: 'use_agent',
      forceNew: false,
      agent: resolved,
      rawAgent: requested,
      text: '',
    };
  }

  const explicitAgentMatch = trimmed.match(/^\/agent\s+([a-zA-Z0-9._-]+)(?:\s+([\s\S]*))?$/i);
  if (explicitAgentMatch) {
    const requested = String(explicitAgentMatch[1] || '').trim().toLowerCase();
    const trailing = String(explicitAgentMatch[2] || '').trim();
    const resolved = agentRegistry?.aliasToId?.[requested] || requested;
    return {
      action: trailing ? 'message' : 'use_agent',
      forceNew: false,
      agent: resolved,
      rawAgent: requested,
      text: trailing,
    };
  }

  const slashMatch = trimmed.match(/^\/([a-zA-Z0-9._-]+)(?:\s+([\s\S]*))?$/);
  if (slashMatch && agentRegistry?.aliasToId) {
    const token = String(slashMatch[1] || '').trim().toLowerCase();
    const resolved = agentRegistry.aliasToId[token];
    if (resolved) {
      const trailing = String(slashMatch[2] || '').trim();
      return {
        action: trailing ? 'message' : 'use_agent',
        forceNew: false,
        agent: resolved,
        rawAgent: token,
        text: trailing,
      };
    }
  }

  return {
    action: 'message',
    forceNew: false,
    agent: '',
    text: trimmed,
  };
}

/**
 * Build the CreateConversation payload for Antigravity's local ConversationService.
 */
export function buildConversationPayload({
  text,
  chatId,
  messageId,
  openId,
  projectId,
  model = 'flash',
  replyScriptPath,
  priorThread = null,
  channel = 'feishu',
}) {
  const isTelegram = channel === 'telegram';
  const isWeixin = channel === 'weixin';
  const channelLabel = isTelegram ? 'Telegram' : isWeixin ? '微信' : '飞书';
  const titlePrefix = isTelegram ? 'TG' : isWeixin ? 'WX' : '飞书';
  const tagName = isTelegram ? 'telegram' : isWeixin ? 'weixin' : 'feishu';
  const cleanText = String(text || '').trim();
  const firstLine = cleanText.split(/\r?\n/)[0] || `${channelLabel}任务`;
  const shortTitle = firstLine.length > 32 ? `${firstLine.slice(0, 32)}…` : firstLine;

  const priorTurns = Array.isArray(priorThread?.turns) ? priorThread.turns : [];
  const isContinuation = priorTurns.length > 0;

  const sections = [];
  if (isContinuation) {
    const prevConvId = priorThread.lastConversationId || 'unknown';
    sections.push(
      `【延续上一个${channelLabel}对话（上轮对话 ID: ${prevConvId}）】`,
      `以下是你与用户刚才在${channelLabel}里完成的对话记录，请将其视为同一会话的直接上下文继续执行用户的最新回复（例如用户回复「确认」时，直接执行上轮已预检确认的下一步，不要重复做已完成的只读预检）：`,
      '',
    );
    priorTurns.forEach((turn, idx) => {
      sections.push(`[第 ${idx + 1} 轮 - 用户]`);
      sections.push(turn.userText || '(无内容)');
      if (turn.assistantText) {
        sections.push(`[第 ${idx + 1} 轮 - 助手]`);
        sections.push(turn.assistantText);
      }
      sections.push('');
    });
    sections.push('---', '【用户最新回复】', '', cleanText);
  } else {
    sections.push(`【来自${channelLabel}私聊的任务指令】`, '', cleanText);
  }

  sections.push(
    '',
    '---',
    `【${channelLabel}回传说明】`,
    `- message_id: ${messageId}`,
    `- chat_id: ${chatId}`,
    `- sender_id: ${openId}`,
    `- 你只需正常完成任务，并在本轮最终回复里写出简洁清晰的结论（改动文件、关键结果、或阻塞原因）；Sidecar 会在本轮对话结束后自动把你的最终回复发回${channelLabel}（全程不触发联网审批弹窗）。`,
  );

  if (!isTelegram && !isWeixin && replyScriptPath) {
    sections.push(
      '- 如需主动中途推送进度或发送飞书卡片，再使用 feishu-reply skill 的纯前缀命令（方便 Always Allow 自动放行）：',
      `  node ${replyScriptPath} --message-id ${messageId} --text "简短进度"`,
      `  或先写入临时文件再运行：node ${replyScriptPath} --message-id ${messageId} --text-file <文件路径>`,
    );
  }

  const payload = {
    title: `${isContinuation ? `${titlePrefix}(续)` : titlePrefix}: ${shortTitle}`,
    model,
    tags: [tagName],
    prompt: [{ text: sections.join('\n') }],
  };

  if (projectId) {
    payload.projectId = projectId;
  }

  return payload;
}
