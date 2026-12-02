import type { AgentTask, TaskExecutor } from "@myassistant/tasks";
import { describe, expect, it } from "vitest";
import { AgentRegistry, RoutingTaskExecutor } from "./registry";

function executor(output: string): TaskExecutor {
  return { run: async () => output };
}

function task(agentId?: string): AgentTask {
  return {
    id: "t1",
    agentId,
    description: "test",
    status: "pending",
    backend: "pi-subagent",
    createdAt: 1,
    updatedAt: 1,
  };
}

describe("AgentRegistry", () => {
  it("registers agents and routes tasks by agentId", async () => {
    const registry = new AgentRegistry()
      .register({
        id: "a",
        name: "A",
        description: "agent a",
        executor: executor("a-result"),
        backend: "pi-subagent",
      })
      .register({
        id: "b",
        name: "B",
        description: "agent b",
        executor: executor("b-result"),
        backend: "http-a2a",
      });

    const router = new RoutingTaskExecutor(registry, "a");
    expect(await router.run(task("b"), new AbortController().signal)).toBe("b-result");
    expect(await router.run(task(), new AbortController().signal)).toBe("a-result");
    expect(registry.backendFor("b")).toBe("http-a2a");
  });

  it("rejects unknown agents", async () => {
    const registry = new AgentRegistry();
    const router = new RoutingTaskExecutor(registry, "missing");
    await expect(router.run(task(), new AbortController().signal)).rejects.toThrow("Unknown");
  });
});
