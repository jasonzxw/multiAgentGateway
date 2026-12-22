import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  extractFinalAssistantReply,
  getMaxTranscriptStepIndex,
  markMessageReplied,
  monitorConversation,
} from '../src/monitor.js';

function createTempTranscript(brainDir, conversationId, compactRows, fullRows = null) {
  const logsDir = path.join(brainDir, conversationId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(
    path.join(logsDir, 'transcript.jsonl'),
    compactRows.map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8',
  );
  if (fullRows) {
    fs.writeFileSync(
      path.join(logsDir, 'transcript_full.jsonl'),
      fullRows.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8',
    );
  }
}

test('extractFinalAssistantReply returns final non-tool PLANNER_RESPONSE and resolves truncated content', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-monitor-test-'));
  try {
    createTempTranscript(
      tmpDir,
      'conv-1',
      [
        { step_index: 1, type: 'PLANNER_RESPONSE', content: '正在查询...', tool_calls: [{ name: 'run_command' }] },
        { step_index: 2, type: 'PLANNER_RESPONSE', content: '截断预览...', truncated_fields: ['content'] },
      ],
      [
        { step_index: 2, type: 'PLANNER_RESPONSE', content: '完整最终回复：一切正常！' },
      ],
    );

    const text = extractFinalAssistantReply('conv-1', tmpDir);
    assert.equal(text, '完整最终回复：一切正常！');
    assert.equal(getMaxTranscriptStepIndex('conv-1', tmpDir), 2);
    assert.equal(extractFinalAssistantReply('conv-1', tmpDir, { minStepIndex: 2 }), '');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('monitorConversation sends stall alert when waiting for approval then auto-replies on idle', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-monitor-run-'));
  const repliedDir = path.join(tmpDir, 'replied');
  try {
    let fakeNow = 1000;
    let pollCount = 0;
    const sentReplies = [];

    const result = await monitorConversation({
      conversationId: 'conv-2',
      messageId: 'om_2',
      title: '飞书: 测试审批提醒',
      brainDir: tmpDir,
      repliedDir,
      pollIntervalMs: 30_000,
      stallAlertMs: 60_000,
      idleTailMs: 0,
      sleepFn: async (ms) => {
        fakeNow += ms;
      },
      nowFn: () => fakeNow,
      getConversationFn: async () => {
        pollCount += 1;
        if (pollCount <= 3) {
          return {
            conversation: {
              id: 'conv-2',
              state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-10T12:00:00Z' },
            },
          };
        }
        createTempTranscript(tmpDir, 'conv-2', [
          { step_index: 5, type: 'PLANNER_RESPONSE', content: '✅ 已完成测试任务。' },
        ]);
        return {
          conversation: {
            id: 'conv-2',
            state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-10T12:02:00Z' },
          },
        };
      },
      sendReplyFn: async (msgId, text) => {
        sentReplies.push({ msgId, text });
      },
    });

    assert.equal(result.status, 'auto_replied');
    assert.equal(sentReplies.length, 2);
    assert.match(sentReplies[0].text, /等待你点击「同意\/确认」/);
    assert.equal(sentReplies[1].text, '✅ 已完成测试任务。');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('monitorConversation skips duplicate fallback reply when reply.mjs replies during turn', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-monitor-dedup-'));
  const repliedDir = path.join(tmpDir, 'replied');
  try {
    let fakeNow = 1000;
    let pollCount = 0;
    const sentReplies = [];

    const result = await monitorConversation({
      conversationId: 'conv-3',
      messageId: 'om_3',
      title: '飞书: 已回复任务',
      brainDir: tmpDir,
      repliedDir,
      pollIntervalMs: 1000,
      idleTailMs: 0,
      sleepFn: async (ms) => {
        fakeNow += ms;
      },
      nowFn: () => fakeNow,
      getConversationFn: async () => {
        pollCount += 1;
        if (pollCount === 1) {
          // Simulate agent invoking feishu-reply/scripts/reply.mjs during execution
          markMessageReplied('om_3', repliedDir);
          return {
            conversation: {
              id: 'conv-3',
              state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-10T12:00:00Z' },
            },
          };
        }
        createTempTranscript(tmpDir, 'conv-3', [
          { step_index: 3, type: 'PLANNER_RESPONSE', content: '已通过脚本回复飞书。' },
        ]);
        return {
          conversation: {
            id: 'conv-3',
            state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-10T12:00:05Z' },
          },
        };
      },
      sendReplyFn: async (msgId, text) => {
        sentReplies.push({ msgId, text });
      },
    });

    assert.equal(result.status, 'already_replied');
    assert.equal(sentReplies.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('monitorConversation relays BOTH initial progress and async background-task wakeup result', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-monitor-wakeup-'));
  const repliedDir = path.join(tmpDir, 'replied');
  try {
    let fakeNow = 1000;
    let pollCount = 0;
    const sentReplies = [];

    // Pre-existing turn from before "确认"
    createTempTranscript(tmpDir, 'conv-deploy', [
      { step_index: 5, type: 'PLANNER_RESPONSE', content: '请确认是否立即触发 test-81 发版？' },
    ]);

    const result = await monitorConversation({
      conversationId: 'conv-deploy',
      messageId: 'om_confirm',
      title: '飞书: 确认',
      minStepIndex: 5,
      brainDir: tmpDir,
      repliedDir,
      pollIntervalMs: 3000,
      idlePollIntervalMs: 5000,
      idleTailMs: 20_000,
      sleepFn: async (ms) => {
        fakeNow += ms;
      },
      nowFn: () => fakeNow,
      getConversationFn: async () => {
        pollCount += 1;
        if (pollCount === 1) {
          return {
            conversation: {
              id: 'conv-deploy',
              state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-10T13:03:00Z' },
            },
          };
        }
        if (pollCount === 2) {
          // Sub-turn 1 finishes and waits for background pipeline
          createTempTranscript(tmpDir, 'conv-deploy', [
            { step_index: 5, type: 'PLANNER_RESPONSE', content: '请确认是否立即触发 test-81 发版？' },
            { step_index: 10, type: 'PLANNER_RESPONSE', content: '已触发 test-81-绘图-前端 发版流水线，正在等待结果...' },
          ]);
          return {
            conversation: {
              id: 'conv-deploy',
              state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-10T13:03:36Z' },
            },
          };
        }
        if (pollCount === 3) {
          // Still idle while background pipeline runs
          return {
            conversation: {
              id: 'conv-deploy',
              state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-10T13:03:36Z' },
            },
          };
        }
        if (pollCount === 4) {
          // Background pipeline finishes -> reactive wakeup!
          return {
            conversation: {
              id: 'conv-deploy',
              state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-10T13:05:45Z' },
            },
          };
        }
        if (pollCount === 5) {
          // Sub-turn 2 finishes with deployment result
          createTempTranscript(tmpDir, 'conv-deploy', [
            { step_index: 5, type: 'PLANNER_RESPONSE', content: '请确认是否立即触发 test-81 发版？' },
            { step_index: 10, type: 'PLANNER_RESPONSE', content: '已触发 test-81-绘图-前端 发版流水线，正在等待结果...' },
            { step_index: 14, type: 'PLANNER_RESPONSE', content: '已完成 test-81-绘图-前端 流水线发版，部署成功：#345 SUCCESS' },
          ]);
        }
        return {
          conversation: {
            id: 'conv-deploy',
            state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-10T13:05:50Z' },
          },
        };
      },
      sendReplyFn: async (msgId, text) => {
        sentReplies.push({ msgId, text });
      },
    });

    assert.equal(result.status, 'completed');
    assert.equal(result.relayedTurns, 2);
    assert.deepEqual(
      sentReplies.map((r) => r.text),
      [
        '已触发 test-81-绘图-前端 发版流水线，正在等待结果...',
        '已完成 test-81-绘图-前端 流水线发版，部署成功：#345 SUCCESS',
      ],
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('monitorConversation exits cleanly when aborted by a newer message', async () => {
  const controller = new AbortController();
  controller.abort();

  const result = await monitorConversation({
    conversationId: 'conv-abort',
    messageId: 'om_abort',
    title: '飞书: 取消测试',
    signal: controller.signal,
    getConversationFn: async () => {
      throw new Error('should not poll after abort');
    },
    sendReplyFn: async () => {},
  });

  assert.equal(result.status, 'aborted');
});
