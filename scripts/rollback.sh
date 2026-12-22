#!/usr/bin/env bash
set -euo pipefail

# Emergency Rollback Script: Stop standalone launchd gateway and re-enable legacy `feishu-bridge` Sidecar.

NODE_BIN="${NODE_BIN:-$(command -v node)}"
LAUNCHD_LABEL="${LAUNCHD_LABEL:-com.local.multi-agent-gateway}"
AGY_CONFIG="$HOME/.gemini/config/config.json"
PLIST_DEST="$HOME/Library/LaunchAgents/${LAUNCHD_LABEL}.plist"

echo "1. 停止独立网关 LaunchAgent (${LAUNCHD_LABEL}) ..."
launchctl bootout "gui/$(id -u)" "${PLIST_DEST}" 2>/dev/null || true

echo "2. 恢复旧 feishu-bridge Sidecar 并关闭探针 Sidecar ..."
if [ -f "${AGY_CONFIG}" ]; then
  cp "${AGY_CONFIG}" "${AGY_CONFIG}.rollback.bak.$(date +%Y%m%d%H%M%S)"
  "${NODE_BIN}" -e '
const fs = require("fs");
const p = process.argv[1];
const cfg = JSON.parse(fs.readFileSync(p, "utf8"));
cfg.sidecars = cfg.sidecars || {};
if (cfg.sidecars["antigravity-gateway-probe"]) {
  cfg.sidecars["antigravity-gateway-probe"].enabled = false;
}
cfg.sidecars["feishu-bridge"] = {
  ...(cfg.sidecars["feishu-bridge"] || {}),
  enabled: true,
};
fs.writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n", "utf8");
' "${AGY_CONFIG}"
fi

echo "✅ 已回滚配置。"
