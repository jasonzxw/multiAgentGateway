import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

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

/**
 * Persistent lightweight store mapping Feishu messages/chats to multi-turn
 * Antigravity conversation history so follow-up messages like "确认" retain context.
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
   * Resolve an existing thread for an incoming Feishu message:
   * 1. If forceNew is true (/new), return null.
   * 2. If user quote-replied (parentId or rootId), match that exact thread (no timeout).
   * 3. Otherwise, match the chat's latest thread if active within sessionTimeoutMs.
   */
  resolveThread({ chatId, parentId = '', rootId = '', forceNew = false }) {
    if (forceNew) return null;

    const linkedId =
      (parentId && this.state.messageToThread[parentId]) ||
      (rootId && this.state.messageToThread[rootId]) ||
      '';

    if (linkedId && this.state.threads[linkedId]) {
      return this.state.threads[linkedId];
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
  }) {
    const now = this.nowFn();
    const id = threadId || userMessageId || conversationId || `thread_${now}`;
    const existing = this.state.threads[id] || {
      id,
      chatId,
      agent: agent || 'antigravity',
      agentSessionId: '',
      createdAt: now,
      updatedAt: now,
      lastConversationId: '',
      turns: [],
    };

    existing.updatedAt = now;
    existing.agent = agent || existing.agent || 'antigravity';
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
    if (chatId) this.state.chatLatest[chatId] = id;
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
   * Link a bot-sent Feishu reply message_id to a thread so quoting the bot works later.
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

    const linkKeys = Object.keys(this.state.messageToThread);
    if (linkKeys.length > MAX_MESSAGE_LINKS) {
      const removeCount = linkKeys.length - MAX_MESSAGE_LINKS;
      for (let i = 0; i < removeCount; i += 1) {
        delete this.state.messageToThread[linkKeys[i]];
      }
    }
  }
}
