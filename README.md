# MyAssistant

一个在本机常驻的私人助理。以 [pi](https://github.com/earendil-works/pi) 为核心 agent，具备：

- **RAG 历史聊天知识库**：SQLite + `sqlite-vec` + FTS5 混合检索
- **本地密钥库**：AES-256-GCM 加密 + macOS Keychain 解锁
- **钉钉聊天**：Stream Mode（无需公网 IP）
- **任务外派**：持久化任务队列，可派发给子 agent / RPC / HTTP A2A
- **常驻守护进程**：Unix socket 本地控制、launchd 自启、结构化脱敏日志

完整架构与路线图见 [`docs/PLAN.md`](docs/PLAN.md)。

## 环境要求

- Node.js >= 22.19
- npm >= 10（使用 npm workspaces）

> 仓库内置 `.npmrc` 使用 npmmirror 镜像以加速安装；如需官方源，删除该文件即可。

## 快速开始

```bash
npm install
cp .env.example .env
npm run dev
```

`npm run dev` 默认启动 REPL（当前为 M1–M6）。首次使用需要配置模型凭证：填入 `.env` 的 `MODEL_API_KEY`，或在本机运行过一次 `pi` 并用 `/login` 登录。

REPL 内置命令：`/help`、`/status`、`/new`、`/exit`。会话会自动持久化。

### 模型账号接入

assistant 复用 pi 的模型运行时，支持三种接法，按自己的账号类型选一种即可。

#### 1. 订阅账号（Claude Pro/Max、ChatGPT Plus/Pro、Copilot 等）

不写 API Key，直接登录自己的订阅账号：

```bash
npm run login
```

在打开的 Pi 界面里输入 `/login`，选择 provider（例如 `Anthropic (Claude Pro/Max)` 或 `OpenAI (ChatGPT Plus/Pro)`），按提示在浏览器完成授权，然后 `/exit` 退出。

凭证由 pi 保存在 `~/.pi/agent/auth.json`，assistant 启动时会自动读取。支持哪些订阅以当前 pi 版本为准，已包含 Anthropic、OpenAI ChatGPT、GitHub Copilot、Kimi Code、xAI 等 OAuth 流程。

登录后先检查：

```bash
npm run model:check
```

它会列出当前可用的 provider/模型，并告诉你 `.env` 里配置的模型是否可用。订阅登录时注意：

- 不要同时设置 `MODEL_API_KEY`，运行时 Key 的优先级高于已保存的订阅凭证。
- 默认配置是 `anthropic/claude-sonnet-4-6`。如果登录的是 ChatGPT 或其它 provider，需要在 `.env` 改 `MODEL_PROVIDER` / `MODEL_ID`，具体值以 `model:check` 或 Pi 里的 `/model` 为准。
- 同一个 provider 同时只保存一份账号凭证；切换账号重新 `/login` 即可。

#### 2. 自己的 API Key

在 `.env` 里配置：

```bash
MODEL_PROVIDER=anthropic        # 或 openai / deepseek / google / moonshotai / openrouter ...
MODEL_ID=claude-sonnet-4-6
MODEL_API_KEY=sk-...
```

如果使用 OpenCode Go 订阅，从 [OpenCode Console](https://opencode.ai/console) 复制 Go API Key：

```bash
MODEL_PROVIDER=opencode-go
MODEL_ID=deepseek-v4.1-flash
MODEL_API_KEY=你的OpenCodeGoAPIKey
```

然后运行 `npm run model:check`，确认 `✅ configured model is available`。不同厂商的 Key 也可以放在对应环境变量里（如 `ANTHROPIC_API_KEY`、`OPENAI_API_KEY`），不一定要写 `MODEL_API_KEY`。

#### 3. 本地或自建 OpenAI 兼容端点

在 `~/.pi/agent/models.json` 里配置 Ollama、LM Studio、vLLM 或自己的代理端点，然后设置：

```bash
MODEL_PROVIDER=ollama
MODEL_ID=qwen2.5-coder:7b
```

具体格式参考 pi 的 `models.json` 文档。配置好后同样用 `npm run model:check` 验证。

> `MODEL_API_KEY` 会进入 `.env`，该文件已被 git 忽略；如果你更希望把模型 Key 放进本地 Vault，可以告诉我，我再把 Vault 读取接进模型初始化流程。

### 钉钉（Stream Mode）

在钉钉开放平台创建企业内部应用并添加 Stream 模式机器人：

1. 开发者后台 → 创建**企业内部应用**，在「凭证与基础信息」拿到 ClientID（AppKey）和 ClientSecret（AppSecret）。
2. 「应用能力」→ 添加**机器人**，消息接收模式选择 **Stream 模式**，然后发布应用版本。
3. 按需给应用授权，并把机器人添加到群聊或从通讯录发起单聊。
4. 填入 `.env`（不要提交或发到聊天里）：

```bash
DINGTALK_ENABLED=true
DINGTALK_CLIENT_ID=your-app-key
DINGTALK_CLIENT_SECRET=your-app-secret
DINGTALK_ROBOT_CODE=your-robot-code   # 可选；当前被动回复用 sessionWebhook，不填也能收消息
```

5. 先单独验证凭证和 Stream 握手，不需要配置模型：

```bash
npm run dingtalk:check
```

看到 `[dingtalk] ✅ Stream connected` 就说明钉钉侧已接通。失败时会输出 HTTP 状态和 `authFailed` 等原因，可据此检查 AppKey/AppSecret、机器人能力、Stream 模式、应用是否已发布以及网络。

6. 启动 assistant：

```bash
npm run dev        # 钉钉模式（收到消息后转给 pi）
# 或
npm run daemon     # 同时提供钉钉和本地 CLI
```

还需要配置模型凭证（`.env` 的 `MODEL_API_KEY`，或本机 `pi` 登录过），否则能收到消息但无法生成回复。群聊里需要 @ 机器人。启用后 `npm run dev` 进入钉钉模式（不再启动 REPL），收到的文本消息会转给 pi 并回复，每个会话使用独立的持久化 session。

当前钉钉通道只处理文本；回复走被动 `sessionWebhook`，因此应用必须在消息有效期（通常约 1 小时）内回复。`DINGTALK_ROBOT_CODE` 暂时只用于日志，后续主动推送才会用到。

### 通过 DWS 导入历史聊天

机器人只能收到发给它的消息，标准 OpenAPI 也不提供任意历史聊天读取。要导入你账号可见的历史消息，可以把官方 `dws`（DingTalk Workspace CLI）放在另一台机器 B，A 上的 assistant 通过 Tailscale 内网 HTTPS 调用 B 的只读网关：

```text
A：assistant + Stream 机器人 + RAG
B：dws auth login + dws-gateway
```

B 上的部署、Tailscale、launchd 和 A 的配置详见 [`docs/DWS_GATEWAY.md`](docs/DWS_GATEWAY.md)。

A 上常用命令：

```bash
npm run dingtalk:dws-check
npm run dingtalk:history -- --group <openConversationId> --since 2026-01-01
npm run dingtalk:sync
```

配置：

```bash
DWS_ENABLED=true
DWS_GATEWAY_URL=https://<B机器名>.<tailnet>.ts.net
DWS_GATEWAY_TOKEN=...
DWS_HISTORY_GROUPS=cid1,cid2
```

当前只开放只读导入，不开放发送。历史消息使用 `openMessageId` 去重，DWS 返回不完整结果时不会把该时间范围标记为已同步。

### 实时消息审阅（单聊 + 白名单回复）

B 机还可以运行 `dws-watch`，监听指定群/单聊的新消息，推送到 A 做 RAG 检索和模型判断，并把判断结果写入 B 的 `~/dws-watch/reviews.jsonl`。

```bash
npm run dws-watch          # 前台调试
npm run dws-watch:start    # 运行构建产物
```

每条单聊消息会先写入 RAG，读取该会话持久化的滚动摘要（首次用最近 15 条生成），再结合长期 RAG 检索和黑板做判断；审阅后更新本地黑板并把本轮消息和实际回复（如有）合并回滚动摘要，写入 B 的审阅日志。白名单单聊会把对方连续消息合并成消息块，静默 8 秒或最长 30 秒后处理，一块只回复一次；回复后 180 秒内的续聊会先判断是否已被上一条回复覆盖，覆盖则不重复回复。当前仅对白名单单聊自动回复（目前为林雨涛），其他单聊和群不回复，黑板也不推送。你自己发出的消息仍会写入 RAG，但不会触发回复、黑板动作或摘要更新，避免自我循环。当前只监听单聊（`DWS_WATCH_GROUPS` 留空，`DWS_WATCH_DMS=all`），A 端用 `REVIEW_AUTO_REPLY_DMS`、B 端用 `DWS_REPLY_DM_OPEN_DINGTALK_IDS` 双重限制回复对象。部署、黑板和日志格式见 [`docs/DWS_REVIEW.md`](docs/DWS_REVIEW.md)。

RAG 会记录每轮对话并提供 `memory_search` 工具。默认使用 OpenAI 兼容的 embedding 接口，需配置 `RAG_EMBEDDING_API_KEY`（可选 `RAG_EMBEDDING_BASE_URL`）；本地调试可设 `RAG_EMBEDDING_PROVIDER=hash`。未配置凭证时 RAG 会自动跳过。

本地 embedding 可用 Ollama + `bge-m3`（1024 维，中文效果较好）：

```bash
brew install ollama
brew services start ollama
ollama pull bge-m3
```

```bash
RAG_EMBEDDING_PROVIDER=openai
RAG_EMBEDDING_MODEL=bge-m3
RAG_EMBEDDING_DIMENSIONS=1024
RAG_EMBEDDING_BASE_URL=http://127.0.0.1:11434/v1
RAG_EMBEDDING_API_KEY=ollama
```

这里的 `openai` 表示 OpenAI 兼容接口，不是必须使用 OpenAI 云服务。

密钥库使用本地加密文件（AES-256-GCM，条目级 nonce + AAD），主密钥默认保存在 macOS Keychain，访问会写入审计日志（不记录值）。可用命令管理：

```bash
npm run vault -- set github_token --description "GitHub token"
npm run vault -- set macmini_ssh --description "Mac mini SSH key" --file ~/.ssh/id_ed25519
npm run vault -- list
npm run vault -- get github_token
npm run vault -- rm github_token
```

Agent 可通过 `vault_get` / `vault_list` 工具访问密钥。CI 或非 macOS 环境可设置 `VAULT_MASTER_KEY`（base64 的 32 字节）或 `VAULT_PASSPHRASE`。

资产库记录机器/设备的连接信息，密钥值仍然放在 vault。资产里只保存 `secretName` 引用：

```bash
npm run assets -- add mac-mini --name "Mac mini" --kind server \
  --address 100.88.41.16 --tag mac --tag tailscale \
  --access 'ssh:label=tailscale-ssh,port=22,user=renzelin,secret=macmini_ssh,secretKind=ssh_key,exec=true'

npm run assets -- list
npm run assets -- show mac-mini
npm run assets -- doctor
```

Agent 可通过 `asset_list` / `asset_get` / `asset_connection` 查看有什么机器、怎么连、引用哪个密钥；这些工具不会返回密钥值。对显式标记 `exec=true` 的 SSH access，本地 agent 还可以调用 `asset_exec` 远程执行命令；私钥在工具内部从 vault 读取，不会进入模型上下文。资产里标记为 `ssh_key` 的密钥也会从 `vault_get` 中屏蔽，`asset_exec` 不会加载到钉钉会话。详细格式和安全限制见 [`docs/ASSETS.md`](docs/ASSETS.md)。

资产上的 `resourcePolicy`（`taskRoot`、`maxConcurrentTasks`、`reservedCpuCores`、`reservedMemoryGB`）用于任务资源分配。CPU、内存、GPU、磁盘不写死在资产里，由 `resource_probe` 通过 SSH 实时探测：

```bash
npm run resources -- list
npm run resources -- probe mac-mini
npm run resources -- allocations
npm run resources -- doctor
```

任务可以申请 `shared` 容量或 `exclusive` 整机，存储按 GB 预留并在 `taskRoot/<taskId>/` 下分配目录。不支持虚拟化、超卖、抢占和迁移；资源不足时分配失败，不会强塞。详见 [`docs/RESOURCES.md`](docs/RESOURCES.md)。

### 长期记忆文件

除 RAG 外，agent 还会维护 `data/memory/` 下的长期记忆：

```text
data/memory/
  instructions.md       用户长期指令，启动时全文加载，agent 只读
  notes/index.md        人类可读笔记索引
  notes/work.md         具体笔记，按需读取
  reported.md           已汇报内容，发送前用 memory_reported_search 查
  progress/index.md     人类可读进度索引
  progress/issue-1234.md 具体任务进度，按需读取
  index.json            自动生成的机器索引
```

启动时只加载 instructions + 最近 `MEMORY_MANIFEST_LIMIT` 条 manifest（默认 24 条），不加载全部笔记、进度或 reported。细节通过 `memory_search` 命中后再 `memory_read(path)`。agent 用 `memory_note`、`memory_progress`、`memory_reported` 在干活过程中写入，只存以后查不到的结论、承诺、偏好、进度和引用，不复制原始日志/Issue 正文。详见 [`docs/MEMORY.md`](docs/MEMORY.md)。

黑板判断默认只注入最近更新的 `BLACKBOARD_PROMPT_LIMIT=20` 条 open 事项，避免旧任务把 prompt 撑大。

### 权限与凭证代理

常驻 agent 的工具调用会经过权限层：

- `allow`：直接执行
- `ask`：生成审批请求，用户批准后重试
- `deny`：直接拦下

配置：

```bash
PERMISSIONS_ENABLED=true
PERMISSIONS_MODE=auto
PERMISSIONS_PATH=./data/permissions.json
PERMISSIONS_AUDIT_PATH=./data/permissions-audit.log
PERMISSIONS_TTL_MINUTES=30
```

审批：

```bash
npm run permissions -- list
npm run permissions -- approve <id>
npm run permissions -- deny <id>
```

`vault_fetch` 提供 HTTP 凭证代理：agent 使用 `${vault:name}` 占位符，工具内部注入密钥，响应中的密钥会被 redact。出站主机必须列入：

```bash
VAULT_FETCH_ALLOWED_HOSTS=api.github.com,api.openai.com
```

当前审批是 **block + approve + retry**，还不是自动挂起/恢复整个 session。完整设计见 [`docs/PERMISSIONS.md`](docs/PERMISSIONS.md)。

### 任务外派

任务外派是两层调度：

```text
Assistant Agent
  → Dispatcher Agent（拆解、派发、等待、汇总）
    → Worker Agent(s)
```

Assistant 使用：

- `list_agents()`：查看可用 agent
- `delegate_task(description, agent?, target?)`：默认交给 `dispatcher`
- `check_task(taskId)`：查看父任务和子任务状态
- `cancel_task(taskId)`：取消任务
- `list_tasks(status?)`：列出最近任务

Dispatcher 使用：

- `create_subtask(title, brief, agent, acceptance?, resources?)`
- `list_subtasks()`
- `check_subtask(taskId)`
- `cancel_subtask(taskId)`
- `wait_for_subtasks(timeoutSeconds?)`
- `list_resources(tags?, refresh?)`
- `probe_resource(assetId, refresh?)`

任务树持久化到 `data/tasks.json`，包含 `parentId`、`rootId`、`agentId`、`kind`。父任务只保存最终汇总，子任务保存各自结果。子任务可以声明计算/存储需求，`TaskManager` 在入队前分配、结束时释放；详见 [`docs/RESOURCES.md`](docs/RESOURCES.md)。

```bash
TASKS_DEFAULT_AGENT=dispatcher
TASKS_DISPATCHER_ENABLED=true
TASKS_MAX_SUBTASKS=8
TASKS_MAX_DEPTH=2
TASKS_DISPATCHER_WAIT_SECONDS=300
TASKS_CONCURRENCY=2
TASKS_TIMEOUT_MINUTES=30
```

Dispatcher 启用时并发至少为 2，否则父任务会占满唯一 slot。当前是阻塞式 dispatcher v1；完整的子任务完成事件、session 恢复和跨机器 resume 见 [`docs/TASKS.md`](docs/TASKS.md)。

父任务完成会通过 `TaskManager` 更新事件推送（钉钉任务会回到原会话）；本地任务用 `list_tasks` / `check_task` 查看，`check_task(parentId)` 会同时返回 children。当前还没有独立的未读 `task_inbox`。

Worker 仍支持 `local` / `pi-subagent` / `pi-rpc` / `http-a2a` 后端。钉钉会话通过 `delegate_task` 创建的任务完成后，会主动推送结果到原会话。

### 守护进程与本地 CLI

需要常驻时使用 daemon 模式。它会同时托管钉钉连接、任务队列、本地聊天 session，并在 `data/assistant.sock` 上提供本地控制接口：

```bash
npm run daemon                         # 前台运行 daemon
npm run assistant -- status            # 查看状态、任务统计
npm run assistant -- ping
npm run assistant -- chat "你好"        # 单次对话（流式输出）
npm run assistant -- chat              # 交互式对话
npm run assistant -- chat --conversation work
npm run assistant -- task list
npm run assistant -- task check <id>
npm run assistant -- shutdown
```

每个 `--conversation` 都有独立的 session 目录、消息历史和 RAG 对话 id，互不混用；默认是 `default`。assistant 只参考当前会话里你自己的消息来模仿表达风格，不会把另一个会话的语气或上下文带过来。

也可以在 `.env` 设置 `DAEMON_ENABLED=true`，让 `npm run dev` 直接进入 daemon 模式。socket 权限为 `0600`，只允许当前用户访问。

钉钉与本地 session 都有空闲回收和数量上限：`DINGTALK_SESSION_IDLE_MINUTES`（默认 120）、`DINGTALK_MAX_SESSIONS`（默认 100）；单会话限流 `DINGTALK_RATE_LIMIT_PER_MINUTE`（默认 20），单条消息上限 `DINGTALK_MAX_MESSAGE_CHARS`（默认 8000）。

### 构建与 launchd 自启

```bash
npm run build              # 输出 dist/assistant.js、client.js、vault.js、launchd.js
npm run start              # 运行构建产物（REPL）
npm run start:daemon       # 运行构建产物（daemon）
npm run daemon:install     # 写入 ~/Library/LaunchAgents 并启动
npm run daemon:status
npm run daemon:uninstall
```

launchd 会在崩溃后自动重启，日志写入 `data/logs/`。运行 `daemon:install` 前需要先执行 `npm run build`。

## 常用脚本

| 命令                         | 说明                        |
| ---------------------------- | --------------------------- |
| `npm run dev`                | 启动 assistant（REPL/钉钉） |
| `npm run daemon`             | 前台启动常驻 daemon         |
| `npm run assistant`          | 本地 CLI 控制 daemon        |
| `npm run dingtalk:check`     | 验证钉钉凭证与 Stream 连接  |
| `npm run dingtalk:dws-check` | 检查 B 上的 DWS 网关        |
| `npm run dingtalk:history`   | 手动导入指定群历史消息      |
| `npm run dingtalk:sync`      | 按配置增量同步历史消息      |
| `npm run gateway`            | 前台启动 DWS 网关（B 机）   |
| `npm run dws-watch`          | 监听钉钉新消息（B 机）      |
| `npm run login`              | 登录订阅账号或保存模型凭证  |
| `npm run model:check`        | 查看当前可用的模型与账号    |
| `npm run daemon:install`     | 安装 launchd 自启项         |
| `npm run daemon:status`      | 查看 launchd 状态           |
| `npm run build`              | 构建生产产物到 `dist/`      |
| `npm run vault`              | 管理本地密钥库              |
| `npm run assets`             | 管理机器/设备资产库         |
| `npm run permissions`        | 查看/批准/拒绝工具审批      |
| `npm run typecheck`          | TypeScript 类型检查         |
| `npm run lint`               | Biome 检查                  |
| `npm run lint:fix`           | Biome 自动修复              |
| `npm test`                   | Vitest 运行测试             |
| `npm run test:smoke`         | 构建产物的 daemon 冒烟测试  |

## 目录结构

```
apps/assistant/          # daemon + CLI 入口
apps/dws-gateway/        # B 机 DWS 网关（历史只读 + 发送/回复白名单）
packages/
  config/                # zod 配置 schema 与加载
  core/                  # pi 会话装配、事件流、模型 provider
  rag/                   # 历史聊天知识库
  vault/                 # 加密密钥库
  assets/                # 机器/设备资产库与 agent 工具
  memory/                # 长期记忆文件与 agent 工具
  permissions/           # 权限策略、审批队列与凭证代理
  agents/                # agent registry 与任务路由
  channel-dingtalk/      # 钉钉 Stream 通道
  dingtalk-dws/          # DWS 网关客户端与历史消息导入
  tasks/                 # 任务外派（AgentDispatcher）
  resources/             # 计算/存储探测、容量预留与租约
apps/dws-watch/          # B 机实时消息监听（单聊审阅）
docs/PLAN.md             # 架构与里程碑
docs/DWS_GATEWAY.md      # DWS 历史导入部署说明
docs/DWS_REVIEW.md       # DWS 实时审阅部署说明
docs/RESOURCES.md        # 计算/存储资源探测与分配
```

## 当前进度

- [x] M0 脚手架
- [x] M1 核心对话
- [x] M2 RAG
- [x] M3 Vault
- [x] M4 钉钉
- [x] M5 任务外派
- [x] M6 加固
- [x] DWS 历史聊天导入
- [x] DWS 实时消息审阅（RAG + 模型判断 + 本地黑板 + 白名单单聊回复；黑板不推送）

## 安全

密钥只应存放于 Vault；`.env` 仅用于启动引导配置，且已被 `.gitignore` 忽略。日志通过 pino 递归脱敏（api key、token、secret、password、authorization 等），配置摘要不包含明文密钥。控制 socket 仅当前用户可读写，钉钉消息有去重、限流和长度限制。
