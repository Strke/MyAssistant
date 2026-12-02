# 长期记忆文件

常驻 agent 的记忆分成三层：

```text
Markdown 文件       source of truth，人类可读、可编辑
index.json          由文件生成的索引：path/type/scope/tags/summary/updatedAt
Boot Manifest       每次启动只加载最近少量索引，不加载全部笔记
```

RAG（`data/assistant.db`）仍然是历史消息检索层；`data/memory/` 是 Agent 自己维护的长期记忆。

## 目录结构

```text
data/memory/
  instructions.md       用户长期指令，每次启动全文加载，agent 只读
  notes/
    index.md            人类可读索引
    work.md             具体笔记，按需读取
    preferences.md
  reported.md           已经发送/汇报过的内容
  progress/
    index.md            人类可读索引
    issue-1234.md       具体任务进度，按需读取
  index.json            自动生成的机器索引
```

启动时只加载：

```text
instructions.md 全文（最多 4000 字符）
最近 N 条 memory manifest（默认 24 条，最多 3000 字符）
```

`notes/index.md`、`progress/index.md` 和 `reported.md` **不再每次启动全量加载**。  
细节通过 `memory_search` + `memory_read` 按需取。

## Front matter

`memory_note` / `memory_progress` 会自动写 front matter：

```md
---

id: issue-1234
type: progress
scope: work
tags: github, bug
summary: 跟进 #1234，等待复现
updatedAt: 1796...
---

# Issue 1234

完成：已复现
剩余：定位失败用例
下一步：看 CI 日志
相关：https://github.com/acme/repo/issues/1234
```

没有 front matter 的旧文件也能被索引：会用文件名、首行和文件 mtime 兜底。

## 工具

- `memory_search(query, type?, scope?, tags?, limit?)`
  搜索 notes/progress，返回 path、summary、snippet；不会把所有正文塞进上下文。
- `memory_read(path)`
  读取命中的具体文件。
- `memory_note(name, summary, content, tags?, scope?)`
  写笔记，自动更新 `notes/index.md` 和 `index.json`。
- `memory_progress(taskId, summary, content, tags?, scope?)`
  写任务进度，自动更新 `progress/index.md` 和 `index.json`。
- `memory_forget(path)`
  删除笔记/进度并清理索引。
- `memory_reported_search(query?, channel?, limit?)`
  发送前查“是不是已经汇报过”。
- `memory_reported(text, channel?, reference?)`
  追加一条已汇报记录。

## 推荐工作流

### 跟进任务

```text
memory_progress(
  taskId: "issue-1234",
  summary: "跟进 #1234，等待复现",
  content: "# Issue 1234\n\n完成：已复现\n剩余：定位失败用例\n下一步：看 CI 日志\n相关：https://github.com/acme/repo/issues/1234",
  tags: "github,bug",
  scope: "work"
)
```

下次启动 manifest 里会出现：

```text
- [progress] progress/issue-1234.md | scope=work | tags=github,bug | 2026-12-02 | 跟进 #1234，等待复现
```

### 查找细节

```text
memory_search("issue 1234 复现")
→ progress/issue-1234.md + snippet

memory_read("progress/issue-1234.md")
→ 完整进度
```

### 避免重复汇报

```text
memory_reported_search("issue 1234", channel="dingtalk")
→ 已发过就不发

memory_reported(
  text: "已把 #1234 修复进度发到钉钉",
  channel: "dingtalk",
  reference: "msg..."
)
```

## 写入原则

只存以后查不到的东西：

- 用户长期偏好、纠正过的地方
- 已做决定、承诺、截止时间、未解决问题
- 任务做到哪一步、下一步是什么
- 已汇报过什么、发到哪个渠道
- GitHub Issue / PR / 文档的链接或 ID

不要存：

- Issue 正文、日志全文、聊天原文
- 可以从 RAG、GitHub、DWS 再查到的细节
- 密钥、token、密码（只放 vault）
- 临时状态、无长期价值的寒暄

## Token 预算

```text
instructions      ≤ 4000 字符
manifest          ≤ 3000 字符，默认 24 条
memory_search     只返回 top 3–5 条 snippet
memory_read       只读命中的 1–2 个文件
```

因此记忆文件即使有几百条，启动上下文也不会线性增长。

## 配置

```bash
MEMORY_ENABLED=true
MEMORY_PATH=./data/memory
MEMORY_MANIFEST_LIMIT=24
```

## 还没做的部分

后续计划已经单独记录在 [`MEMORY_ROADMAP.md`](MEMORY_ROADMAP.md)：

- P0：任务/发送/compaction 自动写回
- P1：黑板归档与合并
- P2：Scheduler + Dreaming
- P3：索引性能（SQLite FTS5/增量）
- P4：记忆安全
- P5：memory_read 预算

当前暂缓实施，先做其他事情。
