# 记忆模块后续计划

> 状态：已记录，暂缓实施。  
> 记录时间：2026-12-02  
> 当前版本：Markdown 存储 + `index.json` manifest + `memory_search` + `memory_read` 按需加载。

## 已完成（v2）

- `data/memory/` 四类文件：instructions、notes、reported、progress
- notes/progress 自动写 front matter
- `index.json` 机器索引
- 启动只加载 instructions + 最近 N 条 manifest
- `memory_search` / `memory_reported_search`
- `memory_note` / `memory_progress` / `memory_forget` / `memory_reported`
- 黑板 prompt 只注入最近 20 条 open 事项
- 摘要结构化并硬限制 800 字符

## P0：自动写回

目标：不再依赖模型主动调用记忆工具，关键节点由系统自动落盘。

### P0.1 任务进度自动写回

- 任务创建、running、succeeded、failed、cancelled 时更新 `progress/<taskId>.md`
- 内容至少包含：状态、开始/结束时间、已完成、剩余、错误、结果引用
- 索引自动更新，不需要 agent 手动调用 `memory_progress`

验收：

- 新建一个任务后，`progress/index.md` 和 `progress/<taskId>.md` 自动出现
- 任务完成后文件状态和结果同步更新
- 服务重启后进度仍可读

### P0.2 已汇报自动记录

- 任务完成通知发送成功后追加 `reported.md`
- 自动回复/黑板推送成功后追加 `reported.md`
- 发送前可选自动调用 `memory_reported_search` 做重复检查

验收：

- 同一条任务完成通知不会重复发送
- `reported.md` 有渠道、时间和引用

### P0.3 compaction 前写回

- 在 session 压缩前提取：决定、承诺、偏好、开放问题
- 写入 notes/progress 后再允许压缩
- 不把原始长对话复制进记忆文件

验收：

- 压缩后新 session 仍能通过 memory_search 找到关键承诺和进度

## P1：黑板归档/合并

当前 `data/blackboard.json` 仍有约 205 条，其中 200 条 open。  
prompt 已限制为最近 20 条，但文件本身和 `render()` 仍然很大。

计划命令：

```bash
npm run blackboard -- review
npm run blackboard -- archive --older-than 14d --dry-run
npm run blackboard -- archive --older-than 14d
npm run blackboard -- merge-duplicates --dry-run
```

要求：

- 默认 dry-run
- 归档到 `data/blackboard-archive.json`
- 可按标题相似度合并重复事项
- 归档前显示数量、时间范围、样例
- 不删除，只移动

验收：

- open 事项收敛到活跃工作集
- `render()` 不再生成超大消息
- 归档内容仍可查询/恢复

## P2：Scheduler + Dreaming

### P2.1 Scheduler

Dreaming 的前置依赖。需要：

- 一次性任务
- 周期任务
- 持久化
- 重启补跑
- 时区
- 失败重试
- 到点后复用现有消息发送链路

### P2.2 Dreaming

空闲/夜间任务：

- 读取最近会话摘要、reported、progress
- 合并重复 notes
- 标记 stale progress
- 提炼跨多次运行的稳定偏好
- 生成 diff
- notes/progress 可自动写，instructions 只建议不自动改
- 写入前保留备份/审计

验收：

- 过时笔记被标记或合并
- 不丢关键承诺
- instructions 不被自动修改

## P3：索引性能

当前每次 session 会扫描 notes/progress 重建 `index.json`。  
几百条没问题，几千条时改成：

- SQLite FTS5（项目已有 SQLite）
- 增量索引，而不是全量扫描
- 文件 mtime/hash 判断变更
- 中文检索可用 trigram

触发条件：

- 启动时索引重建超过约 200ms
- 或 notes/progress 超过约 1000 条

## P4：记忆安全

当前 `data/memory` 是 `0600` 明文。后续可选：

- vault 派生密钥加密敏感 notes
- 敏感字段只存 vault 引用
- 记忆文件备份加密
- dreaming 写入审计

## P5：Memory Read 预算

`memory_read` 当前最多返回 40k 字符。后续可加：

- offset/limit 分页
- 只返回命中段落
- 大文件自动摘要
- 读取前提示文件大小

## 暂不做

- 不把完整 Issue/日志/聊天原文写进记忆文件
- 不自动修改 `instructions.md`
- 不在没有 dry-run 的情况下批量删除黑板或记忆
- 不把密钥写进 `data/memory`
