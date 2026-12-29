# Multi-Agent Gateway 使用文档

> 独立的个人多渠道 × 多本地 AI Agent 常驻网关：支持通过 **飞书 / 微信（多账号 + 双向文件与图片）/ Telegram** 随时远程指挥本机的 **Antigravity（默认）**、**ChatGPT / Codex** 以及任意扩展的 **本地 CLI / OpenAI 兼容 HTTP Agent**。

---

## 目录

- [一、架构与设计原理](#一架构与设计原理)
- [二、目录结构](#二目录结构)
- [三、快速开始与配置说明](#三快速开始与配置说明)
- [四、多渠道接入指南（飞书 / 微信 / Telegram）](#四多渠道接入指南飞书--微信--telegram)
- [五、多 Agent 配置与扩展](#五多-agent-配置与扩展)
- [六、日常聊天指令速查](#六日常聊天指令速查)
- [七、文件与图片收发说明](#七文件与图片收发说明)
- [八、服务运维、热重载与切换回滚](#八服务运维热重载与切换回滚)
- [九、常见问题排查（FAQ）](#九常见问题排查faq)
- [十、安全与隐私须知](#十安全与隐私须知)

---

## 一、架构与设计原理

本网关采用 **「独立常驻服务 + 极薄 Antigravity 探针」** 架构，将聊天渠道与多 Agent 路由彻底解耦出 Antigravity 客户端：

```mermaid
flowchart LR
    U["飞书 / 微信(多账号) / Telegram"] <--> GW["Multi-Agent Gateway<br/>(macOS launchd 独立常驻进程)"]
    GW -->|"默认路由 (动态读探针)"| AG["Antigravity 客户端<br/>(原会话续聊 + 审批卡住提醒)"]
    GW -->|"/gpt /codex (常驻 app-server)"| CDX["ChatGPT / Codex CLI<br/>(桌面端侧边栏可见 + 生图回传)"]
    GW -->|"/agent <自定义>"| EXT["其他本地 CLI / OpenAI HTTP Agent"]
    PROBE["Antigravity 极薄 Sidecar 探针<br/>(antigravity-probe.mjs)"] -.->|"每 15s 同步 LS/CSRF (chmod 600)"| RT["~/.multi-agent-gateway/<br/>antigravity-runtime.json"]
    RT -.->|"按需热读取"| GW
```

### 核心优势
1. **改代码零重启 Antigravity**：网关作为独立 `launchd` 服务运行，改完网关代码只需 1 秒重启网关（或开发模式 `npm run dev` 热重载），无需重启 Antigravity 客户端。
2. **Antigravity 离线也能干活**：哪怕关闭 Antigravity 客户端，微信 / 飞书 / Telegram 依然 24 小时在线，可随时使用 `/gpt`、`/codex` 或其他本地 Agent；再次打开 Antigravity 时探针自动上线，网关无缝恢复。
3. **默认保持 Antigravity 全部体验**：不加前缀默认发给 `antigravity`，支持客户端实时观看过程、原会话续聊、卡住审批 60 秒主动提醒、异步后台任务回传与微信文件自动回传。
4. **Codex 深度集成**：通过官方 `codex app-server --listen stdio://` 常驻协议连接本地 `ChatGPT.app` 内置的 `codex-cli`，会话原生带 `source: "vscode"`，**直接在 Codex 桌面端 `project` 侧边栏可见**，多轮对话原线程续聊不撞锁，且支持微信图片输入（`localImage`）与生成图片自动回传微信。

---

## 二、目录结构

```text
multiAgentGateway/
├── README.md                                    # 本使用文档
├── package.json                                 # 依赖与 npm 脚本
├── config.example.json                          # 网关配置模板（无敏感信息）
├── gateway.local.json                           # 本机真实私有配置（chmod 600，已 gitignore）
├── probe/
│   ├── antigravity-probe.mjs                    # 极薄 Antigravity Sidecar 探针（零依赖）
│   └── sidecar.template.json                    # Antigravity Sidecar 注册模板
├── launchd/
│   └── com.local.multi-agent-gateway.plist.template # macOS 开机自启 + 崩溃自动拉起模板
├── scripts/
│   ├── status.mjs                               # 查看配置、渠道、Agent 与探针状态
│   ├── cutover.sh                               # 从旧 .agents/feishu-bridge 一键切换脚本
│   └── rollback.sh                              # 一键回滚到旧版 Sidecar 脚本
├── packages/
│   └── agent-communication/                     # 独立 A2A Agent 间通信包（零渠道依赖，可独立拆包）
│       ├── package.json
│       ├── src/
│       │   ├── core/                            # broker（ask/compare/discuss/coop）与 policy 安全护栏
│       │   ├── protocol/                        # 标准消息信封、Verdict 解析与报告格式化
│       │   ├── storage/                         # 零依赖 JSONL 协作持久化（可插拔）
│       │   ├── server.js                        # 本机 chmod 600 Unix Socket JSON-RPC 服务
│       │   ├── client.js                        # 零依赖 JS SDK
│       │   ├── cli.js                           # `mag` 命令行工具
│       │   └── mcp.js                           # 超薄 stdio MCP Server（供 AG / Codex / Claude 主动互调）
│       └── test/
├── src/
│   ├── index.js                                 # 独立网关主入口（支持 all / agents / channels 三种模式）
│   ├── agent-runtime.js                         # 统一 Agent 执行层（抹平 AG / Codex / CLI / HTTP 与逻辑角色）
│   ├── communication.js                         # A2A 独立通信包集成层
│   ├── config.js                                # 配置加载与文件变更热重载
│   ├── runtime.js                               # Antigravity 探针运行态解析（校验 PID 与心跳）
│   ├── antigravity.js                           # Antigravity HTTP Connect 与 agentapi 封装
│   ├── agents.js                                # 多 Agent 注册表、常驻 Codex 客户端、CLI/HTTP 执行器
│   ├── chat-queue.js                            # 按聊天串行队列 + 1.5s 文字/截图连发防抖合并
│   ├── housekeeping.js                          # 过期附件/交付物 TTL 清理与大日志安全轮转
│   ├── notifier.js                              # 跨渠道异常告警（如微信过期自动通知飞书/TG）
│   ├── dispatcher.js                            # 渠道无关核心路由分发器
│   ├── message.js                               # 斜杠指令解析与消息构造
│   ├── monitor.js                               # Antigravity 异步轮询监控与智能审批卡住告警
│   ├── session.js                               # 多轮会话与命名话题持久化（data/sessions.json）
│   ├── login-weixin.mjs                         # 微信多账号交互式扫码登录工具
│   └── channels/
│       ├── feishu.js                            # 飞书 WebSocket 长连接适配器（含图片/文件下载）
│       ├── telegram.js                          # Telegram Long Polling 适配器（含双向图片/文件收发）
│       ├── weixin.js                            # 微信 iLink 多账号长轮询适配器
│       └── weixin-media.js                      # 微信 AES-128-ECB 附件加解密、长回复折叠与交付物提取
├── data/                                        # 本机运行态数据（sessions / 游标 / 交付物，已 gitignore）
├── logs/                                        # 网关标准输出与错误日志（超过 10 MB 自动轮转，已 gitignore）
└── test/                                        # 自动化单元测试套件
```

---

## 三、快速开始与配置说明

### 前置环境
- **macOS** + **Node.js 22+**
- 至少启用一个聊天渠道（飞书 / 微信 / Telegram）
- 可选：本机安装 `Antigravity.app` 和/或 `ChatGPT.app`（内置 `codex-cli`）

### 安装依赖与基础验证
```bash
cd <GATEWAY_DIR>

# 1. 安装依赖（如首次克隆）
npm install

# 2. 跑全量单元测试
npm test

# 3. 查看当前配置与探针状态
npm run status
```

### 核心配置文件：`gateway.local.json`
由 `config.example.json` 复制生成（权限 `600`），**支持热重载**（修改白名单、渠道或 Agent 配置保存后自动生效，无需重启）：

| 字段 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `workspaceDir` | Agent 默认工作目录（也是 Codex 桌面端对应项目目录与微信文件回传白名单目录） | 当前工作目录 |
| `appId` / `appSecret` | 飞书企业自建应用凭据 | `""` |
| `domain` | `feishu`（国内飞书）或 `lark`（国际版） | `"feishu"` |
| `allowedOpenIds` | 飞书私聊白名单（**空数组时默认拒绝所有人并回传你的 `open_id`**） | `[]` |
| `projectId` / `model` | Antigravity 默认工作区 ID 与模型 | `flash` |
| `stallAlertSeconds` | Antigravity 等待客户端审批超过该秒数时主动发提醒（自动附带卡住的命令/工具摘要） | `60` |
| `sessionTimeoutMinutes` | 同一会话自动续聊超时时间（分钟） | `15` |
| `coalesceWindowMs` | 同一聊天短时间连发文字+截图时的合并防抖窗口（毫秒，设为 `0` 关闭） | `1500` |
| `retentionDays` | `data/deliverables`、`data/replied` 及各渠道 inbox 附件自动清理保留天数 | `14` |
| `maxLogBytes` | 网关标准日志单文件上限（超过自动 copy-and-truncate 轮转保留 `.1`） | `10485760` (10 MB) |
| `antigravityRuntimePath` | 探针状态文件路径 | `~/.multi-agent-gateway/antigravity-runtime.json` |
| `agents` | 默认 Agent 及各本地 Agent 扩展配置 | 默认 `antigravity` + `codex` |
| `telegram` | Telegram Bot Token 与 `allowedUserIds` 白名单 | 默认关闭 |
| `weixin` | 微信多账号 `accounts` 列表、`longReplyThreshold`（默认 `1500`）与白名单 | 默认关闭 |

### 环境变量覆盖（可选）
所有核心配置均可通过环境变量临时覆盖：`GATEWAY_CONFIG_PATH`、`GATEWAY_WORKSPACE_DIR`、`GATEWAY_DEFAULT_AGENT`、`GATEWAY_ANTIGRAVITY_RUNTIME_PATH`、`FEISHU_APP_ID`、`FEISHU_APP_SECRET`、`TELEGRAM_BOT_TOKEN`、`WEIXIN_ENABLED` 等。

---

## 四、多渠道接入指南（飞书 / 微信 / Telegram）

> **安全策略（全渠道默认 Fail-Closed）**：三个渠道均**仅允许私聊**且强制校验发送者白名单。白名单为空时会拒绝执行并把你的发送者 ID 回传给你，将其填入 `gateway.local.json` 保存即可立即生效。

### 1. 飞书（WebSocket 长连接，无需公网域名）
1. 在 [飞书开放平台](https://open.feishu.cn) 创建企业自建应用 → 开启 **机器人** 能力；
2. 权限管理开通：`im:message`、`im:message.p2p_msg:readonly`、`im:message:send_as_bot`；
3. 事件与回调 → 订阅方式选 **使用长连接接收事件/回调** → 添加事件 `im.message.receive_v1` → 发布版本；
4. 将 `appId`、`appSecret` 填入 `gateway.local.json`，给机器人发一句话获取你的 `open_id` 并填入 `allowedOpenIds`。

### 2. 个人微信（iLink 官方长轮询，支持多账号）
1. 运行内置扫码登录工具（支持添加多个微信号，互不覆盖）：
   ```bash
   # 登录第一个账号
   npm run login:weixin -- --name "主号"

   # 登录第二个账号
   npm run login:weixin -- --name "工作号"

   # 查看已绑定的微信账号列表
   npm run login:weixin -- --list
   ```
2. 用手机微信扫码授权后，凭证会自动写入 `gateway.local.json` 的 `weixin.accounts`；
3. 给对应微信助手发一条消息获取你的 `user_id`（形如 `xxx@im.wechat`），填入该账号的 `allowedUserIds` 即可。

### 3. Telegram（Long Polling）
1. 在 Telegram 中找 `@BotFather` 创建 Bot，获取 `botToken`；
2. 在 `gateway.local.json` 中设置 `telegram.enabled = true` 并填入 `botToken`；
3. 给 Bot 发一条私聊消息获取你的数字 `user_id`，填入 `telegram.allowedUserIds`。
   - Telegram 消息自动附带快捷内联按钮：**「✅ 确认」** 与 **「🆕 新会话」**。

---

## 五、多 Agent 配置与扩展

网关内置 `antigravity`（默认）和 `codex`（自动识别 `/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`），同时支持在 `gateway.local.json` 的 `agents.providers` 中自由扩展任意本地 Agent。

### 1. 调整内置 Codex 配置
```json
{
  "agents": {
    "defaultAgent": "antigravity",
    "providers": {
      "codex": {
        "enabled": true,
        "label": "ChatGPT / Codex",
        "mode": "app-server",
        "sandbox": "workspace-write",
        "model": "",
        "aliases": ["codex", "gpt", "chatgpt"],
        "timeoutSeconds": 600
      }
    }
  }
}
```
- `sandbox` 可选：`workspace-write`（推荐，可读写工作区代码）、`read-only`（纯只读分析）。
- `mode` 默认 `app-server`（常驻进程、原线程续聊、Codex 桌面端 `project` 侧边栏直接可见）；如特殊需要也可改为 `exec`。

### 2. 扩展通用本地 CLI Agent（例如 Claude Code / Gemini CLI / 自定义脚本）
```json
{
  "agents": {
    "providers": {
      "claude": {
        "type": "cli",
        "label": "Claude Code",
        "command": "claude",
        "args": ["-p", "{prompt}", "--output-format", "json"],
        "resumeArgs": ["-p", "{prompt}", "--resume", "{sessionId}", "--output-format", "json"],
        "jsonOutputField": "result",
        "sessionIdField": "session_id",
        "aliases": ["claude", "cc"],
        "timeoutSeconds": 600
      }
    }
  }
}
```

### 3. 扩展本地 OpenAI 兼容 HTTP Agent（例如 Ollama / LM Studio / Dify / 自建 FastAPI）
```json
{
  "agents": {
    "providers": {
      "ollama": {
        "type": "openai-http",
        "label": "Local Qwen",
        "endpoint": "http://127.0.0.1:11434/v1/chat/completions",
        "model": "qwen2.5-coder",
        "apiKey": "",
        "systemPrompt": "你是本地代码助手，请用简洁中文回答。",
        "aliases": ["ollama", "local"],
        "timeoutSeconds": 180
      }
    }
  }
}
```
> HTTP Agent 会自动携带当前会话历史 `turns` 构造多轮 `messages` 上下文。

### 4. 独立 Agent 间通信（A2A：CLI & MCP Server）

即使不配置或关闭所有 IM 渠道，也可单独运行 Agent 间通信内核（`npm run start:agents`），在终端、Antigravity、Codex、Claude Code 之间实现受控双向协作：

```bash
# 仅启动 Agent 通信服务（不启微信/飞书/TG）
npm run start:agents

# 命令行直接调用（CLI）
npm run mag -- agents
npm run mag -- ask codex "检查这段代码的并发安全问题"
npm run mag -- compare antigravity,codex "用乐观锁还是分布式锁更稳？"
npm run mag -- coop "为订单回调补充幂等校验" --writer antigravity --reviewer codex
npm run mag -- history
```

#### 在 Antigravity / Codex / Claude Code 中注册 MCP Server
本包内置超薄 stdio MCP Server（暴露 4 个核心工具：`list_agents`、`ask_agent`、`discuss_agents`、`get_conversation`），内部通过 `chmod 600` 本机 Unix Socket（`~/.multi-agent-gateway/a2a.sock`）连到唯一常驻网关，零端口冲突、共用唯一 Codex 连接池与安全护栏：

```json
{
  "mcpServers": {
    "agent-communication": {
      "command": "node",
      "args": ["<GATEWAY_DIR>/packages/agent-communication/src/mcp.js"],
      "env": {
        "MAG_CALLER_AGENT": "codex"
      }
    }
  }
}
```
> 在 Antigravity 中注册时将 `MAG_CALLER_AGENT` 改为 `"antigravity"`。
>
> **安全与执行器能力边界说明**：
> - **只读保障分层**：`codex` / `reviewer` 由底层 `codex app-server` 执行 OS/沙箱级 `sandbox="read-only"` 强制约束（`readOnlyEnforcement: "sandbox"`）；`antigravity`、通用 CLI 与 HTTP Agent 缺乏统一原生沙箱接口，只读主要通过系统提示词约束（`readOnlyEnforcement: "prompt"`），高信任只读审查建议优先使用 `codex` / `reviewer`。
> - **取消语义分层**：排队中任务取消会直接拦截不启动；运行中 Codex 取消会发送原生 `turn/interrupt`；Antigravity 目前无官方取消 RPC，取消时会返回 `detached`（已停止监听，底层对话可能仍在客户端继续执行）。
> - **硬护栏**：`maxDepth=1` 防 Agent 互调死循环、`/coop` 全流程（开发→评审→修复）持有工作区独占写锁，且任何来自其他 Agent 的「确认」绝不会被视作人类授权。

---

## 六、日常聊天指令速查

所有指令在 **飞书 / 微信 / Telegram** 三端完全一致：

| 指令 | 效果 |
| :--- | :--- |
| `/order`（或 `/help`） | 列出当前支持的所有快捷指令及含义 |
| `/t <话题名> [任务]` | 创建或切回指定名称的独立话题（可先发 `/t 绘图bug` 再发语音） |
| `/t <编号> [任务]` | 按 `/ls` 编号秒切回历史话题 |
| `/ls`（或 `/topics`） | 查看最近活跃话题列表（含编号、Agent 徽标、时间与摘要） |
| `/rename <新话题名>` | 重命名当前活跃话题（或设置待生效的话题名） |
| `/del <编号或话题名>` | 删除不再需要的旧话题并释放对应 Codex 线程锁 |
| `/compare <问题>` | 并发只读询问 Antigravity + Codex，输出多模型观点对比（不影响当前话题） |
| `/review <目标>` | 纯只读审查（默认路由至 `reviewer` 角色，不修改工作区代码） |
| `/coop <任务>` | 启动有界交叉评审闭环：Antigravity 执行 → Codex 只读评审 → 按需修正（不影响当前话题） |
| `/discuss <议题>` | 多模型有界讨论并提炼最终收敛结论（只读模式） |
| `/ask <agent/角色> <问题>` | 单次只读咨询指定 Agent 或逻辑角色（如 `/ask reviewer 检查并发风险`） |
| `/stop`（或 `/cancel`） | 立即中止当前聊天正在监控/执行的任务（含 A2A 协作任务）并释放 Codex 锁 |
| `/reload` | 优雅重启网关进程（`launchd` 1~3 秒自动拉起，无需触碰 Antigravity） |
| 直接发消息 / 语音 | 默认发给当前会话 Agent（未切换时为 **Antigravity**）；1.5s 内连发的文字和截图会自动合并成同一轮；微信长按「引用」历史回复可自动跳回旧会话续聊 |
| `/acp <任务>` | 路由到本地 **Antigravity CLI ACP**（`agy acp --stdio --sandbox`），支持手机端协议级远程审批与真取消 |
| `/gpt <任务>` / `/codex <任务>` | 路由到本地 **ChatGPT / Codex**（原线程续聊、桌面端侧边栏可见、支持手机端协议级审批、图片视觉输入与生图回传） |
| `/y <短码>` / `/n <短码>` / `/c <短码>` | 远程审批快捷指令：本次批准（Allow Once）/ 拒绝继续 / 拒绝并中止本轮（微信直接发送，勿引用；TG/飞书也支持一键按钮） |
| `/approvals` | 查看当前会话全部待审批清单 |
| `/use acp` / `/use gpt` / `/use antigravity` | 切换当前聊天窗口默认 Agent |
| `/agents` | 查看所有可用本地 Agent 及别名 |
| `/status` | 查看网关 PID、运行时长、当前活跃话题、Antigravity 探针在线状态及各 Agent 就绪情况 |
| `/new`（或 `/reset`） | 重置当前上下文并恢复默认 Agent（历史命名话题仍保留在 `/ls` 中） |

> **防刷屏与高可靠保护**：
> - **连发合并与串行队列**：同一聊天 1.5 秒内连续发送「文字 + 截图/文件」会自动合并为单轮任务并按聊天串行执行，避免并发撞出多个新会话（斜杠指令即时生效不等待）；
> - **微信长回复折叠**：默认启用极简 1 行回执（`⏳ [AG · 话题] 原会话续聊中…`）与回复徽标（`[AG]` / `[GPT]`）；超过 `1500` 字（可通过 `weixin.longReplyThreshold` 调整，设为 `0` 关闭）时，聊天窗口仅发精简摘要，完整 Markdown 原文自动打包为 `.md` 文件附件发送；
> - **跨渠道断线告警**：微信某账号出现 `errcode=-14` 会话过期时，网关会自动通过其他健康的渠道（飞书 / Telegram）发提醒（6 小时内防重复刷屏）。

### 路由优先级规则
1. **显式前缀最高**：消息开头带 `/gpt`、`/codex`、`/agent <name>` 时，直接切到对应 Agent（若与上轮 Agent 不同，自动开启干净新线程，不混用历史）；
2. **活跃线程延续**：15 分钟内（或飞书/TG 引用历史消息）未带前缀时，自动沿用原线程的 Agent 与会话 ID；
3. **窗口置顶默认**：无活跃线程时，使用 `/use <agent>` 置顶的 Agent；
4. **全局默认兜底**：回退到 `agents.defaultAgent`（默认 `antigravity`）。

---

## 七、文件与图片收发说明

### 1. 给 Agent 发文件 / 截图（微信 / 飞书 / Telegram 全渠道支持）
- 发给机器人/微信助手的文件、截图与音频会自动下载（微信自动 AES-128-ECB 解密）保存到 `<workspaceDir>/.agents/inbox/<channel>/`（位于工作区内部，Antigravity 与 Codex 均可在沙箱内直接零弹窗读取），并把本地路径注入提示词。
- **支持的文件类型**：图片（`.png/.jpg/.jpeg/.webp/.gif`）、文档（`.pdf/.docx/.xlsx/.pptx/.md/.txt/.csv`）、代码与数据（`.json/.yaml/.js/.ts/.py/.log` 等，单文件上限 50 MB；Telegram 还支持语音/音频下载）。
- **给 Antigravity 发文件**：直接把文件/截图发给微信 / 飞书 / Telegram 即可（1.5 秒内连续发送文字和截图会自动合并成一轮）。
- **给 ChatGPT / Codex 发文件或截图**：
  1. 先发一句 `/use gpt`（或 `/gpt 我待会儿发你个文件/截图`）；
  2. 紧接着直接把文件或截图发给机器人；
  3. Codex 会自动读取文件内容，**图片会自动以原生 `localImage` 视觉输入传给 GPT 看图**。

### 2. Agent 生成的文件与图片自动回传（微信 & Telegram）
- **Antigravity / Codex 文本引用交付物**：在最终回复中通过 `file://` 链接或反引号绝对路径（如 `` `/path/to/report.md` ``）引用且位于工作区或当前对话 artifact 目录内的交付物（`.md/.pdf/.docx/.xlsx/.png/.jpg/.zip/.json/.mp4` 等，上限 25 MB，自动屏蔽 `.env` / `.local.json` / 密钥等敏感文件），网关会自动上传回传到微信和 Telegram。
- **ChatGPT / Codex 生成图片**：Codex 内置生图工具保存在 `~/.codex/generated_images/<threadId>/` 的新图片，每轮结束后网关会自动比对快照并推送到你的微信或 Telegram。

---

## 八、服务运维、热重载与切换回滚

### 1. 日常运维命令（macOS LaunchAgent）
```bash
# 查看网关配置、渠道与探针状态
npm --prefix <GATEWAY_DIR> run status

# 修改网关代码后 1 秒重启（无需重启 Antigravity！）
launchctl kickstart -k gui/$(id -u)/com.local.multi-agent-gateway

# 实时查看日志
tail -f <GATEWAY_DIR>/logs/gateway.stdout.log
tail -f <GATEWAY_DIR>/logs/gateway.stderr.log

# 临时停止独立网关
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.local.multi-agent-gateway.plist

# 重新启动独立网关
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.local.multi-agent-gateway.plist
```

### 2. 本地开发热重载模式
如果要连续调试代码，可先 `bootout` 暂停后台 `launchd` 服务（避免与开发进程双跑冲突），然后在终端运行：
```bash
cd <GATEWAY_DIR>
npm run dev
```
保存任意 `src/*.js` 文件后自动 1 秒热重载；开发完毕停掉终端并用 `launchctl bootstrap` 恢复后台常驻。

### 3. 切换与回滚脚本
- **从旧版 `.agents/feishu-bridge` 切换**：`bash scripts/cutover.sh`
- **紧急回滚回旧版 Sidecar**：`bash scripts/rollback.sh`（回滚后重启一次 Antigravity 客户端即可恢复旧桥接）

---

## 九、常见问题排查（FAQ）

1. **发消息提示「Antigravity 客户端当前未运行或探针离线」**
   - 检查本机 Antigravity 客户端是否已打开；
   - 运行 `npm run status` 查看 `~/.multi-agent-gateway/antigravity-runtime.json` 状态；
   - 检查 `~/.gemini/config/config.json` 中 `sidecars["antigravity-gateway-probe"].enabled` 是否为 `true`；
   - 离线期间不影响发送 `/gpt` 使用本地 Codex。
2. **微信 / 飞书发消息没反应**
   - 运行 `tail -n 50 logs/gateway.stderr.log` 和 `logs/gateway.stdout.log` 检查是否断网或白名单拦截；
   - 确认没有同时运行两份网关实例（`ps aux | grep multiAgentGateway` 应只有一个 `src/index.js` 进程）。
3. **微信日志提示 `errcode=-14`（会话过期）**
   - 重新扫码刷新该账号凭证即可：`npm run login:weixin -- --name "<账号名>"`（无需重启网关，保存后自动生效）。
4. **Codex 提示未登录或 401**
   - 在终端执行一次登录授权：
     ```bash
     /Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex login
     ```
5. **在 Codex 桌面端侧边栏刚发完消息没立刻看到新对话**
   - 确认桌面端左侧 `Projects` 下已添加与 `workspaceDir` 一致的目录，点击折叠/展开项目或切一下项目即可刷新列表。
   - 如要在桌面端亲自接管某个由微信/飞书刚聊过的 Codex 线程，先在聊天里发一句 `/new`（或等待 20 分钟空闲超时）让网关自动释放线程写锁即可。

---

## 十、安全与隐私须知

- **切勿提交敏感文件到 Git**：`.gitignore` 已屏蔽 `gateway.local.json`、`data/`、`logs/` 和 `node_modules/`，推送仓库前建议用 `git status` 二次确认。
- **文件权限保护**：`gateway.local.json` 与 `~/.multi-agent-gateway/antigravity-runtime.json` 均保持 `600` 权限（仅本机当前用户可读）。
- **最小白名单原则**：每个渠道（飞书、Telegram、微信各账号）的白名单均只填写你本人账号 ID，禁止开放群聊或留空白名单。
