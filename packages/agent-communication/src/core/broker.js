import {
  MESSAGE_TYPES,
  createConversationId,
  createEnvelope,
  formatCompareReport,
  formatCoopReport,
  formatDiscussReport,
  parseReviewVerdict,
} from '../protocol/message.js';
import { createPolicy } from './policy.js';

/**
 * Core channel-agnostic Agent-to-Agent communication broker.
 * Zero dependency on IM channels, user sessions, or concrete agent implementations:
 * receives `runtime`, `storage`, and `policy` via dependency injection.
 */
export function createAgentCommunication({
  runtime,
  storage,
  policy = createPolicy(),
  workspaceKey = 'default-workspace',
  log = () => {},
} = {}) {
  if (!runtime || typeof runtime.runTurn !== 'function') {
    throw new Error('createAgentCommunication requires runtime.runTurn');
  }
  if (!storage) {
    throw new Error('createAgentCommunication requires storage');
  }

  const activeConversations = new Map();

  function listAgents() {
    return typeof runtime.listAgents === 'function' ? runtime.listAgents() : [];
  }

  function resolveCanonicalAgent(name) {
    const clean = String(name || '').trim().toLowerCase();
    if (!clean) return '';
    const agents = listAgents();
    for (const item of agents) {
      if (item.id === clean || (Array.isArray(item.aliases) && item.aliases.includes(clean))) {
        return String(item.provider || item.id).trim().toLowerCase();
      }
    }
    return clean;
  }

  function trackConversationAbort(convId, externalSignal = null) {
    const controller = new AbortController();
    let set = activeConversations.get(convId);
    if (!set) {
      set = new Set();
      activeConversations.set(convId, set);
    }
    set.add(controller);
    const onExternal = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener('abort', onExternal, { once: true });
      }
    }
    return {
      signal: controller.signal,
      cleanup() {
        const currentSet = activeConversations.get(convId);
        if (currentSet) {
          currentSet.delete(controller);
          if (currentSet.size === 0) {
            activeConversations.delete(convId);
          }
        }
        if (externalSignal) {
          externalSignal.removeEventListener('abort', onExternal);
        }
      },
    };
  }

  function cancelConversation(conversationId) {
    const set = activeConversations.get(conversationId);
    if (!set || set.size === 0) return false;
    let count = 0;
    for (const ctrl of Array.from(set)) {
      try {
        ctrl.abort();
        count += 1;
      } catch {
        // ignore
      }
    }
    activeConversations.delete(conversationId);
    storage.updateConversation(conversationId, { status: 'cancel_requested' });
    return count > 0;
  }

  function getConversation(conversationId) {
    return storage.getConversation(conversationId);
  }

  function listConversations(opts = {}) {
    return storage.listConversations(opts);
  }

  function extractPriorTurnsForAgent(conv, agentId) {
    const messages = Array.isArray(conv?.messages) ? conv.messages : [];
    const turns = [];
    const reqById = new Map();
    for (const msg of messages) {
      if (msg.to?.agent === agentId && [MESSAGE_TYPES.REQUEST, MESSAGE_TYPES.DISCUSSION, MESSAGE_TYPES.REVIEW].includes(msg.type)) {
        reqById.set(msg.id, msg.content || '');
      } else if (msg.from?.agent === agentId && msg.type === MESSAGE_TYPES.RESPONSE && msg.replyTo) {
        const userText = reqById.get(msg.replyTo) || '';
        if (userText || msg.content) {
          turns.push({ userText, assistantText: msg.content || '' });
        }
      }
    }
    return turns.slice(-6);
  }

  async function executeSingleTurn({
    conversationId,
    taskId = '',
    fromAgent,
    toAgent,
    prompt,
    accessMode,
    source = 'agent',
    round = 1,
    depth = 1,
    callStack = [],
    fromCanonical = '',
    toCanonical = '',
    type = MESSAGE_TYPES.REQUEST,
    replyTo = null,
    timeoutMs,
    signal,
    skipWriteLock = false,
    onProgress = null,
  }) {
    if (signal?.aborted) {
      return {
        ok: false,
        status: 'cancelled',
        agentId: toAgent,
        sessionId: '',
        text: '',
        artifacts: [],
        durationMs: 0,
        error: '任务已被取消',
      };
    }

    // Determine whether we need the workspace write lock before entering; once inside the lock,
    // ALWAYS re-read live participant permissions so hot-reloads during queueing never reuse stale write sessions!
    const preTargetInfo = typeof runtime.getAgentStatus === 'function' ? runtime.getAgentStatus(toAgent) : null;
    const preAccessMode =
      preTargetInfo?.isRole && preTargetInfo.defaultAccessMode === 'read-only' ? 'read-only' : accessMode;

    const runCore = () => {
      const liveTargetInfo = typeof runtime.getAgentStatus === 'function' ? runtime.getAgentStatus(toAgent) : null;
      const effectiveAccessMode =
        liveTargetInfo?.isRole && liveTargetInfo.defaultAccessMode === 'read-only' ? 'read-only' : accessMode;

      // Isolate native session bindings strictly by (agentId, effectiveAccessMode)
      const sessionSlot = `${toAgent}:${effectiveAccessMode}`;
      const convSessionLockKey = `conv:${conversationId}:${sessionSlot}`;

      return policy.withSessionLock(
        convSessionLockKey,
        async () => {
          if (signal?.aborted) {
            return {
              ok: false,
              status: 'cancelled',
              agentId: toAgent,
              sessionId: '',
              text: '',
              artifacts: [],
              durationMs: 0,
              error: '任务在等待锁后已被取消',
            };
          }

          // Re-check live permission once more inside the session lock
          const freshInfo = typeof runtime.getAgentStatus === 'function' ? runtime.getAgentStatus(toAgent) : null;
          const finalAccessMode =
            freshInfo?.isRole && freshInfo.defaultAccessMode === 'read-only' ? 'read-only' : effectiveAccessMode;
          const finalSlot = `${toAgent}:${finalAccessMode}`;

          // Read latest conversation state INSIDE the lock to eliminate concurrent duplicate session creation.
          const existing = storage.getConversation(conversationId);
          const boundSessionId = existing?.sessions?.[finalSlot] || '';
          const priorTurns = extractPriorTurnsForAgent(existing, toAgent);

          const requestEnv = createEnvelope({
            conversationId,
            taskId,
            from: fromAgent,
            to: { agent: toAgent, sessionId: boundSessionId },
            type,
            content: prompt,
            replyTo,
            accessMode: finalAccessMode,
            depth,
            round,
          });
          storage.appendMessage(conversationId, requestEnv);

          const releaseHop = policy.enterActiveHop({
            fromCanonical: fromCanonical || resolveCanonicalAgent(fromAgent),
            toCanonical: toCanonical || resolveCanonicalAgent(toAgent),
            depth,
            callStack,
          });

          let runResult;
          try {
            runResult = await runtime.runTurn({
              agentId: toAgent,
              sessionId: boundSessionId,
              prompt,
              priorTurns,
              source,
              fromAgent,
              accessMode: finalAccessMode,
              taskId,
              signal,
              timeoutMs: timeoutMs || policy.stepTimeoutMs,
              onProgress,
            });
          } finally {
            releaseHop();
          }

          if (runResult.sessionId) {
            storage.bindParticipantSession(conversationId, finalSlot, runResult.sessionId, toAgent);
          }

          const responseEnv = createEnvelope({
            conversationId,
            taskId,
            from: { agent: toAgent, sessionId: runResult.sessionId || boundSessionId },
            to: fromAgent,
            type: runResult.ok ? MESSAGE_TYPES.RESPONSE : MESSAGE_TYPES.ERROR,
            content: runResult.ok ? runResult.text : runResult.error || runResult.status,
            replyTo: requestEnv.id,
            accessMode: finalAccessMode,
            depth,
            round,
            durationMs: runResult.durationMs,
            status: runResult.status,
            artifacts: runResult.artifacts,
          });
          storage.appendMessage(conversationId, responseEnv);

          return {
            ...runResult,
            requestId: requestEnv.id,
            responseId: responseEnv.id,
          };
        },
        signal,
      );
    };

    if (skipWriteLock) {
      return runCore();
    }
    return policy.withWriteLock(workspaceKey, preAccessMode, runCore, signal);
  }

  /**
   * 1. Synchronous consultation (`ask`). Supports multi-turn follow-up via `conversationId`.
   */
  async function ask({
    from = 'user',
    to,
    message,
    conversationId = '',
    taskId = '',
    accessMode = '',
    source = 'agent',
    timeoutMs,
    depth = 0,
    callStack = [],
    signal = null,
    onProgress = null,
  }) {
    const hop = policy.validateHop({
      from,
      to,
      depth,
      callStack,
      resolveCanonicalAgent,
    });
    if (!hop.ok) {
      return {
        ok: false,
        status: 'policy_blocked',
        conversationId: conversationId || '',
        agentId: String(to || ''),
        text: '',
        error: hop.reason,
      };
    }

    const effectiveAccessMode = policy.resolveAccessMode(accessMode, source);
    let convId = String(conversationId || '').trim();
    if (!convId || !storage.getConversation(convId)) {
      convId = convId || createConversationId();
      storage.createConversation({
        id: convId,
        mode: 'ask',
        topic: String(message || '').slice(0, 120),
        taskId,
        participants: [from, to],
        createdBy: from,
      });
    } else {
      storage.updateConversation(convId, { participants: [from, to] });
    }

    const tracker = trackConversationAbort(convId, signal);
    try {
      log('info', `[a2a] ask ${from} -> ${to} (conv=${convId}, mode=${effectiveAccessMode}, depth=${hop.nextDepth})`);
      const res = await executeSingleTurn({
        conversationId: convId,
        taskId,
        fromAgent: from,
        toAgent: to,
        prompt: message,
        accessMode: effectiveAccessMode,
        source,
        depth: hop.nextDepth,
        callStack: hop.nextCallStack,
        fromCanonical: hop.fromCanonical,
        toCanonical: hop.toCanonical,
        timeoutMs,
        signal: tracker.signal,
        onProgress,
      });
      storage.updateConversation(convId, { status: res.ok ? 'completed' : res.status });
      return {
        ...res,
        conversationId: convId,
      };
    } finally {
      tracker.cleanup();
    }
  }

  /**
   * 2. Concurrent multi-agent comparison (`compare`), strictly read-only.
   */
  async function compare({
    from = 'user',
    targets = ['antigravity', 'codex'],
    prompt,
    conversationId = '',
    taskId = '',
    timeoutMs,
    depth = 0,
    callStack = [],
    signal = null,
    onProgress = null,
  }) {
    const cleanTargets = Array.from(
      new Set((Array.isArray(targets) ? targets : []).map((t) => String(t || '').trim().toLowerCase()).filter(Boolean)),
    );
    if (cleanTargets.length === 0) {
      return { ok: false, status: 'error', error: '至少需要指定 1 个参与对比的 Agent' };
    }

    const hops = [];
    for (const target of cleanTargets) {
      const hop = policy.validateHop({
        from,
        to: target,
        depth,
        callStack,
        allowSameAgent: true,
        resolveCanonicalAgent,
      });
      if (!hop.ok) {
        return { ok: false, status: 'policy_blocked', error: hop.reason };
      }
      hops.push({ target, hop });
    }

    const convId = String(conversationId || '').trim() || createConversationId();
    storage.createConversation({
      id: convId,
      mode: 'compare',
      topic: String(prompt || '').slice(0, 120),
      taskId,
      participants: [from, ...cleanTargets],
      createdBy: from,
    });

    const tracker = trackConversationAbort(convId, signal);
    try {
      if (typeof onProgress === 'function') {
        await onProgress({
          stage: 'compare_start',
          conversationId: convId,
          message: `🔄 [A2A] 并发询问 ${cleanTargets.join(' vs ')}（只读模式）…`,
        });
      }

      const results = await Promise.all(
        hops.map(({ target, hop }) =>
          executeSingleTurn({
            conversationId: convId,
            taskId,
            fromAgent: from,
            toAgent: target,
            prompt,
            accessMode: 'read-only',
            source: 'agent',
            depth: hop.nextDepth,
            callStack: hop.nextCallStack,
            fromCanonical: hop.fromCanonical,
            toCanonical: hop.toCanonical,
            timeoutMs,
            signal: tracker.signal,
            onProgress,
          }),
        ),
      );

      const aborted = tracker.signal.aborted;
      const report = formatCompareReport({ prompt, results, conversationId: convId });
      storage.appendMessage(
        convId,
        createEnvelope({
          conversationId: convId,
          taskId,
          from: 'hub',
          to: from,
          type: MESSAGE_TYPES.SUMMARY,
          content: report,
        }),
      );
      const anyOk = !aborted && results.some((r) => r.ok);
      const status = aborted ? 'cancelled' : anyOk ? 'completed' : 'error';
      storage.updateConversation(convId, { status });

      return {
        ok: anyOk,
        status,
        conversationId: convId,
        results,
        report,
      };
    } finally {
      tracker.cleanup();
    }
  }

  /**
   * 3. Bounded multi-round discussion (`discuss`), strictly read-only.
   */
  async function discuss({
    from = 'user',
    participants = ['antigravity', 'codex'],
    topic,
    maxRounds,
    moderator = '',
    conversationId = '',
    taskId = '',
    timeoutMs,
    depth = 0,
    callStack = [],
    signal = null,
    onProgress = null,
  }) {
    const cleanParticipants = Array.from(
      new Set(
        (Array.isArray(participants) ? participants : [])
          .map((p) => String(p || '').trim().toLowerCase())
          .filter(Boolean),
      ),
    );
    if (cleanParticipants.length < 2) {
      return { ok: false, status: 'error', error: '多轮讨论至少需要 2 个不同的 Agent' };
    }

    const hopsByTarget = new Map();
    for (const p of cleanParticipants) {
      const hop = policy.validateHop({
        from,
        to: p,
        depth,
        callStack,
        allowSameAgent: true,
        resolveCanonicalAgent,
      });
      if (!hop.ok) {
        return { ok: false, status: 'policy_blocked', error: hop.reason };
      }
      hopsByTarget.set(p, hop);
    }

    const rounds = policy.clampRounds(maxRounds);
    const convId = String(conversationId || '').trim() || createConversationId();
    storage.createConversation({
      id: convId,
      mode: 'discuss',
      topic: String(topic || '').slice(0, 120),
      taskId,
      participants: [from, ...cleanParticipants],
      createdBy: from,
    });

    const tracker = trackConversationAbort(convId, signal);
    const transcript = [];
    try {
      for (let round = 1; round <= rounds; round += 1) {
        if (tracker.signal.aborted) break;
        for (const agentId of cleanParticipants) {
          if (tracker.signal.aborted) break;
          if (typeof onProgress === 'function') {
            await onProgress({
              stage: 'discuss_turn',
              conversationId: convId,
              round,
              agentId,
              message: `💬 [A2A 第 ${round}/${rounds} 轮] ${agentId} 发言中…`,
            });
          }
          const priorContext =
            transcript.length === 0
              ? '你是第一位发言者，请给出你的核心观点、风险分析与建议。'
              : [
                  '以下是前面各方的发言记录，请直接针对关键分歧做补充、质疑或收敛（不要重复客套）：',
                  ...transcript.map((item) => `[第 ${item.round} 轮 · ${item.agentId}]:\n${item.text}`),
                ].join('\n\n');

          const turnPrompt = `讨论议题：${topic}\n\n${priorContext}`;
          const hop = hopsByTarget.get(agentId);
          const res = await executeSingleTurn({
            conversationId: convId,
            taskId,
            fromAgent: from,
            toAgent: agentId,
            prompt: turnPrompt,
            accessMode: 'read-only',
            source: 'agent',
            round,
            depth: hop.nextDepth,
            callStack: hop.nextCallStack,
            fromCanonical: hop.fromCanonical,
            toCanonical: hop.toCanonical,
            type: MESSAGE_TYPES.DISCUSSION,
            timeoutMs,
            signal: tracker.signal,
            onProgress,
          });
          transcript.push({ round, agentId, ok: res.ok, text: res.text, error: res.error, durationMs: res.durationMs });
        }
      }

      let synthesis = '';
      const mod = String(moderator || cleanParticipants[0]).trim().toLowerCase();
      if (!tracker.signal.aborted && transcript.some((t) => t.ok)) {
        if (typeof onProgress === 'function') {
          await onProgress({
            stage: 'discuss_synthesis',
            conversationId: convId,
            agentId: mod,
            message: `📝 [A2A 汇总] ${mod} 正在提炼最终结论…`,
          });
        }
        const synthPrompt = [
          `请作为主持人，基于以下围绕「${topic}」的多轮讨论记录，输出简明清晰的最终结论（共识、分歧与推荐行动项）：`,
          ...transcript.map((item) => `[第 ${item.round} 轮 · ${item.agentId}]:\n${item.text || item.error}`),
        ].join('\n\n');
        const modHop = hopsByTarget.get(mod) || policy.validateHop({ from, to: mod, depth, callStack, allowSameAgent: true, resolveCanonicalAgent });
        if (modHop.ok) {
          const synthRes = await executeSingleTurn({
            conversationId: convId,
            taskId,
            fromAgent: from,
            toAgent: mod,
            prompt: synthPrompt,
            accessMode: 'read-only',
            source: 'agent',
            round: rounds + 1,
            depth: modHop.nextDepth,
            callStack: modHop.nextCallStack,
            fromCanonical: modHop.fromCanonical,
            toCanonical: modHop.toCanonical,
            type: MESSAGE_TYPES.SUMMARY,
            timeoutMs,
            signal: tracker.signal,
            onProgress,
          });
          if (synthRes.ok) {
            synthesis = synthRes.text;
          }
        }
      }

      const report = formatDiscussReport({
        topic,
        transcript,
        synthesis,
        conversationId: convId,
        rounds,
      });
      const aborted = tracker.signal.aborted;
      const ok = !aborted && transcript.some((t) => t.ok);
      storage.updateConversation(convId, { status: aborted ? 'cancelled' : ok ? 'completed' : 'error' });

      return {
        ok,
        status: aborted ? 'cancelled' : ok ? 'completed' : 'error',
        conversationId: convId,
        rounds,
        transcript,
        synthesis,
        report,
      };
    } finally {
      tracker.cleanup();
    }
  }

  /**
   * 4. Bounded Writer -> Reviewer (forced read-only) -> Fix loop (`coop`).
   * Explicit result statuses: passed | needs_fix | review_failed | writer_failed | cancelled | timeout.
   */
  async function coop({
    from = 'user',
    writer = 'antigravity',
    reviewer = 'codex',
    prompt,
    maxRounds,
    conversationId = '',
    taskId = '',
    timeoutMs,
    depth = 0,
    callStack = [],
    signal = null,
    onProgress = null,
  }) {
    const writerNorm = String(writer || 'antigravity').trim().toLowerCase();
    const reviewerNorm = String(reviewer || 'codex').trim().toLowerCase();
    if (resolveCanonicalAgent(writerNorm) === resolveCanonicalAgent(reviewerNorm)) {
      return { ok: false, status: 'policy_blocked', error: 'Writer 与 Reviewer 不能是同一底层 Agent' };
    }
    const writerHop = policy.validateHop({ from, to: writerNorm, depth, callStack, resolveCanonicalAgent });
    if (!writerHop.ok) {
      return { ok: false, status: 'policy_blocked', error: writerHop.reason };
    }
    const reviewerHop = policy.validateHop({ from, to: reviewerNorm, depth, callStack, resolveCanonicalAgent });
    if (!reviewerHop.ok) {
      return { ok: false, status: 'policy_blocked', error: reviewerHop.reason };
    }

    const roundsLimit = policy.clampRounds(maxRounds);
    const convId = String(conversationId || '').trim() || createConversationId();
    storage.createConversation({
      id: convId,
      mode: 'coop',
      topic: String(prompt || '').slice(0, 120),
      taskId,
      participants: [from, writerNorm, reviewerNorm],
      createdBy: from,
    });

    const tracker = trackConversationAbort(convId, signal);
    const roundsTrace = [];
    let currentWriterPrompt = prompt;
    let lastWriterText = '';
    let finalVerdict = 'NEEDS_FIX';
    let finalStatus = 'needs_fix';
    let finalError = '';

    try {
      // Hold exclusive workspace write lock across the ENTIRE Writer -> Reviewer -> Fix lifecycle
      // so no concurrent `/coop` or write task can mutate files being reviewed!
      let propagatedDetachGuard = null;
      const coopResult = await policy.withWriteLock(
        workspaceKey,
        'workspace-write',
        async () => {
          for (let round = 1; round <= roundsLimit; round += 1) {
            if (tracker.signal.aborted) {
              finalStatus = 'cancelled';
              break;
            }

            if (typeof onProgress === 'function') {
              await onProgress({
                stage: 'coop_writer',
                conversationId: convId,
                round,
                agentId: writerNorm,
                message: `🛠️ [A2A 第 ${round}/${roundsLimit} 轮] ${writerNorm} 执行任务中…`,
              });
            }

            const writerRes = await executeSingleTurn({
              conversationId: convId,
              taskId,
              fromAgent: from,
              toAgent: writerNorm,
              prompt: currentWriterPrompt,
              accessMode: 'workspace-write',
              source: 'agent',
              round,
              depth: writerHop.nextDepth,
              callStack: writerHop.nextCallStack,
              fromCanonical: writerHop.fromCanonical,
              toCanonical: writerHop.toCanonical,
              type: MESSAGE_TYPES.REQUEST,
              timeoutMs,
              signal: tracker.signal,
              skipWriteLock: true,
              onProgress,
            });

            if (!writerRes.ok) {
              if (writerRes.detachGuard) {
                propagatedDetachGuard = writerRes.detachGuard;
              }
              finalStatus =
                writerRes.status === 'detached'
                  ? 'detached'
                  : writerRes.status === 'timeout'
                    ? 'timeout'
                    : tracker.signal.aborted || writerRes.status === 'cancelled' || writerRes.status === 'aborted'
                      ? 'cancelled'
                      : 'writer_failed';
              finalError = `${writerNorm} 执行失败：${writerRes.error || writerRes.status}`;
              break;
            }
            lastWriterText = writerRes.text;

            if (tracker.signal.aborted) {
              finalStatus = 'cancelled';
              break;
            }

            if (typeof onProgress === 'function') {
              await onProgress({
                stage: 'coop_reviewer',
                conversationId: convId,
                round,
                agentId: reviewerNorm,
                message: `🔎 [A2A 第 ${round}/${roundsLimit} 轮] ${reviewerNorm} 只读评审中…`,
              });
            }

            const reviewPrompt = [
              '请以严格、客观的只读评审员身份审阅以下任务产出，检查遗漏、边界条件、并发风险或错误。',
              '第一行必须单独输出完整裁决标记（不要附加多余文字）：`VERDICT: PASS`（无高优阻塞问题）或 `VERDICT: NEEDS_FIX`（存在需要修正的问题），随后另起一行列出简洁具体的意见。',
              '',
              `【原始任务】\n${prompt}`,
              '',
              `【${writerNorm} 第 ${round} 轮产出】\n${lastWriterText}`,
            ].join('\n');

            const reviewRes = await executeSingleTurn({
              conversationId: convId,
              taskId,
              fromAgent: writerNorm,
              toAgent: reviewerNorm,
              prompt: reviewPrompt,
              accessMode: 'read-only',
              source: 'agent',
              round,
              depth: reviewerHop.nextDepth,
              callStack: reviewerHop.nextCallStack,
              fromCanonical: reviewerHop.fromCanonical,
              toCanonical: reviewerHop.toCanonical,
              type: MESSAGE_TYPES.REVIEW,
              replyTo: writerRes.responseId,
              timeoutMs,
              signal: tracker.signal,
              skipWriteLock: true,
              onProgress,
            });

            if (!reviewRes.ok || tracker.signal.aborted) {
              finalVerdict = 'NEEDS_FIX';
              // Reviewer is strictly read-only: cancelling/detaching Reviewer NEVER taints workspace write lock!
              finalStatus =
                tracker.signal.aborted || reviewRes.status === 'cancelled' || reviewRes.status === 'aborted'
                  ? 'cancelled'
                  : reviewRes.status === 'timeout'
                    ? 'timeout'
                    : reviewRes.status === 'detached'
                      ? 'cancelled'
                      : 'review_failed';
              finalError = tracker.signal.aborted
                ? '协作任务已被用户取消'
                : `${reviewerNorm} 评审失败：${reviewRes.error || reviewRes.status}`;
              roundsTrace.push({
                round,
                writerMs: writerRes.durationMs,
                reviewerMs: reviewRes.durationMs,
                reviewOk: false,
                reviewError: reviewRes.error || reviewRes.status,
                verdict: 'NEEDS_FIX',
                reviewText: reviewRes.error || reviewRes.status,
              });
              break;
            }

            const verdict = parseReviewVerdict(reviewRes.text);
            finalVerdict = verdict;
            roundsTrace.push({
              round,
              writerMs: writerRes.durationMs,
              reviewerMs: reviewRes.durationMs,
              reviewOk: true,
              verdict,
              reviewText: reviewRes.text,
            });

            if (verdict === 'PASS') {
              finalStatus = 'passed';
              break;
            }

            finalStatus = 'needs_fix';
            if (round < roundsLimit) {
              currentWriterPrompt = [
                `请核实以下来自 ${reviewerNorm} 的第 ${round} 轮评审意见，合理问题直接修复并说明改动，不合理之处简要说明理由：`,
                '',
                reviewRes.text,
              ].join('\n');
            }
          }

          const passed = finalStatus === 'passed';
          const ok = passed || finalStatus === 'needs_fix';
          const report = formatCoopReport({
            prompt,
            writer: writerNorm,
            reviewer: reviewerNorm,
            rounds: roundsTrace,
            finalVerdict,
            status: finalStatus,
            error: finalError,
            finalText: lastWriterText,
            conversationId: convId,
          });
          storage.appendMessage(
            convId,
            createEnvelope({
              conversationId: convId,
              taskId,
              from: 'hub',
              to: from,
              type: MESSAGE_TYPES.SUMMARY,
              content: report,
              status: finalStatus,
            }),
          );
          storage.updateConversation(convId, { status: finalStatus });

          return {
            ok,
            passed,
            status: finalStatus,
            conversationId: convId,
            verdict: finalVerdict,
            rounds: roundsTrace,
            finalText: lastWriterText,
            error: finalError,
            report,
            ...(propagatedDetachGuard ? { detachGuard: propagatedDetachGuard } : {}),
          };
        },
        tracker.signal,
      );

      // If cancelled or blocked by workspace_busy before entering the body, finalize persisted status cleanly
      if (coopResult && !coopResult.conversationId) {
        const finalState = coopResult.status || 'cancelled';
        storage.updateConversation(convId, { status: finalState });
        return {
          ...coopResult,
          passed: false,
          conversationId: convId,
          verdict: 'NEEDS_FIX',
          rounds: [],
          report: formatCoopReport({
            prompt,
            writer: writerNorm,
            reviewer: reviewerNorm,
            rounds: [],
            finalVerdict: 'NEEDS_FIX',
            status: finalState,
            error: coopResult.error || '',
            conversationId: convId,
          }),
        };
      }
      return coopResult;
    } finally {
      tracker.cleanup();
    }
  }

  return {
    listAgents,
    ask,
    compare,
    discuss,
    coop,
    getConversation,
    listConversations,
    cancelConversation,
    withWorkspaceWriteLock: (taskFn, signal = null) =>
      policy.withWriteLock(workspaceKey, 'workspace-write', taskFn, signal),
    policy,
  };
}
