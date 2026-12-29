#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { createA2AClient } from './client.js';

function parseBoolFlag(val) {
  if (val === undefined || val === null || val === false) return false;
  if (val === true) return true;
  const clean = String(val).trim().toLowerCase();
  if (['0', 'false', 'no', 'off', ''].includes(clean)) return false;
  return true;
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function printHelp() {
  console.log(
    [
      'mag - Multi-Agent Communication CLI',
      '',
      'Usage:',
      '  mag agents                                      查看在线本地 Agent 与逻辑角色',
      '  mag ask <agent> <message> [--conv <id>] [--from <agent>] [--write] [--task <id>] [--json]',
      '  mag compare <a1,a2> <prompt> [--task <id>] [--json]',
      '  mag discuss <a1,a2> <topic> [--rounds 2] [--moderator <agent>] [--task <id>] [--json]',
      '  mag coop <prompt> [--writer antigravity] [--reviewer codex] [--rounds 2] [--task <id>] [--json]',
      '  mag history [conversationId] [--limit 10] [--json]',
      '  mag cancel <conversationId>',
    ].join('\n'),
  );
}

export async function runCli(argv = process.argv.slice(2), { clientFactory = createA2AClient } = {}) {
  const { positionals, flags } = parseArgs(argv);
  const sub = positionals[0] || '';
  if (!sub || sub === 'help' || sub === '--help' || flags.help) {
    printHelp();
    return 0;
  }

  const client = clientFactory({
    socketPath: typeof flags.socket === 'string' ? flags.socket : undefined,
  });
  const asJson = parseBoolFlag(flags.json);
  const fromAgent = String(flags.from || process.env.MAG_CALLER_AGENT || 'cli').trim();

  if (sub === 'agents') {
    const agents = await client.listAgents();
    if (asJson) {
      console.log(JSON.stringify(agents, null, 2));
      return 0;
    }
    for (const a of agents) {
      const status = a.online ? 'ONLINE' : 'OFFLINE';
      const roleTag = a.isRole ? ` [role->${a.provider}]` : '';
      console.log(`- ${a.id}${roleTag} | ${status} | ${a.defaultAccessMode} | ${a.label}`);
    }
    return 0;
  }

  if (sub === 'ask') {
    const to = positionals[1];
    const message = positionals.slice(2).join(' ').trim();
    if (!to || !message) {
      console.error('Usage: mag ask <agent> <message>');
      return 1;
    }
    const res = await client.ask({
      from: fromAgent,
      to,
      message,
      conversationId: typeof flags.conv === 'string' ? flags.conv : '',
      taskId: typeof flags.task === 'string' ? flags.task : '',
      accessMode: parseBoolFlag(flags.write) ? 'workspace-write' : 'read-only',
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.ok) {
      console.log(`[${res.agentId} | conv=${res.conversationId}]\n${res.text}`);
    } else {
      console.error(`❌ ask 失败：${res.error || res.status}`);
    }
    return res.ok ? 0 : 1;
  }

  if (sub === 'compare') {
    const targets = String(positionals[1] || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const prompt = positionals.slice(2).join(' ').trim();
    if (targets.length === 0 || !prompt) {
      console.error('Usage: mag compare <agent1,agent2> <prompt>');
      return 1;
    }
    const res = await client.compare({
      from: fromAgent,
      targets,
      prompt,
      taskId: typeof flags.task === 'string' ? flags.task : '',
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(res.report || res.error || '');
    }
    return res.ok ? 0 : 1;
  }

  if (sub === 'discuss') {
    const participants = String(positionals[1] || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const topic = positionals.slice(2).join(' ').trim();
    if (participants.length < 2 || !topic) {
      console.error('Usage: mag discuss <agent1,agent2> <topic>');
      return 1;
    }
    const res = await client.discuss({
      from: fromAgent,
      participants,
      topic,
      maxRounds: flags.rounds ? Number(flags.rounds) : undefined,
      moderator: typeof flags.moderator === 'string' ? flags.moderator : '',
      taskId: typeof flags.task === 'string' ? flags.task : '',
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(res.report || res.error || '');
    }
    return res.ok ? 0 : 1;
  }

  if (sub === 'coop') {
    const prompt = positionals.slice(1).join(' ').trim();
    if (!prompt) {
      console.error('Usage: mag coop <prompt> [--writer antigravity] [--reviewer codex]');
      return 1;
    }
    const res = await client.coop({
      from: fromAgent,
      writer: typeof flags.writer === 'string' ? flags.writer : 'antigravity',
      reviewer: typeof flags.reviewer === 'string' ? flags.reviewer : 'codex',
      prompt,
      maxRounds: flags.rounds ? Number(flags.rounds) : undefined,
      taskId: typeof flags.task === 'string' ? flags.task : '',
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(res.report || res.error || '');
    }
    if (res.status === 'passed') return 0;
    if (res.status === 'needs_fix') return 2;
    return 1;
  }

  if (sub === 'history') {
    const convId = positionals[1];
    if (convId) {
      const conv = await client.getConversation(convId);
      if (!conv) {
        console.error(`未找到协作记录：${convId}`);
        return 1;
      }
      if (asJson) {
        console.log(JSON.stringify(conv, null, 2));
      } else {
        console.log(`Conversation ${conv.id} (${conv.mode} | ${conv.status} | participants=${(conv.participants || []).join(',')})`);
        for (const msg of conv.messages || []) {
          console.log(`  [${msg.round}] ${msg.from?.agent} -> ${msg.to?.agent} (${msg.type}): ${String(msg.content || '').slice(0, 200)}`);
        }
      }
      return 0;
    }
    const list = await client.listConversations({
      limit: flags.limit ? Number(flags.limit) : 10,
      taskId: typeof flags.task === 'string' ? flags.task : '',
    });
    if (asJson) {
      console.log(JSON.stringify(list, null, 2));
    } else if (list.length === 0) {
      console.log('暂无 Agent 协作记录。');
    } else {
      for (const item of list) {
        console.log(`- ${item.id} | ${item.mode} | ${item.status} | ${(item.participants || []).join(',')} | ${item.topic}`);
      }
    }
    return 0;
  }

  if (sub === 'cancel') {
    const convId = positionals[1];
    if (!convId) {
      console.error('Usage: mag cancel <conversationId>');
      return 1;
    }
    const res = await client.cancelConversation(convId);
    console.log(asJson ? JSON.stringify(res) : res.cancelled ? `已取消 ${convId}` : `未找到运行中的协作 ${convId}`);
    return 0;
  }

  console.error(`未知命令：${sub}`);
  printHelp();
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err?.message || String(err));
      process.exit(1);
    },
  );
}
