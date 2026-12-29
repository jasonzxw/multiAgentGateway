import { createAgentRuntime } from './agent-runtime.js';
import {
  createAgentCommunication,
  createJsonlStorage,
  createPolicy,
  startA2AServer,
} from '../packages/agent-communication/src/index.js';

/**
 * Thin gateway integration wiring the standalone `@multi-agent-gateway/agent-communication`
 * package with the gateway's unified Agent Runtime and local Unix Domain Socket server.
 * Never exposes a local communication broker when the Unix socket fails to bind (e.g. another
 * live gateway already owns `a2a.sock`), preventing two processes from holding separate write locks.
 */
export function initGatewayCommunication({ getConfig, log = () => {}, startServer = true } = {}) {
  const initialConfig = getConfig();
  const a2aCfg = initialConfig.a2a || {};

  const runtime = createAgentRuntime({ getConfig, log });
  const storage = createJsonlStorage({ baseDir: a2aCfg.storageDir });
  const policy = createPolicy({
    maxDepth: a2aCfg.maxDepth ?? 1,
    maxRounds: a2aCfg.maxRounds ?? 2,
    defaultAccessMode: a2aCfg.defaultAccessMode || 'read-only',
    stepTimeoutMs: (a2aCfg.stepTimeoutSeconds || 300) * 1000,
  });

  const broker = createAgentCommunication({
    runtime,
    storage,
    policy,
    workspaceKey: initialConfig.workspaceDir || 'default-workspace',
    log,
  });

  let server = null;
  let serverReady = !startServer || a2aCfg.enabled === false;
  let serverError = null;
  let readyPromise = Promise.resolve({ ok: true, communication: broker });

  if (startServer && a2aCfg.enabled !== false) {
    server = startA2AServer({
      communication: broker,
      socketPath: a2aCfg.socketPath,
      log,
    });
    readyPromise = server.ready.then(
      () => {
        serverReady = true;
        return { ok: true, communication: broker };
      },
      (err) => {
        serverReady = false;
        serverError = err;
        log('error', '[a2a] Failed to start Unix socket RPC server (disabling local A2A broker to prevent split write locks):', err?.message || String(err));
        return { ok: false, error: err, communication: null };
      },
    );
  }

  return {
    runtime,
    get communication() {
      return serverReady ? broker : null;
    },
    get serverError() {
      return serverError;
    },
    ready: readyPromise,
    server,
    socketPath: a2aCfg.socketPath,
    async stop() {
      serverReady = false;
      if (server) {
        await server.stop();
        server = null;
      }
    },
  };
}
