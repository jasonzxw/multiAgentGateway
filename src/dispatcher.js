import {
  buildConversationPayload,
  formatCommandsHelpText,
  formatReplyBadge,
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

function formatRelativeAge(tsMs, nowMs = Date.now()) {
  if (!tsMs) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  return `${Math.floor(diffHr / 24)} 天前`;
}

function formatTopicsListText(items = [], pendingTopic = '') {
  const lines = ['🗂️ 最近会话与话题列表：'];
  if (pendingTopic) {
    lines.push(`- ⏳ 待开启新话题：「${pendingTopic}」（下条消息将自动绑定）`);
  }
  if (!items || items.length === 0) {
    lines.push('（暂无历史话题记录）');
  } else {
    for (const item of items) {
      const badge = formatReplyBadge({ agentId: item.agent, topic: item.topic });
      const activeMark = item.isActive ? ' 👈 当前' : '';
      const age = formatRelativeAge(item.updatedAt);
      const preview = item.preview ? ` | ${item.preview}` : '';
      lines.push(`${item.index}. ${badge}${activeMark}（${age}）${preview}`);
    }
  }
  lines.push(
    '',
    '用法：',
    '- 切回旧话题：/t <编号> 或 /t <话题名>',
    '- 开新话题：/t 绘图bug 帮我查下样式（或先发 /t 绘图bug 再发语音）',
  );
  return lines.join('\n');
}

function withResultBadge(replyText, { agentId, agentLabel, topic }) {
  const clean = String(replyText || '').trim();
  if (!clean) return clean;
  const badge = formatReplyBadge({ agentId, agentLabel, topic });
  return `${badge}\n${clean}`;
}

/**
 * Channel-agnostic dispatcher shared by Feishu, Telegram, and WeChat adapters.
 * Supports multi-agent routing (defaulting to Antigravity), named topics (/t & /ls),
 * command help (/order), compact anti-spam acks + result badges, WeChat quote-reply
 * thread restoration, in-place continuation for Antigravity, and persistent session
 * resume for local CLI/HTTP agents.
 */
export async function dispatchChannelMessage({
  channel,
  chatKey,
  messageKey,
  parentMessageKey = '',
  rootMessageKey = '',
  quotedText = '',
  isQuoted = false,
  rawChatId,
  rawMessageId,
  senderId,
  text,
  replyFn,
  config,
  getConfig = null,
  sessions,
  activeWatchers,
  communication = null,
  approvalBroker = null,
  onReloadRequested = null,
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
  const compactAck = config.compactAck !== false;
  const cmd = parseUserCommand(text, agentRegistry);
  const pinnedChatAgent = typeof sessions.getChatAgent === 'function' ? sessions.getChatAgent(chatKey) : '';

  if (cmd.action === 'list_commands') {
    await replyFn(formatCommandsHelpText(agentRegistry), { kind: 'system' });
    return { status: 'commands_listed' };
  }

  if (cmd.action === 'list_approvals') {
    if (!approvalBroker) {
      await replyFn('ℹ️ 当前未启用远程审批服务。', { kind: 'system' });
      return { status: 'approvals_unavailable' };
    }
    const list = approvalBroker.listPending({
      ownerUserId: String(senderId || ''),
      channel,
      chatKey,
    });
    if (list.length === 0) {
      await replyFn('✅ 当前会话没有待审批的操作。', { kind: 'system' });
      return { status: 'approvals_listed', count: 0 };
    }
    const now = Date.now();
    const lines = [`📋 当前待审批列表（共 ${list.length} 项）：`];
    for (const item of list) {
      const ttl = Math.max(0, Math.ceil(((item.expiresAt || now) - now) / 1000));
      const summary = item.command || item.target || item.permissionsSummary || item.toolName || item.actionType;
      lines.push(`- [#${item.challengeCode}] ${item.actionType}：${String(summary).slice(0, 80)}（剩余 ${ttl}s）`);
    }
    lines.push('', '回复 /y <短码> 本次允许，/n <短码> 拒绝继续，/c <短码> 拒绝并中止。');
    await replyFn(lines.join('\n'), { kind: 'system' });
    return { status: 'approvals_listed', count: list.length };
  }

  if (cmd.action === 'approval_decision') {
    if (!approvalBroker) {
      await replyFn('⚠️ 当前未启用远程审批服务。', { kind: 'error' });
      return { status: 'approvals_unavailable' };
    }
    const isCodeLike = !String(cmd.code || '').startsWith('apr_');
    const res = approvalBroker.resolveApproval({
      approvalId: isCodeLike ? '' : cmd.code,
      code: isCodeLike ? cmd.code : '',
      decision: cmd.decision,
      actor: {
        userId: String(senderId || ''),
        channel,
        chatKey,
        source: 'user',
        isQuoted: Boolean(isQuoted || quotedText),
      },
    });
    await replyFn(res.message, { kind: res.ok ? 'system' : 'error' });
    return {
      status: res.ok ? 'approval_resolved' : 'approval_rejected',
      ok: res.ok,
      reason: res.reason || '',
      decision: res.decision || cmd.decision,
    };
  }

  if (cmd.action === 'stop') {
    let abortedCount = 0;
    const cancelledApprovals = approvalBroker
      ? approvalBroker.cancelForTask(chatKey, 'user_stop_command')
      : 0;
    const latestTid = chatKey ? sessions.state?.chatLatest?.[chatKey] : '';
    const latestThread = latestTid ? sessions.state?.threads?.[latestTid] : null;
    const candidateKeys = new Set();
    if (latestThread?.lastConversationId) candidateKeys.add(latestThread.lastConversationId);
    if (latestThread?.agentSessionId) candidateKeys.add(latestThread.agentSessionId);
    if (latestTid) {
      for (const key of activeWatchers.keys()) {
        if (key === latestTid || key.endsWith(`:${latestTid}`) || key.startsWith(`chat:${chatKey}:`)) {
          candidateKeys.add(key);
        }
      }
    }
    for (const [key, ctrl] of activeWatchers.entries()) {
      if (candidateKeys.has(key) || ctrl?.__chatKey === chatKey) {
        try {
          ctrl.abort();
          activeWatchers.delete(key);
          abortedCount += 1;
        } catch {
          // ignore
        }
      }
    }
    if (latestThread?.agent === 'codex' && latestThread?.agentSessionId) {
      void releaseCodexThread(latestThread.agentSessionId);
    }
    const stopNote =
      cancelledApprovals > 0 ? `（同时撤销 ${cancelledApprovals} 项待审批）` : '';
    await replyFn(
      abortedCount > 0 || cancelledApprovals > 0
        ? `🛑 已中止当前会话正在执行的 ${abortedCount} 个任务${stopNote}。`
        : 'ℹ️ 当前会话没有正在运行中的任务。',
      { kind: 'system' },
    );
    return { status: 'stopped', abortedCount, cancelledApprovals };
  }

  if (cmd.action === 'reload') {
    await replyFn('🔄 正在平滑重启独立网关（约 1~3 秒自动恢复，无需重启 Antigravity）…', { kind: 'system' });
    if (typeof onReloadRequested === 'function') {
      setTimeout(() => {
        void onReloadRequested();
      }, 300);
    }
    return { status: 'reloading' };
  }

  if (cmd.action === 'rename_topic') {
    const newName = String(cmd.topic || '').trim();
    const latestTid = chatKey ? sessions.state?.chatLatest?.[chatKey] : '';
    if (!latestTid || !sessions.state?.threads?.[latestTid]) {
      if (typeof sessions.setPendingTopic === 'function') {
        sessions.setPendingTopic(chatKey, newName);
      }
      await replyFn(`✅ 当前暂无活跃会话，已预置话题名「${newName}」，下条消息将自动使用该名称。`, { kind: 'system' });
      return { status: 'topic_created', topic: newName };
    }
    sessions.bindThreadTopic(chatKey, latestTid, newName);
    const t = sessions.state.threads[latestTid];
    const badge = formatReplyBadge({ agentId: t.agent || 'antigravity', topic: newName });
    await replyFn(`✅ 已将当前会话重命名为 ${badge}（发 /ls 可随时查看与切换）。`, { kind: 'system' });
    return { status: 'topic_renamed', threadId: latestTid, topic: newName };
  }

  if (cmd.action === 'delete_topic') {
    const target = String(cmd.topic || '').trim();
    let hitThread = null;
    if (/^\d+$/.test(target)) {
      const idx = Number(target);
      const list = typeof sessions.listChatThreads === 'function' ? sessions.listChatThreads(chatKey, 20) : [];
      const item = list.find((it) => it.index === idx);
      if (item) hitThread = sessions.state?.threads?.[item.id] || null;
    } else if (typeof sessions.findThreadByTopic === 'function') {
      hitThread = sessions.findThreadByTopic(chatKey, target);
    }
    if (!hitThread) {
      await replyFn(`❌ 未找到话题「${target}」，请先发 /ls 查看列表。`, { kind: 'error' });
      return { status: 'topic_not_found', topic: target };
    }
    if (hitThread.agent === 'codex' && hitThread.agentSessionId) {
      void releaseCodexThread(hitThread.agentSessionId);
    }
    const deleted = typeof sessions.deleteThread === 'function' ? sessions.deleteThread(chatKey, hitThread.id) : null;
    const label = deleted?.topic || target;
    await replyFn(`🗑️ 已删除话题「${label}」。`, { kind: 'system' });
    return { status: 'topic_deleted', threadId: hitThread.id, topic: label };
  }

  if (cmd.action === 'list_topics') {
    const items = typeof sessions.listChatThreads === 'function' ? sessions.listChatThreads(chatKey, 8) : [];
    const pending = typeof sessions.getPendingTopic === 'function' ? sessions.getPendingTopic(chatKey) : '';
    await replyFn(formatTopicsListText(items, pending), { kind: 'system' });
    return { status: 'topics_listed', count: items.length };
  }

  if (cmd.action === 'compare' || cmd.action === 'coop' || cmd.action === 'discuss' || cmd.action === 'ask_agent') {
    if (!communication) {
      await replyFn('⚠️ 当前未启用 Agent 间通信服务（a2a.enabled=false 或仅渠道模式）。', { kind: 'error' });
      return { status: 'a2a_unavailable' };
    }
    const watcherKey = `a2a:${chatKey}:${Date.now()}`;
    const controller = new AbortController();
    controller.__chatKey = chatKey;
    activeWatchers.set(watcherKey, controller);

    const a2aCfg = config.a2a || {};
    const onProgress = async (evt) => {
      if (evt?.message) {
        await replyFn(evt.message, { kind: 'ack' });
      }
    };

    const runPromise = (async () => {
      try {
        let res;
        if (cmd.action === 'ask_agent') {
          await replyFn(`🔎 [A2A] 正在向 ${cmd.agent} 发起只读咨询（不影响当前话题）…`, { kind: 'ack' });
          res = await communication.ask({
            from: 'user',
            to: cmd.agent,
            message: cmd.text,
            accessMode: 'read-only',
            signal: controller.signal,
          });
          const body = res.ok
            ? `[A2A · ${res.agentId}]\n${res.text}`
            : `❌ [A2A] 咨询 ${cmd.agent} 失败：${res.error || res.status}`;
          await replyFn(body, { kind: res.ok ? 'result' : 'error', agent: cmd.agent, topic: 'A2A' });
          return res;
        }

        if (cmd.action === 'compare') {
          res = await communication.compare({
            from: 'user',
            targets: [a2aCfg.defaultWriter || 'antigravity', a2aCfg.defaultReviewer || 'codex'],
            prompt: cmd.text,
            signal: controller.signal,
            onProgress,
          });
          await replyFn(res.ok ? res.report : `❌ [A2A] 多模型对比失败：${res.error || res.status}`, {
            kind: res.ok ? 'result' : 'error',
            agent: 'a2a',
            topic: '对比',
          });
          return res;
        }

        if (cmd.action === 'discuss') {
          res = await communication.discuss({
            from: 'user',
            participants: [a2aCfg.defaultWriter || 'antigravity', a2aCfg.defaultReviewer || 'codex'],
            topic: cmd.text,
            maxRounds: a2aCfg.maxRounds || 2,
            signal: controller.signal,
            onProgress,
          });
          await replyFn(res.ok ? res.report : `❌ [A2A] 多模型讨论失败：${res.error || res.status}`, {
            kind: res.ok ? 'result' : 'error',
            agent: 'a2a',
            topic: '讨论',
          });
          return res;
        }

        res = await communication.coop({
          from: 'user',
          writer: a2aCfg.defaultWriter || 'antigravity',
          reviewer: a2aCfg.defaultReviewer || 'codex',
          prompt: cmd.text,
          maxRounds: a2aCfg.maxRounds || 2,
          signal: controller.signal,
          onProgress,
        });
        await replyFn(res.ok ? res.report : `❌ [A2A] 交叉评审协作失败：${res.error || res.status}`, {
          kind: res.ok ? 'result' : 'error',
          agent: 'a2a',
          topic: '协作',
        });
        return res;
      } catch (err) {
        if (!controller.signal.aborted) {
          await replyFn(`❌ [A2A] 执行异常：${err?.message || err}`, { kind: 'error' });
        }
        return { ok: false, status: controller.signal.aborted ? 'aborted' : 'error' };
      } finally {
        if (activeWatchers.get(watcherKey) === controller) {
          activeWatchers.delete(watcherKey);
        }
      }
    })();

    return {
      status: 'a2a_dispatched',
      mode: cmd.action,
      completionPromise: runPromise,
    };
  }

  if (cmd.action === 'status') {
    const rt = resolveRuntimeFn({
      lsAddress: config.lsAddress,
      csrfToken: config.csrfToken,
      runtimePath: config.antigravityRuntimePath,
    });
    const activeId = pinnedChatAgent || agentRegistry.defaultAgent;
    const latestTid = chatKey ? sessions.state?.chatLatest?.[chatKey] : '';
    const activeTopic =
      (latestTid && sessions.state?.threads?.[latestTid]?.topic) ||
      (typeof sessions.getPendingTopic === 'function' ? sessions.getPendingTopic(chatKey) : '') ||
      '默认';
    const agStatus = rt.online
      ? `✅ 在线（来源: ${rt.source}, addr: ${rt.lsAddress}）`
      : `⚪ 离线（${rt.reason}，发 /gpt 仍可正常使用本地 ChatGPT/Codex）`;
    const codexStatus = agentRegistry.providers.codex?.available ? '✅ 就绪' : '⚠️ 未检测到 CLI';
    const acpStatus = agentRegistry.providers.acp?.available ? '✅ 就绪（支持手机端协议审批）' : '⚪ 未安装 agy CLI';
    const pendingApprovalsCount = approvalBroker ? approvalBroker.listPending({ chatKey }).length : 0;
    const statusLines = [
      '📡 Multi-Agent Gateway 运行状态',
      `- 网关进程 PID：${process.pid}（运行 ${Math.floor(process.uptime())} 秒）`,
      `- 当前会话 Agent：${activeId}（默认：${agentRegistry.defaultAgent}）`,
      `- 当前活跃话题：${activeTopic}`,
      `- Antigravity 探针：${agStatus}`,
      `- Antigravity ACP：${acpStatus}`,
      `- ChatGPT / Codex：${codexStatus}`,
      `- 远程审批中枢：${approvalBroker ? `✅ 已启用（当前待审批 ${pendingApprovalsCount} 项）` : '⚪ 未启用'}`,
      `- Agent 间通信 (A2A)：${communication ? `✅ 已启用（${config.a2a?.socketPath || 'in-process'}）` : '⚪ 未启用'}`,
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
      : `后续消息/语音将默认发给 ${requestedAgent.label}（发 /use ${agentRegistry.defaultAgent} 或 /new 切回默认）。`;
    await replyFn(`✅ 已切换到 ${requestedAgent.label} (${requestedAgent.id})\n${tip}`, {
      kind: 'system',
    });
    return { status: 'agent_switched', agent: requestedAgent.id };
  }

  // Handle `/t <nameOrIdx> [optional prompt]`
  let explicitTopicName = '';
  let forcedThread = null;
  let forceStartFreshTopic = false;
  if (cmd.action === 'topic') {
    const target = String(cmd.topic || '').trim();
    const isNumericIndex = /^\d+$/.test(target);

    if (isNumericIndex) {
      const idx = Number(target);
      const list = typeof sessions.listChatThreads === 'function' ? sessions.listChatThreads(chatKey, 20) : [];
      const hit = list.find((item) => item.index === idx);
      if (!hit) {
        await replyFn(`❌ 未找到编号为 #${idx} 的历史话题，请先发 /ls 查看可用编号。`, { kind: 'error' });
        return { status: 'topic_not_found', topic: target };
      }
      forcedThread = typeof sessions.activateThread === 'function' ? sessions.activateThread(chatKey, hit.id) : null;
      explicitTopicName = forcedThread?.topic || '';
      if (!cmd.text) {
        const badge = formatReplyBadge({ agentId: forcedThread?.agent || 'antigravity', topic: explicitTopicName });
        await replyFn(`✅ 已切回话题 #${idx} ${badge}（${hit.preview || '历史会话'}），直接发消息或语音即可续聊。`, {
          kind: 'system',
        });
        return { status: 'topic_switched', threadId: hit.id, topic: explicitTopicName };
      }
    } else {
      explicitTopicName = target;
      const existing = typeof sessions.findThreadByTopic === 'function'
        ? sessions.findThreadByTopic(chatKey, target)
        : null;
      if (existing) {
        forcedThread = typeof sessions.activateThread === 'function'
          ? sessions.activateThread(chatKey, existing.id)
          : existing;
        if (!cmd.text) {
          const badge = formatReplyBadge({ agentId: forcedThread.agent || 'antigravity', topic: target });
          await replyFn(`✅ 已切回话题 ${badge}，直接发消息或语音即可继续。`, { kind: 'system' });
          return { status: 'topic_switched', threadId: existing.id, topic: target };
        }
      } else {
        forceStartFreshTopic = true;
        if (chatKey && sessions.state.chatLatest?.[chatKey]) {
          delete sessions.state.chatLatest[chatKey];
          sessions.save();
        }
        if (typeof sessions.setPendingTopic === 'function') {
          sessions.setPendingTopic(chatKey, target);
        }
        if (!cmd.text) {
          await replyFn(`✅ 已新建话题「${target}」，下一条消息或语音将开启该话题的独立会话（发 /ls 可随时切换）。`, {
            kind: 'system',
          });
          return { status: 'topic_created', topic: target };
        }
      }
    }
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
    if (typeof sessions.clearPendingTopic === 'function') {
      sessions.clearPendingTopic(chatKey);
    }
    await replyFn(
      `✅ 已重置${channelLabel}当前上下文并恢复默认 Agent（Antigravity）。历史命名话题仍保留在 /ls 中。`,
      { kind: 'system' },
    );
    return { status: 'reset' };
  }

  let priorThread = forceStartFreshTopic
    ? null
    : forcedThread ||
      sessions.resolveThread({
        chatId: chatKey,
        parentId: parentMessageKey,
        rootId: rootMessageKey,
        quotedText,
        forceNew: cmd.forceNew,
      });

  const activeTopic =
    explicitTopicName ||
    priorThread?.topic ||
    (typeof sessions.getPendingTopic === 'function' ? sessions.getPendingTopic(chatKey) : '') ||
    '';

  // Resolve target agent:
  // 1. Explicit command prefix (/gpt ..., /codex ..., /agent <name> ...)
  // 2. Existing active thread's agent (when continuing a thread or quote-replying)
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
      topic: activeTopic,
    });

    const watcherKey = `agent:${targetAgent.id}:${thread.id}`;
    const prevController = activeWatchers.get(watcherKey);
    if (prevController) {
      prevController.abort();
    }
    const controller = new AbortController();
    controller.__chatKey = chatKey;
    activeWatchers.set(watcherKey, controller);

    const badge = formatReplyBadge({ agentId: targetAgent.id, agentLabel: targetAgent.label, topic: thread.topic });
    const ackText = compactAck
      ? priorSessionId
        ? `⏳ ${badge} 原会话续聊中…`
        : `⏳ ${badge} 新建会话处理中…`
      : priorSessionId
        ? [
            `✅ 已发送到原 ${targetAgent.label} 会话继续执行`,
            `会话 ID：${priorSessionId}`,
            '（直接延续原会话，发 /new 可重置并切回 Antigravity）',
          ].join('\n')
        : [
            `✅ 已转交本地 ${targetAgent.label} 执行`,
            `工作目录：${targetAgent.cwd || config.workspaceDir || process.cwd()}`,
            '（15 分钟内直接回复将延续同一会话；发 /new 重置并恢复默认 Antigravity）',
          ].join('\n');

    const ackMsgKey = await replyFn(ackText, {
      kind: 'ack',
      agent: targetAgent.id,
      topic: thread.topic,
      threadId: thread.id,
    });
    sessions.linkMessage(ackMsgKey, thread.id);

    const completionPromise = (async () => {
      try {
        log(
          'info',
          `[${channel}] Running local agent "${targetAgent.id}" for ${messageKey} (resume=${Boolean(priorSessionId)}, topic=${thread.topic || '-'})`,
        );
        const resolveLiveExternal = () => {
          const latestCfg = typeof getConfig === 'function' ? getConfig() : config;
          const latestReg = latestCfg?.agents || agentRegistry;
          const liveAgent = resolveAgentByName(latestReg, targetAgent.id);
          if (!liveAgent || !liveAgent.enabled || !liveAgent.available) {
            return { disabled: true, liveAgent: null, effectiveSessionId: '' };
          }
          // If sandbox downgraded to read-only while queued and mode is `exec` (resume cannot change -s),
          // start a fresh read-only session instead of reusing the old writable session!
          const downgradedToReadOnly =
            (targetAgent.sandbox || 'workspace-write') !== 'read-only' &&
            liveAgent.sandbox === 'read-only';
          const effectiveSessionId =
            downgradedToReadOnly && liveAgent.mode === 'exec' ? '' : priorSessionId;
          return { disabled: false, liveAgent, effectiveSessionId };
        };

        const approvalContext = approvalBroker
          ? {
              approvalBroker,
              ownerUserId: String(senderId || ''),
              channel,
              chatKey,
              taskKey: chatKey,
              source: 'user',
              workspaceDir: config.workspaceDir || process.cwd(),
              sendPromptFn: async (rec, promptText) => {
                const sent = await replyFn(promptText, {
                  kind: 'approval',
                  approvalId: rec.approvalId,
                  record: rec,
                  agent: targetAgent.id,
                  topic: thread.topic,
                  threadId: thread.id,
                });
                return sent !== false;
              },
            }
          : null;

        const invokeExternal = () => {
          const { disabled, liveAgent, effectiveSessionId } = resolveLiveExternal();
          if (disabled) {
            throw new Error(`本地 Agent「${targetAgent.id}」已被禁用或不可用`);
          }
          return runExternalAgentFn(liveAgent, {
            prompt: cmd.text,
            sessionId: effectiveSessionId,
            priorThread,
            channel,
            signal: controller.signal,
            approvalContext,
          });
        };
        const preCheck = resolveLiveExternal();
        if (preCheck.disabled) {
          throw new Error(`本地 Agent「${targetAgent.id}」已被禁用或不可用`);
        }
        const needsWriteLock =
          typeof communication?.withWorkspaceWriteLock === 'function' &&
          (preCheck.liveAgent.sandbox || 'workspace-write') !== 'read-only';
        const result = needsWriteLock
          ? await communication.withWorkspaceWriteLock(async () => {
              try {
                const res = await invokeExternal();
                return { ok: true, value: res };
              } catch (err) {
                if (err?.cancelState === 'detached') {
                  const detachGuard = err.detachInfo
                    ? {
                        owner: `${targetAgent.id}:${err.detachInfo.threadId}`,
                        reason: '工作区写锁保护：上一个写任务中断未确认终止，等待底层回合结束后自动解锁。',
                        checkClearedFn: async () => !err.detachInfo.isStillRunning(),
                      }
                    : null;
                  return { ok: false, status: 'detached', detachGuard, err };
                }
                throw err;
              }
            }, controller.signal).then((wrapped) => {
              if (wrapped?.status === 'workspace_busy') {
                throw new Error(wrapped.error || '工作区正被前一个未确认结束的写任务占用');
              }
              if (wrapped?.status === 'cancelled') {
                controller.abort();
                throw new Error('任务已被取消');
              }
              if (wrapped?.status === 'detached') {
                throw wrapped.err || new Error('底层回合尚未确认终止');
              }
              return wrapped?.value ?? wrapped;
            })
          : await invokeExternal();
        const nextSessionId = result?.sessionId || priorSessionId || '';
        if (nextSessionId && typeof sessions.setThreadAgentSession === 'function') {
          sessions.setThreadAgentSession(thread.id, targetAgent.id, nextSessionId);
        }
        const rawReplyBody = String(result?.replyText || '').trim() || `（${targetAgent.label} 执行完成，无文本输出）`;
        sessions.recordAssistantReply({
          threadId: thread.id,
          conversationId: '',
          userMessageId: messageKey,
          assistantText: rawReplyBody,
        });
        const badgedReply = withResultBadge(rawReplyBody, {
          agentId: targetAgent.id,
          agentLabel: targetAgent.label,
          topic: thread.topic,
        });
        const sentKey = await replyFn(badgedReply, {
          kind: 'result',
          conversationId: nextSessionId,
          agent: targetAgent.id,
          topic: thread.topic,
          threadId: thread.id,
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
        await replyFn(`❌ ${badge} 执行失败：\n${errMsg}`, {
          kind: 'error',
          agent: targetAgent.id,
          topic: thread.topic,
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
      topic: thread.topic,
      conversationId: priorSessionId,
      usedInPlace: Boolean(priorSessionId),
      threadId: thread.id,
      completionPromise,
    };
  }

  // Default Antigravity path (dynamically resolves live lsAddress, csrfToken & probe socket)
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
    if (activeTopic) {
      payload.title = `${titlePrefix}[${activeTopic}]: ${cmd.text.split(/\r?\n/)[0].slice(0, 26)}`;
    }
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
    topic: activeTopic,
  });

  const badge = formatReplyBadge({ agentId: 'antigravity', topic: thread.topic });
  const shortId = conversationId ? conversationId.slice(0, 8) : 'new';
  const ackText = compactAck
    ? usedInPlace
      ? `⏳ ${badge} 原会话续聊中…`
      : `⏳ ${badge} 新建会话处理中（${shortId}）…`
    : usedInPlace
      ? [
          '✅ 已发送到原 Antigravity 会话继续执行',
          `对话 ID：${conversationId}`,
          '（直接延续原会话，发 /new 可开启新会话）',
        ].join('\n')
      : [
          '✅ 已转交 Antigravity 执行',
          `对话标题：${titleForMonitor}`,
          `对话 ID：${conversationId}`,
          priorThread
            ? '上下文：原会话不可用，已带历史上下文新开对话（发 /new 可开全新话题）'
            : '上下文：全新对话（后续 15 分钟内直接回复或引用本消息都会发进同一会话）',
        ].join('\n');

  const ackMsgKey = await replyFn(ackText, {
    kind: 'ack',
    agent: 'antigravity',
    topic: thread.topic,
    threadId: thread.id,
  });
  sessions.linkMessage(ackMsgKey, thread.id);

  if (conversationId && conversationId !== 'unknown') {
    const prevController = activeWatchers.get(conversationId);
    if (prevController) {
      prevController.abort();
    }
    const controller = new AbortController();
    controller.__chatKey = chatKey;
    activeWatchers.set(conversationId, controller);

    void monitorFn({
      conversationId,
      messageId: messageKey,
      title: titleForMonitor,
      minStepIndex,
      workspaceDir: config.workspaceDir || '',
      getPendingApprovalsFn: approvalBroker
        ? () => approvalBroker.listPending({ taskKey: chatKey })
        : null,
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
        const badged = withResultBadge(replyTextBody, {
          agentId: 'antigravity',
          topic: thread.topic,
        });
        const sentKey = await replyFn(badged, {
          kind: 'result',
          conversationId,
          agent: 'antigravity',
          topic: thread.topic,
          threadId: thread.id,
        });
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

  return {
    status: 'dispatched',
    agent: 'antigravity',
    topic: thread.topic,
    conversationId,
    usedInPlace,
    threadId: thread.id,
  };
}
