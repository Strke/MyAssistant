import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Asset } from "@myassistant/assets";
import type { TaskResourceRequest } from "@myassistant/tasks";
import { afterEach, describe, expect, it } from "vitest";
import { ResourceManager, ResourceUnavailableError } from "./manager";
import type { ResourceSnapshot } from "./types";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "myassistant-resources-"));
  dirs.push(dir);
  return join(dir, "allocations.json");
}

function asset(id: string, overrides: Partial<Asset> = {}): Asset {
  return {
    id,
    name: id,
    kind: "server",
    status: "active",
    addresses: ["10.0.0.10"],
    tags: ["linux", "ssd"],
    access: [
      {
        id: "ssh",
        method: "ssh",
        host: "10.0.0.10",
        username: "worker",
        secretName: `${id}_ssh`,
        secretKind: "ssh_key",
        execEnabled: true,
      },
    ],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function snapshot(assetId: string, overrides: Partial<ResourceSnapshot> = {}): ResourceSnapshot {
  return {
    assetId,
    os: "Linux",
    arch: "x86_64",
    cpuCores: 8,
    memoryGB: 16,
    gpus: [],
    disks: [{ mount: "/", sizeGB: 500, availableGB: 200 }],
    home: "/home/worker",
    probedAt: 1_000,
    ...overrides,
  };
}

function managerFor(
  assets: Asset[],
  snapshots: Record<string, ResourceSnapshot>,
  path = tempPath(),
): ResourceManager {
  let counter = 0;
  return new ResourceManager({
    assets: {
      list: async () => assets,
      get: async (id) => assets.find((item) => item.id === id),
    },
    probe: {
      probe: async (assetId) => {
        const value = snapshots[assetId];
        if (!value) {
          throw new Error(`No snapshot for ${assetId}`);
        }
        return structuredClone(value);
      },
    },
    allocationsPath: path,
    now: () => 10_000,
    idFactory: () => `alloc_${++counter}`,
  });
}

async function expectUnavailable(promise: Promise<unknown>): Promise<ResourceUnavailableError> {
  try {
    await promise;
    throw new Error("Expected allocation to fail.");
  } catch (error) {
    expect(error).toBeInstanceOf(ResourceUnavailableError);
    return error as ResourceUnavailableError;
  }
}

describe("ResourceManager", () => {
  it("shares a machine across light tasks until the task-slot limit", async () => {
    const host = asset("mac-mini", {
      tags: ["mac", "assistant"],
      resourcePolicy: { maxConcurrentTasks: 2, reservedCpuCores: 1, reservedMemoryGB: 2 },
    });
    const manager = managerFor([host], { "mac-mini": snapshot("mac-mini") });
    await manager.init();

    const first = await manager.allocate("task-1", {
      compute: { tags: ["mac"], cpuCores: 2, memoryGB: 4 },
    });
    const second = await manager.allocate("task-2", {
      compute: { cpuCores: 3, memoryGB: 6 },
    });
    expect(first[0]).toMatchObject({
      taskId: "task-1",
      kind: "compute",
      assetId: "mac-mini",
      mode: "shared",
      cpuCores: 2,
      memoryGB: 4,
    });
    expect(second[0]).toMatchObject({ taskId: "task-2", cpuCores: 3, memoryGB: 6 });

    await expectUnavailable(manager.allocate("task-3", { compute: { cpuCores: 1, memoryGB: 1 } }));

    const [availability] = await manager.list();
    expect(availability).toMatchObject({
      activeTasks: 2,
      maxConcurrentTasks: 2,
      freeCpuCores: 2,
      freeMemoryGB: 4,
    });
  });

  it("rejects shared work while a machine is exclusively reserved", async () => {
    const host = asset("build-1", {
      resourcePolicy: { maxConcurrentTasks: 4, reservedCpuCores: 1, reservedMemoryGB: 2 },
    });
    const manager = managerFor([host], { "build-1": snapshot("build-1") });
    await manager.init();

    const exclusive = await manager.allocate("build-task", {
      compute: { mode: "exclusive", cpuCores: 4, memoryGB: 8 },
    });
    expect(exclusive[0]).toMatchObject({
      mode: "exclusive",
      cpuCores: 7,
      memoryGB: 14,
    });

    await expectUnavailable(
      manager.allocate("light-task", { compute: { cpuCores: 1, memoryGB: 1 } }),
    );
  });

  it("allocates whole GPUs only", async () => {
    const host = asset("gpu-1", {
      tags: ["linux", "gpu"],
      resourcePolicy: { maxConcurrentTasks: 4 },
    });
    const manager = managerFor([host], {
      "gpu-1": snapshot("gpu-1", {
        gpus: [{ type: "NVIDIA A10", count: 1, memoryGB: 24 }],
      }),
    });
    await manager.init();

    const first = await manager.allocate("train-1", {
      compute: { tags: ["gpu"], gpu: { type: "A10", count: 1 }, cpuCores: 2, memoryGB: 4 },
    });
    expect(first[0]?.gpu).toEqual([{ type: "NVIDIA A10", count: 1, memoryGB: 24 }]);

    await expectUnavailable(
      manager.allocate("train-2", {
        compute: { gpu: { type: "A10", count: 1 }, cpuCores: 2, memoryGB: 4 },
      }),
    );
  });

  it("reserves storage and gives the task its own directory", async () => {
    const host = asset("storage-1", {
      tags: ["linux", "ssd"],
      resourcePolicy: { taskRoot: "/srv/tasks", maxConcurrentTasks: 4 },
    });
    const manager = managerFor([host], {
      "storage-1": snapshot("storage-1", {
        disks: [
          { mount: "/", sizeGB: 100, availableGB: 20 },
          { mount: "/data", sizeGB: 500, availableGB: 200 },
        ],
      }),
    });
    await manager.init();

    const allocations = await manager.allocate("task-1", {
      compute: { cpuCores: 1, memoryGB: 2 },
      storage: { tags: ["ssd"], gigabytes: 20, mode: "rw" },
    });
    const allocation = allocations.find((item) => item.kind === "storage");
    expect(allocation).toMatchObject({
      kind: "storage",
      assetId: "storage-1",
      storageGB: 20,
      mount: "/",
      taskRoot: "/srv/tasks",
      path: "/srv/tasks/task-1",
      mode: "rw",
    });

    await expectUnavailable(
      manager.allocate("task-2", {
        compute: { cpuCores: 1, memoryGB: 2 },
        storage: { gigabytes: 181 },
      }),
    );
  });

  it("persists reservations, releases them and reconciles orphan tasks", async () => {
    const path = tempPath();
    const host = asset("mac-mini", { resourcePolicy: { maxConcurrentTasks: 4 } });
    const first = managerFor([host], { "mac-mini": snapshot("mac-mini") }, path);
    await first.init();
    await first.allocate("task-1", { compute: { cpuCores: 1, memoryGB: 2 } });
    await first.allocate("task-2", { compute: { cpuCores: 1, memoryGB: 2 } });

    const second = managerFor([host], { "mac-mini": snapshot("mac-mini") }, path);
    await second.init();
    expect((await second.allocations()).map((item) => item.taskId)).toEqual(["task-1", "task-2"]);

    await second.reconcile(new Set(["task-1"]));
    expect((await second.allocations()).map((item) => item.taskId)).toEqual(["task-1"]);

    await second.release("task-1");
    await second.release("task-1");
    expect(await second.allocations()).toEqual([]);
  });

  it("is idempotent for the same task and validates requests", async () => {
    const host = asset("mac-mini");
    const manager = managerFor([host], { "mac-mini": snapshot("mac-mini") });
    await manager.init();

    const first = await manager.allocate("task-1", {
      compute: { cpuCores: 1, memoryGB: 2 },
    });
    const again = await manager.allocate("task-1", {
      compute: { cpuCores: 1, memoryGB: 2 },
    });
    expect(again).toEqual(first);

    await expect(manager.allocate("bad", { compute: { cpuCores: 0 } })).rejects.toThrow(
      "compute.cpuCores",
    );
    await expect(manager.allocate("bad", {})).rejects.toThrow(
      "Resource request must include compute or storage",
    );
    await expect(
      manager.allocate("missing", { compute: { tags: ["windows"] } }),
    ).rejects.toBeInstanceOf(ResourceUnavailableError);
  });

  it("skips assets without executable SSH and reports probe failures", async () => {
    const noAccess = asset("no-access", {
      access: [
        {
          id: "ssh",
          method: "ssh",
          host: "10.0.0.11",
          secretName: "key",
          secretKind: "ssh_key",
        },
      ],
    });
    const broken = asset("broken");
    const manager = managerFor([noAccess, broken], {
      broken: snapshot("broken", { error: "connection refused" }),
    });
    await manager.init();

    const error = await expectUnavailable(
      manager.allocate("task-1", { compute: { cpuCores: 1, memoryGB: 1 } }),
    );
    expect(error.message).toContain("connection refused");
  });

  it("passes the original request on availability errors", async () => {
    const host = asset("mac-mini", { tags: ["mac"] });
    const manager = managerFor([host], { "mac-mini": snapshot("mac-mini") });
    await manager.init();

    const request: TaskResourceRequest = {
      compute: { tags: ["windows"], cpuCores: 2, memoryGB: 4 },
    };
    const error = await expectUnavailable(manager.allocate("task-1", request));
    expect(error.request).toEqual(request);
  });
});
