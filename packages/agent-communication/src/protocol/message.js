import crypto from 'node:crypto';

export const MESSAGE_TYPES = Object.freeze({
  REQUEST: 'request',
  RESPONSE: 'response',
  DISCUSSION: 'discussion',
  REVIEW: 'review',
  SUMMARY: 'summary',
  ERROR: 'error',
});

export function createConversationId() {
  return `a2a_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

export function createMessageId() {
  return `msg_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

export function createEnvelope({
  id = createMessageId(),
  conversationId,
  taskId = '',
  from = { agent: 'user', sessionId: '' },
  to = { agent: '', sessionId: '' },
  type = MESSAGE_TYPES.REQUEST,
  content = '',
  replyTo = null,
  accessMode = 'read-only',
  depth = 0,
  round = 1,
  durationMs = 0,
  status = 'ok',
  artifacts = [],
  createdAt = new Date().toISOString(),
}) {
  return {
    id,
    conversationId,
    taskId: String(taskId || ''),
    from: typeof from === 'string' ? { agent: from, sessionId: '' } : { agent: String(from?.agent || 'unknown'), sessionId: String(from?.sessionId || '') },
    to: typeof to === 'string' ? { agent: to, sessionId: '' } : { agent: String(to?.agent || ''), sessionId: String(to?.sessionId || '') },
    type,
    content: String(content || ''),
    replyTo: replyTo || null,
    accessMode,
    depth: Number(depth) || 0,
    round: Number(round) || 1,
    durationMs: Number(durationMs) || 0,
    status,
    artifacts: Array.isArray(artifacts) ? artifacts : [],
    createdAt,
  };
}

/**
 * Strictly parse structured reviewer verdict from the FIRST non-empty line only.
 * Expects `VERDICT: PASS` (or `APPROVED`) vs `VERDICT: NEEDS_FIX` (or `CHANGES_REQUESTED`).
 * Never uses loose substring matching like `/LGTM/i` (which misclassifies "不能 LGTM").
 */
export function parseReviewVerdict(text) {
  const firstNonEmpty = String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstNonEmpty) return 'NEEDS_FIX';
  const cleaned = firstNonEmpty.replace(/^[\s>#*`\-]+/, '').replace(/[*`]+$/g, '').trim();
  const match = cleaned.match(/^VERDICT\s*[:：]\s*(PASS|NEEDS_FIX|APPROVED|CHANGES_REQUESTED)\s*[。.!！]*$/i);
  if (!match) {
    return 'NEEDS_FIX';
  }
  const token = match[1].toUpperCase();
  return token === 'PASS' || token === 'APPROVED' ? 'PASS' : 'NEEDS_FIX';
}

export function formatCompareReport({ prompt, results, conversationId }) {
  const lines = [
    `🔍 **多模型对比结论**（协作 ID：\`${conversationId}\`）`,
    `> 问题：${String(prompt || '').replace(/\s+/g, ' ').slice(0, 140)}`,
    '',
  ];
  for (const res of results) {
    const icon = res.ok ? '✅' : '⚠️';
    const sec = res.durationMs ? ` (${(res.durationMs / 1000).toFixed(1)}s)` : '';
    lines.push(`### ${icon} ${res.agentId}${sec}`);
    lines.push(res.ok ? res.text || '（无输出）' : `执行失败：${res.error || res.status}`);
    lines.push('');
  }
  return lines.join('\n').trim();
}

export function formatDiscussReport({ topic, transcript, synthesis, conversationId, rounds }) {
  const lines = [
    `💬 **多 Agent 协作讨论总结**（${rounds} 轮 · 协作 ID：\`${conversationId}\`）`,
    `> 议题：${String(topic || '').replace(/\s+/g, ' ').slice(0, 140)}`,
    '',
  ];
  if (synthesis) {
    lines.push('### 最终收敛结论');
    lines.push(synthesis);
    lines.push('');
  }
  lines.push('### 各方观点记录');
  for (const item of transcript) {
    const snippet = String(item.text || item.error || '').trim();
    lines.push(`- **第 ${item.round} 轮 · ${item.agentId}**：${snippet.slice(0, 500)}${snippet.length > 500 ? '…' : ''}`);
  }
  return lines.join('\n').trim();
}

export function formatCoopReport({
  prompt,
  writer,
  reviewer,
  rounds = [],
  finalVerdict = 'NEEDS_FIX',
  status = '',
  error = '',
  finalText = '',
  conversationId,
}) {
  const effectiveStatus = status || (finalVerdict === 'PASS' ? 'passed' : 'needs_fix');
  const statusMap = {
    passed: '✅ 评审通过',
    needs_fix: '⚠️ 已达最大轮数，仍有待修正项，请人工复核',
    review_failed: '❌ 评审阶段执行失败（未通过评审）',
    writer_failed: '❌ 开发阶段执行失败',
    detached: '⚠️ 已停止监听，底层写任务尚未确认终止（工作区已加锁保护）',
    workspace_busy: '🔒 工作区正被前一个未确认结束的写任务占用',
    cancelled: '🛑 已取消',
    timeout: '⏱️ 执行超时',
  };
  const statusLabel = statusMap[effectiveStatus] || '⚠️ 未通过评审，请人工复核';
  const lines = [
    `🤝 **交叉评审协作结果**（${writer} ⇄ ${reviewer} · ${statusLabel} · 协作 ID：\`${conversationId}\`）`,
    `> 任务：${String(prompt || '').replace(/\s+/g, ' ').slice(0, 140)}`,
    '',
  ];
  if (error) {
    lines.push('### 异常说明', error, '');
  }
  if (finalText) {
    lines.push('### 当前产出', finalText, '');
  }
  if (rounds.length > 0) {
    lines.push('### 协作轮次摘要');
    for (const r of rounds) {
      const reviewTag = r.reviewOk === false ? `失败 (${r.reviewError || 'error'})` : r.verdict;
      lines.push(
        `- **第 ${r.round} 轮**：\`${writer}\` 完成执行 (${(r.writerMs / 1000).toFixed(1)}s) → \`${reviewer}\` 只读评审 **${reviewTag}** (${(r.reviewerMs / 1000).toFixed(1)}s)`,
      );
    }
  }
  return lines.join('\n').trim();
}
