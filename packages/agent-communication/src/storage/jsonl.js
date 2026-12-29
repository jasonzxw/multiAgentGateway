import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Zero-dependency JSON + JSONL storage for Agent-to-Agent collaboration conversations.
 * Each conversation has:
 * - `<dir>/<convId>.meta.json`: metadata, participants, bound native sessionIds, status
 * - `<dir>/<convId>.messages.jsonl`: append-only message envelopes (human & agent readable)
 */
export function createJsonlStorage({ baseDir }) {
  if (!baseDir) {
    throw new Error('createJsonlStorage requires baseDir');
  }

  function ensureDir() {
    fs.mkdirSync(baseDir, { recursive: true });
  }

  function sanitizeId(id) {
    const raw = String(id || '').trim();
    const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, '_');
    if (cleaned === raw && cleaned.length > 0 && cleaned.length <= 80) {
      return cleaned;
    }
    const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
    const prefix = cleaned.replace(/^_+|_+$/g, '').slice(0, 48) || 'conv';
    return `${prefix}_${hash}`;
  }

  function metaPath(convId) {
    return path.join(baseDir, `${sanitizeId(convId)}.meta.json`);
  }

  function messagesPath(convId) {
    return path.join(baseDir, `${sanitizeId(convId)}.messages.jsonl`);
  }

  function readMeta(convId) {
    const file = metaPath(convId);
    if (!fs.existsSync(file)) return null;
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
  }

  function writeMeta(meta) {
    ensureDir();
    fs.writeFileSync(metaPath(meta.id), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  }

  function readMessages(convId) {
    const file = messagesPath(convId);
    if (!fs.existsSync(file)) return [];
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim());
    const out = [];
    for (const line of lines) {
      try {
        out.push(JSON.parse(line));
      } catch {
        // ignore partial line
      }
    }
    return out;
  }

  return {
    createConversation({ id, mode = 'ask', topic = '', taskId = '', participants = [], createdBy = 'user' }) {
      const now = new Date().toISOString();
      const meta = {
        id,
        mode,
        topic: String(topic || '').slice(0, 200),
        taskId: String(taskId || ''),
        participants: Array.from(new Set(participants.filter(Boolean))),
        sessions: {},
        status: 'active',
        createdBy: String(createdBy || 'user'),
        createdAt: now,
        updatedAt: now,
        messageCount: 0,
      };
      writeMeta(meta);
      return meta;
    },

    getConversation(convId) {
      const meta = readMeta(convId);
      if (!meta) return null;
      return {
        ...meta,
        messages: readMessages(convId),
      };
    },

    updateConversation(convId, patch = {}) {
      const meta = readMeta(convId);
      if (!meta) return null;
      const updated = {
        ...meta,
        ...patch,
        sessions: { ...(meta.sessions || {}), ...(patch.sessions || {}) },
        updatedAt: new Date().toISOString(),
      };
      if (Array.isArray(patch.participants)) {
        updated.participants = Array.from(new Set([...(meta.participants || []), ...patch.participants.filter(Boolean)]));
      }
      writeMeta(updated);
      return updated;
    },

    bindParticipantSession(convId, sessionSlot, sessionId, participantId = '') {
      if (!convId || !sessionSlot || !sessionId) return null;
      const meta = readMeta(convId);
      if (!meta) return null;
      meta.sessions = meta.sessions || {};
      meta.sessions[sessionSlot] = sessionId;
      const cleanParticipant = String(participantId || '').trim();
      if (cleanParticipant && !meta.participants.includes(cleanParticipant)) {
        meta.participants.push(cleanParticipant);
      }
      meta.updatedAt = new Date().toISOString();
      writeMeta(meta);
      return meta;
    },

    appendMessage(convId, envelope) {
      ensureDir();
      fs.appendFileSync(messagesPath(convId), `${JSON.stringify(envelope)}\n`, 'utf8');
      const meta = readMeta(convId);
      if (meta) {
        meta.messageCount = (meta.messageCount || 0) + 1;
        meta.updatedAt = new Date().toISOString();
        writeMeta(meta);
      }
      return envelope;
    },

    listConversations({ limit = 20, taskId = '' } = {}) {
      if (!fs.existsSync(baseDir)) return [];
      const entries = fs.readdirSync(baseDir).filter((name) => name.endsWith('.meta.json'));
      const metas = [];
      for (const name of entries) {
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(baseDir, name), 'utf8'));
          if (taskId && parsed.taskId !== taskId) continue;
          metas.push(parsed);
        } catch {
          // ignore
        }
      }
      metas.sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));
      return metas.slice(0, Math.max(1, Number(limit) || 20));
    },
  };
}
