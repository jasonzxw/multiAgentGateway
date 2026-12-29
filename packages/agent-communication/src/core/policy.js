import crypto from 'node:crypto';

/**
 * Hard safety guardrails for Agent-to-Agent communication:
 * - Recursion depth cap (`maxDepth`, strict `effectiveDepth >= maxDepth` enforcement)
 * - Server-side active call-graph tracking so cross-process MCP calls cannot bypass depth/cycle checks
 * - Canonical provider/alias resolution before cycle & self-call detection
 * - Bounded rounds cap (`maxRounds`, strictly clamped to `maxRounds`)
 * - Single-writer workspace mutual exclusion + pre/post-lock cancellation checks
 * - Per-native-session serial execution lock + pre/post-lock cancellation checks
 */
export function createPolicy({
  maxDepth = 1,
  maxRounds = 2,
  defaultAccessMode = 'read-only',
  stepTimeoutMs = 300_000,
} = {}) {
  const sessionChains = new Map();
  const writeChains = new Map();
  const activeHops = new Map();
  const workspaceTaints = new Map();

  function normalizeCallStack(callStack = [], canonicalize = (x) => x) {
    return Array.isArray(callStack)
      ? callStack
          .map((item) => canonicalize(String(item || '').trim().toLowerCase()))
          .filter(Boolean)
      : [];
  }

  /**
   * Register an in-flight Agent-initiated A2A hop so nested cross-process MCP requests from the callee
   * inherit the server-trusted call chain and depth automatically.
   * Human-initiated calls (`user`/`cli`/`hub`) are NOT registered as recursive agent parents so an
   * unrelated desktop agent session is never falsely blocked while a human uses `/ask`.
   */
  function enterActiveHop({ fromCanonical, toCanonical, depth, callStack }) {
    if (!fromCanonical || ['user', 'cli', 'mcp-client', 'hub'].includes(fromCanonical)) {
      return () => {};
    }
    const hopId = `hop_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    activeHops.set(hopId, {
      hopId,
      fromCanonical,
      toCanonical,
      depth: Number(depth) || 1,
      callStack: Array.isArray(callStack) ? [...callStack] : [],
      startedAt: Date.now(),
    });
    return () => {
      activeHops.delete(hopId);
    };
  }

  function findParentActiveHop(callerCanonical) {
    if (!callerCanonical || ['user', 'cli', 'mcp-client', 'hub'].includes(callerCanonical)) {
      return null;
    }
    let best = null;
    for (const hop of activeHops.values()) {
      if (hop.toCanonical === callerCanonical) {
        if (!best || hop.depth > best.depth) {
          best = hop;
        }
      }
    }
    return best;
  }

  function validateHop({
    from = '',
    to = '',
    depth = 0,
    callStack = [],
    allowSameAgent = false,
    resolveCanonicalAgent = (name) => String(name || '').trim().toLowerCase(),
  }) {
    const fromNorm = String(from || '').trim().toLowerCase();
    const toNorm = String(to || '').trim().toLowerCase();
    if (!toNorm) {
      return { ok: false, reason: '缺少目标 Agent（to）' };
    }

    const fromCanonical = resolveCanonicalAgent(fromNorm) || fromNorm;
    const toCanonical = resolveCanonicalAgent(toNorm) || toNorm;

    if (!allowSameAgent && fromCanonical && fromCanonical === toCanonical) {
      return { ok: false, reason: `禁止自调用（${fromNorm} -> ${toNorm}，同底层引擎 ${toCanonical}）` };
    }

    // Inherit server-side active hop context if caller is currently executing inside an A2A hop
    const parentHop = findParentActiveHop(fromCanonical);
    const effectiveDepth = parentHop ? Math.max(Number(depth) || 0, parentHop.depth) : Number(depth) || 0;
    const mergedStack = normalizeCallStack(
      [...(parentHop?.callStack || []), ...callStack, ...(parentHop?.fromCanonical ? [parentHop.fromCanonical] : [])],
      resolveCanonicalAgent,
    );
    const dedupStack = Array.from(new Set(mergedStack));

    if (effectiveDepth >= maxDepth) {
      return {
        ok: false,
        reason: `已达到最大协作调用深度限制（depth=${effectiveDepth} >= maxDepth=${maxDepth}），已拦截以防死循环`,
      };
    }

    if (dedupStack.includes(toCanonical)) {
      return {
        ok: false,
        reason: `检测到循环调用链（${[...dedupStack, fromCanonical, toCanonical].filter(Boolean).join(' -> ')}），已拦截以防死锁`,
      };
    }

    const nextCallStack =
      fromCanonical && !['user', 'cli', 'mcp-client', 'hub'].includes(fromCanonical) && !dedupStack.includes(fromCanonical)
        ? [...dedupStack, fromCanonical]
        : dedupStack;

    return {
      ok: true,
      fromCanonical,
      toCanonical,
      nextDepth: effectiveDepth + 1,
      nextCallStack,
    };
  }

  function clampRounds(requested) {
    const n = Number(requested);
    if (!Number.isFinite(n) || n < 1) return maxRounds;
    return Math.min(Math.floor(n), maxRounds);
  }

  function resolveAccessMode(requested, source = 'agent') {
    const clean = String(requested || '').trim().toLowerCase();
    if (clean === 'workspace-write' || clean === 'write') return 'workspace-write';
    if (clean === 'read-only' || clean === 'readonly') return 'read-only';
    return source === 'agent' ? defaultAccessMode : 'read-only';
  }

  function makeCancelledResult() {
    return {
      ok: false,
      status: 'cancelled',
      text: '',
      artifacts: [],
      durationMs: 0,
      error: '任务在排队等待锁期间已被取消',
    };
  }

  function runWithChain(map, key, taskFn, signal = null) {
    if (signal?.aborted) {
      return Promise.resolve(makeCancelledResult());
    }
    const prev = map.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(() => {
      if (signal?.aborted) {
        return makeCancelledResult();
      }
      return taskFn();
    });
    const tracked = next
      .catch(() => {})
      .finally(() => {
        if (map.get(key) === tracked) {
          map.delete(key);
        }
      });
    map.set(key, tracked);
    return next;
  }

  function markWriteDetached(workspaceKey, guard = {}) {
    const key = String(workspaceKey || 'default-workspace');
    workspaceTaints.set(key, {
      owner: String(guard.owner || 'unknown'),
      reason:
        guard.reason ||
        '工作区写锁保护：上一个写任务已停止监听但底层尚未确认结束，禁止并发写入。',
      checkClearedFn: typeof guard.checkClearedFn === 'function' ? guard.checkClearedFn : null,
      createdAt: Date.now(),
    });
  }

  function clearWriteDetached(workspaceKey) {
    workspaceTaints.delete(String(workspaceKey || 'default-workspace'));
  }

  async function checkWriteGuard(workspaceKey) {
    const key = String(workspaceKey || 'default-workspace');
    const taint = workspaceTaints.get(key);
    if (!taint) return { blocked: false };
    if (taint.checkClearedFn) {
      try {
        const cleared = await taint.checkClearedFn();
        if (cleared) {
          workspaceTaints.delete(key);
          return { blocked: false };
        }
      } catch {
        // Keep guard active if probe fails
      }
    }
    return { blocked: true, owner: taint.owner, reason: taint.reason };
  }

  function withSessionLock(sessionKey, taskFn, signal = null) {
    if (signal?.aborted) return Promise.resolve(makeCancelledResult());
    if (!sessionKey) return taskFn();
    return runWithChain(sessionChains, String(sessionKey), taskFn, signal);
  }

  function withWriteLock(workspaceKey, accessMode, taskFn, signal = null) {
    if (signal?.aborted) return Promise.resolve(makeCancelledResult());
    if (accessMode !== 'workspace-write') {
      return taskFn();
    }
    const key = String(workspaceKey || 'default-workspace');
    return runWithChain(
      writeChains,
      key,
      async () => {
        if (signal?.aborted) return makeCancelledResult();
        const guard = await checkWriteGuard(key);
        if (guard.blocked) {
          return {
            ok: false,
            status: 'workspace_busy',
            text: '',
            artifacts: [],
            durationMs: 0,
            error: guard.reason,
          };
        }
        const res = await taskFn();
        if (res && res.detachGuard) {
          markWriteDetached(key, res.detachGuard);
        }
        return res;
      },
      signal,
    );
  }

  return {
    maxDepth,
    maxRounds,
    defaultAccessMode,
    stepTimeoutMs,
    validateHop,
    enterActiveHop,
    clampRounds,
    resolveAccessMode,
    markWriteDetached,
    clearWriteDetached,
    checkWriteGuard,
    withSessionLock,
    withWriteLock,
  };
}
