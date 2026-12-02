export type AgentTaskStatus = "pending" | "running" | "succeeded" | "failed" | "cancelled";

export type DispatcherBackend = "local" | "pi-subagent" | "pi-rpc" | "http-a2a";

export type AgentTaskKind = "task" | "subtask";

export interface TaskAgentInfo {
  id: string;
  name: string;
  description: string;
  capabilities?: string[];
}

export interface TaskNotificationTarget {
  /** Channel that should receive completion updates, for example "dingtalk" or "local". */
  channel: string;
  /** Channel-specific conversation id. */
  conversationId: string;
}

export interface TaskGpuRequest {
  type?: string;
  count?: number;
}

export interface TaskResourceRequest {
  compute?: {
    tags?: string[];
    cpuCores?: number;
    memoryGB?: number;
    gpu?: TaskGpuRequest;
    mode?: "shared" | "exclusive";
  };
  storage?: {
    tags?: string[];
    gigabytes?: number;
    mode?: "ro" | "rw";
  };
}

export interface TaskResourceAllocation {
  id: string;
  taskId: string;
  kind: "compute" | "storage";
  assetId: string;
  accessId?: string;
  mode?: "shared" | "exclusive" | "ro" | "rw";
  cpuCores?: number;
  memoryGB?: number;
  gpu?: Array<{ type: string; count: number; memoryGB?: number }>;
  storageGB?: number;
  mount?: string;
  path?: string;
  taskRoot?: string;
  createdAt: number;
}

export interface TaskResourceAllocator {
  allocate(taskId: string, request: TaskResourceRequest): Promise<TaskResourceAllocation[]>;
  release(taskId: string): Promise<void>;
}

export interface AgentTask {
  id: string;
  /** Parent task when this is a subtask. */
  parentId?: string;
  /** Root task of this task tree. */
  rootId?: string;
  /** Agent that executes this task. */
  agentId?: string;
  kind?: AgentTaskKind;
  description: string;
  target?: string;
  status: AgentTaskStatus;
  backend: DispatcherBackend;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  finishedAt?: number;
  output?: string;
  error?: string;
  notify?: TaskNotificationTarget;
  metadata?: Record<string, unknown>;
  resourceRequest?: TaskResourceRequest;
  resourceAllocations?: TaskResourceAllocation[];
}

export interface NewAgentTask {
  description: string;
  target?: string;
  agentId?: string;
  parentId?: string;
  rootId?: string;
  kind?: AgentTaskKind;
  notify?: TaskNotificationTarget;
  metadata?: Record<string, unknown>;
  resourceRequest?: TaskResourceRequest;
}

export interface AgentTaskResult {
  taskId: string;
  status: AgentTaskStatus;
  output?: string;
  error?: string;
  updatedAt: number;
}

export interface AgentDispatcher {
  delegate(task: NewAgentTask): Promise<string>;
  poll(taskId: string): Promise<AgentTaskResult>;
  cancel(taskId: string): Promise<boolean>;
}

export interface TaskService extends AgentDispatcher {
  list(status?: AgentTaskStatus): Promise<AgentTask[]>;
  get(taskId: string): Promise<AgentTask | undefined>;
  /** Direct children of a parent task, when supported by the service. */
  children?(parentId: string): Promise<AgentTask[]>;
  /** Registered agent types, when supported by the service. */
  listAgents?(): TaskAgentInfo[];
  /** Default agent id, when supported by the service. */
  defaultAgent?(): string;
}

/**
 * Runs one task to completion. Implementations must stop promptly when the
 * signal aborts and reject with an AbortError-compatible error.
 */
export interface TaskExecutor {
  run(task: AgentTask, signal: AbortSignal): Promise<string>;
}

export interface TaskUpdateEvent {
  task: AgentTask;
  previousStatus: AgentTaskStatus;
}

export type TaskUpdateListener = (event: TaskUpdateEvent) => void;

export function isTerminalStatus(status: AgentTaskStatus): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

export function toTaskResult(task: AgentTask): AgentTaskResult {
  return {
    taskId: task.id,
    status: task.status,
    output: task.output,
    error: task.error,
    updatedAt: task.updatedAt,
  };
}
