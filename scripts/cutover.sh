#!/usr/bin/env bash
set -euo pipefail

# Install / Cutover Script:
# Sets up the standalone Multi-Agent Gateway (macOS LaunchAgent) + ultra-thin Antigravity Sidecar probe.
# All paths are detected dynamically from this repository's location.
# Optional env overrides:
#   LEGACY_DIR=/path/to/old/feishu-bridge   (migrate existing credentials & WeChat cursors)
#   LAUNCHD_LABEL=com.local.multi-agent-gateway
#   NODE_BIN=/path/to/node

GATEWAY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LEGACY_DIR="${LEGACY_DIR:-}"
NODE_BIN="${NODE_BIN:-$(command -v node)}"
LAUNCHD_LABEL="${LAUNCHD_LABEL:-com.local.multi-agent-gateway}"
SIDECARS_ROOT="$HOME/.gemini/config/sidecars"
AGY_CONFIG="$HOME/.gemini/config/config.json"
PLIST_DEST="$HOME/Library/LaunchAgents/${LAUNCHD_LABEL}.plist"
NODE_DIR="$(dirname "${NODE_BIN}")"
PATH_ENV="${NODE_DIR}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

mkdir -p "${GATEWAY_DIR}/data" "${GATEWAY_DIR}/logs" "$HOME/.multi-agent-gateway"
chmod 700 "$HOME/.multi-agent-gateway"

echo "1. 准备凭据配置 ${GATEWAY_DIR}/gateway.local.json ..."
if [ ! -f "${GATEWAY_DIR}/gateway.local.json" ]; then
  if [ -n "${LEGACY_DIR}" ] && [ -f "${LEGACY_DIR}/.feishu.local.json" ]; then
    cp "${LEGACY_DIR}/.feishu.local.json" "${GATEWAY_DIR}/gateway.local.json"
    chmod 600 "${GATEWAY_DIR}/gateway.local.json"
    echo "   已从 LEGACY_DIR 复制现有凭据。"
  else
    cp "${GATEWAY_DIR}/config.example.json" "${GATEWAY_DIR}/gateway.local.json"
    chmod 600 "${GATEWAY_DIR}/gateway.local.json"
    echo "   已从模板创建 gateway.local.json，请填写 workspaceDir 与渠道凭据。"
  fi
else
  chmod 600 "${GATEWAY_DIR}/gateway.local.json"
  echo "   已存在 gateway.local.json，保留原内容。"
fi

if [ -n "${LEGACY_DIR}" ] && [ -d "${LEGACY_DIR}" ]; then
  echo "2. 迁移微信拉取游标（避免切换后重复拉历史消息）..."
  shopt -s nullglob
  for cursor_file in "${LEGACY_DIR}"/.weixin-cursor*.json; do
    base="$(basename "${cursor_file}")"
    dest_name="${base#.}"
    cp -n "${cursor_file}" "${GATEWAY_DIR}/data/${dest_name}" || true
  done
  shopt -u nullglob
fi

echo "3. 注册极薄探针 Sidecar（并停用旧 feishu-bridge Sidecar 若存在）..."
mkdir -p "${SIDECARS_ROOT}/antigravity-gateway-probe"
"${NODE_BIN}" -e '
const fs = require("fs");
const [tplPath, outPath, nodeBin, gatewayDir] = process.argv.slice(1);
const rendered = fs.readFileSync(tplPath, "utf8")
  .replaceAll("__NODE_BIN__", nodeBin)
  .replaceAll("__GATEWAY_DIR__", gatewayDir);
fs.writeFileSync(outPath, rendered, "utf8");
' "${GATEWAY_DIR}/probe/sidecar.template.json" "${SIDECARS_ROOT}/antigravity-gateway-probe/sidecar.json" "${NODE_BIN}" "${GATEWAY_DIR}"

if [ -f "${AGY_CONFIG}" ]; then
  cp "${AGY_CONFIG}" "${AGY_CONFIG}.bak.$(date +%Y%m%d%H%M%S)"
fi
mkdir -p "$(dirname "${AGY_CONFIG}")"

"${NODE_BIN}" -e '
const fs = require("fs");
const p = process.argv[1];
let cfg = {};
if (fs.existsSync(p)) {
  const raw = fs.readFileSync(p, "utf8").trim();
  if (raw) cfg = JSON.parse(raw);
}
cfg.sidecars = cfg.sidecars || {};
if (cfg.sidecars["feishu-bridge"]) {
  cfg.sidecars["feishu-bridge"].enabled = false;
}
cfg.sidecars["antigravity-gateway-probe"] = {
  ...(cfg.sidecars["antigravity-gateway-probe"] || {}),
  enabled: true,
};
fs.writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n", "utf8");
' "${AGY_CONFIG}"

echo "4. 安装并启动独立网关 macOS LaunchAgent (${LAUNCHD_LABEL}) ..."
mkdir -p "$(dirname "${PLIST_DEST}")"
"${NODE_BIN}" -e '
const fs = require("fs");
const [tplPath, outPath, label, nodeBin, gatewayDir, pathEnv] = process.argv.slice(1);
const rendered = fs.readFileSync(tplPath, "utf8")
  .replaceAll("__LAUNCHD_LABEL__", label)
  .replaceAll("__NODE_BIN__", nodeBin)
  .replaceAll("__GATEWAY_DIR__", gatewayDir)
  .replaceAll("__PATH_ENV__", pathEnv);
fs.writeFileSync(outPath, rendered, "utf8");
' "${GATEWAY_DIR}/launchd/com.local.multi-agent-gateway.plist.template" "${PLIST_DEST}" "${LAUNCHD_LABEL}" "${NODE_BIN}" "${GATEWAY_DIR}" "${PATH_ENV}"

launchctl bootout "gui/$(id -u)" "${PLIST_DEST}" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "${PLIST_DEST}"

echo ""
echo "✅ 安装/切换完成！"
echo "常用命令："
echo "  - 查看状态：npm --prefix ${GATEWAY_DIR} run status"
echo "  - 1 秒重启：launchctl kickstart -k gui/$(id -u)/${LAUNCHD_LABEL}"
