#!/usr/bin/env node
/**
 * Multi-account interactive QR login CLI for Tencent WeChat iLink Bot API.
 *
 * Usage:
 *   npm run login:weixin -- --name "工作号"
 *   npm run login:weixin -- --name "私人号"
 *   npm run login:weixin -- --list
 *
 * Automatically migrates legacy single-account `weixin.botToken` into `weixin.accounts`,
 * appends new accounts without overwriting existing ones, or refreshes an existing account
 * if the same `botId` or `--name` is scanned again.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import qrcodeTerminal from 'qrcode-terminal';
import { DEFAULT_CONFIG_PATH } from './config.js';
import { DEFAULT_WEIXIN_BASE_URL, callIlinkApi } from './channels/weixin.js';

export function parseArgs(argv) {
  const args = {
    name: '',
    list: false,
    baseUrl: process.env.WEIXIN_API_BASE_URL || DEFAULT_WEIXIN_BASE_URL,
    configPath: process.env.GATEWAY_CONFIG_PATH || process.env.FEISHU_CONFIG_PATH || DEFAULT_CONFIG_PATH,
    noOpen: false,
    botType: '3',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if ((flag === '--name' || flag === '-n') && i + 1 < argv.length) args.name = argv[++i].trim();
    else if (flag === '--list' || flag === '-l') args.list = true;
    else if (flag === '--base-url' && i + 1 < argv.length) args.baseUrl = argv[++i];
    else if (flag === '--config' && i + 1 < argv.length) args.configPath = argv[++i];
    else if (flag === '--bot-type' && i + 1 < argv.length) args.botType = argv[++i];
    else if (flag === '--no-open') args.noOpen = true;
  }
  return args;
}

/**
 * Pure helper: migrate legacy top-level weixin.botToken into weixin.accounts[]
 * and upsert the newly scanned account without losing other accounts.
 */
export function upsertWeixinAccount(rawConfig, { name = '', botToken, botId = '', baseUrl = DEFAULT_WEIXIN_BASE_URL, userId = '' }) {
  const cfg = rawConfig && typeof rawConfig === 'object' ? structuredClone(rawConfig) : {};
  const wx = cfg.weixin && typeof cfg.weixin === 'object' ? cfg.weixin : {};
  const accounts = Array.isArray(wx.accounts) ? [...wx.accounts] : [];

  // Migrate legacy top-level weixin.botToken into accounts[0] if present
  if (wx.botToken) {
    const legacyExists = accounts.some(
      (a) => (wx.botId && a.botId === wx.botId) || a.botToken === wx.botToken,
    );
    if (!legacyExists) {
      accounts.unshift({
        name: wx.name || '账号1',
        enabled: true,
        botToken: wx.botToken,
        botId: wx.botId || '',
        baseUrl: (wx.baseUrl || DEFAULT_WEIXIN_BASE_URL).replace(/\/+$/, ''),
        allowedUserIds: Array.isArray(wx.allowedUserIds) ? wx.allowedUserIds.map(String) : [],
      });
    }
  }

  const normalizedBaseUrl = (baseUrl || DEFAULT_WEIXIN_BASE_URL).replace(/\/+$/, '');
  const matchIdx = accounts.findIndex(
    (a) => (botId && a.botId === botId) || (name && a.name === name),
  );

  if (matchIdx >= 0) {
    const prev = accounts[matchIdx];
    const allowed = Array.isArray(prev.allowedUserIds) ? prev.allowedUserIds.map(String) : [];
    if (userId && !allowed.includes(userId)) allowed.push(userId);
    accounts[matchIdx] = {
      ...prev,
      name: name || prev.name || `账号${matchIdx + 1}`,
      enabled: true,
      botToken,
      botId: botId || prev.botId || '',
      baseUrl: normalizedBaseUrl,
      allowedUserIds: allowed,
    };
  } else {
    const finalName = name || `账号${accounts.length + 1}`;
    accounts.push({
      name: finalName,
      enabled: true,
      botToken,
      botId: botId || '',
      baseUrl: normalizedBaseUrl,
      allowedUserIds: userId ? [userId] : [],
    });
  }

  cfg.weixin = {
    enabled: true,
    accounts,
  };

  return {
    config: cfg,
    account: accounts[matchIdx >= 0 ? matchIdx : accounts.length - 1],
    action: matchIdx >= 0 ? 'updated' : 'added',
    totalAccounts: accounts.length,
  };
}

function saveWeixinCredentials(configPath, accountPayload) {
  let cfg = {};
  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8').trim();
    if (raw) cfg = JSON.parse(raw);
  }
  const result = upsertWeixinAccount(cfg, accountPayload);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(result.config, null, 2) + '\n', 'utf8');
  fs.chmodSync(configPath, 0o600);
  return result;
}

