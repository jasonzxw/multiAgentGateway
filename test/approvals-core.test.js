import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  APPROVAL_STATUS,
  createApprovalBroker,
  createApprovalStore,
  evaluateApprovalPolicy,
  formatApprovalSummary,
  redactSensitiveText,
} from '../src/approvals/index.js';

function makeTempStorePath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mag-apr-'));
  return path.join(dir, 'approvals.jsonl');
}

test('redactSensitiveText masks tokens, auth headers, and query secrets while counting redactions', () => {
  const raw = 'curl -H "Authorization: Bearer secret_abc123" "https://api.example.com?token=myTok99" API_KEY=xyz987';
  const res = redactSensitiveText(raw);
  assert.ok(!res.text.includes('secret_abc123'));
  assert.ok(!res.text.includes('myTok99'));
  assert.ok(!res.text.includes('xyz987'));
  assert.equal(res.redactedCount, 3);
});

test('evaluateApprovalPolicy auto-denies A2A, secrets, destructive commands, unknown types, and never auto-allows workspace scripts', () => {
  assert.equal(evaluateApprovalPolicy({ source: 'agent', actionType: 'command', command: 'ls' }).decision, 'auto_deny');
  assert.equal(evaluateApprovalPolicy({ source: 'user', supported: false }).decision, 'auto_deny');
  assert.equal(evaluateApprovalPolicy({ source: 'user', scopeExpressible: false }).decision, 'auto_deny');
  assert.equal(evaluateApprovalPolicy({ source: 'user', actionType: 'command', command: 'cat .env' }).decision, 'auto_deny');
  assert.equal(evaluateApprovalPolicy({ source: 'user', actionType: 'command', command: 'rm -rf /' }).decision, 'auto_deny');
  assert.equal(evaluateApprovalPolicy({ source: 'user', actionType: 'command', command: 'git status' }).decision, 'auto_allow');
  // Agent-writable workspace scripts must NEVER be auto-allowed!
  assert.equal(
    evaluateApprovalPolicy({ source: 'user', actionType: 'command', command: './scripts/check.sh' }).decision,
    'ask_human',
  );
  assert.equal(
    evaluateApprovalPolicy({ source: 'user', actionType: 'command', command: 'node scripts/deploy.mjs' }).decision,
    'ask_human',
  );
});

test('ApprovalBroker handles runtime approval lifecycle, redaction, exact actor checks, and WeChat quote rejection', async () => {
  const storePath = makeTempStorePath();
  const store = createApprovalStore({ filePath: storePath });
  const broker = createApprovalBroker({ store, defaultTtlMs: 30_000 });

  let promptedRecord = null;
  let promptedText = '';
  const pendingPromise = broker.requestRuntimeApproval(
    {
      providerId: 'codex',
      runtimeInstanceId: 'codex-1',
      connectionEpoch: 2,
      rpcRequestId: 'req-str-42',
      requestMethod: 'item/commandExecution/requestApproval',
      actionType: 'command',
      command: 'curl -H "Authorization: Bearer super_secret_tok" https://staging.example.com/deploy',
      cwd: '/ws/proj',
      networkContext: { host: 'staging.example.com', protocol: 'https' },
      ownerUserId: 'wx_user_1',
      channel: 'weixin',
      chatKey: 'wx:acc1:wx_user_1',
      taskKey: 'task_1',
      modelReason: 'Check deployment endpoint',
    },
    {
      sendPromptFn: async (rec, text) => {
        promptedRecord = rec;
        promptedText = text;
        return true;
      },
    },
  );

  // Allow microtask for create + sendPromptFn
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(promptedRecord);
  assert.equal(typeof promptedRecord.rpcRequestId, 'string');
  assert.equal(promptedRecord.rpcRequestId, 'req-str-42');
  assert.ok(!promptedText.includes('super_secret_tok'));
  assert.ok(promptedText.includes('已自动脱敏'));
  assert.ok(promptedText.includes('模型说明（仅供参考）'));
  assert.ok(promptedText.includes(`/y ${promptedRecord.challengeCode}`));

  // Quoted message must be rejected!
  const quotedRes = broker.resolveApproval({
    code: promptedRecord.challengeCode,
    decision: 'accept',
    actor: { userId: 'wx_user_1', channel: 'weixin', chatKey: 'wx:acc1:wx_user_1', isQuoted: true },
  });
  assert.equal(quotedRes.ok, false);
  assert.equal(quotedRes.reason, 'quoted_message_forbidden');

  // A2A actor must be rejected!
  const a2aRes = broker.resolveApproval({
    code: promptedRecord.challengeCode,
    decision: 'accept',
    actor: { userId: 'wx_user_1', channel: 'weixin', chatKey: 'wx:acc1:wx_user_1', source: 'agent' },
  });
  assert.equal(a2aRes.ok, false);
  assert.equal(a2aRes.reason, 'a2a_forbidden');

  // Real owner approves cleanly
  const okRes = broker.resolveApproval({
    code: promptedRecord.challengeCode,
    decision: 'accept',
    actor: { userId: 'wx_user_1', channel: 'weixin', chatKey: 'wx:acc1:wx_user_1', isQuoted: false },
  });
  assert.equal(okRes.ok, true);

  const settled = await pendingPromise;
  assert.equal(settled.decision, 'accept');
  assert.equal(settled.record.rpcRequestId, 'req-str-42');
});

test('ApprovalStore Fail-Closed crash recovery invalidates pending runtime approvals and marks EXECUTING business ops as UNKNOWN', () => {
  const storePath = makeTempStorePath();
  const store1 = createApprovalStore({ filePath: storePath });

  store1.create({
    approvalId: 'apr_rt_1',
    challengeCode: 'AAA111',
    kind: 'runtime',
    status: APPROVAL_STATUS.PENDING_APPROVAL,
    expiresAt: Date.now() + 60_000,
  });
  store1.create({
    approvalId: 'apr_biz_1',
    challengeCode: 'BBB222',
    kind: 'business',
    operationId: 'op_1',
    planDigest: 'deadbeef',
    status: APPROVAL_STATUS.EXECUTING,
    expiresAt: Date.now() + 60_000,
  });

  // Simulate gateway restart by constructing a new store on the same JSONL file
  const store2 = createApprovalStore({ filePath: storePath });
  assert.equal(store2.get('apr_rt_1').status, APPROVAL_STATUS.DISCONNECTED_EXPIRED);
  assert.equal(store2.get('apr_biz_1').status, APPROVAL_STATUS.UNKNOWN);
});

test('formatApprovalSummary renders channel-appropriate guidance for telegram, feishu, and weixin', () => {
  const base = {
    approvalId: 'apr_x',
    challengeCode: 'K9M2P4',
    actionType: 'command',
    command: 'npm publish --dry-run',
    riskLevel: 'high',
    expiresAt: Date.now() + 120_000,
  };
  assert.ok(formatApprovalSummary(base, { channel: 'telegram' }).includes('点击下方按钮'));
  assert.ok(formatApprovalSummary(base, { channel: 'feishu' }).includes('卡片按钮'));
  assert.ok(formatApprovalSummary(base, { channel: 'weixin' }).includes('勿长按引用'));
});
