import {
  buildConversationPayload,
  parseUserCommand,
} from './message.js';
import {
  createConversation,
  getConversation,
  sendMessageToConversation,
} from './antigravity.js';
import {
  extractFinalAssistantReply,
  getMaxTranscriptStepIndex,
  monitorConversation,
} from './monitor.js';
import {
  buildAgentRegistry,
  formatAgentsListText,
  releaseCodexThread,
  resolveAgentByName,
  runExternalAgent,
} from './agents.js';
import { resolveAntigravityRuntime } from './runtime.js';

/**
 * Channel-agnostic dispatcher shared by Feishu, Telegram, and WeChat adapters.
 * Supports multi-agent routing (defaulting to Antigravity) with /new reset,
 * /agents listing, /use <agent> switching, /<alias> <prompt> direct routing,
 * in-place continuation for Antigravity, and session resume for local CLI/HTTP agents.
 */
export async function dispatchChannelMessage({
  channel,
  chatKey,
  messageKey,
  parentMessageKey = '',
  rootMessageKey = '',
  rawChatId,
  rawMessageId,
  senderId,
  text,
  replyFn,
  config,
  sessions,
  activeWatchers,
  log = () => {},
  deps = {},
}) {
  const {
    createConversationFn = createConversation,
    getConversationFn = getConversation,
    sendMessageToConversationFn = sendMessageToConversation,
    getMaxStepFn = getMaxTranscriptStepIndex,
    extractReplyFn = extractFinalAssistantReply,
    monitorFn = monitorConversation,
    runExternalAgentFn = runExternalAgent,
    resolveRuntimeFn = resolveAntigravityRuntime,
  } = deps;

  const channelLabel = channel === 'telegram' ? 'Telegram' : channel === 'weixin' ? '微信' : '飞书';
  const agentRegistry = config.agents || buildAgentRegistry({}, { workspaceDir: config.workspaceDir });
  const cmd = parseUserCommand(text, agentRegistry);
  const pinnedChatAgent = typeof sessions.getChatAgent === 'function' ? sessions.getChatAgent(chatKey) : '';

  if (cmd.action === 'status') {
    const rt = resolveRuntimeFn({
      lsAddress: config.lsAddress,
      csrfToken: config.csrfToken,
      runtimePath: config.antigravityRuntimePath,
    });
    const activeId = pinnedChatAgent || agentRegistry.defaultAgent;
    const agStatus = rt.online
      ? `✅ 在线（来源: ${rt.source}, addr: ${rt.lsAddress}）`
      : `⚪ 离线（${rt.reason}，发 /gpt 仍可正常使用本地 ChatGPT/Codex）`;
    const codexStatus = agentRegistry.providers.codex?.available ? '✅ 就绪' : '⚠️ 未检测到 CLI';
    const statusLines = [
      '📡 Multi-Agent Gateway 运行状态',
      `- 网关进程 PID：${process.pid}（运行 ${Math.floor(process.uptime())} 秒）`,
      `- 当前会话 Agent：${activeId}（默认：${agentRegistry.defaultAgent}）`,
      `- Antigravity 探针：${agStatus}`,
      `- ChatGPT / Codex：${codexStatus}`,
      `- 工作目录：${config.workspaceDir || process.cwd()}`,
    ];
    await replyFn(statusLines.join('\n'), { kind: 'system' });
    return { status: 'status_reported', antigravityOnline: rt.online, activeAgent: activeId };
  }

  if (cmd.action === 'list_agents') {
    const activeId = pinnedChatAgent || agentRegistry.defaultAgent;
    await replyFn(formatAgentsListText(agentRegistry, activeId), { kind: 'system' });
    return { status: 'agents_listed', activeAgent: activeId };
  }

  if (cmd.action === 'use_agent') {
    const requestedAgent = resolveAgentByName(agentRegistry, cmd.agent || cmd.rawAgent);
    if (!requestedAgent || !requestedAgent.enabled) {
      await replyFn(
        `❌ 未找到名为「${cmd.rawAgent || cmd.agent}」的本地 Agent。\n\n${formatAgentsListText(agentRegistry, pinnedChatAgent || agentRegistry.defaultAgent)}`,
        { kind: 'error' },
      );
      return { status: 'unknown_agent', requested: cmd.rawAgent || cmd.agent };
    }
    if (!requestedAgent.available) {
      await replyFn(
        `⚠️ 本地 Agent「${requestedAgent.label} (${requestedAgent.id})」当前未检测到可执行程序或未配置入口，无法切换。`,
        { kind: 'error' },
      );
      return { status: 'agent_unavailable', agent: requestedAgent.id };
    }

    if (typeof sessions.setChatAgent === 'function') {
      sessions.setChatAgent(chatKey, requestedAgent.id);
    }
    if (chatKey && sessions.state.chatLatest?.[chatKey]) {
      const latestThread = sessions.state.threads?.[sessions.state.chatLatest[chatKey]];
      if (latestThread && (latestThread.agent || 'antigravity') !== requestedAgent.id) {
        delete sessions.state.chatLatest[chatKey];
        sessions.save();
      }
    }

    const isDefault = requestedAgent.id === agentRegistry.defaultAgent;
    const tip = isDefault
      ? '已恢复默认引擎。'
      : `后续消息将默认发给 ${requestedAgent.label}（发 /use ${agentRegistry.defaultAgent} 或 /new 可切回默认）。`;
    await replyFn(`✅ 当前${channelLabel}会话已切换到 **${requestedAgent.label}** (${requestedAgent.id})\n${tip}`, {
      kind: 'system',
    });
    return { status: 'agent_switched', agent: requestedAgent.id };
  }

  if (cmd.forceNew && !cmd.text) {
    if (chatKey && sessions.state.chatLatest[chatKey]) {
      const prevThread = sessions.state.threads?.[sessions.state.chatLatest[chatKey]];
      if (prevThread?.agent === 'codex' && prevThread?.agentSessionId) {
        void releaseCodexThread(prevThread.agentSessionId);
      }
      delete sessions.state.chatLatest[chatKey];
      sessions.save();
    }
    if (typeof sessions.clearChatAgent === 'function') {
      sessions.clearChatAgent(chatKey);
    }
    await replyFn(
      `✅ 已重置${channelLabel}会话上下文并恢复默认 Agent（Antigravity），下一条消息将开启全新对话。`,
      { kind: 'system' },
    );
    return { status: 'reset' };
  }

  let priorThread = sessions.resolveThread({
    chatId: chatKey,
    parentId: parentMessageKey,
    rootId: rootMessageKey,
    forceNew: cmd.forceNew,
  });

  // Resolve target agent:
  // 1. Explicit command prefix (/gpt ..., /codex ..., /agent <name> ...)
  // 2. Existing active thread's agent (when continuing a thread)
  // 3. Chat-level pinned agent (/use <agent>)
  // 4. Configured default agent (antigravity)
  let targetAgent = null;
  if (cmd.agent) {
    targetAgent = resolveAgentByName(agentRegistry, cmd.agent);
    if (!targetAgent || !targetAgent.enabled) {
      await replyFn(
        `❌ 未找到名为「${cmd.rawAgent || cmd.agent}」的本地 Agent。\n\n${formatAgentsListText(agentRegistry, pinnedChatAgent || agentRegistry.defaultAgent)}`,
        { kind: 'error' },
      );
      return { status: 'unknown_agent', requested: cmd.rawAgent || cmd.agent };
    }
    if (priorThread && (priorThread.agent || 'antigravity') !== targetAgent.id) {
      // Explicit switch to a different agent starts a clean thread so histories don't mix.
      priorThread = null;
    }
  } else {
    const candidateId =
      priorThread?.agent ||
      pinnedChatAgent ||
      agentRegistry.defaultAgent ||
      'antigravity';
    targetAgent = resolveAgentByName(agentRegistry, candidateId) || agentRegistry.providers.antigravity;
  }

  if (!targetAgent.available) {
    await replyFn(
      `❌ 本地 Agent「${targetAgent.label} (${targetAgent.id})」当前不可用（未检测到可执行程序或未配置入口）。发 /agents 查看可用 Agent。`,
      { kind: 'error' },
    );
    return { status: 'agent_unavailable', agent: targetAgent.id };
  }

  // Non-Antigravity local agent path (ChatGPT/Codex CLI, generic CLI, OpenAI-compatible HTTP)
  if (targetAgent.type !== 'antigravity') {
    const priorSessionId = priorThread?.agentSessionId || '';
    const thread = sessions.recordUserTurn({
      threadId: priorThread?.id || '',
      chatId: chatKey,
      userMessageId: messageKey,
      conversationId: '',
      userText: cmd.text,
      agent: targetAgent.id,
      agentSessionId: priorSessionId,
    });

    const watcherKey = `agent:${targetAgent.id}:${thread.id}`;
    const prevController = activeWatchers.get(watcherKey);
    if (prevController) {
      prevController.abort();
    }
    const controller = new AbortController();
    activeWatchers.set(watcherKey, controller);

    const ackLines = priorSessionId
      ? [
          `✅ 已发送到原 ${targetAgent.label} 会话继续执行`,
          `会话 ID：${priorSessionId}`,
          '（直接延续原会话，发 /new 可重置并切回 Antigravity）',
        ]
      : [
          `✅ 已转交本地 ${targetAgent.label} 执行`,
          `工作目录：${targetAgent.cwd || config.workspaceDir || process.cwd()}`,
          '（15 分钟内直接回复将延续同一会话；发 /new 重置并恢复默认 Antigravity）',
        ];
    const ackMsgKey = await replyFn(ackLines.join('\n'), { kind: 'ack', agent: targetAgent.id });
    sessions.linkMessage(ackMsgKey, thread.id);

    const completionPromise = (async () => {
      try {
        log(
          'info',
          `[${channel}] Running local agent "${targetAgent.id}" for ${messageKey} (resume=${Boolean(priorSessionId)})`,
        );
        const result = await runExternalAgentFn(targetAgent, {
          prompt: cmd.text,
          sessionId: priorSessionId,
          priorThread,
          channel,
          signal: controller.signal,
        });
        const nextSessionId = result?.sessionId || priorSessionId || '';
        if (nextSessionId && typeof sessions.setThreadAgentSession === 'function') {
          sessions.setThreadAgentSession(thread.id, targetAgent.id, nextSessionId);
        }
        const replyBody = String(result?.replyText || '').trim() || `（${targetAgent.label} 执行完成，无文本输出）`;
        sessions.recordAssistantReply({
          threadId: thread.id,
          conversationId: '',
          userMessageId: messageKey,
          assistantText: replyBody,
        });
        const sentKey = await replyFn(replyBody, {
          kind: 'result',
          conversationId: nextSessionId,
          agent: targetAgent.id,
          generatedFiles: Array.isArray(result?.generatedFiles) ? result.generatedFiles : [],
        });
        sessions.linkMessage(sentKey, thread.id);
      } catch (err) {
        if (controller.signal.aborted) {
          log('info', `[${channel}] Aborted previous ${targetAgent.id} run for thread ${thread.id}`);
          return;
        }
        const errMsg = err?.message || String(err);
        log('error', `[${channel}] Local agent "${targetAgent.id}" failed:`, errMsg);
        await replyFn(`❌ 本地 ${targetAgent.label} 执行失败：\n${errMsg}`, {
          kind: 'error',
          agent: targetAgent.id,
        });
      } finally {
        if (activeWatchers.get(watcherKey) === controller) {
          activeWatchers.delete(watcherKey);
        }
      }
    })();

    return {
      status: 'dispatched',
      agent: targetAgent.id,
      conversationId: priorSessionId,
      usedInPlace: Boolean(priorSessionId),
      threadId: thread.id,
      completionPromise,
    };
  }

  // Default Antigravity path (dynamically resolves live lsAddress & csrfToken from probe file)
  const runtime = resolveRuntimeFn({
    lsAddress: config.lsAddress,
    csrfToken: config.csrfToken,
    runtimePath: config.antigravityRuntimePath,
  });
  if (!runtime.online) {
    const offlineMsg = [
      `⚠️ Antigravity 客户端当前未运行或探针离线（${runtime.reason}）。`,
      '- 如需使用 Antigravity，请先打开本地 Antigravity 客户端（探针会自动上线，无需重启本网关）。',
      '- 如需现在直接干活，可发送 `/gpt <你的指令>` 或 `/use gpt` 切换至本地 ChatGPT / Codex。',
    ].join('\n');
    await replyFn(offlineMsg, { kind: 'error' });
    return { status: 'antigravity_offline', reason: runtime.reason };
  }

  if (priorThread && priorThread.turns.length > 0) {
    const lastTurn = priorThread.turns[priorThread.turns.length - 1];
    if (!lastTurn.assistantText && lastTurn.conversationId) {
      const recovered = extractReplyFn(lastTurn.conversationId);
      if (recovered) {
        sessions.recordAssistantReply({
          threadId: priorThread.id,
          conversationId: lastTurn.conversationId,
          userMessageId: lastTurn.userMessageId,
          assistantText: recovered,
        });
      }
    }
  }

  const targetConvId = priorThread?.lastConversationId || '';
  let conversationId = '';
  let minStepIndex = -1;
  let usedInPlace = false;
  const titlePrefix = channel === 'telegram' ? 'TG' : channel === 'weixin' ? 'WX' : '飞书';
  let titleForMonitor = `${titlePrefix}: ${cmd.text.split(/\r?\n/)[0].slice(0, 32)}`;

  if (targetConvId) {
    const stepBeforeSend = getMaxStepFn(targetConvId);
    try {
      log(
        'info',
        `[${channel}] Sending follow-up (${messageKey}) directly into existing conversation ${targetConvId} (minStepIndex=${stepBeforeSend})`,
      );
      await sendMessageToConversationFn(
        {
          conversationId: targetConvId,
          content: cmd.text,
          model: config.model,
        },
        {
          lsAddress: runtime.lsAddress,
          csrfToken: runtime.csrfToken,
          socketPath: runtime.socketPath,
          runtimePath: config.antigravityRuntimePath,
        },
      );
      conversationId = targetConvId;
      minStepIndex = stepBeforeSend;
      usedInPlace = true;
    } catch (err) {
      log(
        'warn',
        `[${channel}] In-place send-message to ${targetConvId} failed (${err?.message || err}); falling back to CreateConversation with history.`,
      );
    }
  }

  if (!usedInPlace) {
    const payload = buildConversationPayload({
      text: cmd.text,
      chatId: rawChatId,
      messageId: rawMessageId,
      openId: senderId,
      projectId: config.projectId,
      model: config.model,
      replyScriptPath: config.replyScriptPath,
      priorThread,
      channel,
    });
    titleForMonitor = payload.title;

    log(
      'info',
      `[${channel}] Forwarding DM (${messageKey}) to Antigravity (${priorThread ? `fallback thread ${priorThread.id}` : 'new thread'}): ${payload.title}`,
    );

    try {
      const result = await createConversationFn(payload, {
        lsAddress: runtime.lsAddress,
        csrfToken: runtime.csrfToken,
        runtimePath: config.antigravityRuntimePath,
      });
      conversationId = result?.conversation?.id || 'unknown';
      log('info', `[${channel}] Created Antigravity conversation ${conversationId} for ${messageKey}`);
    } catch (err) {
      const errMsg = err?.message || String(err);
      log('error', `[${channel}] Failed to create Antigravity conversation:`, errMsg);
      await replyFn(`❌ 触发 Antigravity 失败：\n${errMsg}`, { kind: 'error' });
      return { status: 'error', error: errMsg };
    }
  }

  const thread = sessions.recordUserTurn({
    threadId: priorThread?.id || '',
    chatId: chatKey,
    userMessageId: messageKey,
    conversationId: conversationId !== 'unknown' ? conversationId : '',
    userText: cmd.text,
    agent: 'antigravity',
    agentSessionId: conversationId !== 'unknown' ? conversationId : '',
  });

  const ackLines = usedInPlace
    ? [
        '✅ 已发送到原 Antigravity 会话继续执行',
        `对话 ID：${conversationId}`,
        '（直接延续原会话，发 /new 可开启新会话）',
      ]
    : [
        '✅ 已转交 Antigravity 执行',
        `对话标题：${titleForMonitor}`,
        `对话 ID：${conversationId}`,
        priorThread
          ? '上下文：原会话不可用，已带历史上下文新开对话（发 /new 可开全新话题）'
          : '上下文：全新对话（后续 15 分钟内直接回复或引用本消息都会发进同一会话）',
      ];

  const ackMsgKey = await replyFn(ackLines.join('\n'), { kind: 'ack', agent: 'antigravity' });
  sessions.linkMessage(ackMsgKey, thread.id);

  if (conversationId && conversationId !== 'unknown') {
    const prevController = activeWatchers.get(conversationId);
    if (prevController) {
      prevController.abort();
    }
    const controller = new AbortController();
    activeWatchers.set(conversationId, controller);

    void monitorFn({
      conversationId,
      messageId: messageKey,
      title: titleForMonitor,
      minStepIndex,
      signal: controller.signal,
      stallAlertMs: config.stallAlertSeconds * 1000,
      getConversationFn: (id) => {
        const freshRt = resolveRuntimeFn({
          lsAddress: config.lsAddress,
          csrfToken: config.csrfToken,
          runtimePath: config.antigravityRuntimePath,
        });
        return getConversationFn(id, {
          lsAddress: freshRt.lsAddress || runtime.lsAddress,
          csrfToken: freshRt.csrfToken || runtime.csrfToken,
          runtimePath: config.antigravityRuntimePath,
        });
      },
      sendReplyFn: async (_msgKey, replyTextBody) => {
        const sentKey = await replyFn(replyTextBody, { kind: 'result', conversationId, agent: 'antigravity' });
        sessions.linkMessage(sentKey, thread.id);
        return sentKey;
      },
      onFinalReply: (finalReply) => {
        sessions.recordAssistantReply({
          threadId: thread.id,
          conversationId,
          userMessageId: messageKey,
          assistantText: finalReply,
        });
      },
      logFn: log,
    })
      .catch((err) => {
        log('error', `[${channel}] Monitor error for ${conversationId}:`, err?.message || String(err));
      })
      .finally(() => {
        if (activeWatchers.get(conversationId) === controller) {
          activeWatchers.delete(conversationId);
        }
      });
  }

  return { status: 'dispatched', agent: 'antigravity', conversationId, usedInPlace, threadId: thread.id };
}
