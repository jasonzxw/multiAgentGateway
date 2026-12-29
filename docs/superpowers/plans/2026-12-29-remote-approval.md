# Remote Approval & Async Authorization (P0 → P3) Implementation Plan

> **For agentic workers:** Native execution in `/Users/zuo/Desktop/znzmo/study/multiAgentGateway`. Run `npm test` after every stage.

**Goal:** Eliminate remote IM approval deadlocks safely across Antigravity (Sidecar + `agy acp`), Codex (`codex app-server`), and narrow two-stage Business MCP operations across Telegram, Feishu, and WeChat without ever bypassing host security boundaries.

**Architecture:** Introduce a dual-lifecycle `ApprovalBroker` (`RuntimeApprovalHandler` bound to `connectionEpoch` + `BusinessApprovalHandler` with immutable `planDigest` and `UNKNOWN` reconciliation), wire native protocol approvals from both `CodexAppServerClient` and new `AgyAcpClient` (`agy acp --stdio --sandbox`), upgrade `monitor.js` to 5-level evidence diagnostics + 4 independent timers, add a two-stage narrow Business MCP server, and enforce 5-dimensional permission intersection in `agent-runtime.js`.

**Tech Stack:** Node.js 22+ ESM, `node:test`, JSON-RPC 2.0 over stdio, JSONL persistence, `@larksuiteoapi/node-sdk`, Telegram Bot API, WeChat iLink API.

**Spec:** `/Users/zuo/.gemini/antigravity/brain/8b858e56-768e-444c-b8eb-df5bbd7e2d44/remote-approval-design.md`

## Global Constraints
- Never bypass host sandbox, simulate UI clicks, or expose generic `execute_shell` / `request_url` / `run_script` MCP tools.
- Never trust agent-writable workspace scripts as permanent allowlist entries.
- Preserve exact JSON-RPC `id` type (`number` vs `string`) on all approval responses.
- A2A (`source === 'agent'`) is strictly read-only, zero approval creation/consumption/reuse.
- Remote IM exposes Allow Once / Decline / Cancel only (never permanent Always Allow).
- WeChat approvals strictly require `message_type === 1`, exact command match, non-quoted (`!refMsgId && !quotedText`), sender/account/chat match, single-use random challenge code, TTL, and retry lockout.
- Never modify `gateway.local.json` or leak secrets in logs/cards.

## Review Focus
1. Concurrent multi-approval out-of-order clicks on same turn (preserving exact `rpcRequestId` type and matching).
2. Approval vs TTL timeout / cancel race (atomic single-winner transition).
3. Gateway restart / stdio disconnect during pending runtime approval (Fail-Closed invalidate by `connectionEpoch`, never replay).
4. Post-execution crash window (`EXECUTING` -> `UNKNOWN`, never blind retry) and `operationId` + changed `planDigest` conflict rejection.
5. WeChat quoted message (`ref_msg`) or A2A text containing valid `/y <code>` must never authorize.

---

### Task 1 (P0): Upgrade Antigravity Monitor Diagnostics & 4-Timer Tracking
- **Files:** Modify `src/monitor.js`; Create `test/monitor-diagnostics.test.js`
- **Produces:**
  - `MONITOR_STATES = { RUNNING, WAITING_APPROVAL, SUSPECTED_APPROVAL, STALLED, DISCONNECTED }`
  - `classifyPendingActivity(conversationId, brainDir)` -> `{ state, hint, evidenceLevel, likelyApproval, toolName, sensitiveFlags }`
  - `createFourTimerTracker({ approvalTimeoutMs, toolProgressTimeoutMs, heartbeatTimeoutMs, taskTimeoutMs, nowFn })` -> per-tool approval pause without masking parallel tool stall or heartbeat/task deadlines
  - Backwards-compatible `monitorConversation` emitting evidence-graded alerts + `DISCONNECTED` detection after consecutive `GetConversation` failures.

### Task 2 (P1a): Policy Engine, Redacted Summary, JSONL Store & Dual-Lifecycle `ApprovalBroker`
- **Files:** Create `src/approvals/policy.js`, `src/approvals/store.js`, `src/approvals/broker.js`, `src/approvals/index.js`; Create `test/approvals-core.test.js`
- **Produces:**
  - `evaluateApprovalPolicy(request)` -> `{ decision: 'auto_allow' | 'auto_deny' | 'ask_human', riskLevel, reason, warnings }`
  - `redactSensitiveText(text)` -> `{ text, redactedCount }`
  - `formatApprovalSummary(record, { channel })` -> deterministic structured redacted summary + separate model-reason disclaimer + channel action hint (`/y <code>`, `/n <code>`, `/c <code>`)
  - `createApprovalStore({ filePath })` -> JSONL append-only audit + in-memory index + atomic CAS status transitions + startup recovery (invalidates stale `runtime` pending records as `DISCONNECTED_EXPIRED`, converts in-flight `business` `EXECUTING` records to `UNKNOWN`)
  - `createApprovalBroker({ store, policy, defaultTtlMs, maxAttempts, nowFn, log })`:
    - `requestRuntimeApproval(req, { sendPromptFn, onResolved })` -> Promise resolving to `{ decision, record }`
    - `resolveByIdOrCode({ approvalId, code, decision, actor })` -> atomic single-winner verification (owner, channel, chatKey, source !== 'agent', !isQuoted, attempts cap, TTL, `connectionEpoch` match)
    - `invalidateConnectionEpoch(runtimeInstanceId, connectionEpoch, reason)`
    - `cancelForTask(taskKey, reason)`
    - `listPending({ ownerUserId, channel, chatKey })`
    - `prepareBusinessOperation(spec, context)` -> immutable `planDigest`, conflict detection (`operationId` same + `planDigest` changed -> reject), idempotent reuse when identical, returns immediately with `PENDING_APPROVAL`
    - `getBusinessOperation(operationId)`
    - `executeApprovedBusinessOperation(approvalId, { executor, verifyVersionFn })` -> `APPROVED -> EXECUTING -> SUCCEEDED | FAILED | UNKNOWN`

