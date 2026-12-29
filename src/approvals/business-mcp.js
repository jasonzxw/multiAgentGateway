import crypto from 'node:crypto';
import { APPROVAL_STATUS } from './store.js';

const FORBIDDEN_BROAD_TOOL_NAMES = new Set([
  'execute_shell',
  'run_shell',
  'exec_command',
  'run_command',
  'request_url',
  'fetch_url',
  'http_request',
  'run_script',
  'execute_sql',
  'read_file',
  'write_file',
  'approve_operation',
]);

/**
 * Registry of narrow, schema-validated, auditable business operations.
 * Hard-blocks registration of generic privilege-escalation tools or self-approval tools.
 */
export function createBusinessActionRegistry() {
  const actions = new Map();

  function register(actionDef = {}) {
    const name = String(actionDef.name || '').trim();
    if (!name) throw new Error('Business action requires a name');
    if (FORBIDDEN_BROAD_TOOL_NAMES.has(name.toLowerCase())) {
      throw new Error(`安全拦截：禁止注册宽泛提权或自批准工具 "${name}"`);
    }
    if (typeof actionDef.execute !== 'function') {
      throw new Error(`Business action "${name}" requires execute(record)`);
    }
    const sideEffectType = actionDef.sideEffectType === 'read-only' ? 'read-only' : 'write';
    if (sideEffectType !== 'read-only' && typeof actionDef.reconcile !== 'function' && !actionDef.reconcileHint) {
      throw new Error(`写操作业务工具 "${name}" 必须声明 reconcile() 对账函数或明确 reconcileHint`);
    }
    actions.set(name, {
      name,
      description: String(actionDef.description || ''),
      riskLevel: String(actionDef.riskLevel || (sideEffectType === 'read-only' ? 'low' : 'high')),
      sideEffectType,
      validateParams: typeof actionDef.validateParams === 'function' ? actionDef.validateParams : () => ({ ok: true }),
      verifyVersion: typeof actionDef.verifyVersion === 'function' ? actionDef.verifyVersion : null,
      execute: actionDef.execute,
      reconcile: typeof actionDef.reconcile === 'function' ? actionDef.reconcile : null,
      reconcileHint: String(actionDef.reconcileHint || '请核实下游系统实际状态，切勿盲目重试'),
      executorVersion: String(actionDef.executorVersion || '1'),
    });
  }

  function get(name) {
    return actions.get(String(name || '').trim()) || null;
  }

  function list() {
    return Array.from(actions.values()).map(({ name, description, riskLevel, sideEffectType }) => ({
      name,
      description,
      riskLevel,
      sideEffectType,
    }));
  }

  return { register, get, list };
}

/**
 * Atomic, anti-spoofing continuation guard for resuming an agent session after async business execution:
 * - Strictly FORBIDS injecting results via `--as-user` (prevents Prompt Injection & identity confusion)
 * - Allows auto-resume ONLY when target runtime natively supports non-human trusted events
 * - Guarantees at-most-once resume per `(taskId, sessionInstanceId, taskGeneration, operationId, continuationId)`
 */
export function createSafeContinuationGuard() {
  const consumed = new Set();

  async function resumeOrNotify({
    runtimeSupportsTrustedEvent = false,
    taskCancelledOrSwitched = false,
    binding = {},
    resultPayload = {},
    trustedResumeFn = null,
    imReceiptFn = null,
  }) {
    const key = [
      binding.taskId || '',
      binding.sessionInstanceId || '',
      binding.taskGeneration ?? 0,
      binding.operationId || '',
      binding.continuationId || '',
    ].join('|');

    if (consumed.has(key)) {
      return { action: 'skipped_duplicate' };
    }
    consumed.add(key);

    if (typeof imReceiptFn === 'function') {
      await imReceiptFn(resultPayload);
    }

    if (taskCancelledOrSwitched) {
      return { action: 'receipt_only_task_inactive' };
    }

    if (!runtimeSupportsTrustedEvent || typeof trustedResumeFn !== 'function') {
      // Never inject tool results through `--as-user`!
      return { action: 'receipt_only_human_resume_required' };
    }

    await trustedResumeFn({
      binding,
      untrustedToolResult: resultPayload,
    });
    return { action: 'trusted_event_resumed' };
  }

  return { resumeOrNotify };
}

/**
 * Two-stage narrow Business MCP handler:
 * - Exposes ONLY `get_gateway_health`, `get_pending_approvals_summary`, `prepare_operation`, `get_operation_status`
 * - NEVER exposes `approve_operation`
 * - NEVER blocks a tool call waiting for human approval (`prepare_operation` returns immediately!)
 * - Independently verifies caller trust context (A2A cannot create write approval plans!)
 */