function listAccounts(configPath) {
  if (!fs.existsSync(configPath)) {
    console.log(`配置文件不存在：${configPath}`);
    return;
  }
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const wx = cfg.weixin || {};
  const accounts = Array.isArray(wx.accounts) ? wx.accounts : [];
  if (accounts.length === 0 && wx.botToken) {
    accounts.push({
      name: wx.name || 'default (单账号格式)',
      enabled: wx.enabled !== false,
      botId: wx.botId || '',
      allowedUserIds: wx.allowedUserIds || [],
    });
  }
  if (accounts.length === 0) {
    console.log('尚未绑定任何微信账号。运行 `npm run login:weixin -- --name "主号"` 添加。');
    return;
  }
  console.log(`已配置的微信 iLink 账号（共 ${accounts.length} 个）：`);
  accounts.forEach((acc, i) => {
    console.log(
      `  ${i + 1}. [${acc.enabled === false ? '停用' : '启用'}] ${acc.name || '(未命名)'} | botId=${acc.botId || '-'} | 白名单=${(acc.allowedUserIds || []).join(', ') || '(空)'}`,
    );
  });
}

function openFileOrUrl(target) {
  if (process.platform === 'darwin') {
    execFile('open', [target], () => {});
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.list) {
    listAccounts(args.configPath);
    return;
  }

  console.log(`正在向 ${args.baseUrl} 请求微信 iLink 登录二维码${args.name ? `（账号备注：${args.name}）` : ''}...`);

  const qrResp = await callIlinkApi({
    baseUrl: args.baseUrl,
    endpoint: `/ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(args.botType)}`,
    method: 'GET',
    timeoutMs: 15_000,
  });

  const qrcode = qrResp?.qrcode || '';
  const qrContent = qrResp?.qrcode_img_content || '';
  if (!qrcode || !qrContent) {
    throw new Error(`未获取到有效二维码响应: ${JSON.stringify(qrResp)}`);
  }

  console.log('');
  console.log('====================================================');
  if (/^https?:\/\//i.test(qrContent)) {
    console.log('请打开手机微信，扫描下方二维码并点击「确认」授权：\n');
    qrcodeTerminal.generate(qrContent, { small: true });
    console.log(`\n（备用链接：${qrContent}）`);
  } else {
    const b64 = qrContent.replace(/^data:image\/\w+;base64,/, '');
    const qrFile = path.join(os.tmpdir(), `antigravity-weixin-qr-${Date.now()}.png`);
    fs.writeFileSync(qrFile, Buffer.from(b64, 'base64'));
    console.log(`二维码图片已保存到：${qrFile}`);
    console.log('请用手机微信扫描该二维码并在手机上点击确认授权。');
    if (!args.noOpen) {
      openFileOrUrl(qrFile);
    }
  }
  console.log('====================================================');
  console.log('等待手机扫码确认中（最长等待 5 分钟）...');

  const deadline = Date.now() + 5 * 60_000;
  let lastStatus = '';

  while (Date.now() < deadline) {
    try {
      const statusResp = await callIlinkApi({
        baseUrl: args.baseUrl,
        endpoint: `/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`,
        method: 'GET',
        extraHeaders: { 'iLink-App-ClientVersion': '1' },
        timeoutMs: 40_000,
      });

      const status = String(statusResp?.status || '').toLowerCase();
      if (status && status !== lastStatus) {
        lastStatus = status;
        if (status === 'wait') console.log('⏳ 等待扫码...');
        else if (status === 'scaned' || status === 'scanned') console.log('📱 已扫码，请在手机微信上点击「确认」...');
      }

      if (status === 'confirmed') {
        const botToken = statusResp?.bot_token || '';
        const botId = statusResp?.ilink_bot_id || '';
        const baseUrl = statusResp?.baseurl || args.baseUrl;
        const userId = statusResp?.ilink_user_id || '';
        if (!botToken) {
          throw new Error(`扫码已确认但未返回 bot_token: ${JSON.stringify(statusResp)}`);
        }

        const saved = saveWeixinCredentials(args.configPath, {
          name: args.name,
          botToken,
          botId,
          baseUrl,
          userId,
        });
        console.log('');
        console.log(`✅ 微信账号「${saved.account.name}」${saved.action === 'updated' ? '更新' : '添加'}成功！（当前共 ${saved.totalAccounts} 个微信账号）`);
        console.log(`   - 机器人 ID：${botId || '(unknown)'}`);
        console.log(`   - 自动加入白名单的微信 user_id：${userId || '(未返回，首次私聊时会自动提示)'}`);
        console.log(`   - 已安全写入：${args.configPath}（权限 600）`);
        console.log('');
        console.log('提示：Sidecar 每 10 秒自动发现新增账号（首次升级若原进程为旧代码，重启一次 Antigravity 即可生效）。');
        return;
      }

      if (status === 'expired') {
        throw new Error('二维码已过期，请重新运行登录命令获取新二维码。');
      }
    } catch (err) {
      if (err?.name === 'AbortError') continue;
      throw err;
    }

    await new Promise((resolve) => setTimeout(resolve, 1500));
  }

  throw new Error('扫码超时（超过 5 分钟），请重新运行。');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(`❌ 微信登录失败: ${err.message}`);
    process.exit(1);
  });
}
