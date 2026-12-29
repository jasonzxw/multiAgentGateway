import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR } from './config.js';

export const DEFAULT_BRAIN_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
export const DEFAULT_REPLIED_DIR = path.join(DATA_DIR, 'replied');
const MAX_FEISHU_TEXT_CHUNK = 3500;

export function sanitizeMarkerId(messageId) {
  return String(messageId || '').replace(/[^a-zA-Z0-9._-]/g, '_');
}

export function getReplyMarkerMtimeMs(messageId, repliedDir = DEFAULT_REPLIED_DIR) {
  if (!messageId) return 0;
  const markerPath = path.join(repliedDir, `${sanitizeMarkerId(messageId)}.done`);
  try {
    return fs.statSync(markerPath).mtimeMs;
  } catch {
    return 0;
  }
}

export function hasMessageBeenReplied(messageId, repliedDir = DEFAULT_REPLIED_DIR) {
  return getReplyMarkerMtimeMs(messageId, repliedDir) > 0;
}

export function markMessageReplied(messageId, repliedDir = DEFAULT_REPLIED_DIR) {
  if (!messageId) return;
  fs.mkdirSync(repliedDir, { recursive: true });
  const markerPath = path.join(repliedDir, `${sanitizeMarkerId(messageId)}.done`);
  fs.writeFileSync(markerPath, new Date().toISOString(), 'utf8');
}

export function chunkFeishuText(text, maxLen = MAX_FEISHU_TEXT_CHUNK) {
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

function parseJsonLines(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8');
  const rows = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      // Ignore partial line while writer is flushing.
    }
  }
  return rows;
}

function findFullContent(fullTranscriptPath, stepIndex) {
  if (!fs.existsSync(fullTranscriptPath)) return '';
  const rows = parseJsonLines(fullTranscriptPath);
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i]?.step_index === stepIndex && typeof rows[i]?.content === 'string') {
      return rows[i].content.trim();
    }
  }
  return '';
}

/**
 * Return the highest step_index currently present in transcript.jsonl (or -1 if none).
 */
export function getMaxTranscriptStepIndex(conversationId, brainDir = DEFAULT_BRAIN_DIR) {
  if (!conversationId) return -1;
  const compactPath = path.join(
    brainDir,
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  const rows = parseJsonLines(compactPath);
  let maxStep = -1;
  for (const row of rows) {
    if (typeof row?.step_index === 'number' && row.step_index > maxStep) {
      maxStep = row.step_index;
    }
  }
  return maxStep;
}

/**
 * Extract the last visible assistant response (with its stepIndex) from transcript.jsonl,
 * strictly newer than minStepIndex.
 */
export function extractLatestAssistantReply(
  conversationId,
  brainDir = DEFAULT_BRAIN_DIR,
  { minStepIndex = -1 } = {},
) {
  if (!conversationId) return null;
  const logsDir = path.join(brainDir, conversationId, '.system_generated', 'logs');
  const compactPath = path.join(logsDir, 'transcript.jsonl');
  const fullPath = path.join(logsDir, 'transcript_full.jsonl');

  const rows = parseJsonLines(compactPath);
  if (rows.length === 0) return null;

  let fallbackRow = null;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    const stepIndex = typeof row?.step_index === 'number' ? row.step_index : i;
    if (stepIndex <= minStepIndex) {
      continue;
    }
    if (row?.type !== 'PLANNER_RESPONSE') continue;
    const text = typeof row.content === 'string' ? row.content.trim() : '';
    if (!text) continue;

    if (!Array.isArray(row.tool_calls) || row.tool_calls.length === 0) {
      let resolvedText = text;
      if (Array.isArray(row.truncated_fields) && row.truncated_fields.includes('content')) {
        const fullText = findFullContent(fullPath, row.step_index);
        if (fullText) resolvedText = fullText;
      }
      return { stepIndex, text: resolvedText };
    }
    if (!fallbackRow) fallbackRow = { stepIndex, row };
  }

  if (fallbackRow) {
    let resolvedText = String(fallbackRow.row.content || '').trim();
    if (
      Array.isArray(fallbackRow.row.truncated_fields) &&
      fallbackRow.row.truncated_fields.includes('content')
    ) {
      const fullText = findFullContent(fullPath, fallbackRow.row.step_index);
      if (fullText) resolvedText = fullText;
    }
    return { stepIndex: fallbackRow.stepIndex, text: resolvedText };
  }

  return null;
}

/**
 * Convenience helper returning just the text of the latest assistant reply.
 */
export function extractFinalAssistantReply(
  conversationId,
  brainDir = DEFAULT_BRAIN_DIR,
  options = {},
) {
  return extractLatestAssistantReply(conversationId, brainDir, options)?.text || '';
}

