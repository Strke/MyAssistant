import { join, resolve } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import type { AppConfig } from "@myassistant/config";
import { createAssistantSession, type Logger, type ToolDefinition } from "@myassistant/core";
import {
  type AgentTask,
  isTerminalStatus,
  type TaskAgentInfo,
  type TaskExecutor,
  type TaskService,
} from "@myassistant/tasks";

export interface DispatcherExecutorOptions {
  config: AppConfig;
  workers: TaskAgentInfo[];
  maxSubtasks?: number;
  maxDepth?: number;
  waitSeconds?: number;
  logger?: Logger;
}

interface CreateSubtaskParams {
  title: string;
  brief: string;
  agent?: string;
  acceptance?: string;
}

interface SubtaskIdParams {
  taskId: string;
}

interface WaitParams {
  timeoutSeconds?: number;
}

function truncate(text: string, max = 2_000): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n… (truncated)`;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error("Task aborted."));
  }
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Task aborted."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function formatChildren(children: AgentTask[]): string {
  if (children.length === 0) {
    return "No subtasks created yet.";
  }
  return children
    .map(
      (child) =>
        `- ${child.id} [${child.status}] ${child.agentId ?? "default"}: ${child.description.slice(0, 160)}${child.output ? `\n  output: ${truncate(child.output, 400)}` : ""}${child.error ? `\n  error: ${child.error}` : ""}`,
    )
    .join("\n");
}

async function waitForChildren(
  service: TaskService,
  parentId: string,
  signal: AbortSignal,
): Promise<AgentTask[]> {
  if (!service.children) {
    throw new Error("Task service does not support child tasks.");
  }
  while (true) {
    signal.throwIfAborted();
    const children = await service.children(parentId);
    if (children.every((child) => isTerminalStatus(child.status))) {
      return children;
    }
    await sleep(2_000, signal);
  }
}

function createDispatcherTools(
  service: TaskService,
  task: AgentTask,
  options: DispatcherExecutorOptions,
): ToolDefinition[] {
  const workers = options.workers;
  const defaultWorker = workers[0]?.id;
  const maxSubtasks = Math.max(1, options.maxSubtasks ?? 8);
  const maxDepth = Math.max(1, options.maxDepth ?? 2);
  const depth = Number(task.metadata?.depth ?? 0);

  const createSubtask = defineTool({
    name: "create_subtask",
    label: "Create Subtask",
    description:
      "Create one independent subtask and dispatch it to a worker agent. The brief must be self-contained. After creating subtasks, use wait_for_subtasks.",
    parameters: obj({
      title: str({ description: "Short subtask title." }),
      brief: str({
        description:
          "Complete self-contained brief: objective, context, constraints and expected output.",
      }),
      agent: opt(str({ description: "Worker agent id. Defaults to the first registered worker." })),
      acceptance: opt(str({ description: "Acceptance criteria for the subtask." })),
    }),
    execute: async (_toolCallId, rawParams) => {
      const params = rawParams as CreateSubtaskParams;
      if (depth + 1 > maxDepth) {
        return {
          content: [{ type: "text", text: `Maximum dispatcher depth ${maxDepth} reached.` }],
          details: { created: false } as Record<string, unknown>,
        };
      }
      if (!service.children) {
        return {
          content: [{ type: "text", text: "Child tasks are not supported." }],
          details: { created: false } as Record<string, unknown>,
        };
      }
      const existing = await service.children(task.id);
      if (existing.length >= maxSubtasks) {
        return {
          content: [
            {
              type: "text",
              text: `Subtask budget reached (${maxSubtasks}). Work with existing subtasks or report blockers.`,
            },
          ],
          details: { created: false } as Record<string, unknown>,
        };
      }
      const agentId = params.agent?.trim() || defaultWorker;
      if (!agentId || !workers.some((worker) => worker.id === agentId)) {
        return {
          content: [
            {
              type: "text",
              text: `Unknown worker "${agentId ?? ""}". Available: ${workers.map((worker) => worker.id).join(", ") || "none"}`,
            },
          ],
          details: { created: false } as Record<string, unknown>,
        };
      }
      const title = params.title.trim();
      const brief = params.brief.trim();
      if (!title || !brief) {
        return {
          content: [{ type: "text", text: "title and brief are required." }],
          details: { created: false } as Record<string, unknown>,
        };
      }
      const childId = await service.delegate({
        description: `${title}\n\n${brief}`,
        target: params.acceptance,
        agentId,
        parentId: task.id,
        rootId: task.rootId ?? task.id,
        kind: "subtask",
        metadata: { depth: depth + 1, parentTaskId: task.id },
      });
      return {
        content: [
          {
            type: "text",
            text: `Subtask created: ${childId} (agent ${agentId}). Use wait_for_subtasks to wait for results.`,
          },
        ],
        details: { created: true, taskId: childId, agentId } as Record<string, unknown>,
      };
    },
  });

  const listSubtasks = defineTool({
    name: "list_subtasks",
    label: "List Subtasks",
    description: "List subtasks and their current statuses.",
    parameters: obj({}),
    execute: async () => {
      const children = service.children ? await service.children(task.id) : [];
      return {
        content: [{ type: "text", text: formatChildren(children) }],
        details: { count: children.length } as Record<string, unknown>,
      };
    },
  });

  const checkSubtask = defineTool({
    name: "check_subtask",
    label: "Check Subtask",
    description: "Check one subtask by id.",
    parameters: obj({
      taskId: str({ description: "Subtask id." }),
    }),
    execute: async (_toolCallId, rawParams) => {
      const params = rawParams as SubtaskIdParams;
      const result = await service.poll(params.taskId);
      return {
        content: [
          {
            type: "text",
            text: `task: ${result.taskId}\nstatus: ${result.status}${result.error ? `\nerror: ${result.error}` : ""}${result.output ? `\noutput:\n${truncate(result.output)}` : ""}`,
          },
        ],
        details: result as unknown as Record<string, unknown>,
      };
    },
  });

  const cancelSubtask = defineTool({
    name: "cancel_subtask",
    label: "Cancel Subtask",
    description: "Cancel a pending or running subtask.",
    parameters: obj({
      taskId: str({ description: "Subtask id." }),
    }),
    execute: async (_toolCallId, rawParams) => {
      const params = rawParams as SubtaskIdParams;
      const cancelled = await service.cancel(params.taskId);
      return {
        content: [
          {
            type: "text",
            text: cancelled ? `Cancelled ${params.taskId}.` : `Could not cancel ${params.taskId}.`,
          },
        ],
        details: { taskId: params.taskId, cancelled } as Record<string, unknown>,
      };
    },
  });

  const waitForSubtasks = defineTool({
    name: "wait_for_subtasks",
    label: "Wait For Subtasks",
    description:
      "Wait until all subtasks are terminal, or until the timeout. If it returns running, call it again.",
    parameters: obj({
      timeoutSeconds: opt(
        num({
          description: "Maximum wait, default 300 seconds.",
          minimum: 1,
          maximum: 600,
        }),
      ),
    }),
    execute: async (_toolCallId, rawParams, signal) => {
      const params = rawParams as WaitParams;
      if (!service.children) {
        return {
          content: [{ type: "text", text: "Child tasks are not supported." }],
          details: { done: false } as Record<string, unknown>,
        };
      }
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new Error("wait_for_subtasks timeout")),
        Math.max(1, Math.min(600, params.timeoutSeconds ?? options.waitSeconds ?? 300)) * 1_000,
      );
      timer.unref?.();
      const onAbort = () => controller.abort(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const children = await waitForChildren(service, task.id, controller.signal);
        return {
          content: [
            {
              type: "text",
              text: `All ${children.length} subtask(s) are terminal.\n${formatChildren(children)}`,
            },
          ],
          details: { done: true, children: children.length } as Record<string, unknown>,
        };
      } catch {
        const children = await service.children(task.id);
        return {
          content: [
            {
              type: "text",
              text: `Subtasks are still running or wait timed out. Call wait_for_subtasks again.\n${formatChildren(children)}`,
            },
          ],
          details: { done: false, children: children.length } as Record<string, unknown>,
        };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
    },
  });

  return [
    createSubtask as unknown as ToolDefinition,
    listSubtasks as unknown as ToolDefinition,
    checkSubtask as unknown as ToolDefinition,
    cancelSubtask as unknown as ToolDefinition,
    waitForSubtasks as unknown as ToolDefinition,
  ];
}

function dispatcherPrompt(options: DispatcherExecutorOptions, task: AgentTask): string {
  const workers = options.workers
    .map(
      (worker) =>
        `- ${worker.id}: ${worker.name} — ${worker.description}${worker.capabilities?.length ? ` (${worker.capabilities.join(", ")})` : ""}`,
    )
    .join("\n");
  return `You are the Task Dispatcher inside MyAssistant.

