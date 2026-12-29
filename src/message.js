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
 * Format a compact channel reply badge like `[AG]`, `[AG · 绘图bug]`, `[GPT]`, `[GPT · 调研]`.
 */
export function formatReplyBadge({ agentId = 'antigravity', agentLabel = '', topic = '' } = {}) {
  const shortAgent =
    agentId === 'antigravity'
      ? 'AG'
      : agentId === 'acp'
        ? 'ACP'
        : agentId === 'codex'
          ? 'GPT'
          : String(agentLabel || agentId || 'Agent').trim();
  const cleanTopic = String(topic || '').trim();
  return cleanTopic ? `[${shortAgent} · ${cleanTopic}]` : `[${shortAgent}]`;
}

/**
 * Strip leading `[AG ...]` / `[GPT ...]` / `[引用消息: ...]` prefixes for clean quote matching.
 */
export function stripReplyBadge(text) {
  return String(text || '')
    .trim()
    .replace(/^\[(?:AG|GPT|[^\]\n]{1,24})(?:\s*·\s*[^\]\n]{1,32})?\]\s*/i, '')
    .trim();
}

/**
 * Build a concise, mobile-friendly command directory for `/order` / `/help`.
 */
export function formatCommandsHelpText(agentRegistry = null) {
  const extraAgents = Object.values(agentRegistry?.providers || {})
    .filter((a) => a.enabled && a.id !== 'antigravity' && a.id !== 'codex')
    .map((a) => `/${a.id}（${a.label}）`);

  const lines = [
    '📋 当前支持的快捷指令（微信 / 飞书 / TG 通用）',
    '',
    '【话题管理（解决单窗串台）】',
    '- /t <话题名> [任务] ：创建或切回指定名称的独立话题（支持语音续聊）',
    '- /t <编号> [任务] ：按 /ls 编号秒切回历史话题',
    '- /ls 或 /topics ：查看最近活跃话题列表（含编号与绑定 Agent）',
    '- /rename <新名称> ：给当前会话命名/重命名（便于在 /ls 中长期保留）',
    '- /del <编号或话题名> ：删除已结束的旧话题',
    '- /new 或 /reset ：清空当前上下文并恢复默认 Agent（Antigravity）',
    '- 微信长按「引用」历史回复 ：自动跳回对应旧会话续聊',
    '',
    '【本地 Agent 路由】',
    '- 直接发消息/语音 ：默认走当前会话 Agent（未切换时为 Antigravity）',
    '- /acp <任务> ：路由给本地 Antigravity ACP（支持手机端原生协议审批与真取消）',
    '- /gpt <任务> 或 /codex <任务> ：路由给本地 ChatGPT / Codex',
    '- /use <agent> ：将当前窗口默认切换为指定 Agent（如 /use gpt、/use antigravity）',
    '- /agent <名称> <任务> ：单次指定任意已配置的本地 Agent',
    '- /agents ：查看所有可用本地 Agent、状态与触发别名',
  ];

  if (extraAgents.length > 0) {
    lines.push(`- 已扩展自定义 Agent：${extraAgents.join('、')}`);
  }

  lines.push(
    '',
    '【多 Agent 协作（A2A，不影响当前话题）】',
    '- /compare <问题> ：并发询问 Antigravity + Codex（只读对比结论）',
    '- /review <目标> ：纯只读审查（默认交由 reviewer 角色评审，不修改代码）',
    '- /coop <任务> ：Antigravity 执行 → Codex 只读评审 → 按需修正闭环',
    '- /discuss <议题> ：多模型有界讨论并提炼收敛结论',
    '- /ask <agent/角色> <问题> ：单次只读咨询（如 /ask reviewer 检查并发风险）',
    '',
    '【远程权限审批（飞书 / 微信 / TG 通用）】',
    '- /y <短码> 或 /approve <短码> ：本次批准指定待审批操作（Allow Once）',
    '- /n <短码> 或 /reject <短码> ：拒绝该操作并让 Agent 继续调整',
    '- /c <短码> 或 /cancel <短码> ：拒绝该操作并立即中止本轮',
    '- /approvals ：查看当前会话全部待审批清单',
    '',
    '【控制与状态】',
    '- /stop 或 /cancel ：立即中止当前会话正在执行的任务（含协作任务与待审批）',
    '- /status ：查看网关 PID、运行时长、Antigravity 探针、A2A 通信与各 Agent 状态',
    '- /reload ：远程平滑重启独立网关（约 1~2 秒恢复，无需重启 Antigravity）',
    '- /order 或 /help ：查看本指令清单',
  );

  return lines.join('\n');
}

