# 长期记忆文件

常驻 agent 的记忆分成两层：

```text
data/assistant.db   RAG：历史消息、chunks、向量检索
data/memory/        Agent 自己维护的长期记忆文件
```

RAG 是“可检索的历史日志”，`data/memory/` 是“以后查不到、必须留下来的东西”。

## 目录结构

```text
data/memory/
  instructions.md       用户长期指令，每次启动全文加载，agent 只读
  notes/
    index.md            笔记索引，每次启动加载
    work.md             具体笔记，按需读取
    preferences.md
  reported.md           已经发送/汇报过的内容，防重复
  progress/
    index.md            活跃任务进度索引，每次启动加载
    issue-1234.md       具体任务进度，按需读取
```

启动时会自动创建这些文件和目录，权限为 `0600`。`instructions.md` 由用户编辑，agent 不能覆盖。

## 启动加载

每次创建 agent session 时，会把下面内容拼到系统提示词后面：

1. `instructions.md` 全文（最多 4000 字符）
2. `notes/index.md`（最多 2000 字符）
3. `progress/index.md`（最多 2000 字符）
4. `reported.md` 末尾（最多 2000 字符）

只加载索引，不加载所有笔记和进度正文。需要细节时 agent 调 `memory_read(path)`。

这个块是固定的，放在系统提示词里；当前事件和对话历史仍然在后面，便于 prompt caching。

## 工具

- `memory_read(path)`：读 `notes/work.md`、`progress/issue-1234.md` 等
- `memory_list()`：列出记忆文件
- `memory_note(name, summary, content)`：写笔记并自动更新 `notes/index.md`
- `memory_progress(taskId, summary, content)`：写任务进度并自动更新 `progress/index.md`
- `memory_forget(path)`：删除过时笔记/进度并移除对应索引
- `memory_reported(text, channel?, reference?)`：追记“已经汇报过”，防重复发送

`memory_read` 只能读 `instructions.md`、`reported.md`、`notes/*.md`、`progress/*.md`。  
`instructions.md` 不允许 agent 写入。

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

每条笔记/进度尽量带引用：

```text
相关：https://github.com/acme/repo/issues/1234
消息：msg...
```

## 典型使用

跟进 Issue：

```text
memory_progress(
  taskId: "issue-1234",
  summary: "跟进 #1234，等待复现",
  content: "# Issue 1234\n\n完成：已复现\n剩余：定位失败用例\n下一步：看 CI 日志\n相关：https://github.com/acme/repo/issues/1234"
)
```

避免重复汇报：

```text
memory_reported(
  text: "已把 #1234 的修复进度发到钉钉",
  channel: "dingtalk",
  reference: "msg..."
)
```

用户偏好：

```text
memory_note(
  name: "preferences",
  summary: "沟通偏好：简洁、先给结论",
  content: "# 沟通偏好\n\n- 先给结论，再给细节\n- 不要重复已汇报内容"
)
```

## 配置

```bash
MEMORY_ENABLED=true
MEMORY_PATH=./data/memory
```

## 还没做的部分

- Dreaming：定期离线整理、合并、去重、标记过时
- 自动从任务完成事件写 `progress/`，目前需要 agent 主动调用工具
- `reported.md` 与任务通知/钉钉发送链路的自动联动
- 记忆文件的全文检索
- 记忆文件加密（当前是 `0600` 明文，密钥仍在 vault）

这些会在后续迭代里补。
