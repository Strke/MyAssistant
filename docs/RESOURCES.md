# 计算与存储资源

资源管理把“机器怎么连”和“机器有什么”分开：

```text
data/assets.json                 资产清单：SSH、标签、任务目录策略
data/resource-probes.json        最近一次实时探测缓存
data/resource-allocations.json   当前任务资源租约
```

资产里不写死 CPU、内存、GPU、磁盘容量。`resource_probe` 通过 SSH 登录机器实时查询：

- `uname -s` / `uname -m`
- CPU 核数
- 物理内存
- `nvidia-smi`（如果有）
- `df -kP`
- load average

探测命令固定、只读，不需要 sudo，也不会返回 SSH 私钥。

## 前提

资源管理需要：

```bash
ASSETS_ENABLED=true
ASSET_EXEC_ENABLED=true
RESOURCES_ENABLED=true
```

并且资产里要有一个 `execEnabled=true` 的 SSH access，vault 里要有对应的 `ssh_key`。没有可执行 SSH 的资产不会被当作资源。

## 资产上的资源策略

硬件参数靠探测，策略靠资产配置：

```bash
npm run assets -- update mac-mini \
  --task-root /Users/renzelin/myassistant/tasks \
  --max-tasks 3 \
  --reserve-cpu 1 \
  --reserve-memory 2
```

字段：

| 字段                 | 默认                       | 含义                         |
| -------------------- | -------------------------- | ---------------------------- |
| `taskRoot`           | `$HOME/.myassistant/tasks` | 任务目录根路径               |
| `maxConcurrentTasks` | `2`                        | 共享模式下最多同时跑几个任务 |
| `reservedCpuCores`   | `1`                        | 留给系统/其他服务的 CPU      |
| `reservedMemoryGB`   | `2`                        | 留给系统/其他服务的内存      |

`taskRoot` 必须落在要使用的磁盘挂载点内。例如要使用 `/data`，就设置：

```bash
--task-root /data/myassistant/tasks
```

否则存储预留会选到 `$HOME` 所在的磁盘，而不是 `/data`。

## 共享与独占

不支持虚拟化，不代表不能共享。资源分配是**协作式容量预留**：

```text
shared     多个轻任务可以共用一台机器，按 CPU/内存/GPU 预留
exclusive  一个重任务独占整台机器
```

默认 `shared`。构建、压测、大测试集、GPU 训练建议显式 `exclusive`。

共享没有硬隔离：

- Linux 后续可以用 cgroups 限制，但当前没有自动创建
- macOS 没有 cgroups，只能靠 `nice`、监控和约定
- APFS 没有简单的目录硬配额
- GPU 默认整卡分配，不假设 MIG / vGPU
- 不会超卖，不会抢占，不会迁移

资源不足时任务不会被强行塞进去，`allocate` 会返回 `ResourceUnavailable`。

## GPU

GPU 默认整卡：

```json
{ "type": "NVIDIA A10", "count": 1, "memoryGB": 24 }
```

请求可以写型号或型号的一部分：

```json
"gpu": { "type": "A10", "count": 1 }
```

独占模式下机器上的所有 GPU 都会记到该任务名下，避免其他任务复用。

## 存储

存储按 GB 预留，不创建虚拟磁盘。每个任务获得一个目录：

```text
<taskRoot>/<taskId>/
```

分配记录里包含：

```json
{
  "kind": "storage",
  "assetId": "storage-1",
  "storageGB": 20,
  "mount": "/data",
  "taskRoot": "/data/myassistant/tasks",
  "path": "/data/myassistant/tasks/task_xxx",
  "mode": "rw"
}
```

任务结束、失败、取消、超时或 daemon 重启恢复时，都会释放租约。目录本身不会自动删除，避免误删排查材料；需要时由 worker 在任务里清理。

## 任务如何申请

`NewAgentTask` / `create_subtask` 支持：

```json
{
  "compute": {
    "tags": ["linux", "build"],
    "cpuCores": 4,
    "memoryGB": 8,
    "mode": "shared",
    "gpu": { "type": "A10", "count": 1 }
  },
  "storage": {
    "tags": ["ssd"],
    "gigabytes": 20,
    "mode": "rw"
  }
}
```