/**
 * Extract a concise, safe hint of the most recent pending tool/command from transcript.jsonl
 * so stall alerts tell the user WHAT is waiting for approval (e.g. `run_command: deploy_test.py`).
 */
export function extractPendingActivityHint(conversationId, brainDir = DEFAULT_BRAIN_DIR) {
  if (!conversationId) return '';
  const compactPath = path.join(
    brainDir,
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  if (!fs.existsSync(compactPath)) return '';
  try {
    const raw = fs.readFileSync(compactPath, 'utf8');
    const lines = raw.split('\n').filter((l) => l.trim()).slice(-20);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      let entry;
      try {
        entry = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      const stepType = String(entry?.type || '');
      if (stepType === 'RUN_COMMAND' || entry?.runCommand) {
        const cmd = entry?.runCommand?.commandLine || entry?.commandLine || entry?.command || '';
        const summary = entry?.runCommand?.toolSummary || '';
        const detail = String(summary || cmd).replace(/\s+/g, ' ').trim().slice(0, 100);
        if (detail) return `终端命令：${detail}`;
      }
      if (stepType === 'PLANNER_RESPONSE' && Array.isArray(entry?.plannerResponse?.toolCalls)) {
        const calls = entry.plannerResponse.toolCalls;
        const lastCall = calls[calls.length - 1];
        if (lastCall?.name) {
          let argHint = '';
          try {
            const parsedArgs = typeof lastCall.argumentsJson === 'string'
              ? JSON.parse(lastCall.argumentsJson)
              : lastCall.arguments || {};
            argHint =
              parsedArgs.toolSummary ||
              parsedArgs.CommandLine ||
              parsedArgs.Path ||
              parsedArgs.Url ||
              parsedArgs.Role ||
              '';
          } catch {
            argHint = '';
          }
          const suffix = argHint ? `（${String(argHint).replace(/\s+/g, ' ').trim().slice(0, 80)}）` : '';
          return `工具 ${lastCall.name}${suffix}`;
        }
      }
      if (stepType && !['USER_INPUT', 'PLANNER_RESPONSE'].includes(stepType)) {
        return `步骤 ${stepType}`;
      }
    }
  } catch {
    return '';
  }
  return '';
}

function getTranscriptMtimeMs(conversationId, brainDir = DEFAULT_BRAIN_DIR) {
  const compactPath = path.join(
    brainDir,
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  try {
    return fs.statSync(compactPath).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Monitor an Antigravity conversation, including async wakeups from background tasks
 * (e.g. deployment pipelines, subagents, or timers):
 * - Sends a Feishu reminder if a running turn stalls (likely waiting for client approval).
 * - Automatically relays each completed turn's assistant reply back to Feishu.
 * - After relaying a turn, continues tailing in idle mode for `idleTailMs` (default 15m)
 *   so background-task wakeups automatically get relayed too.
 * - Exits cleanly if `signal` is aborted (e.g. user sent a new Feishu message).
 */
export async function monitorConversation({
  conversationId,
  messageId,
  title,
  getConversationFn,
  sendReplyFn,
  onFinalReply = null,
  minStepIndex = -1,
  signal = null,
  brainDir = DEFAULT_BRAIN_DIR,
  repliedDir = DEFAULT_REPLIED_DIR,
  pollIntervalMs = 3000,
  idlePollIntervalMs = 5000,
  stallAlertMs = 60_000,
  idleGraceMs = 15_000,
  idleTailMs = 15 * 60_000,
  maxWatchMs = 45 * 60_000,
  sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  nowFn = () => Date.now(),
  logFn = () => {},
}) {
  const startedAt = nowFn();
  let lastActivityAt = startedAt;
  let lastStateMarker = '';
  let lastRelayedStepIndex = minStepIndex;
  let lastMarkerMtimeMs = getReplyMarkerMtimeMs(messageId, repliedDir);
  let sawRunning = false;
  let stallAlertSent = false;
  let relayedTurns = 0;
  let idleSince = 0;

  while (nowFn() - startedAt < maxWatchMs) {
    if (signal?.aborted) {
      logFn('info', `Stopped monitoring ${conversationId} (superseded by newer message).`);
      return { status: 'aborted', relayedTurns };
    }

    const waitMs = relayedTurns > 0 && !sawRunning ? idlePollIntervalMs : pollIntervalMs;
    await sleepFn(waitMs);

    if (signal?.aborted) {
      logFn('info', `Stopped monitoring ${conversationId} (superseded by newer message).`);
      return { status: 'aborted', relayedTurns };
    }

    const now = nowFn();

    let conv;
    try {
      const res = await getConversationFn(conversationId);
      conv = res?.conversation || res;
    } catch (err) {
      logFn('warn', `GetConversation(${conversationId}) failed: ${err?.message || err}`);
      continue;
    }

    const state = conv?.state || {};
    const runState = state.runState || '';
    const updateTimeMs = state.updateTime ? Date.parse(state.updateTime) || 0 : 0;
    const transcriptMtimeMs = getTranscriptMtimeMs(conversationId, brainDir);
    const stateMarker = `${runState}|${updateTimeMs}|${transcriptMtimeMs}`;

    if (stateMarker !== lastStateMarker) {
      lastStateMarker = stateMarker;
      lastActivityAt = now;
      if (stallAlertSent) {
        stallAlertSent = false;
      }
    }

    if (runState === 'RUN_STATE_RUNNING') {
      sawRunning = true;
      idleSince = 0;
      if (!stallAlertSent && now - lastActivityAt >= stallAlertMs) {
        stallAlertSent = true;
        const waitSec = Math.round((now - lastActivityAt) / 1000);
        const pendingHint = extractPendingActivityHint(conversationId, brainDir);
        logFn('info', `Conversation ${conversationId} stalled for ${waitSec}s; sending alert (hint=${pendingHint || 'none'}).`);
        const alertLines = [
          `⏳ 「${title}」已超过 ${waitSec} 秒无新进展`,
          pendingHint
            ? `当前卡在：${pendingHint}`
            : '很可能正在 Antigravity 客户端等待你点击「同意/确认」（或正在执行耗时命令）。',
          '如需中止监控可回复 /stop；如需批准请到客户端点击确认。',
          `对话 ID：${conversationId}`,
        ];
        await sendReplyFn(messageId, alertLines.join('\n'));
      }
      continue;
    }

    if (runState === 'RUN_STATE_IDLE') {
      const latest = extractLatestAssistantReply(conversationId, brainDir, {
        minStepIndex: lastRelayedStepIndex,
      });

      const hasNewReply = Boolean(latest && latest.text);
      const isInitialTurnReady =
        relayedTurns === 0 && (sawRunning || hasNewReply || now - startedAt >= idleGraceMs);
      const isFollowupWakeupReady = relayedTurns > 0 && hasNewReply;

      if (isInitialTurnReady || isFollowupWakeupReady) {
        if (latest) {
          lastRelayedStepIndex = Math.max(lastRelayedStepIndex, latest.stepIndex);
        }
        const finalReply = latest?.text || '';
        sawRunning = false;
        stallAlertSent = false;
        idleSince = now;

        if (onFinalReply && finalReply) {
          try {
            await onFinalReply(finalReply);
          } catch (err) {
            logFn('warn', `onFinalReply failed for ${conversationId}: ${err?.message || err}`);
          }
        }

        // Check whether feishu-reply/scripts/reply.mjs already sent a reply during THIS turn.
        const currentMarkerMtimeMs = getReplyMarkerMtimeMs(messageId, repliedDir);
        const alreadyRepliedThisTurn =
          currentMarkerMtimeMs > 0 && currentMarkerMtimeMs !== lastMarkerMtimeMs;

        if (alreadyRepliedThisTurn) {
          lastMarkerMtimeMs = currentMarkerMtimeMs;
          relayedTurns += 1;
          logFn(
            'info',
            `Conversation ${conversationId} turn #${relayedTurns} finished; agent already replied via reply.mjs. Tailing for background wakeups...`,
          );
          if (idleTailMs <= 0) {
            return { status: 'already_replied', relayedTurns, finalReply };
          }
          continue;
        }

        const summary = state.summary ? `摘要：${state.summary}` : '';
        const replyBody =
          finalReply ||
          `✅ 「${title}」已执行完成。${summary ? `\n${summary}` : ''}\n你可以在 Antigravity 客户端查看完整过程（对话 ID：${conversationId}）。`;

        const chunks = chunkFeishuText(replyBody);
        for (let i = 0; i < chunks.length; i += 1) {
          const text = chunks.length > 1 ? `(${i + 1}/${chunks.length})\n${chunks[i]}` : chunks[i];
          await sendReplyFn(messageId, text);
        }
        markMessageReplied(messageId, repliedDir);
        lastMarkerMtimeMs = getReplyMarkerMtimeMs(messageId, repliedDir);
        relayedTurns += 1;
        logFn(
          'info',
          `Conversation ${conversationId} turn #${relayedTurns} finished; sent Sidecar auto-reply (${chunks.length} chunk(s)). Tailing for background wakeups...`,
        );

        if (idleTailMs <= 0) {
          return { status: 'auto_replied', relayedTurns, chunks: chunks.length, finalReply };
        }
        continue;
      }

      if (relayedTurns > 0) {
        if (!idleSince) idleSince = now;
        if (now - idleSince >= idleTailMs) {
          logFn(
            'info',
            `Conversation ${conversationId} stayed idle for ${Math.round(idleTailMs / 1000)}s after ${relayedTurns} relayed turn(s); stopping monitor.`,
          );
          return { status: 'completed', relayedTurns };
        }
      }
    }
  }

  logFn('warn', `Stopped monitoring conversation ${conversationId} after reaching maxWatchMs.`);
  return { status: 'timeout', relayedTurns };
}

/**
 * Wait for a single Antigravity turn to finish and return its final visible assistant text.
 * Pure programmatic execution helper for unified Agent Runtime / A2A callers
 * (never touches IM reply markers or sends channel notifications).
 */
export async function waitForAntigravityTurn({
  conversationId,
  getConversationFn,
  minStepIndex = -1,
  signal = null,
  brainDir = DEFAULT_BRAIN_DIR,
  pollIntervalMs = 2000,
  idleGraceMs = 15_000,
  idleFlushGraceMs = 6000,
  stallTimeoutMs = 90_000,
  abortOnStall = false,
  timeoutMs = 300_000,
  onStall = null,
  sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  nowFn = () => Date.now(),
  logFn = () => {},
}) {
  const startedAt = nowFn();
  let lastActivityAt = startedAt;
  let lastStateMarker = '';
  let sawRunning = false;
  let stallNotified = false;
  let idleWithoutReplySince = 0;

  while (nowFn() - startedAt < timeoutMs) {
    if (signal?.aborted) {
      return { status: 'aborted', text: '', stepIndex: minStepIndex, pendingHint: '' };
    }

    await sleepFn(pollIntervalMs);

    if (signal?.aborted) {
      return { status: 'aborted', text: '', stepIndex: minStepIndex, pendingHint: '' };
    }

    const now = nowFn();
    let conv;
    try {
      const res = await getConversationFn(conversationId);
      conv = res?.conversation || res;
    } catch (err) {
      logFn('warn', `[waitForAntigravityTurn] GetConversation(${conversationId}) failed: ${err?.message || err}`);
      continue;
    }

    if (signal?.aborted) {
      return { status: 'aborted', text: '', stepIndex: minStepIndex, pendingHint: '' };
    }

    const state = conv?.state || {};
    const runState = state.runState || '';
    const updateTimeMs = state.updateTime ? Date.parse(state.updateTime) || 0 : 0;
    const transcriptMtimeMs = getTranscriptMtimeMs(conversationId, brainDir);
    const stateMarker = `${runState}|${updateTimeMs}|${transcriptMtimeMs}`;

    if (stateMarker !== lastStateMarker) {
      lastStateMarker = stateMarker;
      lastActivityAt = now;
      stallNotified = false;
    }

    if (runState === 'RUN_STATE_RUNNING') {
      sawRunning = true;
      idleWithoutReplySince = 0;
      if (stallTimeoutMs > 0 && !stallNotified && now - lastActivityAt >= stallTimeoutMs) {
        stallNotified = true;
        const pendingHint = extractPendingActivityHint(conversationId, brainDir);
        if (typeof onStall === 'function') {
          try {
            await onStall({ conversationId, waitSeconds: Math.round((now - lastActivityAt) / 1000), pendingHint });
          } catch {
            // ignore
          }
        }
        if (abortOnStall) {
          return {
            status: 'stalled',
            text: '',
            stepIndex: minStepIndex,
            pendingHint: pendingHint || '等待客户端交互确认',
          };
        }
      }
      continue;
    }

    if (runState === 'RUN_STATE_IDLE') {
      const latest = extractLatestAssistantReply(conversationId, brainDir, { minStepIndex });
      const hasNewReply = Boolean(latest && latest.text);
      if (hasNewReply) {
        return {
          status: 'completed',
          text: latest.text,
          stepIndex: latest.stepIndex,
          pendingHint: '',
        };
      }
      if (sawRunning) {
        if (!idleWithoutReplySince) {
          idleWithoutReplySince = now;
        }
        if (now - idleWithoutReplySince >= idleFlushGraceMs) {
          return {
            status: 'empty_reply',
            text: '',
            stepIndex: minStepIndex,
            pendingHint: '',
          };
        }
      } else if (now - startedAt >= idleGraceMs) {
        return {
          status: 'empty_reply',
          text: '',
          stepIndex: minStepIndex,
          pendingHint: '',
        };
      }
    }
  }

  return {
    status: 'timeout',
    text: '',
    stepIndex: minStepIndex,
    pendingHint: extractPendingActivityHint(conversationId, brainDir),
  };
}
