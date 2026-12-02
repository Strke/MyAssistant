import type { Asset, AssetStore } from "@myassistant/assets";
import { loadConfig } from "@myassistant/config";
import type { AgentTask } from "@myassistant/tasks";
import type { Vault } from "@myassistant/vault";
import { describe, expect, it } from "vitest";
import { createWorkerToolFactory } from "./worker-tools";

const asset: Asset = {
  id: "build-1",
  name: "Build 1",
  kind: "server",
  status: "active",
  addresses: ["10.0.0.10"],
  tags: ["linux"],
  access: [
    {
      id: "ssh",
      method: "ssh",
      host: "10.0.0.10",
      username: "builder",
      secretName: "build_ssh",
      secretKind: "ssh_key",
      execEnabled: true,
    },
    {
      id: "ssh-other",
      method: "ssh",
      host: "10.0.0.11",
      username: "builder",
      secretName: "other_ssh",
      secretKind: "ssh_key",
      execEnabled: true,
    },
  ],
  createdAt: 1,
  updatedAt: 1,
};

function store(): AssetStore {
  return {
    list: async () => [asset],
    get: async (id) => (id === asset.id ? asset : undefined),
    save: async () => {
      throw new Error("not used");
    },
    delete: async () => false,
  };
}

function task(resourceAllocations: AgentTask["resourceAllocations"]): AgentTask {
  return {
    id: "task-1",
    description: "test",
    status: "running",
    backend: "local",
    createdAt: 1,
    updatedAt: 1,
    resourceAllocations,
  };
}

type ExecutableTool = {
  name: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
  ) => Promise<{ content: Array<{ type: string; text?: string }> }>;
};

describe("createWorkerToolFactory", () => {
  it("adds no tools when the task has no allocation", () => {
    const factory = createWorkerToolFactory(loadConfig({ ASSET_EXEC_ENABLED: "true" }), store(), {
      get: async () => undefined,
    } as unknown as Vault);
    expect(factory(task(undefined))).toEqual([]);
  });

  it("scopes asset_exec to the allocated asset and access", async () => {
    const factory = createWorkerToolFactory(loadConfig({ ASSET_EXEC_ENABLED: "true" }), store(), {
      get: async () => undefined,
    } as unknown as Vault);
    const tools = factory(
      task([
        {
          id: "alloc-1",
          taskId: "task-1",
          kind: "compute",
          assetId: "build-1",
          accessId: "ssh",
          createdAt: 1,
        },
      ]),
    ) as unknown as ExecutableTool[];
    expect(tools.map((tool) => tool.name)).toEqual(["asset_exec"]);

    const tool = tools[0];
    if (!tool) {
      throw new Error("asset_exec was not created");
    }
    const other = await tool.execute("call", { id: "mac-mini", command: "echo hi" });
    expect(other.content[0]?.text).toContain("Asset not found");

    const allocated = await tool.execute("call", { id: "build-1", command: "echo hi" });
    expect(allocated.content[0]?.text).toContain("Vault secret not found: build_ssh");
    expect(allocated.content[0]?.text).not.toContain("other_ssh");
  });
});