export function createBusinessMcpHandler({
  broker,
  registry = createBusinessActionRegistry(),
  getCallerContext,
  continuationGuard = createSafeContinuationGuard(),
  startedAtMs = Date.now(),
} = {}) {
  const tools = [
    {
      name: 'get_gateway_health',
      description: 'Read-only check of gateway uptime and pending approval count.',
    },
    {
      name: 'get_pending_approvals_summary',
      description: 'List active pending approvals belonging strictly to the current human owner.',
    },
    {
      name: 'prepare_operation',
      description:
        'Stage 1: validate a registered narrow business operation, create an immutable approval plan, and return immediately without blocking.',
    },
    {
      name: 'get_operation_status',
      description: 'Read-only check of a prepared/executing/completed/unknown business operation status.',
    },
  ];

  async function callTool(name, args = {}) {
    const toolName = String(name || '').trim();
    if (toolName === 'approve_operation') {
      return { ok: false, error: '安全拦截：Agent 严禁自行批准操作' };
    }

    const ctx = typeof getCallerContext === 'function' ? getCallerContext() : {};
    const source = String(ctx?.source || 'agent').trim().toLowerCase();

    if (toolName === 'get_gateway_health') {
      const pending = broker.listPending();
      return {
        ok: true,
        uptimeSeconds: Math.floor((Date.now() - startedAtMs) / 1000),
        pendingApprovalCount: pending.length,
        registeredActions: registry.list(),
      };
    }

    if (toolName === 'get_pending_approvals_summary') {
      if (source === 'agent' || source === 'a2a') {
        return { ok: false, status: 'policy_blocked', error: 'A2A 来源无权枚举人类审批单' };
      }
      const pending = broker.listPending({
        ownerUserId: ctx.ownerUserId || '',
        channel: ctx.channel || '',
        chatKey: ctx.chatKey || '',
      });
      return {
        ok: true,
        pending: pending.map((r) => ({
          approvalId: r.approvalId,
          actionType: r.actionType,
          target: r.target,
          status: r.status,
          expiresAt: r.expiresAt,
        })),
      };
    }

    if (toolName === 'get_operation_status') {
      const opId = String(args.operationId || '').trim();
      if (!opId) return { ok: false, error: '缺少 operationId' };
      const rec = broker.getBusinessOperation(opId);
      if (!rec) return { ok: false, status: 'not_found', error: '未找到该业务操作' };
      return {
        ok: true,
        operationId: rec.operationId,
        approvalId: rec.approvalId,
        status: rec.status,
        planDigest: rec.planDigest,
        resultSummary: rec.resultSummary || '',
        reconcileHint: rec.status === APPROVAL_STATUS.UNKNOWN ? rec.reconcileHint : '',
      };
    }

    if (toolName === 'prepare_operation') {
      if (source === 'agent' || source === 'a2a') {
        return { ok: false, status: 'policy_blocked', error: 'A2A 来源无权发起外部写操作审批单' };
      }
      const actionName = String(args.action || '').trim();
      const actionDef = registry.get(actionName);
      if (!actionDef) {
        return { ok: false, status: 'unknown_action', error: `未注册的受控业务动作: ${actionName}` };
      }
      const validation = actionDef.validateParams(args.params || {});
      if (!validation?.ok) {
        return {
          ok: false,
          status: 'invalid_params',
          error: validation?.reason || '参数校验未通过',
        };
      }

      // Trusted gateway-owned operationId when caller didn't supply a deterministic business key
      const operationId =
        String(args.operationId || '').trim() ||
        `op_${ctx.taskKey || 'task'}_${actionName}_${crypto.randomBytes(4).toString('hex')}`;

      const prepared = await broker.prepareBusinessOperation(
        {
          operationId,
          action: actionName,
          target: String(args.target || actionName),
          params: args.params || {},
          resourceVersion: String(args.resourceVersion || ''),
          executorVersion: actionDef.executorVersion,
          scope: 'once',
          riskLevel: actionDef.riskLevel,
          sideEffectType: actionDef.sideEffectType,
          reconcileHint: actionDef.reconcileHint,
          attachToSession: args.attachToSession !== false,
          taskKey: ctx.taskKey || '',
          ownerUserId: ctx.ownerUserId || '',
          channel: ctx.channel || '',
          chatKey: ctx.chatKey || '',
          source,
          workspaceDir: ctx.workspaceDir || '',
          modelReason: String(args.reason || ''),
        },
        {
          sendPromptFn: ctx.sendPromptFn,
          onApproved: async (approvedRecord) => {
            await broker.executeApprovedBusinessOperation(approvedRecord.approvalId, {
              executorFn: actionDef.execute,
              verifyVersionFn: actionDef.verifyVersion,
              onResultNotifyFn: async (finalRec, output, err) => {
                await continuationGuard.resumeOrNotify({
                  runtimeSupportsTrustedEvent: Boolean(ctx.runtimeSupportsTrustedEvent),
                  taskCancelledOrSwitched:
                    typeof ctx.isTaskActive === 'function' ? !ctx.isTaskActive() : false,
                  binding: {
                    taskId: ctx.taskKey || '',
                    sessionInstanceId: ctx.sessionInstanceId || '',
                    taskGeneration: ctx.taskGeneration || 0,
                    operationId: finalRec.operationId,
                    continuationId: finalRec.approvalId,
                  },
                  resultPayload: {
                    operationId: finalRec.operationId,
                    status: finalRec.status,
                    output,
                    error: err?.message || '',
                  },
                  trustedResumeFn: ctx.trustedResumeFn,
                  imReceiptFn: ctx.imReceiptFn,
                });
              },
            });
          },
        },
      );

      return prepared;
    }

    return { ok: false, status: 'unknown_tool', error: `未知工具: ${toolName}` };
  }

  return {
    tools,
    callTool,
    registry,
  };
}
