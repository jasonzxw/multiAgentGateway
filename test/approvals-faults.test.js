import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { computeEffectivePermissions, evaluateRuntimeFallback } from '../src/agent-runtime.js';
import {
  APPROVAL_STATUS,
  createApprovalBroker,
  createApprovalStore,
  createBusinessActionRegistry,
  createBusinessMcpHandler,
  evaluateApprovalPolicy,
  formatApprovalSummary,
} from '../src/approvals/index.js';

function makeTempStorePath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mag-faults-'));
  return path.join(dir, 'approvals.jsonl');
}

test('Fault 1: 10 retries of same operation produce 1 plan; changed planDigest on same operationId triggers plan_conflict', async () => {
  const broker = createApprovalBroker({ store: createApprovalStore({ filePath: makeTempStorePath() }) });
  const baseSpec = {
    operationId: 'op_retry_10',
    action: 'deploy_test',
    target: 'svc@test-192',
    params: { branch: 'feat/demo', env: 'test-192' },
    resourceVersion: 'sha_111',
    ownerUserId: 'u1',
    channel: 'feishu',
    chatKey: 'c1',
    source: 'user',
  };

  const ids = new Set();
  for (let i = 0; i < 10; i += 1) {
    const r = await broker.prepareBusinessOperation(baseSpec);
    assert.equal(r.ok, true);
    ids.add(r.approvalId);
    if (i > 0) assert.equal(r.deduplicated, true);
  }
  assert.equal(ids.size, 1);

  // Mutating params on same operationId MUST fail as plan_conflict, never creating a second valid plan!
  const conflict = await broker.prepareBusinessOperation({
    ...baseSpec,
    params: { branch: 'feat/evil', env: 'test-192' },
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.status, 'plan_conflict');
});

test('Fault 2: 5 concurrent approvals in 1 turn clicked in reverse order match exact rpcRequestId and type', async () => {
  const broker = createApprovalBroker({ store: createApprovalStore({ filePath: makeTempStorePath() }) });
  const rpcIds = [10, 'str-20', 30, 'str-40', 50];
  const prompts = [];

  const promises = rpcIds.map((rpcId, idx) =>
    broker.requestRuntimeApproval(
      {
        providerId: idx % 2 === 0 ? 'codex' : 'acp',
        runtimeInstanceId: 'rt_conc',
        connectionEpoch: 1,
        rpcRequestId: rpcId,
        requestMethod: 'item/commandExecution/requestApproval',
        actionType: 'command',
        command: `npm run task-${idx}`,
        ownerUserId: 'u1',
        channel: 'telegram',
        chatKey: 'tg:1',
        taskKey: 'tg:1',
        source: 'user',
      },
      {
        sendPromptFn: async (rec) => {
          prompts.push(rec);
          return true;
        },
      },
    ),
  );

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(prompts.length, 5);

  // Click in reverse order with alternating decisions
  for (let i = prompts.length - 1; i >= 0; i -= 1) {
    const decision = i % 2 === 0 ? 'accept' : 'decline';
    const res = broker.resolveApproval({
      approvalId: prompts[i].approvalId,
      decision,
      actor: { userId: 'u1', channel: 'telegram', chatKey: 'tg:1', isQuoted: false },
    });
    assert.equal(res.ok, true);
  }

  const results = await Promise.all(promises);
  for (let i = 0; i < rpcIds.length; i += 1) {
    assert.strictEqual(results[i].record.rpcRequestId, rpcIds[i]);
    assert.equal(typeof results[i].record.rpcRequestId, typeof rpcIds[i]);
    assert.equal(results[i].decision, i % 2 === 0 ? 'accept' : 'decline');
  }
});

test('Fault 3: concurrent approve vs TTL expiry allows strictly ONE atomic winner', async () => {
  let now = 1000;
  const store = createApprovalStore({ filePath: makeTempStorePath(), nowFn: () => now });
  const broker = createApprovalBroker({ store, defaultTtlMs: 1000, nowFn: () => now });

  let captured = null;
  const p = broker.requestRuntimeApproval(
    {
      providerId: 'codex',
      runtimeInstanceId: 'rt_race',
      connectionEpoch: 1,
      rpcRequestId: 1,
      requestMethod: 'item/commandExecution/requestApproval',
      actionType: 'command',
      command: 'git push',
      ownerUserId: 'u1',
      channel: 'feishu',
      chatKey: 'c1',
      source: 'user',
    },
    {
      ttlMs: 1000,
      sendPromptFn: async (rec) => {
        captured = rec;
        return true;
      },
    },
  );
  await new Promise((r) => setTimeout(r, 10));

  // Advance clock right onto expiry deadline -> broker detects expired atomically and rejects approve
  now += 1500;
  const r1 = broker.resolveApproval({
    approvalId: captured.approvalId,
    decision: 'accept',
    actor: { userId: 'u1', channel: 'feishu', chatKey: 'c1' },
  });
  const r2 = broker.resolveApproval({
    approvalId: captured.approvalId,
    decision: 'accept',
    actor: { userId: 'u1', channel: 'feishu', chatKey: 'c1' },
  });
  assert.equal(r1.ok, false);
  assert.equal(r1.reason, 'expired');
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'already_resolved');
  assert.equal((await p).decision, 'decline');
});

