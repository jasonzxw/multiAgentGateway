import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../config.js';

export const APPROVAL_STATUS = Object.freeze({
  PREPARED: 'PREPARED',
  PENDING_APPROVAL: 'PENDING_APPROVAL',
  APPROVED: 'APPROVED',
  DENIED: 'DENIED',
  CANCELLED: 'CANCELLED',
  EXPIRED: 'EXPIRED',
  DISCONNECTED_EXPIRED: 'DISCONNECTED_EXPIRED',
  LOCKED_OUT: 'LOCKED_OUT',
  DELIVERY_FAILED: 'DELIVERY_FAILED',
  AUTO_ALLOWED: 'AUTO_ALLOWED',
  AUTO_DENIED: 'AUTO_DENIED',
  EXECUTING: 'EXECUTING',
  SUCCEEDED: 'SUCCEEDED',
  FAILED: 'FAILED',
  UNKNOWN: 'UNKNOWN',
});

export const TERMINAL_APPROVAL_STATUSES = new Set([
  APPROVAL_STATUS.DENIED,
  APPROVAL_STATUS.CANCELLED,
  APPROVAL_STATUS.EXPIRED,
  APPROVAL_STATUS.DISCONNECTED_EXPIRED,
  APPROVAL_STATUS.LOCKED_OUT,
  APPROVAL_STATUS.DELIVERY_FAILED,
  APPROVAL_STATUS.AUTO_ALLOWED,
  APPROVAL_STATUS.AUTO_DENIED,
  APPROVAL_STATUS.SUCCEEDED,
  APPROVAL_STATUS.FAILED,
]);

export const DEFAULT_APPROVALS_LOG_PATH = path.join(DATA_DIR, 'approvals.jsonl');

function appendJsonLine(filePath, eventObj) {
  if (!filePath) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.appendFileSync(filePath, `${JSON.stringify(eventObj)}\n`, { encoding: 'utf8', mode: 0o600 });
}

/**
 * Append-only JSONL approval audit store with in-memory atomic CAS transitions
 * and Fail-Closed crash recovery:
 * - Any pending `runtime` approval from a previous gateway process is invalidated (`DISCONNECTED_EXPIRED`)
 * - Any `business` operation left in `EXECUTING` across a crash transitions to `UNKNOWN` (never auto-retried)
 */
