#!/usr/bin/env node
import fs from 'node:fs';
import { loadConfig } from '../src/config.js';
import { resolveAntigravityRuntime } from '../src/runtime.js';
import { isFeishuConfigured } from '../src/channels/feishu.js';
import { isTelegramConfigured } from '../src/channels/telegram.js';
import { getActiveWeixinAccounts } from '../src/channels/weixin.js';

const config = loadConfig();
const rt = resolveAntigravityRuntime({
  lsAddress: config.lsAddress,
  csrfToken: config.csrfToken,
  runtimePath: config.antigravityRuntimePath,
});

console.log('=== Multi-Agent Gateway Status ===');
console.log(`Config file: ${config.configPath} (${fs.existsSync(config.configPath) ? 'exists' : 'missing'})`);
console.log(`Workspace dir: ${config.workspaceDir}`);
console.log(`Data dir: ${config.dataDir}`);
console.log(`Channels: feishu=${isFeishuConfigured(config)}, telegram=${isTelegramConfigured(config)}, weixinAccounts=${getActiveWeixinAccounts(config).length}`);
console.log(`Default agent: ${config.agents.defaultAgent}`);
for (const agent of Object.values(config.agents.providers)) {
  console.log(`  - ${agent.id} (${agent.label}): enabled=${agent.enabled}, available=${agent.available}`);
}
console.log(`Antigravity probe (${config.antigravityRuntimePath}): ${rt.online ? `ONLINE (source=${rt.source}, pid=${rt.pid}, addr=${rt.lsAddress})` : `OFFLINE (${rt.reason})`}`);
