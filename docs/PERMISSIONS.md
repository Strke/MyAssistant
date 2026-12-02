# 权限与凭证代理

常驻 agent 默认无人值守，所以每次工具调用都要经过一层策略判断：

```text
allow  直接执行
ask    挂起，等待用户批准
deny   直接拦下
```

当前实现分成三块：凭证代理、规则分类器、审批队列。

## 1. 凭证存储与代理

密钥仍然在 `data/vault.enc`，加密存储。Agent 不需要拿到明文。

### vault_fetch

`vault_fetch` 是一个进程内 HTTP 凭证代理：

```text
Agent 发出：POST https://api.github.com/... 
            Authorization: Bearer ${vault:github_token}

工具内部：读取 vault → 替换占位符 → 发请求
Agent 收到：响应 body（如果回显了密钥，替换为 [redacted]）
```

特点：

- 只允许 `VAULT_FETCH_ALLOWED_HOSTS` 中的主机
- 禁止 URL 内嵌账号密码
- 默认不跟随重定向，避免跳转到非白名单主机
- 响应会 redact 本次使用的密钥值
- 密钥值不进入模型上下文

配置：

```bash
VAULT_FETCH_ALLOWED_HOSTS=api.github.com,api.openai.com
VAULT_FETCH_TIMEOUT_SECONDS=30
VAULT_FETCH_MAX_RESPONSE_CHARS=20000
```

白名单为空时不会注册 `vault_fetch` 工具。

### 其他凭证路径

- `vault_get`：高风险，默认 `ask`，并在工具内部保护资产引用的 SSH key
- `asset_exec`：SSH 私钥在工具内部读取，不进入上下文
- DWS gateway：B 机上的 DWS 命令代理，凭证留在 B
- `vault_fetch`：本地会话可用，钉钉会话不加载

## 2. Auto mode 规则分类器

配置：

```bash
PERMISSIONS_ENABLED=true
PERMISSIONS_MODE=auto
PERMISSIONS_PATH=./data/permissions.json
PERMISSIONS_AUDIT_PATH=./data/permissions-audit.log
PERMISSIONS_TTL_MINUTES=30
```

模式：

- `auto`：低风险放行，中风险审批，高风险直接拒绝
- `strict`：低风险放行，其余审批；显式危险规则仍然拒绝
- `off`：全部放行，仅用于调试

当前规则：

| 工具/动作                                                            | 默认                       |
| -------------------------------------------------------------------- | -------------------------- |
| `read` / `ls` / `grep` / `find`                                      | allow，敏感路径 deny       |
| `memory_read/list/search`、`asset_list/get/connection`、`vault_list` | allow                      |
| `list_agents`、`list_tasks`、`check_task`                            | allow                      |
| `memory_note/progress/reported`                                      | allow                      |
| `memory_forget`                                                      | ask                        |
| `vault_get`                                                          | ask                        |
| `vault_fetch`                                                        | allow（工具内部限制 host） |
| `asset_exec`                                                         | ask；危险命令 deny         |
| `bash` 只读命令                                                      | allow                      |
| `bash` 其他                                                          | ask                        |
| `write` / `edit` 工作区内                                            | allow                      |
| `write` / `edit` 工作区外                                            | ask                        |
| `.env`、`vault.enc`、`.ssh`、`id_*` 等敏感路径                       | deny                       |
| `data/memory/instructions.md` 写入                                   | deny                       |
| `delegate_task` / `cancel_task`                                      | ask                        |
| 未知工具                                                             | ask                        |

危险命令直接 deny，包括：

- `rm -rf /`、`rm -rf ~`
- `mkfs`、`dd if=`
- `shutdown` / `reboot`
- fork bomb
- `curl ... | sh` / `wget ... | bash`
- 修改根目录权限、sudo 删除、删除 SSH 材料

`delegate_task` 批准后，子任务 worker 不再逐工具审批；委派动作本身就是审批点。

## 3. 审批队列（Deferred approval v1）

当策略返回 `ask`：

1. 工具调用被 pi 的 `tool_call` hook 拦下
2. 系统生成 `perm_...` 请求，写入 `data/permissions.json`
3. Agent 收到错误原因和请求 id
4. 用户执行：

```bash
npm run permissions -- list
npm run permissions -- approve perm_xxx
# 或
npm run permissions -- deny perm_xxx
```

`list` 会显示脱敏后的参数预览，例如命令、任务描述、资产 id 或文件路径；不会显示 token/password 等字段。

5. 用户让 agent 重试同一个工具调用
6. 批准后存在一次性 grant；相同工具 + 相同参数哈希的下一次调用放行
7. grant 被消费后，再调用需要重新审批

deny 在 TTL 内对相同调用持续生效。

审批文件权限 `0600`，审计日志：

```text
data/permissions-audit.log
```

只记录工具名、参数哈希、风险、请求 id，不记录参数正文。

### 与完整 Deferred tool calls 的差异

当前是 **block + approve + retry**：

- 不会自动挂起整个 session
- 不会自动把审批结果写回 Event Inbox 并恢复 session
- 用户需要让 agent 重试

完整版本需要：

- 事件收件箱
- session 暂停/恢复
- 审批卡片/MCP Apps
- 自动 resume 时重新发起原工具调用

这是下一步工作，不是当前已实现能力。

## 文件

```text
data/permissions.json         pending/approved/denied 请求 + 一次性 grant
data/permissions-audit.log    审批审计
```

## CLI

```bash
npm run permissions -- list
npm run permissions -- list --json
npm run permissions -- approve <id>
npm run permissions -- deny <id>
```

## 注意

- `PERMISSIONS_MODE=off` 会让所有工具直接放行，只建议临时调试
- `vault_fetch` 的 host 白名单是最重要的出站边界
- `asset_exec` 和 `vault_fetch` 只加载到本地会话，不加载到钉钉会话
- 规则分类器是确定性的，不是大模型判断；高风险模式要持续补充
- 所有审批/拒绝都需要人工判断，自动化不能替代最终授权
