import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createAgentCommunication,
  createPolicy,
  createJsonlStorage,
  parseReviewVerdict,
  startA2AServer,
  createA2AClient,
  createMcpHandler,
} from '../src/index.js';
import { runCli } from '../src/cli.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('policy blocks self-call, recursion depth overflow, cycles, and enforces single-writer lock', async () => {
  const policy = createPolicy({ maxDepth: 1, maxRounds: 2 });

  assert.equal(policy.validateHop({ from: 'codex', to: 'codex' }).ok, false);
  assert.equal(policy.validateHop({ from: 'codex', to: 'antigravity', depth: 2 }).ok, false);
  assert.equal(
    policy.validateHop({ from: 'antigravity', to: 'codex', depth: 1, callStack: ['codex'] }).ok,
    false,
  );
  assert.equal(policy.validateHop({ from: 'codex', to: 'antigravity', depth: 0 }).ok, true);

  // Single-writer lock serializes workspace-write tasks while read-only runs concurrently
  const events = [];
  const w1 = policy.withWriteLock('ws1', 'workspace-write', async () => {
    events.push('w1-start');
    await new Promise((r) => setTimeout(r, 35));
    events.push('w1-end');
  });
  const w2 = policy.withWriteLock('ws1', 'workspace-write', async () => {
    events.push('w2-start');
    events.push('w2-end');
  });
  const r1 = policy.withWriteLock('ws1', 'read-only', async () => {
    events.push('r1');
  });
  await Promise.all([w1, w2, r1]);
  assert.ok(events.indexOf('w1-end') < events.indexOf('w2-start'));
  assert.ok(events.indexOf('r1') < events.indexOf('w1-end'));
});

