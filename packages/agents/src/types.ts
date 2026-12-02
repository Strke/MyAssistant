import type { DispatcherBackend, TaskAgentInfo, TaskExecutor } from "@myassistant/tasks";

export interface AgentDefinition {
  id: string;
  name: string;
  description: string;
  capabilities?: string[];
  executor: TaskExecutor;
  backend: DispatcherBackend;
}

export function toTaskAgentInfo(agent: AgentDefinition): TaskAgentInfo {
  return {
    id: agent.id,
    name: agent.name,
    description: agent.description,
    capabilities: agent.capabilities,
  };
}
