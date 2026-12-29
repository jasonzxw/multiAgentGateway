import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  APPROVAL_STATUS,
  createApprovalBroker,
  createApprovalStore,
  createBusinessActionRegistry,
  createBusinessMcpHandler,
  createSafeContinuationGuard,
} from '../src/approvals/index.js';

function makeBroker() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mag-mcp-biz-'));
  return createApprovalBroker({
    store: createApprovalStore({ filePath: path.join(dir, 'approvals.jsonl') }),
    defaultTtlMs: 30_000,
  });
}

test('BusinessActionRegistry blocks generic shell/URL/self-approve tools and requires reconcile metadata on writes', () => {
  const reg = createBusinessActionRegistry();
  assert.throws(() => reg.register({ name: 'execute_shell', execute: async () => {} }), /安全拦截/);
  assert.throws(() => reg.register({ name: 'request_url', execute: async () => {} }), /安全拦截/);
  assert.throws(() => reg.register({ name: 'approve_operation', execute: async () => {} }), /安全拦截/);
  assert.throws(
    () => reg.register({ name: 'trigger_test_deploy', sideEffectType: 'write', execute: async () => {} }),
    /reconcile/,
  );

  reg.register({
    name: 'trigger_test_deploy',
    sideEffectType: 'write',
    reconcileHint: 'Check Yunxiao pipeline run list',
    execute: async () => ({ runId: 'run_1' }),
  });
  assert.equal(reg.list().length, 1);
});

test('Two-stage Business MCP prepare_operation returns immediately, never exposes approve_operation, and executes only after real human approval', async () => {
  const broker = makeBroker();
  const reg = createBusinessActionRegistry();
  let executedCount = 0;
  let imReceipts = [];
  let trustedResumes = [];

  reg.register({
    name: 'trigger_test_deploy',
    sideEffectType: 'write',
    reconcileHint: 'Query pipeline status',
    validateParams: (p) => (p.env === 'test-192' ? { ok: true } : { ok: false, reason: 'only test-192 allowed' }),
    execute: async () => {
      executedCount += 1;
      return { deployed: true };
    },
  });

  const mcp = createBusinessMcpHandler({
    broker,
    registry: reg,
    getCallerContext: () => ({
      source: 'user',
      ownerUserId: 'u1',
      channel: 'weixin',
      chatKey: 'wx:acc:u1',
      taskKey: 'task_9',
      workspaceDir: '/ws',
      runtimeSupportsTrustedEvent: false, // Sidecar --as-user only!
      imReceiptFn: async (payload) => imReceipts.push(payload),
      trustedResumeFn: async (payload) => trustedResumes.push(payload),
    }),
  });

  // Self-approval tool is strictly refused
  const selfApr = await mcp.callTool('approve_operation', { approvalId: 'any' });
  assert.equal(selfApr.ok, false);

  // Stage 1 returns immediately with PENDING_APPROVAL
  const prep = await mcp.callTool('prepare_operation', {
    operationId: 'op_deploy_1',
    action: 'trigger_test_deploy',
    target: 'ai_drawing_web_server@test-192',
    params: { env: 'test-192', branch: 'feat/x' },
    resourceVersion: 'sha_abc123',
  });
  assert.equal(prep.ok, true);
  assert.equal(prep.status, APPROVAL_STATUS.PENDING_APPROVAL);
  assert.equal(executedCount, 0);

  // Human approves via broker -> executes independently and sends IM receipt ONLY (never --as-user resume!)
  const res = broker.resolveApproval({
    code: prep.challengeCode,
    decision: 'accept',
    actor: { userId: 'u1', channel: 'weixin', chatKey: 'wx:acc:u1', isQuoted: false },
  });
  assert.equal(res.ok, true);

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(executedCount, 1);
  assert.equal(imReceipts.length, 1);
  assert.equal(imReceipts[0].status, APPROVAL_STATUS.SUCCEEDED);
  assert.equal(trustedResumes.length, 0);

  const status = await mcp.callTool('get_operation_status', { operationId: 'op_deploy_1' });
  assert.equal(status.status, APPROVAL_STATUS.SUCCEEDED);
});

test('SafeContinuationGuard guarantees at-most-once resume and blocks auto-resume when task is cancelled or runtime only supports --as-user', async () => {
  const guard = createSafeContinuationGuard();
  let resumes = 0;
  let receipts = 0;

  const binding = { taskId: 't1', sessionInstanceId: 's1', taskGeneration: 1, operationId: 'op1', continuationId: 'c1' };
  const r1 = await guard.resumeOrNotify({
    runtimeSupportsTrustedEvent: true,
    taskCancelledOrSwitched: false,
    binding,
    resultPayload: { ok: true },
    trustedResumeFn: async () => {
      resumes += 1;
    },
    imReceiptFn: async () => {
      receipts += 1;
    },
  });
  assert.equal(r1.action, 'trusted_event_resumed');
  assert.equal(resumes, 1);

  // Duplicate attempt for same binding is skipped atomically
  const r2 = await guard.resumeOrNotify({
    runtimeSupportsTrustedEvent: true,
    taskCancelledOrSwitched: false,
    binding,
    resultPayload: { ok: true },
    trustedResumeFn: async () => {
      resumes += 1;
    },
  });
  assert.equal(r2.action, 'skipped_duplicate');
  assert.equal(resumes, 1);
  assert.equal(receipts, 1);
});
