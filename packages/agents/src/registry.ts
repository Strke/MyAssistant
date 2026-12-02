import type { AgentTask, DispatcherBackend, TaskAgentInfo, TaskExecutor } from "@myassistant/tasks";
import type { AgentDefinition } from "./types";
import { toTaskAgentInfo } from "./types";

export class AgentRegistry {
  private readonly agents = new Map<string, AgentDefinition>();

  register(agent: AgentDefinition): this {
    const id = agent.id.trim();
    if (!id) {
      throw new Error("Agent id must not be empty.");
    }
    if (this.agents.has(id)) {
      throw new Error(`Agent already registered: ${id}`);
    }
    this.agents.set(id, { ...agent, id });
    return this;
  }

  get(id: string): AgentDefinition | undefined {
    return this.agents.get(id);
  }

  list(): AgentDefinition[] {
    return [...this.agents.values()].sort((left, right) => left.id.localeCompare(right.id));
  }

  infos(): TaskAgentInfo[] {
    return this.list().map(toTaskAgentInfo);
  }

  backendFor(id: string | undefined): DispatcherBackend {
    if (!id) {
      const first = this.list()[0];
      if (!first) {
        throw new Error("No task agents registered.");
      }
      return first.backend;
    }
    const agent = this.agents.get(id);
    if (!agent) {
      throw new Error(`Unknown task agent: ${id}`);
    }
    return agent.backend;
  }
}

export class RoutingTaskExecutor implements TaskExecutor {
  constructor(
    private readonly registry: AgentRegistry,
    private readonly defaultAgentId?: string,
  ) {}

  async run(task: AgentTask, signal: AbortSignal): Promise<string> {
    const agentId = task.agentId ?? this.defaultAgentId;
    if (!agentId) {
      throw new Error("Task has no agentId and no default agent is configured.");
    }
    const agent = this.registry.get(agentId);
    if (!agent) {
      throw new Error(`Unknown task agent: ${agentId}`);
    }
    return agent.executor.run(task, signal);
  }
}