export function createApprovalStore({
  filePath = DEFAULT_APPROVALS_LOG_PATH,
  nowFn = () => Date.now(),
  persist = true,
} = {}) {
  const records = new Map();
  const byCode = new Map();
  const byOperationId = new Map();

  function indexRecord(rec) {
    records.set(rec.approvalId, rec);
    if (rec.challengeCode) {
      byCode.set(String(rec.challengeCode).toUpperCase(), rec.approvalId);
    }
    if (rec.operationId) {
      byOperationId.set(rec.operationId, rec.approvalId);
    }
  }

  function loadAndRecover() {
    if (!persist || !filePath || !fs.existsSync(filePath)) return;
    const raw = fs.readFileSync(filePath, 'utf8');
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let evt;
      try {
        evt = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (evt.event === 'create' && evt.record?.approvalId) {
        indexRecord({ ...evt.record });
      } else if (evt.event === 'transition' && evt.approvalId && records.has(evt.approvalId)) {
        const cur = records.get(evt.approvalId);
        const updated = { ...cur, ...(evt.patch || {}), updatedAt: evt.at || cur.updatedAt };
        indexRecord(updated);
      }
    }

    // Fail-Closed startup recovery
    const now = nowFn();
    for (const rec of records.values()) {
      if (rec.kind === 'runtime' && rec.status === APPROVAL_STATUS.PENDING_APPROVAL) {
        const patch = {
          status: APPROVAL_STATUS.DISCONNECTED_EXPIRED,
          resolutionReason: 'gateway_restarted_fail_closed',
          resolvedAt: now,
        };
        indexRecord({ ...rec, ...patch, updatedAt: now });
        if (persist) {
          appendJsonLine(filePath, {
            event: 'transition',
            approvalId: rec.approvalId,
            from: APPROVAL_STATUS.PENDING_APPROVAL,
            to: patch.status,
            patch,
            at: now,
          });
        }
      } else if (rec.kind === 'business' && rec.status === APPROVAL_STATUS.EXECUTING) {
        const patch = {
          status: APPROVAL_STATUS.UNKNOWN,
          resolutionReason: 'gateway_crashed_during_execution',
          updatedAt: now,
        };
        indexRecord({ ...rec, ...patch });
        if (persist) {
          appendJsonLine(filePath, {
            event: 'transition',
            approvalId: rec.approvalId,
            from: APPROVAL_STATUS.EXECUTING,
            to: patch.status,
            patch,
            at: now,
          });
        }
      } else if (
        rec.status === APPROVAL_STATUS.PENDING_APPROVAL &&
        rec.expiresAt &&
        rec.expiresAt <= now
      ) {
        const patch = {
          status: APPROVAL_STATUS.EXPIRED,
          resolutionReason: 'expired_on_recovery',
          resolvedAt: now,
        };
        indexRecord({ ...rec, ...patch, updatedAt: now });
        if (persist) {
          appendJsonLine(filePath, {
            event: 'transition',
            approvalId: rec.approvalId,
            from: APPROVAL_STATUS.PENDING_APPROVAL,
            to: patch.status,
            patch,
            at: now,
          });
        }
      }
    }
  }

  loadAndRecover();

  function create(record) {
    const now = nowFn();
    const rec = {
      failedAttempts: 0,
      createdAt: now,
      updatedAt: now,
      ...record,
    };
    indexRecord(rec);
    if (persist) {
      appendJsonLine(filePath, { event: 'create', record: rec, at: now });
    }
    return { ...rec };
  }

  function get(approvalId) {
    const rec = records.get(String(approvalId || '').trim());
    return rec ? { ...rec } : null;
  }

  function findByCode(code) {
    const id = byCode.get(String(code || '').trim().toUpperCase());
    return id ? get(id) : null;
  }

  function findByOperationId(operationId) {
    const id = byOperationId.get(String(operationId || '').trim());
    return id ? get(id) : null;
  }

  function list(filter = {}) {
    const out = [];
    for (const rec of records.values()) {
      if (filter.status && rec.status !== filter.status) continue;
      if (filter.kind && rec.kind !== filter.kind) continue;
      if (filter.ownerUserId && rec.ownerUserId !== filter.ownerUserId) continue;
      if (filter.channel && rec.channel !== filter.channel) continue;
      if (filter.chatKey && rec.chatKey !== filter.chatKey) continue;
      if (filter.taskKey && rec.taskKey !== filter.taskKey) continue;
      if (filter.runtimeInstanceId && rec.runtimeInstanceId !== filter.runtimeInstanceId) continue;
      if (
        filter.connectionEpoch !== undefined &&
        rec.connectionEpoch !== filter.connectionEpoch
      ) {
        continue;
      }
      out.push({ ...rec });
    }
    out.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    return out;
  }

  /**
   * Atomic compare-and-swap transition ensuring only ONE winner among approve/deny/expire/cancel/disconnect.
   */
  function transition(approvalId, expectedStatuses, patch = {}) {
    const id = String(approvalId || '').trim();
    const cur = records.get(id);
    if (!cur) {
      return { ok: false, reason: 'not_found', currentStatus: '', record: null };
    }
    const allowed = Array.isArray(expectedStatuses) ? expectedStatuses : [expectedStatuses];
    if (!allowed.includes(cur.status)) {
      return {
        ok: false,
        reason: 'status_conflict',
        currentStatus: cur.status,
        record: { ...cur },
      };
    }
    const now = nowFn();
    const nextPatch = { ...patch, updatedAt: now };
    const updated = { ...cur, ...nextPatch };
    indexRecord(updated);
    if (persist) {
      appendJsonLine(filePath, {
        event: 'transition',
        approvalId: id,
        from: cur.status,
        to: updated.status,
        patch: nextPatch,
        at: now,
      });
    }
    return { ok: true, previousStatus: cur.status, record: { ...updated } };
  }

  function incrementFailedAttempts(approvalId, maxAttempts = 3) {
    const id = String(approvalId || '').trim();
    const cur = records.get(id);
    if (!cur || cur.status !== APPROVAL_STATUS.PENDING_APPROVAL) {
      return { locked: false, attempts: cur?.failedAttempts || 0, record: cur ? { ...cur } : null };
    }
    const nextAttempts = (cur.failedAttempts || 0) + 1;
    const locked = nextAttempts >= maxAttempts;
    const patch = locked
      ? {
          failedAttempts: nextAttempts,
          status: APPROVAL_STATUS.LOCKED_OUT,
          resolutionReason: 'max_failed_attempts_exceeded',
          resolvedAt: nowFn(),
        }
      : { failedAttempts: nextAttempts };
    const res = transition(id, APPROVAL_STATUS.PENDING_APPROVAL, patch);
    return { locked, attempts: nextAttempts, record: res.record };
  }

  return {
    filePath,
    create,
    get,
    findByCode,
    findByOperationId,
    list,
    transition,
    incrementFailedAttempts,
  };
}
