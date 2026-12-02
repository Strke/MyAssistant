import { dirname, resolve } from "node:path";
import { AgentRegistry, RoutingTaskExecutor } from "@myassistant/agents";
import type { AppConfig } from "@myassistant/config";
import { createPiSubagentExecutor, type Logger, type ToolDefinition } from "@myassistant/core";
import type { ResourceManager } from "@myassistant/resources";
import {
  type AgentTask,
  createHttpTaskExecutor,
  createPiRpcExecutor,
  type DispatcherBackend,
  JsonTaskStore,
  type TaskExecutor,
  TaskManager,
} from "@myassistant/tasks";
import { DispatcherExecutor } from "./dispatcher";

export interface OpenTaskManagerOptions {
  onError?: (error: unknown) => void;
  logger?: Logger;
  resources?: ResourceManager;
  workerToolsForTask?: (task: AgentTask) => ToolDefinition[] | Promise<ToolDefinition[]>;
}

function createExecutor(
  config: AppConfig,
  logger?: Logger,
  workerToolsForTask?: (task: AgentTask) => ToolDefinition[] | Promise<ToolDefinition[]>,
): TaskExecutor {
  switch (config.tasks.backend) {
    case "local":
    case "pi-subagent":
      return createPiSubagentExecutor(config, {
        sessionRoot: resolve(config.tasks.sessionDir),
        toolsForTask: workerToolsForTask,
        logger,
      });
    case "pi-rpc":
      return createPiRpcExecutor({
        provider: config.model.provider,
        model: config.model.id,
        apiKey: config.model.apiKey,
        cliPath: config.tasks.piRpcCli,
        cwd: resolve(config.agent.workspace),
        thinkingLevel: config.model.thinkingLevel,
        env: {
          PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
        },
      });
    case "http-a2a": {
      if (!config.tasks.httpUrl) {
        throw new Error("TASKS_HTTP_URL is required when TASKS_BACKEND=http-a2a.");
      }
      return createHttpTaskExecutor({ baseUrl: config.tasks.httpUrl });
    }
  }
}

function workerIdFor(backend: DispatcherBackend): string {
  switch (backend) {
    case "http-a2a":
      return "remote-a2a";
    case "pi-rpc":
      return "pi-rpc";
    default:
      return "pi-local";
  }
}

export async function openTaskManager(
  config: AppConfig,
  options: OpenTaskManagerOptions = {},
): Promise<TaskManager | undefined> {
  if (!config.tasks.enabled) {
    return undefined;
  }

  const { logger } = options;
  const registry = new AgentRegistry();
  const workerId = workerIdFor(config.tasks.backend);
  registry.register({
    id: workerId,
    name: workerId === "pi-local" ? "Local Pi Worker" : `${workerId} worker`,
    description: `Default worker using the ${config.tasks.backend} task backend.`,
    capabilities: ["coding", "files", "shell"],
    executor: createExecutor(config, logger, options.workerToolsForTask),
    backend: config.tasks.backend,
  });

  let dispatcher: DispatcherExecutor | undefined;
  if (config.tasks.dispatcherEnabled) {
    const workers = registry.infos();
    dispatcher = new DispatcherExecutor({
      config,
      workers,
      maxSubtasks: config.tasks.maxSubtasks,
      maxDepth: config.tasks.maxDepth,
      waitSeconds: config.tasks.dispatcherWaitSeconds,
      resources: options.resources,
      logger,
    });
    registry.register({
      id: "dispatcher",
      name: "Task Dispatcher",
      description:
        "Decomposes a task into subtasks, dispatches them to workers, waits for results and writes a final report.",
      capabilities: ["planning", "delegation", "task-tree"],
      executor: dispatcher,
      backend: "pi-subagent",
    });
  }

  const requestedDefault = config.tasks.defaultAgent?.trim();
  const fallbackDefault = config.tasks.dispatcherEnabled ? "dispatcher" : workerId;
  const defaultAgentId =
    requestedDefault && registry.get(requestedDefault) ? requestedDefault : fallbackDefault;
  if (requestedDefault && requestedDefault !== defaultAgentId) {
    logger?.warn(
      { requestedDefault, defaultAgentId },
      "TASKS_DEFAULT_AGENT is not registered; using fallback",
    );
  }
  if (!registry.get(defaultAgentId)) {
    throw new Error(`Default task agent is not registered: ${defaultAgentId}`);
  }

  const dispatcherEnabled = Boolean(dispatcher);
  const requestedConcurrency = config.tasks.concurrency;
  const concurrency = Math.max(dispatcherEnabled ? 2 : 1, requestedConcurrency);
  if (dispatcherEnabled && requestedConcurrency < 2) {
    logger?.warn(
      { requestedConcurrency, concurrency },
      "TASKS_CONCURRENCY must be at least 2 when the dispatcher is enabled; raising it",
    );
  }

  const manager = new TaskManager({
    store: new JsonTaskStore(resolve(config.tasks.path)),
    executor: new RoutingTaskExecutor(registry, defaultAgentId),
    backend: config.tasks.backend,
    backendFor: (agentId) => registry.backendFor(agentId ?? defaultAgentId),
    resourceAllocator: options.resources,
    agents: registry.infos(),
    defaultAgentId,
    concurrency,
    timeoutMs: config.tasks.timeoutMinutes * 60_000,
    maxRecords: config.tasks.maxRecords,
    onError: options.onError,
  });
  await manager.init();
  if (options.resources) {
    const tasks = await manager.list();
    await options.resources.reconcile(
      new Set(
        tasks
          .filter((task) => task.status === "pending" || task.status === "running")
          .map((task) => task.id),
      ),
    );
  }
  dispatcher?.setTaskService(manager);
  logger?.info(
    {
      defaultAgentId,
      agents: registry.infos().map((agent) => agent.id),
      concurrency,
      dispatcher: dispatcherEnabled,
    },
    "task agents registered",
  );
  return manager;
}