### Task 3 (P1b): Codex Protocol Approval + IM Channels (TG / Feishu / WeChat) & Dispatcher Commands
- **Files:** Modify `src/agents.js`, `src/config.js`, `src/message.js`, `src/dispatcher.js`, `src/channels/telegram.js`, `src/channels/feishu.js`, `src/channels/weixin.js`, `src/index.js`; Create `test/codex-approvals.test.js`, `test/im-approvals.test.js`
- **Changes:**
  - `CodexAppServerClient`: dynamic `approvalPolicy` (default `'on-request'` for human writable sessions, forced `'never'` + `read-only` + deny server requests for A2A/read-only), `connectionEpoch`, `pendingServerRequests` Map, handlers for `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `item/permissions/requestApproval`, `execCommandApproval`, `applyPatchApproval`, Fail-Closed on unknown methods & delivery failure & disconnect, `serverRequest/resolved` cleanup.
  - `parseUserCommand`: add `/y <code>`, `/approve <code>`, `/n <code>`, `/reject <code>`, `/c <code>`, `/cancel <code>`, `/approvals` (strict full-message match only).
  - `telegram.js`: out-of-band `apr:<approvalId>:allow|deny|cancel` inline keyboard buttons (`TELEGRAM_APPROVAL_BUTTONS`) physically separate from `TELEGRAM_QUICK_BUTTONS`; callback routes directly to `approvalBroker` bypassing coalescer.
  - `feishu.js`: interactive approval card builder + `card.action.trigger` WSClient callback registration + private DM `/y <code>` fallback.
  - `weixin.js`: pass `isQuoted: Boolean(quoteInfo.refMsgId || quoteInfo.quotedText)` and `isDirectUserMessage: true` to dispatcher so quoted/forwarded text can never trigger approval; full `/y <code>`, `/n <code>`, `/c <code>`, `/approvals` support.
  - `dispatcher.js`: handle `approval_action` and `list_approvals` immediately (never forwarded to LLM), wire `approvalBroker` + `sendApprovalPromptFn` into Codex/ACP runs, and call `approvalBroker.cancelForTask` on `/stop`.

### Task 4 (P2): Antigravity `agy acp` Client (`src/acp.js`) + Two-Stage Narrow Business MCP (`src/approvals/business-mcp.js`)
- **Files:** Create `src/acp.js`, `src/approvals/business-mcp.js`; Modify `src/agents.js`, `src/agent-runtime.js`, `src/config.js`, `config.example.json`; Create `test/acp-client.test.js`, `test/business-mcp.test.js`
- **Changes:**
  - `AgyAcpClient`: persistent `agy acp --stdio --sandbox` JSON-RPC 2.0 client supporting `initialize`, `session/new`, `session/load`/`session/resume`, `session/set_mode`, `session/prompt`, `session/cancel`, `session/close`, `session/update` (`agent_message_chunk`, `tool_call`, `tool_call_update`), and `session/request_permission` (preserving exact string/number `id`, replying `{ outcome: { outcome: 'selected', optionId } }` or `{ outcome: { outcome: 'cancelled' } }`) wired to `ApprovalBroker`.
  - Register built-in `acp` provider (`aliases: ['acp', 'agy-acp', 'antigravity-acp']`, auto-detecting `~/.local/bin/agy`) alongside existing `antigravity` Sidecar.
  - `createBusinessMcpHandler({ broker, registry, callerContextResolver })`: exposes `prepare_operation` and `get_operation_status` + built-in narrow read-only tools (`get_gateway_health`, `get_pending_approvals_summary`) and pluggable validated action registry (`schema`, `riskLevel`, `execute`, `reconcile`). Strictly forbids `approve_operation`, generic shell/URL tools, and `--as-user` auto-resume injection.

### Task 5 (P3): Five-Dimensional Permission Intersection Router + 11 Fault-Injection Acceptance Tests
- **Files:** Modify `src/agent-runtime.js`, `README.md`; Create `test/approvals-faults.test.js`
- **Changes:**
  - `computeEffectivePermissions({ sourcePermissions, userGrant, taskCeiling, runtimeCapabilities, toolPolicy })` enforcing intersection semantics: A2A stays read-only across all runtimes, denied host actions never auto-retry on another runtime, runtime switch never inherits prior connection approvals, `UNKNOWN` never auto-migrates/replays.
  - Implement all 11 reviewer-mandated fault-injection tests in `test/approvals-faults.test.js` and run full `npm test`.