字段都可以省略：

- `cpuCores` 默认 1
- `memoryGB` 默认 2
- GPU `count` 默认 1
- `storage.gigabytes` 默认 1
- compute `mode` 默认 `shared`
- storage `mode` 默认 `rw`

`tags` 要求全部匹配。

分配算法：

```text
1. 过滤 active 且有可执行 SSH 的资产
2. 按 tags 过滤
3. 读取实时探测缓存，必要时重新探测
4. exclusive：要求机器当前没有任何租约
5. shared：检查 CPU/内存余量、GPU 余量、任务槽位
6. 选择最合适的机器（best-fit，尽量填满已有机器）
7. 存储优先放在 compute 机器上，并选择 taskRoot 所在磁盘
8. 原子写入 data/resource-allocations.json
```

## CLI

```bash
npm run resources -- list
npm run resources -- list --tag linux --refresh
npm run resources -- probe mac-mini
npm run resources -- allocations
npm run resources -- release task_xxx
npm run resources -- doctor
```

`list` 示例：

```text
mac-mini (Mac mini, server)
  cpu/memory: 8C/16G; free 5C/10G
  gpu: none; free none
  tasks: 1/3
  disks: / 220G free of 500G
  tags: mac, assistant
  load: 1.20 1.10 0.90
```

## Agent 工具

本地会话和 Dispatcher 可见：

```text
list_resources(tags?, refresh?)
probe_resource(assetId, refresh?)
```

Dispatcher 的 `create_subtask` 额外接受 `resources`：

```text
create_subtask(
  title="跑集成测试",
  brief="...",
  agent="pi-local",
  resources={
    compute: { tags: ["linux"], cpuCores: 4, memoryGB: 8, mode: "shared" },
    storage: { tags: ["ssd"], gigabytes: 10, mode: "rw" }
  }
)
```

Dispatcher 只声明需求。真正的分配、记账和释放由 `TaskManager` 调用 `ResourceManager` 完成：

```text
delegate
  → allocate(taskId, request)
  → 写入任务记录
  → 入队执行

succeeded / failed / cancelled / timeout / restart-recovery
  → release(taskId)
```

Worker session 会拿到一个**受限的 `asset_exec`**：只能看到该任务分配到的资产和 access，不能操作其他机器。Worker prompt 会带上：

```text
Resource allocations:
- compute on build-1, accessId=ssh, mode=shared, 4 CPU, 8 GB RAM, ...

Remote execution:
- Use asset_exec with the matching id and accessId for commands on that machine.
- Put files under the allocated task directory.
```

计算任务应该在分配到的机器上执行，本地 shell 只用于编排。分配了存储时，worker 可以用 `asset_exec` 在存储机器上创建任务目录；目前不会自动删除任务目录。

`list_resources` 和 `probe_resource` 不会加载到钉钉会话，和 `asset_exec` 一样只在本地会话可用。

## 配置

```bash
RESOURCES_ENABLED=true
RESOURCES_PROBE_TTL_MINUTES=15
RESOURCES_PROBE_PATH=./data/resource-probes.json
RESOURCES_ALLOCATIONS_PATH=./data/resource-allocations.json
ASSET_EXEC_ENABLED=true
ASSET_EXEC_TIMEOUT_SECONDS=60
ASSET_EXEC_MAX_OUTPUT_CHARS=12000
```

探测缓存默认 15 分钟。分配重任务前可以在工具里传 `refresh=true` 强制刷新。

## 边界

当前不做：

- 创建虚拟机、容器或 cgroup
- CPU/内存超卖
- GPU 时间切片 / MIG / vGPU
- 抢占、迁移、跨机器资源池调度
- 自动清理任务目录

当前保证：

- 同一个任务重复 `allocate` 是幂等的
- 释放也是幂等的
- daemon 重启后清理没有对应 pending/running 任务的孤儿租约
- 分配失败不会创建任务
- 释放失败会记录错误，但不会阻塞任务完成
