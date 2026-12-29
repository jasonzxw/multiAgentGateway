import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  MONITOR_STATES,
  classifyPendingActivity,
  createFourTimerTracker,
  monitorConversation,
} from '../src/monitor.js';

function makeTempBrain(convId, lines) {
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mag-mon-'));
  const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(
    path.join(logsDir, 'transcript.jsonl'),
    lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
    'utf8',
  );
  return brainDir;
}

test('classifyPendingActivity flags BypassSandbox and outside-workspace reads as SUSPECTED_APPROVAL', () => {
  const brain1 = makeTempBrain('c1', [
    {
      type: 'PLANNER_RESPONSE',
      plannerResponse: {
        toolCalls: [
          {
            name: 'run_command',
            argumentsJson: JSON.stringify({
              CommandLine: 'curl https://example.com',
              BypassSandbox: true,
              toolSummary: 'Fetch remote status',
            }),
          },
        ],
      },
    },
  ]);
  const r1 = classifyPendingActivity('c1', brain1, { workspaceDir: '/ws/proj' });
  assert.equal(r1.state, MONITOR_STATES.SUSPECTED_APPROVAL);
  assert.equal(r1.likelyApproval, true);
  assert.ok(r1.sensitiveFlags.includes('bypass_sandbox'));

  const brain2 = makeTempBrain('c2', [
    {
      type: 'PLANNER_RESPONSE',
      plannerResponse: {
        toolCalls: [
          {
            name: 'read_file',
            argumentsJson: JSON.stringify({ Path: '/etc/hosts' }),
          },
        ],
      },
    },
  ]);
  const r2 = classifyPendingActivity('c2', brain2, { workspaceDir: '/ws/proj' });
  assert.equal(r2.state, MONITOR_STATES.SUSPECTED_APPROVAL);
  assert.ok(r2.sensitiveFlags.includes('outside_workspace'));

  const brain3 = makeTempBrain('c3', [
    {
      type: 'PLANNER_RESPONSE',
      plannerResponse: {
        toolCalls: [
          {
            name: 'read_file',
            argumentsJson: JSON.stringify({ Path: '/ws/proj/src/index.js' }),
          },
        ],
      },
    },
  ]);
  const r3 = classifyPendingActivity('c3', brain3, { workspaceDir: '/ws/proj' });
  assert.equal(r3.state, MONITOR_STATES.RUNNING);
  assert.equal(r3.likelyApproval, false);
});

test('createFourTimerTracker pauses normal timeout only for approval-waiting tool without masking parallel tool stall or heartbeat loss', () => {
  let now = 1000;
  const tracker = createFourTimerTracker({
    approvalTimeoutMs: 180_000,
    toolProgressTimeoutMs: 10_000,
    heartbeatTimeoutMs: 25_000,
    taskTimeoutMs: 600_000,
    nowFn: () => now,
  });

  tracker.startTool('tool-a', now);
  tracker.startTool('tool-b', now);
  tracker.markToolWaitingApproval('tool-a', { approvalId: 'apr-1', expiresAt: now + 60_000, now });

  // Advance 12s while heartbeat is still healthy: tool-a is waiting approval (not stalled), tool-b IS stalled!
  now += 12_000;
  tracker.recordHeartbeat(now);
  const eval1 = tracker.evaluate(now);
  assert.equal(eval1.pendingApprovalCount, 1);
  assert.equal(eval1.stalledTools.length, 1);
  assert.equal(eval1.stalledTools[0].toolId, 'tool-b');
  assert.equal(eval1.state, MONITOR_STATES.STALLED);

  // Finish tool-b -> now overall state accurately shows WAITING_APPROVAL
  tracker.finishTool('tool-b');
  const eval2 = tracker.evaluate(now);
  assert.equal(eval2.state, MONITOR_STATES.WAITING_APPROVAL);
  assert.equal(eval2.expiredApprovals.length, 0);

  // Heartbeat expires -> DISCONNECTED overrides WAITING_APPROVAL
  now += 30_000;
  const eval3 = tracker.evaluate(now);
  assert.equal(eval3.heartbeatExpired, true);
  assert.equal(eval3.state, MONITOR_STATES.DISCONNECTED);
});

test('monitorConversation emits SUSPECTED_APPROVAL faster for BypassSandbox and emits DISCONNECTED on consecutive errors', async () => {
  const brainDir = makeTempBrain('c-disc', [
    {
      type: 'PLANNER_RESPONSE',
      plannerResponse: {
        toolCalls: [
          {
            name: 'run_command',
            argumentsJson: JSON.stringify({ CommandLine: 'git push', BypassSandbox: true }),
          },
        ],
      },
    },
  ]);
  const repliedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mag-rep-'));
  let now = 10_000;
  let calls = 0;
  const replies = [];
  const states = [];
  const ctrl = new AbortController();

  await monitorConversation({
    conversationId: 'c-disc',
    messageId: 'm1',
    title: '测试任务',
    brainDir,
    repliedDir,
    pollIntervalMs: 1,
    suspectedApprovalAlertMs: 5_000,
    stallAlertMs: 60_000,
    disconnectThreshold: 2,
    signal: ctrl.signal,
    sleepFn: async () => {
      now += 6_000;
    },
    nowFn: () => now,
    getConversationFn: async () => {
      calls += 1;
      if (calls === 1) {
        return { conversation: { state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-29T00:00:00Z' } } };
      }
      if (calls === 2) {
        return { conversation: { state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-29T00:00:00Z' } } };
      }
      if (calls <= 4) {
        throw new Error('ECONNREFUSED');
      }
      ctrl.abort();
      return { conversation: { state: { runState: 'RUN_STATE_RUNNING' } } };
    },
    sendReplyFn: async (_id, text) => {
      replies.push(text);
    },
    onStateChange: (evt) => states.push(evt.state),
  });

  assert.ok(states.includes(MONITOR_STATES.SUSPECTED_APPROVAL));
  assert.ok(states.includes(MONITOR_STATES.DISCONNECTED));
  assert.ok(replies.some((t) => t.includes('疑似正在等待客户端确认') && t.includes('bypass_sandbox')));
  assert.ok(replies.some((t) => t.includes('连接中断')));
});