You do not execute the task yourself. Your job is to decompose one parent task into independent subtasks, dispatch them to worker agents, wait for results, and return a concise final report.

Parent task:
- id: ${task.id}
- rootId: ${task.rootId ?? task.id}
- title/brief:
${truncate(task.description, 8_000)}

Available worker agents:
${workers || "(none)"}

Rules:
- Use create_subtask for each independent piece of work. Make each brief self-contained.
- Create only as many subtasks as needed; budget: ${options.maxSubtasks ?? 8} subtasks.
- Use wait_for_subtasks and call it again if it reports still running.
- Inspect failed subtasks. You may create a replacement subtask within budget.
- Do not ask the user questions. Make reasonable assumptions and state them.
- Do not include secrets or credentials in subtask briefs.
- When all subtasks are terminal, return a final report with: completed work, key results, artifacts/links, failures/blockers, and recommended next actions.
- Do not claim success if subtasks failed or are still running.`;
}

export class DispatcherExecutor implements TaskExecutor {
  private taskService: TaskService | undefined;

  constructor(private readonly options: DispatcherExecutorOptions) {}

  setTaskService(taskService: TaskService): void {
    this.taskService = taskService;
  }

  async run(task: AgentTask, signal: AbortSignal): Promise<string> {
    const service = this.taskService;
    if (!service) {
      throw new Error("Dispatcher task service is not configured.");
    }
    const { session } = await createAssistantSession({
      config: this.options.config,
      newSession: true,
      sessionDir: join(resolve(this.options.config.tasks.sessionDir), task.id),
      systemPrompt: dispatcherPrompt(this.options, task),
      customTools: createDispatcherTools(service, task, this.options),
      excludeTools: [
        "bash",
        "powershell",
        "edit",
        "write",
        "delegate_task",
        "asset_exec",
        "vault_get",
        "vault_fetch",
      ],
      includePermissions: false,
      logger: this.options.logger,
    });

    const onAbort = () => {
      void session.abort().catch(() => undefined);
    };
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      await session.prompt(task.description);
      if (signal.aborted) {
        signal.throwIfAborted();
      }
      if (!service.children) {
        return session.getLastAssistantText()?.trim() ?? "";
      }
      let children = await service.children(task.id);
      if (children.some((child) => !isTerminalStatus(child.status))) {
        children = await waitForChildren(service, task.id, signal);
        await session.prompt(
          `All subtasks are now terminal. Here are the final statuses:\n${formatChildren(children)}\n\nWrite the final report now.`,
        );
      }
      return session.getLastAssistantText()?.trim() ?? "";
    } finally {
      signal.removeEventListener("abort", onAbort);
      session.dispose();
    }
  }
}