test('broker ask (with multi-turn follow-up), compare, discuss, and coop PASS/NEEDS_FIX loops work cleanly', async () => {
  const tmp = makeTempDir('a2a-broker-');
  try {
    const storage = createJsonlStorage({ baseDir: tmp });
    const calls = [];
    let reviewCount = 0;

    const mockRuntime = {
      listAgents: () => [
        { id: 'antigravity', label: 'Antigravity', online: true, available: true, defaultAccessMode: 'workspace-write' },
        { id: 'codex', label: 'ChatGPT / Codex', online: true, available: true, defaultAccessMode: 'workspace-write' },
      ],
      runTurn: async ({ agentId, sessionId, prompt, accessMode }) => {
        calls.push({ agentId, sessionId, prompt, accessMode });
        const nextSession = sessionId || `sess_${agentId}_${calls.length}`;
        if (agentId === 'codex' && prompt.includes('VERDICT')) {
          reviewCount += 1;
          return {
            ok: true,
            status: 'completed',
            agentId,
            sessionId: nextSession,
            text:
              reviewCount === 1
                ? 'VERDICT: NEEDS_FIX\n缺少幂等键校验。'
                : 'VERDICT: PASS\n已补齐幂等键，无阻塞问题。',
            artifacts: [],
            durationMs: 120,
          };
        }
        return {
          ok: true,
          status: 'completed',
          agentId,
          sessionId: nextSession,
          text: `[${agentId} 回复] 已处理：${prompt.slice(0, 40)}`,
          artifacts: [],
          durationMs: 80,
        };
      },
    };

    const comm = createAgentCommunication({ runtime: mockRuntime, storage });

    // 1. Multi-turn ask reuses native sessionId
    const a1 = await comm.ask({ from: 'antigravity', to: 'codex', message: '这段代码有并发问题吗？', taskId: 't-1' });
    assert.equal(a1.ok, true);
    assert.ok(a1.conversationId);
    const a2 = await comm.ask({
      from: 'antigravity',
      to: 'codex',
      message: '那用乐观锁行不行？',
      conversationId: a1.conversationId,
    });
    assert.equal(a2.ok, true);
    assert.equal(a2.sessionId, a1.sessionId);
    assert.equal(calls[0].accessMode, 'read-only');

    // 2. Compare runs read-only across both agents
    const cmp = await comm.compare({ from: 'user', targets: ['antigravity', 'codex'], prompt: '用 Redis 还是 MySQL 锁？' });
    assert.equal(cmp.ok, true);
    assert.equal(cmp.results.length, 2);
    assert.match(cmp.report, /多模型对比结论/);

    // 3. Discuss runs bounded 2 rounds + synthesis
    const disc = await comm.discuss({
      from: 'user',
      participants: ['antigravity', 'codex'],
      topic: '扣费幂等设计',
      maxRounds: 2,
    });
    assert.equal(disc.ok, true);
    assert.equal(disc.transcript.length, 4);
    assert.ok(disc.synthesis);

    // 4. Coop runs Writer -> Reviewer (NEEDS_FIX) -> Writer fix -> Reviewer (PASS)
    const coopRes = await comm.coop({
      from: 'user',
      writer: 'antigravity',
      reviewer: 'codex',
      prompt: '实现生图扣费幂等校验',
      maxRounds: 2,
    });
    assert.equal(coopRes.ok, true);
    assert.equal(coopRes.verdict, 'PASS');
    assert.equal(coopRes.rounds.length, 2);
    assert.equal(parseReviewVerdict('VERDICT: PASS\nOK'), 'PASS');
    assert.equal(parseReviewVerdict('VERDICT: NEEDS_FIX\nfix x'), 'NEEDS_FIX');

    // Stored conversations are inspectable via storage
    const history = comm.listConversations({ limit: 10 });
    assert.equal(history.length, 4);
    const detail = comm.getConversation(a1.conversationId);
    assert.equal(detail.messages.length, 4);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Unix Domain Socket JSON-RPC server, JS client, CLI, and MCP stdio handler work end-to-end', async () => {
  const tmp = makeTempDir('a2a-ipc-');
  const socketPath = path.join(tmp, 'a2a.sock');
  const storage = createJsonlStorage({ baseDir: path.join(tmp, 'store') });

  const comm = createAgentCommunication({
    storage,
    runtime: {
      listAgents: () => [{ id: 'codex', label: 'ChatGPT / Codex', online: true, available: true, defaultAccessMode: 'read-only' }],
      runTurn: async ({ agentId, prompt }) => ({
        ok: true,
        status: 'completed',
        agentId,
        sessionId: 'sess-codex-1',
        text: `Codex 回答: ${prompt}`,
        artifacts: [],
        durationMs: 42,
      }),
    },
  });

  const server = startA2AServer({ communication: comm, socketPath });
  try {
    await server.ready;
    const stat = fs.statSync(socketPath);
    assert.equal(stat.mode & 0o777, 0o600);

    const client = createA2AClient({ socketPath });
    const health = await client.health();
    assert.equal(health.ok, true);

    const agents = await client.listAgents();
    assert.equal(agents.length, 1);
    assert.equal(agents[0].id, 'codex');

    // MCP protocol flow: initialize -> tools/list -> tools/call(ask_agent) -> get_conversation
    const handleMcp = createMcpHandler({ client, callerAgent: 'antigravity' });
    const initResp = await handleMcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(initResp.result.serverInfo.name, 'multi-agent-communication');

    const toolsResp = await handleMcp({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.equal(toolsResp.result.tools.length, 4);

    const askResp = await handleMcp({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'ask_agent', arguments: { to: 'codex', message: '检查幂等性' } },
    });
    assert.equal(askResp.result.isError, undefined);
    assert.match(askResp.result.content[0].text, /Codex 回答: 检查幂等性/);

    // CLI invocation over Unix socket
    const origLog = console.log;
    const lines = [];
    console.log = (...args) => lines.push(args.join(' '));
    try {
      const code = await runCli(['agents', '--socket', socketPath]);
      assert.equal(code, 0);
      assert.match(lines.join('\n'), /codex/);
    } finally {
      console.log = origLog;
    }
  } finally {
    await server.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-2 & P1-6: read-only never reuses write session, concurrent asks share 1 session, and Chinese IDs never collide', async () => {
  const tmp = makeTempDir('a2a-p1-iso-');
  try {
    const storage = createJsonlStorage({ baseDir: tmp });
    let seq = 0;
    const seen = [];
    const runtime = {
      listAgents: () => [{ id: 'codex', provider: 'codex', aliases: ['codex', 'gpt'], online: true }],
      runTurn: async ({ agentId, sessionId, accessMode, prompt }) => {
        await new Promise((r) => setTimeout(r, 25));
        const sid = sessionId || `sid_${++seq}_${accessMode}`;
        seen.push({ agentId, inputSessionId: sessionId, outputSessionId: sid, accessMode, prompt });
        return { ok: true, status: 'completed', agentId, sessionId: sid, text: `ok:${prompt}`, artifacts: [], durationMs: 10 };
      },
    };
    const comm = createAgentCommunication({ runtime, storage });

    // P1-2: write then read-only in same conversationId must use separate native sessions
    const w = await comm.ask({ from: 'user', to: 'codex', message: 'write step', conversationId: 'conv-perm', accessMode: 'workspace-write' });
    const r = await comm.ask({ from: 'user', to: 'codex', message: 'readonly step', conversationId: 'conv-perm', accessMode: 'read-only' });
    assert.notEqual(w.sessionId, r.sessionId);
    assert.equal(seen[1].inputSessionId, '');

    // P1-6a: two concurrent asks on same brand-new conversationId must serialize & reuse first created session
    const [c1, c2] = await Promise.all([
      comm.ask({ from: 'user', to: 'codex', message: 'req1', conversationId: 'conv-race', accessMode: 'read-only' }),
      comm.ask({ from: 'user', to: 'codex', message: 'req2', conversationId: 'conv-race', accessMode: 'read-only' }),
    ]);
    assert.equal(c1.sessionId, c2.sessionId);

    // P1-6b: distinct Chinese conversation IDs must NOT collide in JSONL storage
    await comm.ask({ from: 'user', to: 'codex', message: '甲的消息', conversationId: '项目甲' });
    await comm.ask({ from: 'user', to: 'codex', message: '乙的消息', conversationId: '项目乙' });
    const convA = comm.getConversation('项目甲');
    const convB = comm.getConversation('项目乙');
    assert.equal(convA.id, '项目甲');
    assert.equal(convB.id, '项目乙');
    assert.ok(convA.messages.every((m) => !m.content.includes('乙的消息')));
    assert.ok(convB.messages.every((m) => !m.content.includes('甲的消息')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-3, P1-4, P1-5, P2-1, P2-2, P2-8: queued cancel, active hop recursion block, strict verdict, review_failed, clampRounds, CLI --write=false', async () => {
  const tmp = makeTempDir('a2a-p1-guards-');
  try {
    const storage = createJsonlStorage({ baseDir: tmp });
    const policy = createPolicy({ maxDepth: 1, maxRounds: 1 });

    // P2-2: clampRounds strictly obeys maxRounds=1
    assert.equal(policy.clampRounds(5), 1);
    assert.equal(policy.validateHop({ from: 'codex', to: 'antigravity', depth: 1 }).ok, false);

    // P1-5a: strict verdict rejects "不能 LGTM"
    assert.equal(parseReviewVerdict('不能 LGTM，仍有阻塞问题'), 'NEEDS_FIX');
    assert.equal(parseReviewVerdict('看起来没问题，LGTM'), 'NEEDS_FIX');
    assert.equal(parseReviewVerdict('VERDICT: PASS\n已通过'), 'PASS');
    assert.equal(parseReviewVerdict('**VERDICT: NEEDS_FIX**\n需要补幂等'), 'NEEDS_FIX');

    // P1-3: cancelled queued writer MUST NEVER invoke runtime.runTurn
    const invoked = [];
    let releaseFirst;
    const firstGate = new Promise((r) => { releaseFirst = r; });
    let commRef = null;

    const runtime = {
      listAgents: () => [
        { id: 'antigravity', provider: 'antigravity', aliases: ['antigravity', 'ag'], online: true },
        { id: 'codex', provider: 'codex', aliases: ['codex', 'gpt'], online: true },
        { id: 'reviewer', provider: 'codex', isRole: true, aliases: ['reviewer'], online: true },
      ],
      runTurn: async ({ agentId, prompt }) => {
        invoked.push({ agentId, prompt });
        if (prompt === 'hold-write-lock') {
          await firstGate;
          return { ok: true, status: 'completed', agentId, sessionId: 's1', text: 'done1', artifacts: [], durationMs: 10 };
        }
        if (prompt === 'trigger-nested-cycle') {
          // Simulate cross-process MCP call arriving with default depth=0, callStack=[] from antigravity -> reviewer (canonical codex)
          const nested = await commRef.ask({ from: 'antigravity', to: 'reviewer', message: 'bounce back', depth: 0, callStack: [] });
          return { ok: true, status: 'completed', agentId, sessionId: 's-ag', text: `nested=${nested.status}`, artifacts: [], durationMs: 10 };
        }
        if (agentId === 'codex' && prompt.includes('VERDICT')) {
          return { ok: false, status: 'offline', agentId, sessionId: '', text: '', artifacts: [], durationMs: 5, error: 'Codex 离线' };
        }
        return { ok: true, status: 'completed', agentId, sessionId: `s-${agentId}`, text: `ok:${prompt}`, artifacts: [], durationMs: 10 };
      },
    };

    const comm = createAgentCommunication({ runtime, storage, policy });
    commRef = comm;

    const p1 = comm.ask({ from: 'user', to: 'antigravity', message: 'hold-write-lock', accessMode: 'workspace-write' });
    const abortB = new AbortController();
    const p2 = comm.ask({ from: 'user', to: 'antigravity', message: 'should-never-run', accessMode: 'workspace-write', signal: abortB.signal });
    await new Promise((r) => setTimeout(r, 15));
    abortB.abort();
    releaseFirst();
    const [res1, res2] = await Promise.all([p1, p2]);
    assert.equal(res1.ok, true);
    assert.equal(res2.ok, false);
    assert.equal(res2.status, 'cancelled');
    assert.equal(invoked.some((x) => x.prompt === 'should-never-run'), false);

    // P1-4: cross-process nested cycle (codex -> antigravity -> reviewer[codex]) blocked by server-side active hop tracking!
    const cycleOuter = await comm.ask({ from: 'codex', to: 'antigravity', message: 'trigger-nested-cycle' });
    assert.equal(cycleOuter.ok, true);
    assert.equal(cycleOuter.text, 'nested=policy_blocked');

    // P1-5b: Reviewer failure in coop returns ok=false, status='review_failed' with error details in report
    const coopFail = await comm.coop({ from: 'user', writer: 'antigravity', reviewer: 'codex', prompt: '改支付代码' });
    assert.equal(coopFail.ok, false);
    assert.equal(coopFail.status, 'review_failed');
    assert.match(coopFail.error, /Codex 离线/);
    assert.match(coopFail.report, /Codex 离线/);

    // P2-1: MCP discuss_agents invoked by callerAgent='codex' with default ['antigravity', 'codex'] succeeds
    const handleMcp = createMcpHandler({
      callerAgent: 'codex',
      client: {
        compare: (params) => comm.compare(params),
        discuss: (params) => comm.discuss(params),
      },
    });
    const mcpCmp = await handleMcp({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'discuss_agents', arguments: { mode: 'compare', topic: '锁方案对比' } },
    });
    assert.equal(mcpCmp.result.isError, undefined);
    assert.match(mcpCmp.result.content[0].text, /多模型对比结论/);

    // P2-8: CLI --write=false must stay read-only
    let seenAskParams = null;
    const origLog = console.log;
    console.log = () => {};
    try {
      const code = await runCli(['ask', 'codex', '检查一下', '--write=false'], {
        clientFactory: () => ({
          ask: async (params) => {
            seenAskParams = params;
            return { ok: true, agentId: 'codex', conversationId: 'c1', text: 'ok' };
          },
        }),
      });
      assert.equal(code, 0);
      assert.equal(seenAskParams.accessMode, 'read-only');
    } finally {
      console.log = origLog;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-7: startA2AServer refuses to hijack live socket or unlink regular file', async () => {
  const tmp = makeTempDir('a2a-sock-guard-');
  const sockPath = path.join(tmp, 'a2a.sock');
  const regFile = path.join(tmp, 'important.txt');
  fs.writeFileSync(regFile, 'DO-NOT-DELETE');

  const dummyComm = { listAgents: () => [] };
  const s1 = startA2AServer({ communication: dummyComm, socketPath: sockPath });
  try {
    await s1.ready;
    // Second server on same live socket must fail without breaking s1
    const s2 = startA2AServer({ communication: dummyComm, socketPath: sockPath });
    await assert.rejects(s2.ready, /已有活跃的 A2A 服务/);
    await s2.stop();
    assert.equal(fs.existsSync(sockPath), true);

    // Server pointed at a regular file must fail and preserve file untouched
    const s3 = startA2AServer({ communication: dummyComm, socketPath: regFile });
    await assert.rejects(s3.ready, /非 Unix Socket 文件/);
    await s3.stop();
    assert.equal(fs.readFileSync(regFile, 'utf8'), 'DO-NOT-DELETE');
  } finally {
    await s1.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Round-2 hardening: strict verdict EOL, multi-request cancel on same convId, whole-coop write lock, human hop non-interference, role hot-reload & clean participants, CLI coop exit codes', async () => {
  const tmp = makeTempDir('a2a-r2-');
  try {
    // 1. Strict EOL verdict: "VERDICT: PASS 不成立" must NOT pass!
    assert.equal(parseReviewVerdict('VERDICT: PASS 不成立，仍有阻塞问题'), 'NEEDS_FIX');
    assert.equal(parseReviewVerdict('VERDICT: PASS。'), 'PASS');

    const storage = createJsonlStorage({ baseDir: tmp });
    const policy = createPolicy({ maxDepth: 1, maxRounds: 2 });

    // 2. Multi-request cancel on SAME conversationId aborts BOTH running A and queued B
    let releaseA;
    const gateA = new Promise((r) => { releaseA = r; });
    const abortFlags = { a: false, b: false };
    let roleMode = 'workspace-write';
    let sidSeq = 0;
    const timeline = [];
    let commRef = null;

    const runtime = {
      listAgents: () => [
        { id: 'antigravity', provider: 'antigravity', aliases: ['antigravity'], online: true, defaultAccessMode: 'workspace-write' },
        { id: 'codex', provider: 'codex', aliases: ['codex'], online: true, defaultAccessMode: 'workspace-write' },
        { id: 'helper', provider: 'codex', isRole: true, aliases: ['helper'], online: true, defaultAccessMode: roleMode },
      ],
      getAgentStatus: (id) => runtime.listAgents().find((a) => a.id === id) || null,
      runTurn: async ({ agentId, sessionId, prompt, accessMode, signal }) => {
        if (prompt === 'long-A') {
          signal?.addEventListener('abort', () => { abortFlags.a = true; releaseA(); }, { once: true });
          await gateA;
          return { ok: false, status: 'cancelled', agentId, sessionId: 'sA', text: '', artifacts: [], durationMs: 5, error: 'cancelled' };
        }
        if (prompt === 'human-ask-codex') {
          // While human's /ask codex is active, an unrelated Codex Desktop call codex -> antigravity must NOT be falsely blocked!
          const parallelDesktop = await commRef.ask({ from: 'codex', to: 'antigravity', message: 'desktop-ok' });
          return { ok: true, status: 'completed', agentId, sessionId: 's-hu', text: `desktop=${parallelDesktop.ok}`, artifacts: [], durationMs: 5 };
        }
        if (prompt.includes('COOP-A') || prompt.includes('COOP-B')) {
          const tag = prompt.includes('COOP-A') ? 'A' : 'B';
          const phase = prompt.includes('VERDICT') ? 'review' : 'write';
          timeline.push(`${phase}-start-${tag}`);
          await new Promise((r) => setTimeout(r, 25));
          timeline.push(`${phase}-end-${tag}`);
          return {
            ok: true,
            status: 'completed',
            agentId,
            sessionId: sessionId || `s-${agentId}-${++sidSeq}`,
            text: phase === 'review' ? 'VERDICT: PASS\nOK' : `done ${tag}`,
            artifacts: [],
            durationMs: 25,
          };
        }
        const sid = sessionId || `s-${agentId}-${accessMode}-${++sidSeq}`;
        return { ok: true, status: 'completed', agentId, sessionId: sid, text: `ok:${sid}`, artifacts: [], durationMs: 5 };
      },
    };

    const comm = createAgentCommunication({ runtime, storage, policy });
    commRef = comm;

    // 2a. Multi-request cancel on same convId
    const pA = comm.ask({ from: 'user', to: 'codex', message: 'long-A', conversationId: 'shared-conv' });
    const pB = comm.ask({ from: 'user', to: 'codex', message: 'queued-B', conversationId: 'shared-conv' });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(comm.cancelConversation('shared-conv'), true);
    const [resA, resB] = await Promise.all([pA, pB]);
    assert.equal(abortFlags.a, true);
    assert.equal(resA.ok, false);
    assert.equal(resB.status, 'cancelled');

    // 3. Whole-coop exclusive write lock: B must not interleave between A's write and A's review!
    const [coopA, coopB] = await Promise.all([
      comm.coop({ from: 'user', writer: 'antigravity', reviewer: 'codex', prompt: 'COOP-A' }),
      comm.coop({ from: 'user', writer: 'antigravity', reviewer: 'codex', prompt: 'COOP-B' }),
    ]);
    assert.equal(coopA.passed, true);
    assert.equal(coopB.passed, true);
    assert.ok(timeline.indexOf('review-end-A') < timeline.indexOf('write-start-B'));

    // 4. Human-initiated user -> codex does NOT falsely block unrelated codex -> antigravity
    const humanRes = await comm.ask({ from: 'user', to: 'codex', message: 'human-ask-codex' });
    assert.equal(humanRes.ok, true);
    assert.equal(humanRes.text, 'desktop=true');

    // 5. Hot-reloaded role permission (workspace-write -> read-only) must isolate native session + keep participants clean
    const h1 = await comm.ask({ from: 'user', to: 'helper', message: 'step1', conversationId: 'hot-role', accessMode: 'workspace-write' });
    roleMode = 'read-only';
    const h2 = await comm.ask({ from: 'user', to: 'helper', message: 'step2', conversationId: 'hot-role', accessMode: 'workspace-write' });
    assert.notEqual(h1.sessionId, h2.sessionId);
    const convMeta = comm.getConversation('hot-role');
    assert.equal(convMeta.participants.some((p) => p.includes(':')), false);

    // 6. CLI coop exit codes: 0 for passed, 2 for needs_fix, 1 for review_failed
    const origLog = console.log;
    console.log = () => {};
    try {
      const cPass = await runCli(['coop', 'task1'], {
        clientFactory: () => ({ coop: async () => ({ ok: true, passed: true, status: 'passed', report: 'ok' }) }),
      });
      const cNeedsFix = await runCli(['coop', 'task2'], {
        clientFactory: () => ({ coop: async () => ({ ok: true, passed: false, status: 'needs_fix', report: 'fix' }) }),
      });
      const cFail = await runCli(['coop', 'task3'], {
        clientFactory: () => ({ coop: async () => ({ ok: false, passed: false, status: 'review_failed', report: 'err' }) }),
      });
      assert.equal(cPass, 0);
      assert.equal(cNeedsFix, 2);
      assert.equal(cFail, 1);
    } finally {
      console.log = origLog;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Round-3 hardening: detached write blocks next write until cleared, queued role hot-reload re-checks permission inside lock, queued coop cancel persists cancelled', async () => {
  const tmp = makeTempDir('a2a-r3-');
  try {
    const storage = createJsonlStorage({ baseDir: tmp });
    const policy = createPolicy({ maxDepth: 1, maxRounds: 2 });

    let bgFinished = false;
    let roleMode = 'workspace-write';
    let releaseFirst;
    const firstGate = new Promise((r) => { releaseFirst = r; });
    const observedRuns = [];
    let sidSeq = 0;

    const runtime = {
      listAgents: () => [
        { id: 'antigravity', provider: 'antigravity', aliases: ['antigravity'], online: true, defaultAccessMode: 'workspace-write' },
        { id: 'codex', provider: 'codex', aliases: ['codex'], online: true, defaultAccessMode: 'workspace-write' },
        { id: 'helper', provider: 'codex', isRole: true, aliases: ['helper'], online: true, defaultAccessMode: roleMode },
      ],
      getAgentStatus: (id) => runtime.listAgents().find((a) => a.id === id) || null,
      runTurn: async ({ agentId, sessionId, prompt, accessMode }) => {
        observedRuns.push({ agentId, sessionId, prompt, accessMode });
        if (prompt === 'detach-write') {
          return {
            ok: false,
            status: 'detached',
            agentId,
            sessionId: 's-det',
            text: '',
            artifacts: [],
            durationMs: 10,
            error: '底层未确认终止',
            detachGuard: {
              owner: 'codex:s-det',
              reason: '上一个写任务仍在运行',
              checkClearedFn: async () => bgFinished,
            },
          };
        }
        if (prompt === 'hold-lock-1') {
          await firstGate;
          return { ok: true, status: 'completed', agentId, sessionId: sessionId || `s-${++sidSeq}`, text: 'done-1', artifacts: [], durationMs: 10 };
        }
        return {
          ok: true,
          status: 'completed',
          agentId,
          sessionId: sessionId || `s-${++sidSeq}-${accessMode}`,
          text: prompt.includes('VERDICT') ? 'VERDICT: PASS\nOK' : `ok:${accessMode}`,
          artifacts: [],
          durationMs: 10,
        };
      },
    };

    const comm = createAgentCommunication({ runtime, storage, policy });

    // 1. Detached write blocks next write (`workspace_busy`) until checkClearedFn returns true!
    const detRes = await comm.ask({ from: 'user', to: 'codex', message: 'detach-write', accessMode: 'workspace-write' });
    assert.equal(detRes.status, 'detached');

    const blockedRes = await comm.ask({ from: 'user', to: 'codex', message: 'should-be-blocked', accessMode: 'workspace-write' });
    assert.equal(blockedRes.ok, false);
    assert.equal(blockedRes.status, 'workspace_busy');
    assert.equal(observedRuns.some((r) => r.prompt === 'should-be-blocked'), false);

    // Once background turn finishes, next write automatically unblocks and succeeds!
    bgFinished = true;
    const unblockedRes = await comm.ask({ from: 'user', to: 'codex', message: 'now-allowed', accessMode: 'workspace-write' });
    assert.equal(unblockedRes.ok, true);

    // 2. Role hot-reloaded from workspace-write -> read-only WHILE queued behind write lock must NOT reuse write session!
    const seedWrite = await comm.ask({ from: 'user', to: 'helper', message: 'seed-write', conversationId: 'hot-q', accessMode: 'workspace-write' });
    assert.equal(seedWrite.ok, true);

    const pHold = comm.ask({ from: 'user', to: 'codex', message: 'hold-lock-1', accessMode: 'workspace-write' });
    const pQueued = comm.ask({ from: 'user', to: 'helper', message: 'queued-hot-check', conversationId: 'hot-q', accessMode: 'workspace-write' });
    await new Promise((r) => setTimeout(r, 15));
    // Hot-reload role to read-only while pQueued is waiting for the write lock!
    roleMode = 'read-only';
    releaseFirst();
    const [, queuedRes] = await Promise.all([pHold, pQueued]);
    assert.equal(queuedRes.ok, true);
    assert.notEqual(queuedRes.sessionId, seedWrite.sessionId);
    const queuedRun = observedRuns.find((r) => r.prompt === 'queued-hot-check');
    assert.equal(queuedRun.accessMode, 'read-only');
    assert.equal(queuedRun.sessionId, '');

    // 3. Queued coop cancelled persists final status='cancelled' (not stuck at 'cancel_requested')
    let releaseHold2;
    const holdGate2 = new Promise((r) => { releaseHold2 = r; });
    const origRun = runtime.runTurn;
    runtime.runTurn = async (args) => {
      if (args.prompt === 'hold-lock-2') {
        await holdGate2;
        return { ok: true, status: 'completed', agentId: args.agentId, sessionId: 's-h2', text: 'ok', artifacts: [], durationMs: 5 };
      }
      return origRun(args);
    };
    const pHold2 = comm.ask({ from: 'user', to: 'codex', message: 'hold-lock-2', accessMode: 'workspace-write' });
    const pQueuedCoop = comm.coop({ from: 'user', writer: 'antigravity', reviewer: 'codex', prompt: 'cancel-queued-coop', conversationId: 'coop-cancel-persist' });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(comm.cancelConversation('coop-cancel-persist'), true);
    releaseHold2();
    const [, coopCancelled] = await Promise.all([pHold2, pQueuedCoop]);
    assert.equal(coopCancelled.status, 'cancelled');
    assert.equal(comm.getConversation('coop-cancel-persist').status, 'cancelled');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Round-4 hardening: cancelling read-only Reviewer returning detached never locks workspace permanently, and racing PASS after abort never passes', async () => {
  const tmp = makeTempDir('a2a-r4-');
  try {
    const storage = createJsonlStorage({ baseDir: tmp });
    const policy = createPolicy({ maxDepth: 1, maxRounds: 1 });
    let mode = 'detach-reviewer';

    const runtime = {
      listAgents: () => [
        { id: 'antigravity', provider: 'antigravity', aliases: ['antigravity'], online: true, defaultAccessMode: 'workspace-write' },
        { id: 'codex', provider: 'codex', aliases: ['codex'], online: true, defaultAccessMode: 'workspace-write' },
      ],
      getAgentStatus: (id) => runtime.listAgents().find((a) => a.id === id) || null,
      runTurn: async ({ agentId, prompt, signal }) => {
        if (agentId === 'codex' && prompt.includes('VERDICT')) {
          if (mode === 'detach-reviewer') {
            return {
              ok: false,
              status: 'detached',
              agentId,
              sessionId: 's-rev',
              text: '',
              artifacts: [],
              durationMs: 10,
              error: 'interrupt rejected',
            };
          }
          if (mode === 'race-pass') {
            // Simulate abort arriving right as Reviewer returns VERDICT: PASS
            await new Promise((r) => setTimeout(r, 20));
            return {
              ok: true,
              status: 'completed',
              agentId,
              sessionId: 's-rev2',
              text: 'VERDICT: PASS\nOK',
              artifacts: [],
              durationMs: 20,
            };
          }
          return { ok: true, status: 'completed', agentId, sessionId: 's-rev3', text: 'VERDICT: PASS\nOK', artifacts: [], durationMs: 5 };
        }
        return { ok: true, status: 'completed', agentId, sessionId: 's-ag', text: 'done', artifacts: [], durationMs: 5 };
      },
    };

    const comm = createAgentCommunication({ runtime, storage, policy });

    // P1-1: Reviewer detaches -> coop fails/cancels, AND workspace MUST remain writable for next task!
    const r1 = await comm.coop({ from: 'user', writer: 'antigravity', reviewer: 'codex', prompt: 'task-1' });
    assert.equal(r1.ok, false);
    assert.equal(r1.passed, false);

    mode = 'normal';
    const r2 = await comm.coop({ from: 'user', writer: 'antigravity', reviewer: 'codex', prompt: 'task-2' });
    assert.equal(r2.ok, true);
    assert.equal(r2.passed, true);

    // P1-2 (broker layer): abort during Reviewer prevents racing PASS from being accepted!
    mode = 'race-pass';
    const ac = new AbortController();
    const p3 = comm.coop({ from: 'user', writer: 'antigravity', reviewer: 'codex', prompt: 'task-3', signal: ac.signal });
    setTimeout(() => ac.abort(), 10);
    const r3 = await p3;
    assert.equal(r3.passed, false);
    assert.equal(r3.status, 'cancelled');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
