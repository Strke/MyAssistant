# 任务外派与 Dispatcher

任务外派现在是两层调度：

```text
Assistant Agent
  对用户负责：理解需求、汇总结果
        │ delegate_task(agent="dispatcher")
        ▼
Dispatcher Agent
  对任务树负责：拆解、派发、等待、汇总
        │ create_subtask
        ├── Worker Agent A
        ├── Worker Agent B
        └── Worker Agent C
```

Assistant 只拿父任务结果；子任务细节留在任务树里。

## 任务树

`AgentTask` 新增：

```ts
parentId?: string;
rootId?: string;
agentId?: string;
kind?: "task" | "subtask";
```

关系：

```text
parent task (dispatcher)
  ├── child task (worker)
  ├── child task (worker)
  └── child task (worker)
```

父任务只保存最终 output；子任务保存各自 output/error。  
`check_task(parentId)` 会同时带出 children 状态。

## Agent Registry

新增 `packages/agents`：

- `AgentRegistry`
- `RoutingTaskExecutor`
- `AgentDefinition`

当前默认注册：

```text
dispatcher   Task Dispatcher，负责拆解和派发
pi-local     默认 worker，执行具体任务
```

`TASKS_BACKEND` 决定 worker 使用哪种 backend：

```bash
TASKS_BACKEND=local | pi-subagent | pi-rpc | http-a2a
```

Dispatcher 本身始终使用本地 pi session。

## 工具

Assistant 可见：

```text
list_agents()
delegate_task(description, agent?, target?)
check_task(taskId)
cancel_task(taskId)
list_tasks(status?)
```

Dispatcher 可见：

```text
create_subtask(title, brief, agent?, acceptance?, resources?)
list_subtasks()
check_subtask(taskId)
cancel_subtask(taskId)
wait_for_subtasks(timeoutSeconds?)
list_resources(tags?, refresh?)
probe_resource(assetId, refresh?)
```

`create_subtask` 可以声明计算/存储需求，例如：

```json
{
  "compute": { "tags": ["linux"], "cpuCores": 4, "memoryGB": 8, "mode": "shared" },
  "storage": { "tags": ["ssd"], "gigabytes": 10, "mode": "rw" }
}
```

Dispatcher 只声明需求；`TaskManager` 在任务入队前调用 `ResourceManager` 分配资源，任务结束/失败/取消时释放。资源不足时 `create_subtask` 返回错误文本，Dispatcher 应降低需求、换标签或报告 blocked。详见 [`RESOURCES.md`](RESOURCES.md)。

`delegate_task` 默认 agent：

```bash
TASKS_DEFAULT_AGENT=dispatcher
```

如果 dispatcher 未启用，会回退到默认 worker。

## 执行流程

```text
1. Assistant 总结成自包含 task brief
2. delegate_task 给 dispatcher，创建 parent task
3. Dispatcher 拆成 subtasks
4. create_subtask 为每个子任务声明资源需求
5. TaskManager 分配资源；失败则子任务不创建
6. Worker 执行，结果写回 child
7. Dispatcher 调 wait_for_subtasks
8. 全部 terminal 后，Dispatcher 写最终报告
9. Parent task 成功/失败，资源租约释放
10. Assistant 通过通知或 check_task 看到结果
```

Dispatcher 不在第一步就阻塞等待；它通过 `wait_for_subtasks` 分段等待。  
v1 仍是阻塞式 dispatcher：Dispatcher session 会占用一个 worker slot，直到父任务完成。

## 状态同步

当前：

- 父任务完成/失败时，`TaskManager` 发出更新事件
- 从钉钉发起的任务会带 `notify`，完成时推回原会话
- 本地任务用 `list_tasks` / `check_task` 查询
- `check_task(parentId)` 会同时返回 children 状态和结果

还没有独立的 `task_inbox` / 未读状态队列；assistant 下次看到任务状态目前依赖：

```text
钉钉完成通知
或
用户再次询问 / assistant 主动 list_tasks / check_task
```

后续可以加一个 `task_inbox`，把未读的父任务状态注入下一次 session。

## 配置

```bash
TASKS_ENABLED=true
TASKS_BACKEND=local
TASKS_DEFAULT_AGENT=dispatcher
TASKS_DISPATCHER_ENABLED=true
TASKS_MAX_SUBTASKS=8
TASKS_MAX_DEPTH=2
TASKS_DISPATCHER_WAIT_SECONDS=300
TASKS_CONCURRENCY=2
TASKS_TIMEOUT_MINUTES=30
```

注意：

- Dispatcher 启用时 `TASKS_CONCURRENCY` 至少为 2；否则父任务占用唯一 slot，子任务无法运行
- 运行时会自动把低于 2 的并发提升到 2，并打 warning

## 限制与安全

- 最大子任务数：`TASKS_MAX_SUBTASKS`
- 最大深度：`TASKS_MAX_DEPTH`
- 父任务超时：`TASKS_TIMEOUT_MINUTES`
- Dispatcher 只能派发给注册过的 worker
- Dispatcher 不加载 `bash` / `write` / `edit` / `asset_exec` / `vault_get` / `vault_fetch`
- 分配了资源的 worker 会拿到一个只覆盖该任务资产的受限 `asset_exec`；命令审计写入 `ASSET_EXEC_AUDIT_PATH`
- Dispatcher 不直接面向用户；不能向用户提问
- 子任务 brief 不允许包含密钥
- `delegate_task` 仍然经过权限审批；批准父任务后，子任务不再逐个审批
- Worker 没有 task 工具，不能递归派发

## 当前边界

v1 是**阻塞式 Dispatcher**：

- Dispatcher 运行期间占用一个并发 slot
- 子任务完成后通过父任务内的 polling 感知
- 没有 Event Inbox / session 暂停恢复
- 没有跨机器 dispatcher resume
- daemon 重启时，未完成的 parent/child 任务会按现有恢复逻辑标记失败，不会自动续跑

后续 v2 可以改成：

```text
Dispatcher 派发后结束
  → 子任务完成事件
  → 恢复 dispatcher session
  → 检查是否全部完成
  → 写父任务结果
```

这需要事件收件箱和 deferred resume，和权限模块的完整 Deferred tool calls 是同一套基础设施。
