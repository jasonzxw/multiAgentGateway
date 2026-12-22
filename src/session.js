import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { stripReplyBadge } from './message.js';

export const DEFAULT_SESSION_FILE = path.join(DATA_DIR, 'sessions.json');
const MAX_TURNS_PER_THREAD = 6;
const MAX_THREADS = 100;
const MAX_MESSAGE_LINKS = 500;
const MAX_TURN_TEXT_CHARS = 2500;

function truncateText(text, maxChars = MAX_TURN_TEXT_CHARS) {
  const clean = String(text || '').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}\n…(已截断)`;
}

function normalizeForQuoteMatch(text) {
  return stripReplyBadge(text)
    .replace(/^\[引用消息:[^\]]*\]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Persistent lightweight store mapping Feishu/Telegram/WeChat messages, named topics,
 * and chats to multi-turn Antigravity / Codex / local Agent sessions.
 */
export class SessionStore {
  constructor({
    filePath = DEFAULT_SESSION_FILE,
    sessionTimeoutMs = 15 * 60 * 1000,
    nowFn = () => Date.now(),
  } = {}) {
    this.filePath = filePath;
    this.sessionTimeoutMs = sessionTimeoutMs;
    this.nowFn = nowFn;
    this.state = {
      threads: {},
      chatLatest: {},
      chatAgent: {},
      chatTopics: {},
      pendingTopic: {},
      messageToThread: {},
    };
    this.load();
  }

  load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        this.state = {
          threads: parsed.threads || {},
          chatLatest: parsed.chatLatest || {},
          chatAgent: parsed.chatAgent || {},
          chatTopics: parsed.chatTopics || {},
          pendingTopic: parsed.pendingTopic || {},
          messageToThread: parsed.messageToThread || {},
        };
      }
    } catch {
      // Corrupt or unreadable state file: start fresh cleanly.
    }
  }

  getChatAgent(chatId) {
    if (!chatId) return '';
    return String(this.state.chatAgent?.[chatId] || '').trim();
  }

  setChatAgent(chatId, agentId) {
    if (!chatId) return;
    if (!this.state.chatAgent) this.state.chatAgent = {};
    if (agentId) {
      this.state.chatAgent[chatId] = String(agentId).trim();
    } else {
      delete this.state.chatAgent[chatId];
    }
    this.save();
  }

  clearChatAgent(chatId) {
    if (!chatId || !this.state.chatAgent?.[chatId]) return;
    delete this.state.chatAgent[chatId];
    this.save();
  }

  getPendingTopic(chatId) {
    if (!chatId) return '';
    return String(this.state.pendingTopic?.[chatId] || '').trim();
  }

  setPendingTopic(chatId, topicName) {
    if (!chatId) return;
    if (!this.state.pendingTopic) this.state.pendingTopic = {};
    const clean = String(topicName || '').trim();
    if (clean) {
      this.state.pendingTopic[chatId] = clean;
    } else {
      delete this.state.pendingTopic[chatId];
    }
    this.save();
  }

  clearPendingTopic(chatId) {
    if (!chatId || !this.state.pendingTopic?.[chatId]) return;
    delete this.state.pendingTopic[chatId];
    this.save();
  }

  bindThreadTopic(chatId, threadId, topicName) {
    const clean = String(topicName || '').trim();
    if (!chatId || !threadId || !clean || !this.state.threads[threadId]) return;
    if (!this.state.chatTopics) this.state.chatTopics = {};
    if (!this.state.chatTopics[chatId]) this.state.chatTopics[chatId] = {};
    const oldTopic = this.state.threads[threadId].topic;
    if (oldTopic && oldTopic !== clean && this.state.chatTopics[chatId][oldTopic] === threadId) {
      delete this.state.chatTopics[chatId][oldTopic];
    }
    this.state.threads[threadId].topic = clean;
    this.state.chatTopics[chatId][clean] = threadId;
    this.save();
  }

  deleteThread(chatId, threadId) {
    const thread = this.state.threads?.[threadId];
    if (!thread) return null;
    delete this.state.threads[threadId];
    if (chatId && this.state.chatLatest?.[chatId] === threadId) {
      delete this.state.chatLatest[chatId];
    }
    if (chatId && this.state.chatTopics?.[chatId]) {
      for (const [name, tid] of Object.entries(this.state.chatTopics[chatId])) {
        if (tid === threadId) {
          delete this.state.chatTopics[chatId][name];
        }
      }
    }
    if (this.state.messageToThread) {
      for (const [mid, tid] of Object.entries(this.state.messageToThread)) {
        if (tid === threadId) {
          delete this.state.messageToThread[mid];
        }
      }
    }
    this.save();
    return thread;
  }

  findThreadByTopic(chatId, topicName) {
    const clean = String(topicName || '').trim();
    if (!chatId || !clean) return null;
    const topics = this.state.chatTopics?.[chatId] || {};
    let threadId = topics[clean];
    if (!threadId) {
      const lower = clean.toLowerCase();
      for (const [name, tid] of Object.entries(topics)) {
        if (name.toLowerCase() === lower) {
          threadId = tid;
          break;
        }
      }
    }
    if (threadId && this.state.threads[threadId]) {
      return this.state.threads[threadId];
    }
    return null;
  }

  listChatThreads(chatId, limit = 8) {
    if (!chatId) return [];
    const activeId = this.state.chatLatest?.[chatId] || '';
    const matched = Object.values(this.state.threads || {})
      .filter((t) => t && t.chatId === chatId)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, limit);

    return matched.map((t, idx) => {
      const turns = Array.isArray(t.turns) ? t.turns : [];
      const lastTurn = turns[turns.length - 1] || {};
      const firstTurn = turns[0] || {};
      const previewSource = lastTurn.userText || firstTurn.userText || '';
      const preview = String(previewSource).replace(/\s+/g, ' ').trim().slice(0, 36);
      return {
        index: idx + 1,
        id: t.id,
        topic: String(t.topic || '').trim(),
        agent: t.agent || 'antigravity',
        agentSessionId: t.agentSessionId || t.lastConversationId || '',
        updatedAt: t.updatedAt || 0,
        turnCount: turns.length,
        preview,
        isActive: t.id === activeId,
      };
    });
  }

  activateThread(chatId, threadId) {
    if (!chatId || !threadId || !this.state.threads[threadId]) return null;
    const thread = this.state.threads[threadId];
    thread.updatedAt = this.nowFn();
    this.state.chatLatest[chatId] = threadId;
    if (!this.state.chatAgent) this.state.chatAgent = {};
    this.state.chatAgent[chatId] = thread.agent || 'antigravity';
    if (this.state.pendingTopic?.[chatId]) {
      delete this.state.pendingTopic[chatId];
    }
    this.save();
    return thread;
  }

  /**
   * Match a WeChat quote-reply text back to the historical thread that produced it (no timeout).
   */
  findThreadByQuotedText(chatId, quotedText) {
    if (!chatId || !quotedText) return null;
    const needle = normalizeForQuoteMatch(quotedText);
    if (!needle || needle.length < 2) return null;

    const candidates = Object.values(this.state.threads || {})
      .filter((t) => t && t.chatId === chatId)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    // Also allow matching by leading slice when WeChat truncates long quoted messages
    const probe = needle.length > 80 ? needle.slice(0, 80) : needle;

    for (const thread of candidates) {
      const turns = Array.isArray(thread.turns) ? thread.turns : [];
      for (let i = turns.length - 1; i >= 0; i -= 1) {
        const turn = turns[i];
        const aNorm = normalizeForQuoteMatch(turn.assistantText || '');
        const uNorm = normalizeForQuoteMatch(turn.userText || '');

        if (needle.length >= 8) {
          if (aNorm && (aNorm.includes(probe) || (aNorm.length >= 12 && needle.includes(aNorm.slice(0, 60))))) {
            return thread;
          }
          if (uNorm && (uNorm.includes(probe) || (uNorm.length >= 12 && needle.includes(uNorm.slice(0, 60))))) {
            return thread;
          }
        } else if ((aNorm && aNorm === needle) || (uNorm && uNorm === needle)) {
          return thread;
        }
      }
    }
    return null;
  }

  save() {
    try {
      this.#prune();
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.state, null, 2), 'utf8');
    } catch {
      // Best-effort persistence.
    }
  }

  /**
   * Resolve an existing thread for an incoming message:
   * 1. If forceNew is true (/new), return null.
   * 2. If user quote-replied by message ID (parentId or rootId), match that exact thread (no timeout).
   * 3. If user quote-replied by text (WeChat ref_msg), match historical thread by text fingerprint (no timeout).
   * 4. Otherwise, match the chat's latest thread if active within sessionTimeoutMs.
   */
  resolveThread({ chatId, parentId = '', rootId = '', quotedText = '', forceNew = false }) {
    if (forceNew) return null;

    const linkedId =
      (parentId && this.state.messageToThread[parentId]) ||
      (rootId && this.state.messageToThread[rootId]) ||
      '';

    if (linkedId && this.state.threads[linkedId]) {
      return this.state.threads[linkedId];
    }

    if (quotedText && chatId) {
      const quotedThread = this.findThreadByQuotedText(chatId, quotedText);
      if (quotedThread) {
        return quotedThread;
      }
    }

    const latestId = chatId ? this.state.chatLatest[chatId] : '';
    const latestThread = latestId ? this.state.threads[latestId] : null;
    if (!latestThread) return null;

    if (this.nowFn() - (latestThread.updatedAt || 0) <= this.sessionTimeoutMs) {
      return latestThread;
    }

    return null;
  }

  /**
   * Record a newly started turn (before assistant reply finishes) and link message IDs.
   */
  recordUserTurn({
    threadId,
    chatId,
    userMessageId,
    conversationId,
    userText,
    agent = 'antigravity',
    agentSessionId = '',
    topic = '',
  }) {
    const now = this.nowFn();
    const id = threadId || userMessageId || conversationId || `thread_${now}`;
    const pendingTopicName = !threadId && chatId ? this.getPendingTopic(chatId) : '';
    const effectiveTopic = String(topic || pendingTopicName || '').trim();

    const existing = this.state.threads[id] || {
      id,
      chatId,
      topic: effectiveTopic,
      agent: agent || 'antigravity',
      agentSessionId: '',
      createdAt: now,
      updatedAt: now,
      lastConversationId: '',
      turns: [],
    };

    existing.updatedAt = now;
    existing.agent = agent || existing.agent || 'antigravity';
    if (effectiveTopic) {
      existing.topic = effectiveTopic;
    }
    existing.lastConversationId = conversationId || existing.lastConversationId;
    if (agentSessionId) {
      existing.agentSessionId = agentSessionId;
    } else if (existing.agent === 'antigravity' && conversationId) {
      existing.agentSessionId = conversationId;
    }
    existing.turns.push({
      userMessageId,
      conversationId,
      agent: existing.agent,
      userText: truncateText(userText),
      assistantText: '',
      timestamp: now,
    });
    if (existing.turns.length > MAX_TURNS_PER_THREAD) {
      existing.turns = existing.turns.slice(-MAX_TURNS_PER_THREAD);
    }

    this.state.threads[id] = existing;
    if (chatId) {
      this.state.chatLatest[chatId] = id;
      if (existing.topic) {
        if (!this.state.chatTopics) this.state.chatTopics = {};
        if (!this.state.chatTopics[chatId]) this.state.chatTopics[chatId] = {};
        this.state.chatTopics[chatId][existing.topic] = id;
      }
      if (pendingTopicName && this.state.pendingTopic?.[chatId]) {
        delete this.state.pendingTopic[chatId];
      }
    }
    if (userMessageId) this.state.messageToThread[userMessageId] = id;

    this.save();
    return existing;
  }

  setThreadAgentSession(threadId, agentId, agentSessionId) {
    const thread = this.state.threads[threadId];
    if (!thread) return;
    if (agentId) thread.agent = agentId;
    if (agentSessionId) {
      thread.agentSessionId = agentSessionId;
      if (thread.agent === 'antigravity') {
        thread.lastConversationId = agentSessionId;
      }
    }
    thread.updatedAt = this.nowFn();
    this.save();
  }

  /**
   * Link a bot-sent reply message_id to a thread so quoting the bot works later.
   */
  linkMessage(messageId, threadId) {
    if (!messageId || !threadId || !this.state.threads[threadId]) return;
    this.state.messageToThread[messageId] = threadId;
    this.save();
  }

  /**
   * Save the assistant's final reply into the matching turn once the conversation completes.
   */
  recordAssistantReply({ threadId, conversationId, userMessageId, assistantText }) {
    const thread = this.state.threads[threadId];
    if (!thread) return;

    const now = this.nowFn();
    thread.updatedAt = now;
    const cleanReply = truncateText(assistantText);

    for (let i = thread.turns.length - 1; i >= 0; i -= 1) {
      const turn = thread.turns[i];
      if (
        (conversationId && turn.conversationId === conversationId) ||
        (userMessageId && turn.userMessageId === userMessageId)
      ) {
        turn.assistantText = cleanReply;
        break;
      }
    }

    this.save();
  }

  #prune() {
    const threadEntries = Object.entries(this.state.threads);
    if (threadEntries.length > MAX_THREADS) {
      threadEntries.sort((a, b) => (a[1].updatedAt || 0) - (b[1].updatedAt || 0));
      const toDelete = threadEntries.slice(0, threadEntries.length - MAX_THREADS);
      for (const [id] of toDelete) {
        delete this.state.threads[id];
      }
    }

    // Prune orphaned topic mappings
    if (this.state.chatTopics) {
      for (const [cid, map] of Object.entries(this.state.chatTopics)) {
        for (const [name, tid] of Object.entries(map || {})) {
          if (!this.state.threads[tid]) {
            delete map[name];
          }
        }
        if (Object.keys(map || {}).length === 0) {
          delete this.state.chatTopics[cid];
        }
      }
    }

    const linkKeys = Object.keys(this.state.messageToThread);
    if (linkKeys.length > MAX_MESSAGE_LINKS) {
      const removeCount = linkKeys.length - MAX_MESSAGE_LINKS;
      for (let i = 0; i < removeCount; i += 1) {
        delete this.state.messageToThread[linkKeys[i]];
      }
    }
  }
}
