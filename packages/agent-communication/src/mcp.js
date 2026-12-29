#!/usr/bin/env node
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { createA2AClient } from './client.js';

const SERVER_INFO = {
  name: 'multi-agent-communication',
  version: '0.1.0',
};

const PROTOCOL_VERSION = '2024-11-05';

export const MCP_TOOLS = [
  {
    name: 'list_agents',
    description:
      'List all available local AI agents and logical roles (e.g. antigravity, codex, reviewer) along with their online status and default permission mode.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'ask_agent',
    description:
      'Consult another local AI agent synchronously in read-only mode (or follow up in an existing collaboration conversationId). Never grants human authorization for deployments, MRs, or DDL.',
    inputSchema: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          description: 'Target agent ID or logical role (e.g. "codex", "antigravity", "reviewer").',
        },
        message: {
          type: 'string',
          description: 'Question, code review request, or context to send to the target agent.',
        },
        conversationId: {
          type: 'string',
          description: 'Optional existing collaboration conversationId to continue multi-turn discussion.',
        },
        taskId: {
          type: 'string',
          description: 'Optional shared task ID (e.g. under .agents/tasks/<taskId>/).',
        },
        timeoutSeconds: {
          type: 'number',
          description: 'Optional timeout in seconds (default 300).',
        },
      },
      required: ['to', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'discuss_agents',
    description:
      'Run a read-only multi-agent comparison (mode="compare") or bounded multi-round discussion (mode="discuss", default 2 rounds) across 2+ local agents.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['compare', 'discuss'],
          description: '"compare" queries agents concurrently; "discuss" runs bounded sequential rounds with synthesis.',
        },
        participants: {
          type: 'array',
          items: { type: 'string' },
          description: 'Agent IDs or roles to include (e.g. ["antigravity", "codex"]).',
        },
        topic: {
          type: 'string',
          description: 'Question or topic for comparison/discussion.',
        },
        maxRounds: {
          type: 'number',
          description: 'Maximum discussion rounds for mode="discuss" (default 2).',
        },
        taskId: {
          type: 'string',
          description: 'Optional shared task ID.',
        },
      },
      required: ['topic'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_conversation',
    description:
      'Inspect a specific agent collaboration conversation by conversationId, or list recent collaborations when conversationId is omitted.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: {
          type: 'string',
          description: 'Optional collaboration conversationId to inspect.',
        },
        limit: {
          type: 'number',
          description: 'Max recent conversations to list when conversationId is omitted (default 10).',
        },
        taskId: {
          type: 'string',
          description: 'Optional filter by taskId.',
        },
      },
      additionalProperties: false,
    },
  },
];

/**
 * Create a JSON-RPC 2.0 MCP message handler backed by an A2A client (for unit tests and stdio server).
 */
export function createMcpHandler({
  client,
  callerAgent = process.env.MAG_CALLER_AGENT || 'mcp-client',
} = {}) {
  async function handleToolCall(name, args = {}) {
    if (name === 'list_agents') {
      const agents = await client.listAgents();
      return {
        content: [{ type: 'text', text: JSON.stringify(agents, null, 2) }],
      };
    }

    if (name === 'ask_agent') {
      const to = String(args.to || '').trim();
      const message = String(args.message || '').trim();
      if (!to || !message) {
        return { isError: true, content: [{ type: 'text', text: 'Missing required arguments: to, message' }] };
      }
      const res = await client.ask({
        from: callerAgent,
        to,
        message,
        conversationId: args.conversationId || '',
        taskId: args.taskId || '',
        accessMode: 'read-only',
        timeoutMs: args.timeoutSeconds ? Number(args.timeoutSeconds) * 1000 : undefined,
      });
      if (!res?.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: `ask_agent failed (${res?.status || 'error'}): ${res?.error || 'unknown error'}` }],
        };
      }
      return {
        content: [
          {
            type: 'text',
            text: `[agent=${res.agentId} | conversationId=${res.conversationId} | durationMs=${res.durationMs || 0}]\n\n${res.text}`,
          },
        ],
      };
    }

    if (name === 'discuss_agents') {
      const mode = args.mode === 'discuss' ? 'discuss' : 'compare';
      const participants = Array.isArray(args.participants) && args.participants.length > 0
        ? args.participants
        : ['antigravity', 'codex'];
      const topic = String(args.topic || '').trim();
      if (!topic) {
        return { isError: true, content: [{ type: 'text', text: 'Missing required argument: topic' }] };
      }
      const res =
        mode === 'discuss'
          ? await client.discuss({
              from: callerAgent,
              participants,
              topic,
              maxRounds: args.maxRounds ? Number(args.maxRounds) : undefined,
              taskId: args.taskId || '',
            })
          : await client.compare({
              from: callerAgent,
              targets: participants,
              prompt: topic,
              taskId: args.taskId || '',
            });
      if (!res?.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: `discuss_agents failed: ${res?.error || res?.status || 'unknown error'}` }],
        };
      }
      return {
        content: [{ type: 'text', text: res.report || JSON.stringify(res, null, 2) }],
      };
    }

    if (name === 'get_conversation') {
      if (args.conversationId) {
        const conv = await client.getConversation(String(args.conversationId));
        if (!conv) {
          return { isError: true, content: [{ type: 'text', text: `Conversation not found: ${args.conversationId}` }] };
        }
        return { content: [{ type: 'text', text: JSON.stringify(conv, null, 2) }] };
      }
      const list = await client.listConversations({
        limit: args.limit ? Number(args.limit) : 10,
        taskId: args.taskId || '',
      });
      return { content: [{ type: 'text', text: JSON.stringify(list, null, 2) }] };
    }

    return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
  }

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const { id, method, params } = msg;

    // JSON-RPC notifications have no id and expect no response.
    if (id === undefined || id === null) {
      return null;
    }

    try {
      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        };
      }
      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }
      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
      }
      if (method === 'tools/call') {
        const toolResult = await handleToolCall(params?.name, params?.arguments || {});
        return { jsonrpc: '2.0', id, result: toolResult };
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: err?.message || String(err) },
      };
    }
  };
}

export function startStdioMcpServer({
  socketPath = process.env.MAG_A2A_SOCKET_PATH,
  callerAgent = process.env.MAG_CALLER_AGENT || 'mcp-client',
  input = process.stdin,
  output = process.stdout,
} = {}) {
  const client = createA2AClient({ socketPath });
  const handleMessage = createMcpHandler({ client, callerAgent });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    const response = await handleMessage(parsed);
    if (response) {
      output.write(`${JSON.stringify(response)}\n`);
    }
  });

  return { rl, client };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startStdioMcpServer();
}