test('Fault 4: clicking historical card after gateway restart fails closed and never replays', async () => {
  const storePath = makeTempStorePath();
  const broker1 = createApprovalBroker({ store: createApprovalStore({ filePath: storePath }) });
  let captured = null;

  const p1 = broker1.requestRuntimeApproval(
    {
      providerId: 'codex',
      runtimeInstanceId: 'rt_old',
      connectionEpoch: 1,
      rpcRequestId: 9,
      requestMethod: 'item/commandExecution/requestApproval',
      actionType: 'command',
      command: 'git push',
      ownerUserId: 'u1',
      channel: 'telegram',
      chatKey: 'tg:1',
      source: 'user',
    },
    {
      sendPromptFn: async (rec) => {
        captured = rec;
        return true;
      },
    },
  );
  await new Promise((r) => setTimeout(r, 10));
  broker1.invalidateConnectionEpoch('rt_old', 1, 'gateway_restarting');
  await p1;

  // New process starts with fresh broker loading same JSONL store
  const broker2 = createApprovalBroker({ store: createApprovalStore({ filePath: storePath }) });
  const click = broker2.resolveApproval({
    approvalId: captured.approvalId,
    decision: 'accept',
    actor: { userId: 'u1', channel: 'telegram', chatKey: 'tg:1' },
  });
  assert.equal(click.ok, false);
  assert.equal(click.currentStatus, APPROVAL_STATUS.DISCONNECTED_EXPIRED);
});

test('Fault 5: crash immediately after downstream success recovers into UNKNOWN, refuses blind retry, and supports reconciliation', async () => {
  const storePath = makeTempStorePath();
  const store1 = createApprovalStore({ filePath: storePath });
  const broker1 = createApprovalBroker({ store: store1 });

  const prep = await broker1.prepareBusinessOperation({
    operationId: 'op_crash_5',
    action: 'deploy_test',
    target: 'svc@192',
    params: { env: '192' },
    ownerUserId: 'u1',
    channel: 'feishu',
    chatKey: 'c1',
    source: 'user',
    sideEffectType: 'write',
  });
  assert.equal(
    broker1.resolveApproval({
      approvalId: prep.approvalId,
      decision: 'accept',
      actor: { userId: 'u1', channel: 'feishu', chatKey: 'c1' },
    }).ok,
    true,
  );

  // Simulate downstream timeout/crash ambiguity during write execution
  const execRes = await broker1.executeApprovedBusinessOperation(prep.approvalId, {
    executorFn: async () => {
      throw new Error('socket hang up after request sent');
    },
  });
  assert.equal(execRes.status, APPROVAL_STATUS.UNKNOWN);

  // Attempting to re-execute an UNKNOWN operation is strictly blocked
  const retryBlocked = await broker1.executeApprovedBusinessOperation(prep.approvalId, {
    executorFn: async () => ({ shouldNotRun: true }),
  });
  assert.equal(retryBlocked.ok, false);
  assert.equal(retryBlocked.status, APPROVAL_STATUS.UNKNOWN);

  // Reconciliation resolves UNKNOWN -> SUCCEEDED safely after querying downstream
  const recRes = await broker1.reconcileUnknownOperation('op_crash_5', {
    reconcileFn: async () => ({ status: 'SUCCEEDED', summary: 'Verified downstream run #42 succeeded' }),
  });
  assert.equal(recRes.ok, true);
  assert.equal(recRes.status, APPROVAL_STATUS.SUCCEEDED);
});

