import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import type { MemoryStore } from "./store";

const MAX_READ_CHARS = 40_000;

interface MemoryReadParams {
  path: string;
}

interface MemoryNoteParams {
  name: string;
  summary: string;
  content: string;
  tags?: string;
  scope?: string;
}

interface MemoryProgressParams {
  taskId: string;
  summary: string;
  content: string;
  tags?: string;
  scope?: string;
}

interface MemorySearchParams {
  query: string;
  type?: "note" | "progress" | "all";
  scope?: string;
  tags?: string;
  limit?: number;
}

interface MemoryReportedSearchParams {
  query?: string;
  channel?: string;
  limit?: number;
}

interface MemoryForgetParams {
  path: string;
}

interface MemoryReportedParams {
  text: string;
  channel?: string;
  reference?: string;
}

function cap(text: string): string {
  if (text.length <= MAX_READ_CHARS) {
    return text;
  }
  return `${text.slice(0, MAX_READ_CHARS)}\n… (truncated)`;
}

export function createMemoryTools(store: MemoryStore): ToolDefinition[] {
  const memoryRead = defineTool({
    name: "memory_read",
    label: "Memory Read",
    description:
      "Read one durable memory file, for example notes/work.md or progress/task-1234.md. Read details only when the boot memory index says the file is relevant.",
    parameters: obj({
      path: str({ description: "Relative path, for example notes/work.md." }),
    }),
    execute: async (_toolCallId, rawParams) => {
      const params = rawParams as MemoryReadParams;
      const content = await store.read(params.path);
      if (content === undefined) {
        return {
          content: [{ type: "text", text: `Memory file not found: ${params.path}` }],
          details: { found: false } as Record<string, unknown>,
        };
      }
      return {
        content: [{ type: "text", text: cap(content) }],
        details: { found: true, path: params.path } as Record<string, unknown>,
      };
    },
  });

  const memoryList = defineTool({
    name: "memory_list",
    label: "Memory List",
    description: "List durable memory note and progress files with sizes and update times.",
    parameters: obj({}),
    execute: async () => {
      const files = await store.list();
      if (files.length === 0) {
        return {
          content: [{ type: "text", text: "Memory is empty." }],
          details: { count: 0 } as Record<string, unknown>,
        };
      }
      const text = files
        .map(
          (file) =>
            `- ${file.path} (${file.size} bytes, ${new Date(file.updatedAt).toISOString()})`,
        )
        .join("\n");
      return {
        content: [{ type: "text", text }],
        details: { count: files.length } as Record<string, unknown>,
      };
    },
  });

  const memorySearch = defineTool({
    name: "memory_search",
    label: "Memory Search",
    description:
      "Search durable notes and task progress by keyword, scope or tags. Returns matching paths, summaries and short snippets; use memory_read(path) for the full file. This is the preferred way to find memory details without loading all notes.",
    parameters: obj({
      query: str({ description: "Keyword or phrase to search for." }),
      type: opt(str({ description: "note, progress, or all. Defaults to all." })),
      scope: opt(str({ description: "Only search a specific scope." })),
      tags: opt(str({ description: "Comma-separated tags that must all match." })),
      limit: opt(num({ description: "Maximum results, default 5.", minimum: 1, maximum: 20 })),
    }),
    execute: async (_toolCallId, rawParams) => {
      const params = rawParams as MemorySearchParams;
      const type = params.type === "note" || params.type === "progress" ? params.type : "all";
      const hits = await store.search(params.query, {
        type,
        scope: params.scope,
        tags: params.tags?.split(","),
        limit: params.limit,
      });
      if (hits.length === 0) {
        return {
          content: [{ type: "text", text: "No matching memory entries." }],
          details: { count: 0 } as Record<string, unknown>,
        };
      }
      const text = hits
        .map(
          (hit) =>
            `- ${hit.path} | ${hit.type} | scope=${hit.scope} | tags=${hit.tags.join(",") || "-"}\n  ${hit.summary}\n  ${hit.snippet}`,
        )
        .join("\n");
      return {
        content: [{ type: "text", text }],
        details: { count: hits.length } as Record<string, unknown>,
      };
    },
  });

  const memoryNote = defineTool({
    name: "memory_note",
    label: "Memory Note",
    description:
      "Create or update a durable note about the user, their preferences, or long-lived context. Store conclusions and links, not raw logs, issue bodies, or secrets. Updates the notes index automatically.",
    parameters: obj({
      name: str({ description: "Short note slug, for example work or preferences." }),
      summary: str({ description: "One-line index summary, max about 300 characters." }),
      content: str({ description: "Markdown note content. Keep it concise and reference-first." }),
      tags: opt(str({ description: "Comma-separated tags, for example work,github." })),
      scope: opt(str({ description: "Scope, for example global, work or a project name." })),
    }),
    execute: async (_toolCallId, rawParams) => {
      const params = rawParams as MemoryNoteParams;
      const result = await store.writeNote(params.name, params.summary, params.content, {
        tags: params.tags?.split(","),
        scope: params.scope,
      });
      return {
        content: [{ type: "text", text: `Saved note ${result.path}.` }],
        details: { path: result.path, updatedAt: result.updatedAt } as Record<string, unknown>,
      };
    },
  });

  const memoryProgress = defineTool({
    name: "memory_progress",
    label: "Memory Progress",
    description:
      "Create or update progress for one active task: what is done, what remains, next step, and references. Updates the progress index automatically. Use this so a later session can resume.",
    parameters: obj({
      taskId: str({ description: "Stable task slug or id, for example issue-1234." }),
      summary: str({ description: "One-line progress summary for the index." }),
      content: str({ description: "Progress markdown: done, remaining, next step, references." }),
      tags: opt(str({ description: "Comma-separated tags, for example github,bug." })),
      scope: opt(str({ description: "Scope, for example work or a project name." })),
    }),
    execute: async (_toolCallId, rawParams) => {
      const params = rawParams as MemoryProgressParams;
      const result = await store.writeProgress(params.taskId, params.summary, params.content, {
        tags: params.tags?.split(","),
        scope: params.scope,
      });
      return {
        content: [{ type: "text", text: `Saved progress ${result.path}.` }],
        details: { path: result.path, updatedAt: result.updatedAt } as Record<string, unknown>,
      };
    },
  });

  const memoryForget = defineTool({
    name: "memory_forget",
    label: "Memory Forget",
    description:
      "Delete a note or progress file and remove its index entry. instructions.md and reported.md cannot be deleted.",
    parameters: obj({
      path: str({ description: "Relative path, for example notes/old-topic.md." }),
    }),
    execute: async (_toolCallId, rawParams) => {
      const params = rawParams as MemoryForgetParams;
      const removed = await store.forget(params.path);
      return {
        content: [
          {
            type: "text",
            text: removed ? `Forgot ${params.path}.` : `Memory file not found: ${params.path}`,
          },
        ],
        details: { path: params.path, removed } as Record<string, unknown>,
      };
    },
  });

  const memoryReportedSearch = defineTool({
    name: "memory_reported_search",
    label: "Memory Reported Search",
    description:
      "Search the already-reported ledger before sending a report or notification, to avoid duplicates. Returns recent matching lines from reported.md.",
    parameters: obj({
      query: opt(str({ description: "Text or topic to search for." })),
      channel: opt(str({ description: "Only lines for this channel, for example dingtalk." })),
      limit: opt(num({ description: "Maximum lines, default 10.", minimum: 1, maximum: 50 })),
    }),
    execute: async (_toolCallId, rawParams) => {
      const params = rawParams as MemoryReportedSearchParams;
      const lines = await store.searchReported(params.query, params.channel, params.limit);
      return {
        content: [
          {
            type: "text",
            text: lines.length > 0 ? lines.join("\n") : "No matching reported entries.",
          },
        ],
        details: { count: lines.length } as Record<string, unknown>,
      };
    },
  });

  const memoryReported = defineTool({
    name: "memory_reported",
    label: "Memory Reported",
    description:
      "Record that something was already sent or reported, so future runs do not send it again. Keep the entry short and include a reference or link.",
    parameters: obj({
      text: str({ description: "What was reported or sent, in one short sentence." }),
      channel: opt(str({ description: "Channel, for example dingtalk, email or local." })),
      reference: opt(str({ description: "Link, message id or other reference." })),
    }),
    execute: async (_toolCallId, rawParams) => {
      const params = rawParams as MemoryReportedParams;
      const result = await store.appendReported(params.text, params.channel, params.reference);
      return {
        content: [{ type: "text", text: "Recorded in reported.md." }],
        details: { path: result.path, updatedAt: result.updatedAt } as Record<string, unknown>,
      };
    },
  });

  return [
    memoryRead as unknown as ToolDefinition,
    memoryList as unknown as ToolDefinition,
    memorySearch as unknown as ToolDefinition,
    memoryNote as unknown as ToolDefinition,
    memoryProgress as unknown as ToolDefinition,
    memoryForget as unknown as ToolDefinition,
    memoryReportedSearch as unknown as ToolDefinition,
    memoryReported as unknown as ToolDefinition,
  ];
}