/**
 * Parse bridge slash commands at the start of text:
 * - /new, /reset, /新对话, 新对话 (+ optional prompt) -> forceNew
 * - /order, /help, /commands, /指令 -> list_commands
 * - /ls, /topics, /话题 -> list_topics
 * - /t <nameOrIdx> [prompt], /topic <nameOrIdx> [prompt] -> topic
 * - /agents (or bare /agent) -> list_agents
 * - /status -> status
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

  if (/^\/(?:order|help|commands|指令)$/i.test(trimmed)) {
    return {
      action: 'list_commands',
      forceNew: false,
      agent: '',
      text: '',
    };
  }

  if (/^\/(?:approvals|待审批)$/i.test(trimmed)) {
    return {
      action: 'list_approvals',
      forceNew: false,
      agent: '',
      text: '',
    };
  }

  const approveMatch = trimmed.match(/^\/(?:y|approve)\s+([a-zA-Z0-9_-]{4,32})$/i);
  if (approveMatch) {
    return {
      action: 'approval_decision',
      decision: 'accept',
      code: String(approveMatch[1] || '').trim(),
      forceNew: false,
      agent: '',
      text: '',
    };
  }

  const rejectMatch = trimmed.match(/^\/(?:n|reject)\s+([a-zA-Z0-9_-]{4,32})$/i);
  if (rejectMatch) {
    return {
      action: 'approval_decision',
      decision: 'decline',
      code: String(rejectMatch[1] || '').trim(),
      forceNew: false,
      agent: '',
      text: '',
    };
  }

  const cancelApprovalMatch = trimmed.match(/^\/(?:c|cancel)\s+([a-zA-Z0-9_-]{4,32})$/i);
  if (cancelApprovalMatch) {
    return {
      action: 'approval_decision',
      decision: 'cancel',
      code: String(cancelApprovalMatch[1] || '').trim(),
      forceNew: false,
      agent: '',
      text: '',
    };
  }

  if (/^\/(?:stop|cancel|abort|停止)$/i.test(trimmed)) {
    return {
      action: 'stop',
      forceNew: false,
      agent: '',
      text: '',
    };
  }

  if (/^\/(?:reload|restart|重启)$/i.test(trimmed)) {
    return {
      action: 'reload',
      forceNew: false,
      agent: '',
      text: '',
    };
  }

  const renameMatch = trimmed.match(/^\/(?:rename|重命名)\s+([^\s]+)$/i);
  if (renameMatch) {
    return {
      action: 'rename_topic',
      forceNew: false,
      topic: String(renameMatch[1] || '').trim(),
      agent: '',
      text: '',
    };
  }

  const delMatch = trimmed.match(/^\/(?:del|rm|delete|删除)\s+([^\s]+)$/i);
  if (delMatch) {
    return {
      action: 'delete_topic',
      forceNew: false,
      topic: String(delMatch[1] || '').trim(),
      agent: '',
      text: '',
    };
  }

  const compareMatch = trimmed.match(/^\/(?:compare|对比)\s+([\s\S]+)$/i);
  if (compareMatch) {
    return {
      action: 'compare',
      forceNew: false,
      agent: '',
      text: String(compareMatch[1] || '').trim(),
    };
  }

  const coopMatch = trimmed.match(/^\/(?:coop|协作)\s+([\s\S]+)$/i);
  if (coopMatch) {
    return {
      action: 'coop',
      forceNew: false,
      agent: '',
      text: String(coopMatch[1] || '').trim(),
    };
  }

  const reviewMatch = trimmed.match(/^\/(?:review|评审)\s+([\s\S]+)$/i);
  if (reviewMatch) {
    return {
      action: 'ask_agent',
      forceNew: false,
      agent: 'reviewer',
      rawAgent: 'reviewer',
      text: String(reviewMatch[1] || '').trim(),
    };
  }

  const discussMatch = trimmed.match(/^\/(?:discuss|讨论)\s+([\s\S]+)$/i);
  if (discussMatch) {
    return {
      action: 'discuss',
      forceNew: false,
      agent: '',
      text: String(discussMatch[1] || '').trim(),
    };
  }

  const askMatch = trimmed.match(/^\/(?:ask|咨询)\s+([a-zA-Z0-9._-]+)\s+([\s\S]+)$/i);
  if (askMatch) {
    const requested = String(askMatch[1] || '').trim().toLowerCase();
    const resolved = agentRegistry?.aliasToId?.[requested] || requested;
    return {
      action: 'ask_agent',
      forceNew: false,
      agent: resolved,
      rawAgent: requested,
      text: String(askMatch[2] || '').trim(),
    };
  }

  if (/^\/(?:ls|topics|topic|t|话题)$/i.test(trimmed)) {
    return {
      action: 'list_topics',
      forceNew: false,
      agent: '',
      text: '',
    };
  }

  const topicMatch = trimmed.match(/^\/(?:t|topic|话题)\s+([^\s]+)(?:\s+([\s\S]*))?$/i);
  if (topicMatch) {
    const topic = String(topicMatch[1] || '').trim();
    const trailingRaw = String(topicMatch[2] || '').trim();
    let nestedAgent = '';
    let nestedRawAgent = '';
    let finalText = trailingRaw;
    if (trailingRaw && agentRegistry?.aliasToId) {
      const inner = parseUserCommand(trailingRaw, agentRegistry);
      if (inner.action === 'message' && inner.agent) {
        nestedAgent = inner.agent;
        nestedRawAgent = inner.rawAgent || inner.agent;
        finalText = inner.text;
      }
    }
    return {
      action: 'topic',
      forceNew: false,
      topic,
      agent: nestedAgent,
      rawAgent: nestedRawAgent,
      text: finalText,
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
  const isA2a = channel === 'a2a';
  const isTelegram = channel === 'telegram';
  const isWeixin = channel === 'weixin';
  const channelLabel = isA2a ? 'A2A 内部协作' : isTelegram ? 'Telegram' : isWeixin ? '微信' : '飞书';
  const titlePrefix = isA2a ? 'A2A' : isTelegram ? 'TG' : isWeixin ? 'WX' : '飞书';
  const tagName = isA2a ? 'a2a' : isTelegram ? 'telegram' : isWeixin ? 'weixin' : 'feishu';
  const cleanText = String(text || '').trim();
  const firstLine = cleanText.split(/\r?\n/)[0] || `${channelLabel}任务`;
  const shortTitle = firstLine.length > 32 ? `${firstLine.slice(0, 32)}…` : firstLine;

  if (isA2a) {
    const payload = {
      title: `${titlePrefix}: ${shortTitle}`,
      model,
      tags: [tagName],
      prompt: [{ text: cleanText }],
    };
    if (projectId) {
      payload.projectId = projectId;
    }
    return payload;
  }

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

  sections.push('', '---', `【${channelLabel}回传说明】`);

  if (!isTelegram && !isWeixin && messageId) {
    sections.push(`- message_id: ${messageId}`);
  }

  sections.push(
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
