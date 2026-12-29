import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR } from './config.js';

export const DEFAULT_BRAIN_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
export const DEFAULT_REPLIED_DIR = path.join(DATA_DIR, 'replied');
const MAX_FEISHU_TEXT_CHUNK = 3500;

export const MONITOR_STATES = Object.freeze({
  RUNNING: 'RUNNING',
  WAITING_APPROVAL: 'WAITING_APPROVAL',
  SUSPECTED_APPROVAL: 'SUSPECTED_APPROVAL',
  STALLED: 'STALLED',
  DISCONNECTED: 'DISCONNECTED',
});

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

function isPathOutsideWorkspace(targetPath, workspaceDir) {
  const target = String(targetPath || '').trim();
  const root = String(workspaceDir || '').trim();
  if (!target || !root || !path.isAbsolute(target)) return false;
  const resolvedTarget = path.resolve(target);
  const resolvedRoot = path.resolve(root);
  if (resolvedTarget === resolvedRoot) return false;
  return !resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`);
}

/**
 * Inspect the tail of transcript.jsonl to classify the most recent pending tool/command
 * with graded evidence (never claiming certainty from inferred signals).
 */
export function classifyPendingActivity(
  conversationId,
  brainDir = DEFAULT_BRAIN_DIR,
  { workspaceDir = '' } = {},
) {
  const empty = {
    state: MONITOR_STATES.RUNNING,
    hint: '',
    evidenceLevel: 'none',
    likelyApproval: false,
    toolName: '',
    sensitiveFlags: [],
  };
  if (!conversationId) return empty;
  const compactPath = path.join(
    brainDir,
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  if (!fs.existsSync(compactPath)) return empty;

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
      const sensitiveFlags = [];

      if (stepType === 'RUN_COMMAND' || entry?.runCommand) {
        const cmd = entry?.runCommand?.commandLine || entry?.commandLine || entry?.command || '';
        const summary = entry?.runCommand?.toolSummary || '';
        const bypass = Boolean(entry?.runCommand?.bypassSandbox || entry?.bypassSandbox);
        if (bypass) sensitiveFlags.push('bypass_sandbox');
        const detail = String(summary || cmd).replace(/\s+/g, ' ').trim().slice(0, 100);
        if (detail) {
          return {
            state: bypass ? MONITOR_STATES.SUSPECTED_APPROVAL : MONITOR_STATES.RUNNING,
            hint: `终端命令：${detail}`,
            evidenceLevel: bypass ? 'inferred_approval' : 'running_tool',
            likelyApproval: bypass,
            toolName: 'run_command',
            sensitiveFlags,
          };
        }
      }

      const toolCalls = Array.isArray(entry?.plannerResponse?.toolCalls)
        ? entry.plannerResponse.toolCalls
        : Array.isArray(entry?.tool_calls)
          ? entry.tool_calls
          : null;

      if (stepType === 'PLANNER_RESPONSE' && toolCalls && toolCalls.length > 0) {
        const lastCall = toolCalls[toolCalls.length - 1];
        const toolName = String(lastCall?.name || '').trim();
        if (toolName) {
          let parsedArgs = {};
          try {
            parsedArgs =
              typeof lastCall.argumentsJson === 'string'
                ? JSON.parse(lastCall.argumentsJson)
                : lastCall.arguments || {};
          } catch {
            parsedArgs = {};
          }
          if (parsedArgs.BypassSandbox === true || parsedArgs.bypassSandbox === true) {
            sensitiveFlags.push('bypass_sandbox');
          }
          if (['ask_custom_permission', 'ask_question'].includes(toolName)) {
            sensitiveFlags.push('interactive_prompt');
          }
          const pathArg = parsedArgs.Path || parsedArgs.path || '';
          if (isPathOutsideWorkspace(pathArg, workspaceDir)) {
            sensitiveFlags.push('outside_workspace');
          }
          const argHint =
            parsedArgs.toolSummary ||
            parsedArgs.CommandLine ||
            parsedArgs.Path ||
            parsedArgs.Url ||
            parsedArgs.Role ||
            '';
          const suffix = argHint ? `（${String(argHint).replace(/\s+/g, ' ').trim().slice(0, 80)}）` : '';
          const likelyApproval = sensitiveFlags.length > 0;
          return {
            state: likelyApproval ? MONITOR_STATES.SUSPECTED_APPROVAL : MONITOR_STATES.RUNNING,
            hint: `工具 ${toolName}${suffix}`,
            evidenceLevel: likelyApproval ? 'inferred_approval' : 'running_tool',
            likelyApproval,
            toolName,
            sensitiveFlags,
          };
        }
      }

      if (stepType && !['USER_INPUT', 'PLANNER_RESPONSE'].includes(stepType)) {
        return {
          state: MONITOR_STATES.RUNNING,
          hint: `步骤 ${stepType}`,
          evidenceLevel: 'running_step',
          likelyApproval: false,
          toolName: stepType,
          sensitiveFlags,
        };
      }
    }
  } catch {
    return empty;
  }
  return empty;
}

/**
 * Extract a concise, safe hint of the most recent pending tool/command from transcript.jsonl
 * so stall alerts tell the user WHAT is waiting for approval (e.g. `run_command: deploy_test.py`).
 */
export function extractPendingActivityHint(conversationId, brainDir = DEFAULT_BRAIN_DIR) {
  return classifyPendingActivity(conversationId, brainDir).hint;
}

/**
 * Four independent health timers so an active approval wait on tool A never masks:
 * - tool B stalling on normal execution (`toolProgressTimeoutMs`)
 * - runtime connection loss (`heartbeatTimeoutMs`)
 * - overall task ceiling (`taskTimeoutMs`)
 */
export function createFourTimerTracker({
  approvalTimeoutMs = 180_000,
  toolProgressTimeoutMs = 60_000,
  heartbeatTimeoutMs = 30_000,
  taskTimeoutMs = 45 * 60_000,
  nowFn = () => Date.now(),
} = {}) {
  const startedAt = nowFn();
  let lastHeartbeatAt = startedAt;
  let disconnected = false;
  const tools = new Map();

  function recordHeartbeat(now = nowFn()) {
    lastHeartbeatAt = now;
    disconnected = false;
  }

  function markDisconnected() {
    disconnected = true;
  }

  function startTool(toolId, now = nowFn()) {
    const id = String(toolId || '').trim();
    if (!id) return;
    tools.set(id, {
      toolId: id,
      startedAt: now,
      lastProgressAt: now,
      waitingApproval: false,
      approvalId: '',
      approvalDeadlineAt: 0,
    });
  }

  function recordToolProgress(toolId, now = nowFn()) {
    const id = String(toolId || '').trim();
    if (!id) return;
    const item = tools.get(id);
    if (!item) {
      startTool(id, now);
      return;
    }
    item.lastProgressAt = now;
  }

  function markToolWaitingApproval(
    toolId,
    { approvalId = '', expiresAt = 0, now = nowFn() } = {},
  ) {
    const id = String(toolId || '').trim();
    if (!id) return;
    let item = tools.get(id);
    if (!item) {
      startTool(id, now);
      item = tools.get(id);
    }
    item.waitingApproval = true;
    item.approvalId = String(approvalId || '');
    item.approvalDeadlineAt = expiresAt > 0 ? expiresAt : now + approvalTimeoutMs;
  }

  function clearToolApproval(toolId, now = nowFn()) {
    const id = String(toolId || '').trim();
    const item = tools.get(id);
    if (!item) return;
    item.waitingApproval = false;
    item.approvalId = '';
    item.approvalDeadlineAt = 0;
    item.lastProgressAt = now;
  }

  function finishTool(toolId) {
    tools.delete(String(toolId || '').trim());
  }

  function evaluate(now = nowFn()) {
    const expiredApprovals = [];
    const stalledTools = [];
    let pendingApprovalCount = 0;

    for (const item of tools.values()) {
      if (item.waitingApproval) {
        pendingApprovalCount += 1;
        if (item.approvalDeadlineAt > 0 && now >= item.approvalDeadlineAt) {
          expiredApprovals.push({
            toolId: item.toolId,
            approvalId: item.approvalId,
            deadlineAt: item.approvalDeadlineAt,
          });
        }
      } else if (toolProgressTimeoutMs > 0 && now - item.lastProgressAt >= toolProgressTimeoutMs) {
        stalledTools.push({
          toolId: item.toolId,
          idleMs: now - item.lastProgressAt,
        });
      }
    }

    const heartbeatExpired =
      disconnected || (heartbeatTimeoutMs > 0 && now - lastHeartbeatAt >= heartbeatTimeoutMs);
    const taskExpired = taskTimeoutMs > 0 && now - startedAt >= taskTimeoutMs;

    let state = MONITOR_STATES.RUNNING;
    if (heartbeatExpired) {
      state = MONITOR_STATES.DISCONNECTED;
    } else if (stalledTools.length > 0 || taskExpired) {
      state = MONITOR_STATES.STALLED;
    } else if (pendingApprovalCount > 0) {
      state = MONITOR_STATES.WAITING_APPROVAL;
    }

    return {
      state,
      pendingApprovalCount,
      activeToolCount: tools.size,
      expiredApprovals,
      stalledTools,
      heartbeatExpired,
      taskExpired,
    };
  }

  return {
    recordHeartbeat,
    markDisconnected,
    startTool,
    recordToolProgress,
    markToolWaitingApproval,
    clearToolApproval,
    finishTool,
    evaluate,
  };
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
  onStateChange = null,
  getPendingApprovalsFn = null,
  workspaceDir = '',
  minStepIndex = -1,
  signal = null,
  brainDir = DEFAULT_BRAIN_DIR,
  repliedDir = DEFAULT_REPLIED_DIR,
  pollIntervalMs = 3000,
  idlePollIntervalMs = 5000,
  stallAlertMs = 60_000,
  suspectedApprovalAlertMs = 15_000,
  disconnectThreshold = 3,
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
  let disconnectAlertSent = false;
  let consecutiveErrors = 0;
  let lastObservedState = MONITOR_STATES.RUNNING;
  let relayedTurns = 0;
  let idleSince = 0;

  const notifyState = (nextState, detail = {}) => {
    if (nextState !== lastObservedState) {
      lastObservedState = nextState;
      if (typeof onStateChange === 'function') {
        try {
          onStateChange({ state: nextState, conversationId, ...detail });
        } catch {
          // ignore
        }
      }
    }
  };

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
      consecutiveErrors = 0;
      if (disconnectAlertSent) {
        disconnectAlertSent = false;
        notifyState(MONITOR_STATES.RUNNING, { recovered: true });
      }
    } catch (err) {
      consecutiveErrors += 1;
      logFn('warn', `GetConversation(${conversationId}) failed (${consecutiveErrors}): ${err?.message || err}`);
      if (disconnectThreshold > 0 && consecutiveErrors >= disconnectThreshold && !disconnectAlertSent) {
        disconnectAlertSent = true;
        notifyState(MONITOR_STATES.DISCONNECTED, { consecutiveErrors });
        await sendReplyFn(
          messageId,
          [
            `🔌 「${title}」与 Antigravity 客户端连接中断（连续 ${consecutiveErrors} 次轮询失败）`,
            '请检查客户端是否仍在运行；若已重连，监控将自动恢复。',
            `对话 ID：${conversationId}`,
          ].join('\n'),
        );
      }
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

      const activeApprovals = typeof getPendingApprovalsFn === 'function' ? getPendingApprovalsFn() || [] : [];
      if (Array.isArray(activeApprovals) && activeApprovals.length > 0) {
        notifyState(MONITOR_STATES.WAITING_APPROVAL, { pendingCount: activeApprovals.length });
        continue;
      }

      const classified = classifyPendingActivity(conversationId, brainDir, { workspaceDir });
      const idleDurationMs = now - lastActivityAt;
      const effectiveThresholdMs =
        classified.likelyApproval && suspectedApprovalAlertMs > 0
          ? Math.min(suspectedApprovalAlertMs, stallAlertMs)
          : stallAlertMs;

      if (!stallAlertSent && idleDurationMs >= effectiveThresholdMs) {
        stallAlertSent = true;
        const waitSec = Math.round(idleDurationMs / 1000);
        const pendingHint = classified.hint;
        const nextState = classified.likelyApproval
          ? MONITOR_STATES.SUSPECTED_APPROVAL
          : MONITOR_STATES.STALLED;
        notifyState(nextState, {
          waitSeconds: waitSec,
          pendingHint,
          evidenceLevel: classified.evidenceLevel,
          sensitiveFlags: classified.sensitiveFlags,
        });
        logFn(
          'info',
          `Conversation ${conversationId} ${nextState} for ${waitSec}s; sending alert (hint=${pendingHint || 'none'}, flags=${classified.sensitiveFlags.join(',') || 'none'}).`,
        );
        const flagTag = classified.sensitiveFlags.length > 0
          ? `（信号：${classified.sensitiveFlags.join(' / ')}）`
          : '';
        const alertLines = classified.likelyApproval
          ? [
              `🟡 「${title}」疑似正在等待客户端确认（已静默 ${waitSec} 秒）${flagTag}`,
              pendingHint ? `推断卡在：${pendingHint}` : '推断正在等待宿主客户端权限弹窗。',
              '提示：此为基于日志特征的推断，不会自动放行。如需批准请到客户端点击，或回复 /stop 中止监控。',
              `对话 ID：${conversationId}`,
            ]
          : [
              `⏳ 「${title}」已超过 ${waitSec} 秒无新进展`,
              pendingHint
                ? `当前卡在：${pendingHint}`
                : '很可能正在 Antigravity 客户端等待你点击「同意/确认」（或正在执行耗时命令）。',
              '如需中止监控可回复 /stop；如需批准请到客户端点击确认。',
              `对话 ID：${conversationId}`,
            ];
        await sendReplyFn(messageId, alertLines.join('\n'));
      } else {
        notifyState(MONITOR_STATES.RUNNING);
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