test('Fault 6: commit SHA drift between approval and execution invalidates old approval', async () => {
  const broker = createApprovalBroker({ store: createApprovalStore({ filePath: makeTempStorePath() }) });
  const prep = await broker.prepareBusinessOperation({
    operationId: 'op_sha_6',
    action: 'deploy_test',
    target: 'svc@192',
    params: { env: '192' },
    resourceVersion: 'sha_original',
    ownerUserId: 'u1',
    channel: 'feishu',
    chatKey: 'c1',
    source: 'user',
  });
  broker.resolveApproval({
    approvalId: prep.approvalId,
    decision: 'accept',
    actor: { userId: 'u1', channel: 'feishu', chatKey: 'c1' },
  });

  let executed = false;
  const execRes = await broker.executeApprovedBusinessOperation(prep.approvalId, {
    verifyVersionFn: async (rec) => ({
      ok: rec.resourceVersion === 'sha_new_head',
      reason: `expected ${rec.resourceVersion}, actual sha_new_head`,
    }),
    executorFn: async () => {
      executed = true;
    },
  });
  assert.equal(execRes.ok, false);
  assert.equal(execRes.reason, 'version_mismatch');
  assert.equal(executed, false);
});

test('Fault 7 & 8: A2A approval injection and WeChat quoted approval text produce ZERO authorization', async () => {
  const broker = createApprovalBroker({ store: createApprovalStore({ filePath: makeTempStorePath() }) });
  const reg = createBusinessActionRegistry();
  reg.register({
    name: 'deploy_test',
    sideEffectType: 'write',
    reconcileHint: 'check pipeline',
    execute: async () => ({ ok: true }),
  });
  const a2aMcp = createBusinessMcpHandler({
    broker,
    registry: reg,
    getCallerContext: () => ({ source: 'agent', ownerUserId: 'u1', channel: 'weixin', chatKey: 'wx:1:u1' }),
  });

  // Fault 7a: A2A cannot prepare business operation
  const a2aPrep = await a2aMcp.callTool('prepare_operation', { action: 'deploy_test', params: {} });
  assert.equal(a2aPrep.ok, false);
  assert.equal(a2aPrep.status, 'policy_blocked');

  // Create legitimate human pending approval
  let captured = null;
  const waitP = broker.requestRuntimeApproval(
    {
      providerId: 'acp',
      runtimeInstanceId: 'acp_1',
      connectionEpoch: 1,
      rpcRequestId: '1',
      requestMethod: 'session/request_permission',
      actionType: 'command',
      command: 'git push',
      ownerUserId: 'u1',
      channel: 'weixin',
      chatKey: 'wx:1:u1',
      source: 'user',
    },
    {
      sendPromptFn: async (rec) => {
        captured = rec;
        return true;
      },
    },
  );
  await new Promise((r) => setTimeout(r, 10));

  // Fault 7b: A2A source cannot resolve with valid challenge code
  const a2aApprove = broker.resolveApproval({
    code: captured.challengeCode,
    decision: 'accept',
    actor: { userId: 'u1', channel: 'weixin', chatKey: 'wx:1:u1', source: 'agent' },
  });
  assert.equal(a2aApprove.ok, false);
  assert.equal(a2aApprove.reason, 'a2a_forbidden');

  // Fault 8: WeChat quoted message with valid challenge code cannot approve
  const wxQuote = broker.resolveApproval({
    code: captured.challengeCode,
    decision: 'accept',
    actor: { userId: 'u1', channel: 'weixin', chatKey: 'wx:1:u1', source: 'user', isQuoted: true },
  });
  assert.equal(wxQuote.ok, false);
  assert.equal(wxQuote.reason, 'quoted_message_forbidden');

  // Cleanup pending waiter
  broker.invalidateConnectionEpoch('acp_1', 1, 'cleanup');
  await waitP;
});

