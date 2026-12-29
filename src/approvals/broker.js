import crypto from 'node:crypto';
import {
  evaluateApprovalPolicy,
  formatApprovalSummary,
} from './policy.js';
import {
  APPROVAL_STATUS,
  createApprovalStore,
} from './store.js';

const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function generateChallengeCode(length = 6) {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return out;
}

function stableStringify(value) {
  if (value === null || value === undefined) return JSON.stringify(value);
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export function computePlanDigest(plan = {}) {
  const canonical = stableStringify({
    ownerUserId: String(plan.ownerUserId || ''),
    source: String(plan.source || ''),
    taskId: String(plan.taskId || ''),
    workspaceDir: String(plan.workspaceDir || ''),
    action: String(plan.action || ''),
    target: String(plan.target || ''),
    params: plan.params ?? {},
    resourceVersion: String(plan.resourceVersion || ''),
    executorVersion: String(plan.executorVersion || '1'),
    scope: String(plan.scope || 'once'),
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/**
 * Unified ApprovalBroker with strictly separated dual lifecycles:
 * 1. RuntimeApprovalHandler (Codex / ACP): tied to live `(runtimeInstanceId, connectionEpoch)`,
 *    invalidated Fail-Closed on disconnect/restart/cancel/TTL.
 * 2. BusinessApprovalHandler (Two-stage narrow MCP operations): persistent immutable `planDigest`,
 *    idempotent deduplication, plan-conflict rejection, independent executor, and `UNKNOWN` recovery.
 */
export function createApprovalBroker({
  store = createApprovalStore(),
  defaultTtlMs = 180_000,
  maxAttempts = 3,
  allowAutoAllowReadOnly = true,
  nowFn = () => Date.now(),
  log = () => {},
} = {}) {
  const runtimeWaiters = new Map();
  const businessHandlers = new Map();

  function cleanupWaiter(approvalId) {
    const waiter = runtimeWaiters.get(approvalId);
    if (!waiter) return null;
    runtimeWaiters.delete(approvalId);
    if (waiter.timer) clearTimeout(waiter.timer);
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
    return waiter;
  }

  function settleRuntimeWaiter(approvalId, payload) {
    const waiter = cleanupWaiter(approvalId);
    if (waiter && typeof waiter.resolve === 'function') {
      waiter.resolve(payload);
    }
  }

  function allocateUniqueCode() {
    for (let i = 0; i < 10; i += 1) {
      const candidate = generateChallengeCode(6);
      const existing = store.findByCode(candidate);
      if (!existing || existing.status !== APPROVAL_STATUS.PENDING_APPROVAL) {
        return candidate;
      }
    }
    return generateChallengeCode(8);
  }

  /**
   * RuntimeApprovalHandler: request human approval for a live Codex / ACP server request.
   * Preserves exact `rpcRequestId` type (number vs string).
   */
  async function requestRuntimeApproval(
    request,
    { sendPromptFn = null, signal = null, ttlMs = defaultTtlMs } = {},
  ) {
    const policyRes = evaluateApprovalPolicy(
      { ...request, kind: 'runtime' },
      { allowAutoAllowReadOnly },
    );
    const approvalId = `apr_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const challengeCode = allocateUniqueCode();
    const now = nowFn();
    const expiresAt = now + Math.max(1000, Number(ttlMs) || defaultTtlMs);

    const baseRecord = {
      approvalId,
      challengeCode,
      kind: 'runtime',
      providerId: String(request.providerId || ''),
      runtimeLabel: String(request.runtimeLabel || request.providerId || ''),
      runtimeInstanceId: String(request.runtimeInstanceId || ''),
      connectionEpoch: Number(request.connectionEpoch) || 0,
      // Preserve exact JSON-RPC request ID type (number or string) without coercion!
      rpcRequestId: request.rpcRequestId,
      requestMethod: String(request.requestMethod || ''),
      threadId: String(request.threadId || ''),
      turnId: String(request.turnId || ''),
      itemId: String(request.itemId || ''),
      protocolApprovalId: request.protocolApprovalId || null,
      taskKey: String(request.taskKey || ''),
      ownerUserId: String(request.ownerUserId || ''),
      channel: String(request.channel || ''),
      chatKey: String(request.chatKey || ''),
      source: String(request.source || 'user'),
      actionType: String(request.actionType || 'command'),
      toolName: String(request.toolName || ''),
      command: String(request.command || ''),
      target: String(request.target || ''),
      cwd: String(request.cwd || ''),
      paths: Array.isArray(request.paths) ? [...request.paths] : [],
      networkContext: request.networkContext || null,
      permissions: request.permissions || null,
      permissionsSummary: String(request.permissionsSummary || ''),
      scope: String(request.scope || 'once'),
      modelReason: String(request.modelReason || ''),
      riskLevel: policyRes.riskLevel,
      warnings: policyRes.warnings,
      expiresAt,
    };

    if (policyRes.decision === 'auto_deny') {
      const rec = store.create({
        ...baseRecord,
        status: APPROVAL_STATUS.AUTO_DENIED,
        resolutionReason: policyRes.reason,
        resolvedAt: now,
      });
      return { decision: 'decline', policyDecision: 'auto_deny', reason: policyRes.reason, record: rec };
    }

    if (policyRes.decision === 'auto_allow') {
      const rec = store.create({
        ...baseRecord,
        status: APPROVAL_STATUS.AUTO_ALLOWED,
        resolutionReason: policyRes.reason,
        resolvedAt: now,
      });
      return { decision: 'accept', policyDecision: 'auto_allow', reason: policyRes.reason, record: rec };
    }

    if (signal?.aborted) {
      const rec = store.create({
        ...baseRecord,
        status: APPROVAL_STATUS.CANCELLED,
        resolutionReason: 'aborted_before_prompt',
        resolvedAt: now,
      });
      return { decision: 'cancel', policyDecision: 'ask_human', reason: 'cancelled', record: rec };
    }

    if (typeof sendPromptFn !== 'function') {
      const rec = store.create({
        ...baseRecord,
        status: APPROVAL_STATUS.DELIVERY_FAILED,
        resolutionReason: 'no_channel_delivery_handler',
        resolvedAt: now,
      });
      return { decision: 'decline', policyDecision: 'ask_human', reason: 'delivery_failed', record: rec };
    }

    const record = store.create({
      ...baseRecord,
      status: APPROVAL_STATUS.PENDING_APPROVAL,
    });

    const summaryText = formatApprovalSummary(record, {
      channel: record.channel || 'weixin',
      nowMs: now,
    });

    // Register waiter BEFORE sending prompt so synchronous test callbacks can resolve immediately
    let resolveWaiter;
    const waitPromise = new Promise((resolve) => {
      resolveWaiter = resolve;
    });

    const onAbort = () => {
      const tr = store.transition(approvalId, APPROVAL_STATUS.PENDING_APPROVAL, {
        status: APPROVAL_STATUS.CANCELLED,
        resolutionReason: 'task_aborted',
        resolvedAt: nowFn(),
      });
      if (tr.ok) {
        settleRuntimeWaiter(approvalId, {
          decision: 'cancel',
          policyDecision: 'ask_human',
          reason: 'cancelled',
          record: tr.record,
        });
      }
    };

    const timer = setTimeout(() => {
      const tr = store.transition(approvalId, APPROVAL_STATUS.PENDING_APPROVAL, {
        status: APPROVAL_STATUS.EXPIRED,
        resolutionReason: 'ttl_expired',
        resolvedAt: nowFn(),
      });
      if (tr.ok) {
        settleRuntimeWaiter(approvalId, {
          decision: 'decline',
          policyDecision: 'ask_human',
          reason: 'expired',
          record: tr.record,
        });
      }
    }, Math.max(50, expiresAt - now));
    timer.unref?.();

    runtimeWaiters.set(approvalId, {
      approvalId,
      runtimeInstanceId: record.runtimeInstanceId,
      connectionEpoch: record.connectionEpoch,
      rpcRequestId: record.rpcRequestId,
      resolve: resolveWaiter,
      timer,
      signal,
      onAbort,
    });

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const delivered = await sendPromptFn(record, summaryText);
      if (delivered === false) {
        throw new Error('审批通知通道返回发送失败');
      }
    } catch (err) {
      log('error', `[approval-broker] Failed to deliver approval ${approvalId}:`, err?.message || err);
      const tr = store.transition(approvalId, APPROVAL_STATUS.PENDING_APPROVAL, {
        status: APPROVAL_STATUS.DELIVERY_FAILED,
        resolutionReason: `delivery_error: ${err?.message || err}`,
        resolvedAt: nowFn(),
      });
      if (tr.ok) {
        settleRuntimeWaiter(approvalId, {
          decision: 'decline',
          policyDecision: 'ask_human',
          reason: 'delivery_failed',
          record: tr.record,
        });
      }
    }

    return waitPromise;
  }

  /**
   * Fail-Closed invalidation when a Codex/ACP stdio connection drops or restarts.
   */
  function invalidateConnectionEpoch(runtimeInstanceId, connectionEpoch, reason = 'connection_closed') {
    const matching = store.list({
      kind: 'runtime',
      status: APPROVAL_STATUS.PENDING_APPROVAL,
      runtimeInstanceId: String(runtimeInstanceId || ''),
      connectionEpoch: Number(connectionEpoch) || 0,
    });
    let count = 0;
    for (const rec of matching) {
      const tr = store.transition(rec.approvalId, APPROVAL_STATUS.PENDING_APPROVAL, {
        status: APPROVAL_STATUS.DISCONNECTED_EXPIRED,
        resolutionReason: reason,
        resolvedAt: nowFn(),
      });
      if (tr.ok) {
        count += 1;
        settleRuntimeWaiter(rec.approvalId, {
          decision: 'decline',
          policyDecision: 'ask_human',
          reason,
          record: tr.record,
        });
      }
    }
    return count;
  }

  /**
   * Called when Codex sends `serverRequest/resolved` for an in-flight request.
   */
  function markExternalResolved({ runtimeInstanceId, connectionEpoch, rpcRequestId }) {
    for (const waiter of Array.from(runtimeWaiters.values())) {
      if (
        waiter.runtimeInstanceId === String(runtimeInstanceId || '') &&
        waiter.connectionEpoch === (Number(connectionEpoch) || 0) &&
        waiter.rpcRequestId === rpcRequestId
      ) {
        const tr = store.transition(waiter.approvalId, APPROVAL_STATUS.PENDING_APPROVAL, {
          status: APPROVAL_STATUS.CANCELLED,
          resolutionReason: 'resolved_by_server',
          resolvedAt: nowFn(),
        });
        settleRuntimeWaiter(waiter.approvalId, {
          decision: 'decline',
          policyDecision: 'ask_human',
          reason: 'resolved_by_server',
          record: tr.record || store.get(waiter.approvalId),
        });
        return true;
      }
    }
    return false;
  }

  /**
   * Cancel all pending approvals attached to a task (e.g. user ran `/stop`).
   */
  function cancelForTask(taskKey, reason = 'task_cancelled_by_user') {
    const key = String(taskKey || '').trim();
    if (!key) return 0;
    const pending = store.list({ status: APPROVAL_STATUS.PENDING_APPROVAL, taskKey: key });
    let count = 0;
    for (const rec of pending) {
      if (rec.kind === 'business' && rec.attachToSession === false) {
        continue;
      }
      const tr = store.transition(rec.approvalId, APPROVAL_STATUS.PENDING_APPROVAL, {
        status: APPROVAL_STATUS.CANCELLED,
        resolutionReason: reason,
        resolvedAt: nowFn(),
      });
      if (tr.ok) {
        count += 1;
        if (rec.kind === 'runtime') {
          settleRuntimeWaiter(rec.approvalId, {
            decision: 'cancel',
            policyDecision: 'ask_human',
            reason,
            record: tr.record,
          });
        }
      }
    }
    return count;
  }

  /**
   * Human resolution entrypoint shared across Telegram callbacks, Feishu cards, and WeChat commands.
   */
  function resolveApproval({
    approvalId = '',
    code = '',
    decision = 'decline',
    actor = {},
  }) {
    const source = String(actor.source || 'user').trim().toLowerCase();
    if (source === 'agent' || source === 'a2a') {
      return { ok: false, reason: 'a2a_forbidden', message: '⛔ 安全拦截：A2A / Agent 消息无权批准或拒绝人类审批单。' };
    }
    if (actor.isQuoted === true) {
      return {
        ok: false,
        reason: 'quoted_message_forbidden',
        message: '⚠️ 安全拦截：禁止通过引用/转发历史消息触发审批，请直接发送指令（如 /y <短码>）。',
      };
    }

    const normalizedDecision =
      decision === 'allow' || decision === 'accept' || decision === 'approve'
        ? 'accept'
        : decision === 'cancel'
          ? 'cancel'
          : 'decline';

    const record = approvalId ? store.get(approvalId) : store.findByCode(code);
    if (!record) {
      return { ok: false, reason: 'not_found', message: `❌ 未找到审批单「${code || approvalId}」，可能已过期或编号错误。` };
    }

    // Strict actor / channel / chat binding
    const actorUser = String(actor.userId || '').trim();
    const actorChannel = String(actor.channel || '').trim();
    const actorChat = String(actor.chatKey || '').trim();

    if (
      !actorUser ||
      (record.ownerUserId && actorUser !== record.ownerUserId) ||
      (record.channel && actorChannel && actorChannel !== record.channel) ||
      (record.chatKey && actorChat && actorChat !== record.chatKey)
    ) {
      const att = store.incrementFailedAttempts(record.approvalId, maxAttempts);
      if (att.locked && record.kind === 'runtime') {
        settleRuntimeWaiter(record.approvalId, {
          decision: 'decline',
          policyDecision: 'ask_human',
          reason: 'locked_out',
          record: att.record,
        });
      }
      return {
        ok: false,
        reason: att.locked ? 'locked_out' : 'actor_mismatch',
        message: att.locked
          ? '⛔ 校验失败次数过多，该审批单已自动锁定作废。'
          : '⛔ 身份或会话不匹配，拒绝操作该审批单。',
      };
    }

    const now = nowFn();
    if (record.status !== APPROVAL_STATUS.PENDING_APPROVAL) {
      return {
        ok: false,
        reason: 'already_resolved',
        currentStatus: record.status,
        record,
        message: `ℹ️ 审批单 [#${record.challengeCode}] 已结束（当前状态：${record.status}），无需重复操作。`,
      };
    }

    if (record.expiresAt && now >= record.expiresAt) {
      const exp = store.transition(record.approvalId, APPROVAL_STATUS.PENDING_APPROVAL, {
        status: APPROVAL_STATUS.EXPIRED,
        resolutionReason: 'ttl_expired',
        resolvedAt: now,
      });
      if (exp.ok && record.kind === 'runtime') {
        settleRuntimeWaiter(record.approvalId, {
          decision: 'decline',
          policyDecision: 'ask_human',
          reason: 'expired',
          record: exp.record,
        });
      }
      return {
        ok: false,
        reason: 'expired',
        record: exp.record || record,
        message: `⌛ 审批单 [#${record.challengeCode}] 已超时自动作废，请重新发起任务。`,
      };
    }

    if (record.kind === 'runtime') {
      const waiter = runtimeWaiters.get(record.approvalId);
      if (
        !waiter ||
        waiter.runtimeInstanceId !== record.runtimeInstanceId ||
        waiter.connectionEpoch !== record.connectionEpoch
      ) {
        const inv = store.transition(record.approvalId, APPROVAL_STATUS.PENDING_APPROVAL, {
          status: APPROVAL_STATUS.DISCONNECTED_EXPIRED,
          resolutionReason: 'connection_epoch_missing_or_mismatch',
          resolvedAt: now,
        });
        return {
          ok: false,
          reason: 'connection_invalidated',
          record: inv.record || record,
          message: `🔌 审批单 [#${record.challengeCode}] 对应的底层连接已断开或重启，已作废且不会重放。`,
        };
      }
    }

    const nextStatus =
      normalizedDecision === 'accept'
        ? APPROVAL_STATUS.APPROVED
        : normalizedDecision === 'cancel'
          ? APPROVAL_STATUS.CANCELLED
          : APPROVAL_STATUS.DENIED;

    const tr = store.transition(record.approvalId, APPROVAL_STATUS.PENDING_APPROVAL, {
      status: nextStatus,
      decision: normalizedDecision,
      resolvedBy: actorUser,
      resolvedChannel: actorChannel,
      resolvedAt: now,
      resolutionReason: `human_${normalizedDecision}`,
    });

    if (!tr.ok) {
      return {
        ok: false,
        reason: 'already_resolved',
        currentStatus: tr.currentStatus,
        record: tr.record,
        message: `ℹ️ 审批单 [#${record.challengeCode}] 刚刚已被处理（状态：${tr.currentStatus}）。`,
      };
    }

    if (record.kind === 'runtime') {
      settleRuntimeWaiter(record.approvalId, {
        decision: normalizedDecision,
        policyDecision: 'ask_human',
        reason: `human_${normalizedDecision}`,
        record: tr.record,
      });
    } else if (record.kind === 'business' && normalizedDecision === 'accept') {
      const handler = businessHandlers.get(record.approvalId);
      if (handler && typeof handler.onApproved === 'function') {
        void handler.onApproved(tr.record);
      }
    }

    const actionText =
      normalizedDecision === 'accept'
        ? '✅ 已批准（本次允许）'
        : normalizedDecision === 'cancel'
          ? '🛑 已拒绝并中止本轮'
          : '❌ 已拒绝（Agent 将继续调整）';

    return {
      ok: true,
      decision: normalizedDecision,
      record: tr.record,
      message: `${actionText} · [#${record.challengeCode}]`,
    };
  }

  /**
   * BusinessApprovalHandler Stage 1: prepare an immutable execution plan and return immediately.
   * Never blocks waiting for human approval inside a tool call!
   */
  async function prepareBusinessOperation(spec = {}, { sendPromptFn = null, onApproved = null, ttlMs = defaultTtlMs } = {}) {
    const source = String(spec.source || 'user').trim().toLowerCase();
    if (source === 'agent' || source === 'a2a') {
      return {
        ok: false,
        status: 'policy_blocked',
        reason: 'a2a_forbidden',
        error: 'A2A / Agent 来源无权创建可执行业务审批单',
      };
    }

    const operationId = String(spec.operationId || '').trim() || `op_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const planDigest = computePlanDigest({
      ownerUserId: spec.ownerUserId,
      source,
      taskId: spec.taskId || spec.taskKey || '',
      workspaceDir: spec.workspaceDir || '',
      action: spec.action,
      target: spec.target || '',
      params: spec.params || {},
      resourceVersion: spec.resourceVersion || '',
      executorVersion: spec.executorVersion || '1',
      scope: spec.scope || 'once',
    });

    const existing = store.findByOperationId(operationId);
    if (existing) {
      const inactive = [
        APPROVAL_STATUS.DENIED,
        APPROVAL_STATUS.CANCELLED,
        APPROVAL_STATUS.EXPIRED,
        APPROVAL_STATUS.FAILED,
      ].includes(existing.status);
      if (!inactive) {
        if (existing.planDigest === planDigest) {
          return {
            ok: true,
            deduplicated: true,
            status: existing.status,
            operationId,
            approvalId: existing.approvalId,
            challengeCode: existing.challengeCode,
            planDigest,
            record: existing,
          };
        }
        return {
          ok: false,
          status: 'plan_conflict',
          reason: 'plan_digest_mismatch',
          operationId,
          existingApprovalId: existing.approvalId,
          existingPlanDigest: existing.planDigest,
          requestedPlanDigest: planDigest,
          error: `计划冲突：operationId=${operationId} 已存在但参数/目标版本发生变化，请先作废旧计划再重新发起。`,
        };
      }
    }

    const policyRes = evaluateApprovalPolicy(
      {
        ...spec,
        kind: 'business',
        actionType: spec.sideEffectType === 'read-only' ? 'business_read' : 'business_write',
      },
      { allowAutoAllowReadOnly: false },
    );
    if (policyRes.decision === 'auto_deny') {
      return {
        ok: false,
        status: APPROVAL_STATUS.AUTO_DENIED,
        reason: policyRes.reason,
        error: policyRes.reason,
      };
    }

    const approvalId = `apr_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const challengeCode = allocateUniqueCode();
    const now = nowFn();
    const expiresAt = now + Math.max(1000, Number(ttlMs) || defaultTtlMs);

    const record = store.create({
      approvalId,
      challengeCode,
      kind: 'business',
      operationId,
      planDigest,
      action: String(spec.action || ''),
      actionType: spec.sideEffectType === 'read-only' ? 'business_read' : 'business_write',
      sideEffectType: String(spec.sideEffectType || 'write'),
      target: String(spec.target || ''),
      params: spec.params || {},
      resourceVersion: String(spec.resourceVersion || ''),
      executorVersion: String(spec.executorVersion || '1'),
      scope: String(spec.scope || 'once'),
      attachToSession: spec.attachToSession !== false,
      reconcileHint: String(spec.reconcileHint || '请核实下游实际执行状态，切勿盲目重试'),
      taskKey: String(spec.taskKey || ''),
      ownerUserId: String(spec.ownerUserId || ''),
      channel: String(spec.channel || ''),
      chatKey: String(spec.chatKey || ''),
      source,
      workspaceDir: String(spec.workspaceDir || ''),
      runtimeLabel: '受控业务网关 (MCP)',
      modelReason: String(spec.modelReason || ''),
      riskLevel: spec.riskLevel || policyRes.riskLevel,
      warnings: policyRes.warnings,
      status: APPROVAL_STATUS.PENDING_APPROVAL,
      expiresAt,
    });

    if (typeof onApproved === 'function') {
      businessHandlers.set(approvalId, { onApproved });
    }

    const summaryText = formatApprovalSummary(record, {
      channel: record.channel || 'weixin',
      nowMs: now,
    });

    if (typeof sendPromptFn === 'function') {
      try {
        const delivered = await sendPromptFn(record, summaryText);
        if (delivered === false) {
          throw new Error('sendPromptFn returned false');
        }
      } catch (err) {
        const failed = store.transition(approvalId, APPROVAL_STATUS.PENDING_APPROVAL, {
          status: APPROVAL_STATUS.DELIVERY_FAILED,
          resolutionReason: `delivery_error: ${err?.message || err}`,
          resolvedAt: nowFn(),
        });
        businessHandlers.delete(approvalId);
        return {
          ok: false,
          status: APPROVAL_STATUS.DELIVERY_FAILED,
          operationId,
          approvalId,
          error: `审批卡片发送失败：${err?.message || err}`,
          record: failed.record || record,
        };
      }
    }

    return {
      ok: true,
      deduplicated: false,
      status: APPROVAL_STATUS.PENDING_APPROVAL,
      operationId,
      approvalId,
      challengeCode,
      planDigest,
      summaryText,
      record,
    };
  }

  /**
   * BusinessApprovalHandler Stage 2: execute an already-APPROVED immutable plan inside the gateway.
   * Verifies target resource version before execution and transitions ambiguous failures to `UNKNOWN`.
   */
  async function executeApprovedBusinessOperation(
    approvalId,
    { executorFn, verifyVersionFn = null, onResultNotifyFn = null } = {},
  ) {
    const rec = store.get(approvalId);
    if (!rec || rec.kind !== 'business') {
      return { ok: false, status: 'not_found', error: '未找到对应的业务审批单' };
    }
    if (rec.status !== APPROVAL_STATUS.APPROVED) {
      return {
        ok: false,
        status: rec.status,
        error: `审批单当前状态为 ${rec.status}，不允许执行`,
        record: rec,
      };
    }

    if (typeof verifyVersionFn === 'function') {
      let versionCheck;
      try {
        versionCheck = await verifyVersionFn(rec);
      } catch (err) {
        versionCheck = { ok: false, reason: err?.message || String(err) };
      }
      if (!versionCheck?.ok) {
        const tr = store.transition(approvalId, APPROVAL_STATUS.APPROVED, {
          status: APPROVAL_STATUS.FAILED,
          resolutionReason: `version_changed: ${versionCheck?.reason || 'target_version_mismatch'}`,
          finishedAt: nowFn(),
        });
        businessHandlers.delete(approvalId);
        return {
          ok: false,
          status: APPROVAL_STATUS.FAILED,
          reason: 'version_mismatch',
          error: `目标版本已变更，原审批失效：${versionCheck?.reason || ''}`,
          record: tr.record,
        };
      }
    }

    // Persist EXECUTING BEFORE invoking external side effect so any crash recovers into UNKNOWN!
    const execStart = store.transition(approvalId, APPROVAL_STATUS.APPROVED, {
      status: APPROVAL_STATUS.EXECUTING,
      executionStartedAt: nowFn(),
    });
    if (!execStart.ok) {
      return { ok: false, status: execStart.currentStatus, error: '操作已被并发启动或取消', record: execStart.record };
    }

    try {
      const output = await executorFn(execStart.record);
      const done = store.transition(approvalId, APPROVAL_STATUS.EXECUTING, {
        status: APPROVAL_STATUS.SUCCEEDED,
        resultSummary: typeof output === 'string' ? output : JSON.stringify(output ?? {}),
        finishedAt: nowFn(),
      });
      businessHandlers.delete(approvalId);
      if (typeof onResultNotifyFn === 'function') {
        await onResultNotifyFn(done.record, output);
      }
      return { ok: true, status: APPROVAL_STATUS.SUCCEEDED, output, record: done.record };
    } catch (err) {
      const isReadOnly = rec.sideEffectType === 'read-only';
      const deterministicFailure = Boolean(err?.deterministicFailure) || isReadOnly;
      const nextStatus = deterministicFailure ? APPROVAL_STATUS.FAILED : APPROVAL_STATUS.UNKNOWN;
      const done = store.transition(approvalId, APPROVAL_STATUS.EXECUTING, {
        status: nextStatus,
        errorMessage: err?.message || String(err),
        finishedAt: nowFn(),
      });
      businessHandlers.delete(approvalId);
      if (typeof onResultNotifyFn === 'function') {
        await onResultNotifyFn(done.record, null, err);
      }
      return {
        ok: false,
        status: nextStatus,
        error: err?.message || String(err),
        record: done.record,
      };
    }
  }

  async function reconcileUnknownOperation(operationId, { reconcileFn } = {}) {
    const rec = store.findByOperationId(operationId);
    if (!rec) return { ok: false, status: 'not_found' };
    if (rec.status !== APPROVAL_STATUS.UNKNOWN) {
      return { ok: true, status: rec.status, record: rec };
    }
    if (typeof reconcileFn !== 'function') {
      return { ok: false, status: APPROVAL_STATUS.UNKNOWN, error: rec.reconcileHint, record: rec };
    }
    const check = await reconcileFn(rec);
    if (check?.status === 'SUCCEEDED' || check?.status === 'FAILED') {
      const tr = store.transition(rec.approvalId, APPROVAL_STATUS.UNKNOWN, {
        status: check.status,
        reconciledAt: nowFn(),
        resultSummary: check.summary || '',
      });
      return { ok: check.status === 'SUCCEEDED', status: check.status, record: tr.record };
    }
    return { ok: false, status: APPROVAL_STATUS.UNKNOWN, record: rec };
  }

  function getBusinessOperation(operationId) {
    return store.findByOperationId(operationId);
  }

  function listPending(filter = {}) {
    const now = nowFn();
    const list = store.list({ ...filter, status: APPROVAL_STATUS.PENDING_APPROVAL });
    const active = [];
    for (const rec of list) {
      if (rec.expiresAt && now >= rec.expiresAt) {
        const exp = store.transition(rec.approvalId, APPROVAL_STATUS.PENDING_APPROVAL, {
          status: APPROVAL_STATUS.EXPIRED,
          resolutionReason: 'ttl_expired',
          resolvedAt: now,
        });
        if (exp.ok && rec.kind === 'runtime') {
          settleRuntimeWaiter(rec.approvalId, {
            decision: 'decline',
            policyDecision: 'ask_human',
            reason: 'expired',
            record: exp.record,
          });
        }
        continue;
      }
      active.push(rec);
    }
    return active;
  }

  return {
    store,
    requestRuntimeApproval,
    invalidateConnectionEpoch,
    markExternalResolved,
    cancelForTask,
    resolveApproval,
    prepareBusinessOperation,
    executeApprovedBusinessOperation,
    reconcileUnknownOperation,
    getBusinessOperation,
    listPending,
    getPendingCountForTask(taskKey) {
      return listPending({ taskKey }).length;
    },
  };
}