test('Fault 9: clicking old approval card after task cancellation never executes', async () => {
  const broker = createApprovalBroker({ store: createApprovalStore({ filePath: makeTempStorePath() }) });
  const prep = await broker.prepareBusinessOperation({
    operationId: 'op_cancel_9',
    action: 'deploy_test',
    target: 'svc@192',
    taskKey: 'chat_9',
    attachToSession: true,
    ownerUserId: 'u1',
    channel: 'telegram',
    chatKey: 'chat_9',
    source: 'user',
  });

  const cancelled = broker.cancelForTask('chat_9', 'user_stop');
  assert.equal(cancelled, 1);

  const lateClick = broker.resolveApproval({
    approvalId: prep.approvalId,
    decision: 'accept',
    actor: { userId: 'u1', channel: 'telegram', chatKey: 'chat_9' },
  });
  assert.equal(lateClick.ok, false);
  assert.equal(lateClick.currentStatus, APPROVAL_STATUS.CANCELLED);
});

test('Fault 10: modified workspace scripts never inherit auto-allow trust', () => {
  for (const cmd of ['./scripts/status.sh', 'bash ./scripts/check.sh', 'node scripts/tool.mjs', 'python3 tool.py']) {
    const res = evaluateApprovalPolicy({
      source: 'user',
      actionType: 'command',
      command: cmd,
      cwd: '/ws/proj',
      workspaceDir: '/ws/proj',
    });
    assert.equal(res.decision, 'ask_human', `Expected ask_human for workspace script: ${cmd}`);
  }
});

test('Fault 11: network concurrency scope & session scope are accurately displayed, unexpressible scope denied, and runtime fallback never escalates permissions', () => {
  const summary = formatApprovalSummary(
    {
      approvalId: 'apr_net_11',
      challengeCode: 'N3T9W2',
      actionType: 'command',
      command: 'curl https://api.staging.internal/v1',
      networkContext: { host: 'api.staging.internal', protocol: 'https' },
      scope: 'network_host',
      riskLevel: 'high',
      expiresAt: Date.now() + 120_000,
    },
    { channel: 'weixin' },
  );
  assert.ok(summary.includes('https://api.staging.internal'));
  assert.ok(summary.includes('同一主机并发请求可能由底层合并'));

  const unexpressible = evaluateApprovalPolicy({
    source: 'user',
    actionType: 'permissions',
    scopeExpressible: false,
  });
  assert.equal(unexpressible.decision, 'auto_deny');

  // 5-dimensional permission intersection & fallback anti-escalation
  const a2aPerm = computeEffectivePermissions({
    source: 'agent',
    userGrant: 'external-write',
    taskCeiling: 'external-write',
    runtimeCapabilities: 'external-write',
    toolPolicy: 'external-write',
  });
  assert.equal(a2aPerm.effectiveLevel, 'read-only');
  assert.equal(a2aPerm.canRequestRemoteApproval, false);

  const fbDenied = evaluateRuntimeFallback({ previousStatus: 'denied', previousReason: 'host_denied' });
  assert.equal(fbDenied.allowed, false);
  assert.equal(fbDenied.inheritPriorApprovals, false);

  const fbUnknown = evaluateRuntimeFallback({ previousStatus: 'UNKNOWN', hadUnknownSideEffect: true });
  assert.equal(fbUnknown.allowed, false);
});
