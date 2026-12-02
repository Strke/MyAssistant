import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { Asset, AssetAccess } from "@myassistant/assets";
import type { TaskResourceAllocation, TaskResourceRequest } from "@myassistant/tasks";
import type {
  ResourceAllocationFile,
  ResourceAvailability,
  ResourceDiskAvailability,
  ResourceGpu,
  ResourceListFilter,
  ResourceManagerOptions,
  ResourceSnapshot,
} from "./types";

const DEFAULT_CONCURRENT_TASKS = 2;
const DEFAULT_RESERVED_CPU = 1;
const DEFAULT_RESERVED_MEMORY_GB = 2;

interface NormalizedComputeRequest {
  tags: string[];
  cpuCores: number;
  memoryGB: number;
  gpu?: { type?: string; count: number };
  mode: "shared" | "exclusive";
}

interface NormalizedStorageRequest {
  tags: string[];
  gigabytes: number;
  mode: "ro" | "rw";
}

interface NormalizedRequest {
  compute?: NormalizedComputeRequest;
  storage?: NormalizedStorageRequest;
}

interface ComputeCandidate {
  asset: Asset;
  access: AssetAccess;
  snapshot: ResourceSnapshot;
  allocation: TaskResourceAllocation;
  freeCpuCores: number;
  freeMemoryGB: number;
}

interface StorageCandidate {
  asset: Asset;
  snapshot: ResourceSnapshot;
  allocation: TaskResourceAllocation;
  freeGB: number;
}

export class ResourceUnavailableError extends Error {
  constructor(
    message: string,
    readonly request: TaskResourceRequest,
  ) {
    super(message);
    this.name = "ResourceUnavailableError";
  }
}

function cloneAllocation(allocation: TaskResourceAllocation): TaskResourceAllocation {
  return structuredClone(allocation);
}

function cleanTags(tags: string[] | undefined): string[] {
  if (!tags) {
    return [];
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of tags) {
    const tag = value.trim();
    if (!tag || seen.has(tag.toLowerCase())) {
      continue;
    }
    seen.add(tag.toLowerCase());
    result.push(tag);
  }
  return result;
}

function matchTags(asset: Asset, tags: string[]): boolean {
  if (tags.length === 0) {
    return true;
  }
  const available = new Set(asset.tags.map((tag) => tag.toLowerCase()));
  return tags.every((tag) => available.has(tag.toLowerCase()));
}

function requireNumber(value: number | undefined, name: string, fallback: number): number {
  const resolved = value ?? fallback;
  if (!Number.isFinite(resolved) || resolved <= 0) {
    throw new Error(`${name} must be a positive number.`);
  }
  return resolved;
}

function normalizeRequest(request: TaskResourceRequest): NormalizedRequest {
  if (!request.compute && !request.storage) {
    throw new Error("Resource request must include compute or storage.");
  }
  const normalized: NormalizedRequest = {};
  if (request.compute) {
    const mode = request.compute.mode ?? "shared";
    if (mode !== "shared" && mode !== "exclusive") {
      throw new Error(`compute.mode must be "shared" or "exclusive", got "${mode}".`);
    }
    const gpu = request.compute.gpu;
    if (gpu) {
      const count = requireNumber(gpu.count, "compute.gpu.count", 1);
      if (!Number.isInteger(count)) {
        throw new Error("compute.gpu.count must be an integer.");
      }
      if (gpu.type !== undefined && !gpu.type.trim()) {
        throw new Error("compute.gpu.type must not be empty.");
      }
      normalized.compute = {
        tags: cleanTags(request.compute.tags),
        cpuCores: requireNumber(request.compute.cpuCores, "compute.cpuCores", 1),
        memoryGB: requireNumber(request.compute.memoryGB, "compute.memoryGB", 2),
        mode,
        gpu: {
          type: gpu.type?.trim() || undefined,
          count,
        },
      };
    } else {
      normalized.compute = {
        tags: cleanTags(request.compute.tags),
        cpuCores: requireNumber(request.compute.cpuCores, "compute.cpuCores", 1),
        memoryGB: requireNumber(request.compute.memoryGB, "compute.memoryGB", 2),
        mode,
      };
    }
  }
  if (request.storage) {
    const mode = request.storage.mode ?? "rw";
    if (mode !== "ro" && mode !== "rw") {
      throw new Error(`storage.mode must be "ro" or "rw", got "${mode}".`);
    }
    normalized.storage = {
      tags: cleanTags(request.storage.tags),
      gigabytes: requireNumber(request.storage.gigabytes, "storage.gigabytes", 1),
      mode,
    };
  }
  return normalized;
}

function findSshAccess(asset: Asset): AssetAccess | undefined {
  return asset.access.find((access) => access.method === "ssh" && access.execEnabled === true);
}

function maxConcurrentTasks(asset: Asset): number {
  return Math.max(1, asset.resourcePolicy?.maxConcurrentTasks ?? DEFAULT_CONCURRENT_TASKS);
}

function reservedCpu(asset: Asset): number {
  return Math.max(0, asset.resourcePolicy?.reservedCpuCores ?? DEFAULT_RESERVED_CPU);
}

function reservedMemory(asset: Asset): number {
  return Math.max(0, asset.resourcePolicy?.reservedMemoryGB ?? DEFAULT_RESERVED_MEMORY_GB);
}

function uniqueTaskCount(allocations: TaskResourceAllocation[]): number {
  return new Set(allocations.map((allocation) => allocation.taskId)).size;
}

function sumCpu(allocations: TaskResourceAllocation[]): number {
  return allocations.reduce((total, allocation) => total + (allocation.cpuCores ?? 0), 0);
}

function sumMemory(allocations: TaskResourceAllocation[]): number {
  return allocations.reduce((total, allocation) => total + (allocation.memoryGB ?? 0), 0);
}

function freeGpu(snapshot: ResourceSnapshot, allocations: TaskResourceAllocation[]): ResourceGpu[] {
  const free = new Map<string, ResourceGpu>();
  for (const gpu of snapshot.gpus) {
    const current = free.get(gpu.type);
    if (current) {
      current.count += gpu.count;
    } else {
      free.set(gpu.type, { ...gpu });
    }
  }
  for (const allocation of allocations) {
    for (const gpu of allocation.gpu ?? []) {
      const current = free.get(gpu.type);
      if (!current) {
        continue;
      }
      current.count -= gpu.count;
    }
  }
  return [...free.values()].filter((gpu) => gpu.count > 0);
}

function pickGpu(
  snapshot: ResourceSnapshot,
  allocations: TaskResourceAllocation[],
  request: { type?: string; count: number },
): ResourceGpu[] | undefined {
  const available = freeGpu(snapshot, allocations);
  const candidate = available
    .filter((gpu) => !request.type || gpu.type.toLowerCase().includes(request.type.toLowerCase()))
    .sort((left, right) => right.count - left.count)[0];
  if (!candidate || candidate.count < request.count) {
    return undefined;
  }
  return [
    {
      type: candidate.type,
      count: request.count,
      memoryGB: candidate.memoryGB,
    },
  ];
}

function allocationsForAsset(
  allocations: TaskResourceAllocation[],
  assetId: string,
): TaskResourceAllocation[] {
  return allocations.filter((allocation) => allocation.assetId === assetId);
}

function taskRootFor(asset: Asset, snapshot: ResourceSnapshot): string {
  const configured = asset.resourcePolicy?.taskRoot?.trim();
  if (configured) {
    if (configured.startsWith("~/")) {
      return join(snapshot.home ?? "/", configured.slice(2));
    }
    if (configured.startsWith("/")) {
      return configured;
    }
    return join(snapshot.home ?? "/tmp", configured);
  }
  return join(snapshot.home ?? "/tmp", ".myassistant", "tasks");
}

function mountMatchScore(mount: string, path: string): number {
  const normalizedMount = mount.endsWith("/") && mount !== "/" ? mount.slice(0, -1) : mount;
  if (normalizedMount === "/") {
    return path.startsWith("/") ? 1 : -1;
  }
  return path === normalizedMount || path.startsWith(`${normalizedMount}/`)
    ? normalizedMount.length
    : -1;
}

function storageReservedForMount(allocations: TaskResourceAllocation[], mount: string): number {
  return allocations
    .filter(
      (allocation) =>
        allocation.kind === "storage" &&
        (allocation.mount === mount || allocation.mount === undefined),
    )
    .reduce((total, allocation) => total + (allocation.storageGB ?? 0), 0);
}

function diskAvailability(
  snapshot: ResourceSnapshot,
  allocations: TaskResourceAllocation[],
): ResourceDiskAvailability[] {
  return snapshot.disks.map((disk) => ({
    ...disk,
    freeGB: Math.max(0, disk.availableGB - storageReservedForMount(allocations, disk.mount)),
  }));
}

function pickDisk(
  asset: Asset,
  snapshot: ResourceSnapshot,
  allocations: TaskResourceAllocation[],
  gigabytes: number,
): { mount: string; freeGB: number } | undefined {
  const root = taskRootFor(asset, snapshot);
  const candidates = diskAvailability(snapshot, allocations)
    .filter((disk) => disk.freeGB >= gigabytes && mountMatchScore(disk.mount, root) >= 0)
    .sort((left, right) => {
      const leftMatch = mountMatchScore(left.mount, root);
      const rightMatch = mountMatchScore(right.mount, root);
      if (leftMatch !== rightMatch) {
        return rightMatch - leftMatch;
      }
      return left.freeGB - right.freeGB;
    });
  const disk = candidates[0];
  return disk ? { mount: disk.mount, freeGB: disk.freeGB } : undefined;
}

function availabilityFor(
  asset: Asset,
  snapshot: ResourceSnapshot,
  allocations: TaskResourceAllocation[],
): ResourceAvailability {
  const active = allocationsForAsset(allocations, asset.id);
  const capacityCpu = Math.max(0, snapshot.cpuCores - reservedCpu(asset));
  const capacityMemory = Math.max(0, snapshot.memoryGB - reservedMemory(asset));
  const disks = diskAvailability(snapshot, active);
  return {
    assetId: asset.id,
    name: asset.name,
    kind: asset.kind,
    tags: [...asset.tags],
    policy: { ...(asset.resourcePolicy ?? {}) },
    snapshot: structuredClone(snapshot),
    allocations: active.map(cloneAllocation),
    activeTasks: uniqueTaskCount(active),
    maxConcurrentTasks: maxConcurrentTasks(asset),
    freeCpuCores: Math.max(
      0,
      capacityCpu - sumCpu(active.filter((item) => item.kind === "compute")),
    ),
    freeMemoryGB: Math.max(
      0,
      capacityMemory - sumMemory(active.filter((item) => item.kind === "compute")),
    ),
    freeGpu: freeGpu(snapshot, active),
    disks,
    freeStorageGB: disks.reduce((max, disk) => Math.max(max, disk.freeGB), 0),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAllocation(value: unknown): value is TaskResourceAllocation {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Partial<TaskResourceAllocation>;
  return (
    typeof record.id === "string" &&
    typeof record.taskId === "string" &&
    (record.kind === "compute" || record.kind === "storage") &&
    typeof record.assetId === "string" &&
    typeof record.createdAt === "number"
  );
}

function safeTaskSegment(taskId: string): string {
  return taskId.replace(/[^A-Za-z0-9._-]/g, "_");
}

/**
 * Allocates whole or partial physical resources from the asset inventory.
 * Nothing here creates VMs or cgroups: capacity accounting is cooperative,
 * and a resource is reserved for the lifetime of the task.
 */
export class ResourceManager {
  private readonly options: ResourceManagerOptions;
  private readonly now: () => number;
  private readonly idFactory: (now: number) => string;
  private records: TaskResourceAllocation[] = [];
  private loaded = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: ResourceManagerOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.idFactory = options.idFactory ?? (() => `alloc_${randomUUID()}`);
  }

  async init(): Promise<void> {
    await this.withLock(async () => {
      await this.ensureLoaded();
    });
  }

  async probe(assetId: string, refresh = false): Promise<ResourceSnapshot> {
    return this.options.probe.probe(assetId, refresh);
  }

  async list(filter: ResourceListFilter = {}): Promise<ResourceAvailability[]> {
    return this.withLock(async () => {
      await this.ensureLoaded();
      const assets = (await this.options.assets.list()).filter(
        (asset) =>
          asset.status === "active" &&
          Boolean(findSshAccess(asset)) &&
          matchTags(asset, cleanTags(filter.tags)),
      );
      const snapshots = new Map<string, ResourceSnapshot>();
      await Promise.all(
        assets.map(async (asset) => {
          snapshots.set(asset.id, await this.options.probe.probe(asset.id, filter.refresh));
        }),
      );
      return assets
        .map((asset) => {
          const snapshot = snapshots.get(asset.id);
          if (!snapshot) {
            throw new Error(`Resource probe returned no snapshot for ${asset.id}.`);
          }
          return availabilityFor(asset, snapshot, this.records);
        })
        .sort((left, right) => left.assetId.localeCompare(right.assetId));
    });
  }

  async allocate(taskId: string, request: TaskResourceRequest): Promise<TaskResourceAllocation[]> {
    return this.withLock(async () => {
      await this.ensureLoaded();
      const existing = this.records.filter((allocation) => allocation.taskId === taskId);
      if (existing.length > 0) {
        return existing.map(cloneAllocation);
      }

      const originalRequest = request;
      const normalized = normalizeRequest(request);
      const assets = (await this.options.assets.list()).filter(
        (asset) => asset.status === "active" && Boolean(findSshAccess(asset)),
      );
      const snapshots = new Map<string, ResourceSnapshot>();
      const snapshotFor = async (asset: Asset): Promise<ResourceSnapshot> => {
        const cached = snapshots.get(asset.id);
        if (cached) {
          return cached;
        }
        const snapshot = await this.options.probe.probe(asset.id, false);
        snapshots.set(asset.id, snapshot);
        return snapshot;
      };

      const created: TaskResourceAllocation[] = [];
      let computeCandidate: ComputeCandidate | undefined;

      if (normalized.compute) {
        const request = normalized.compute;
        const rejected: string[] = [];
        const candidates: ComputeCandidate[] = [];
        for (const asset of assets) {
          if (!matchTags(asset, request.tags)) {
            continue;
          }
          const access = findSshAccess(asset);
          if (!access) {
            continue;
          }
          const snapshot = await snapshotFor(asset);
          if (snapshot.error) {
            rejected.push(`${asset.id}: probe failed (${snapshot.error})`);
            continue;
          }
          const active = allocationsForAsset(this.records, asset.id);
          const capacityCpu = Math.max(0, snapshot.cpuCores - reservedCpu(asset));
          const capacityMemory = Math.max(0, snapshot.memoryGB - reservedMemory(asset));
          if (capacityCpu <= 0 || capacityMemory <= 0) {
            rejected.push(`${asset.id}: no allocatable CPU/memory after system reserve`);
            continue;
          }

          if (request.mode === "exclusive") {
            if (active.length > 0) {
              rejected.push(`${asset.id}: busy (${uniqueTaskCount(active)} task(s) using it)`);
              continue;
            }
            if (capacityCpu < request.cpuCores || capacityMemory < request.memoryGB) {
              rejected.push(
                `${asset.id}: needs ${request.cpuCores} CPU/${request.memoryGB} GB, has ${capacityCpu}/${capacityMemory}`,
              );
              continue;
            }
            if (request.gpu && !pickGpu(snapshot, [], request.gpu)) {
              rejected.push(`${asset.id}: no matching GPU available`);
              continue;
            }
            const allocation: TaskResourceAllocation = {
              id: this.idFactory(this.now()),
              taskId,
              kind: "compute",
              assetId: asset.id,
              accessId: access.id,
              mode: "exclusive",
              cpuCores: capacityCpu,
              memoryGB: capacityMemory,
              gpu: snapshot.gpus.map((gpu) => ({ ...gpu })),
              createdAt: this.now(),
            };
            candidates.push({
              asset,
              access,
              snapshot,
              allocation,
              freeCpuCores: capacityCpu,
              freeMemoryGB: capacityMemory,
            });
            continue;
          }

          if (active.some((allocation) => allocation.mode === "exclusive")) {
            rejected.push(`${asset.id}: reserved exclusively by another task`);
            continue;
          }
          if (uniqueTaskCount(active) >= maxConcurrentTasks(asset)) {
            rejected.push(
              `${asset.id}: task slots full (${uniqueTaskCount(active)}/${maxConcurrentTasks(asset)})`,
            );
            continue;
          }
          const freeCpuCores = Math.max(
            0,
            capacityCpu - sumCpu(active.filter((allocation) => allocation.kind === "compute")),
          );
          const freeMemoryGB = Math.max(
            0,
            capacityMemory -
              sumMemory(active.filter((allocation) => allocation.kind === "compute")),
          );
          if (freeCpuCores < request.cpuCores || freeMemoryGB < request.memoryGB) {
            rejected.push(
              `${asset.id}: free ${freeCpuCores} CPU/${freeMemoryGB} GB, needs ${request.cpuCores}/${request.memoryGB}`,
            );
            continue;
          }
          let gpu: ResourceGpu[] | undefined;
          if (request.gpu) {
            gpu = pickGpu(snapshot, active, request.gpu);
            if (!gpu) {
              rejected.push(`${asset.id}: no matching GPU available`);
              continue;
            }
          }
          const allocation: TaskResourceAllocation = {
            id: this.idFactory(this.now()),
            taskId,
            kind: "compute",
            assetId: asset.id,
            accessId: access.id,
            mode: "shared",
            cpuCores: request.cpuCores,
            memoryGB: request.memoryGB,
            gpu,
            createdAt: this.now(),
          };
          candidates.push({
            asset,
            access,
            snapshot,
            allocation,
            freeCpuCores,
            freeMemoryGB,
          });
        }

        const selected = candidates.sort((left, right) => {
          if (left.freeCpuCores !== right.freeCpuCores) {
            return left.freeCpuCores - right.freeCpuCores;
          }
          if (left.freeMemoryGB !== right.freeMemoryGB) {
            return left.freeMemoryGB - right.freeMemoryGB;
          }
          return left.asset.id.localeCompare(right.asset.id);
        })[0];
        if (!selected) {
          throw new ResourceUnavailableError(
            `No compute resource available for ${request.mode} request (${request.cpuCores} CPU, ${request.memoryGB} GB, tags: ${request.tags.join(",") || "any"}).${rejected.length > 0 ? ` Rejected: ${rejected.join("; ")}` : ""}`,
            originalRequest,
          );
        }
        computeCandidate = selected;
        created.push(selected.allocation);
      }

      if (normalized.storage) {
        const request = normalized.storage;
        const rejected: string[] = [];
        const candidates: StorageCandidate[] = [];
        const orderedAssets = computeCandidate
          ? [
              computeCandidate.asset,
              ...assets.filter((asset) => asset.id !== computeCandidate?.asset.id),
            ]
          : assets;
        for (const asset of orderedAssets) {
          if (!matchTags(asset, request.tags)) {
            continue;
          }
          const snapshot = await snapshotFor(asset);
          if (snapshot.error) {
            rejected.push(`${asset.id}: probe failed (${snapshot.error})`);
            continue;
          }
          const active = allocationsForAsset(this.records, asset.id);
          const disk = pickDisk(asset, snapshot, active, request.gigabytes);
          if (!disk) {
            rejected.push(
              `${asset.id}: no disk with ${request.gigabytes} GB free (available ${
                diskAvailability(snapshot, active)
                  .map((item) => `${item.mount}:${item.freeGB}GB`)
                  .join(", ") || "none"
              })`,
            );
            continue;
          }
          const root = taskRootFor(asset, snapshot);
          const allocation: TaskResourceAllocation = {
            id: this.idFactory(this.now()),
            taskId,
            kind: "storage",
            assetId: asset.id,
            accessId: findSshAccess(asset)?.id,
            mode: request.mode,
            storageGB: request.gigabytes,
            mount: disk.mount,
            taskRoot: root,
            path: join(root, safeTaskSegment(taskId)),
            createdAt: this.now(),
          };
          candidates.push({
            asset,
            snapshot,
            allocation,
            freeGB: disk.freeGB,
          });
        }

        const preferredId = computeCandidate?.asset.id;
        const selected = candidates.sort((left, right) => {
          const leftPreferred = left.asset.id === preferredId ? 0 : 1;
          const rightPreferred = right.asset.id === preferredId ? 0 : 1;
          if (leftPreferred !== rightPreferred) {
            return leftPreferred - rightPreferred;
          }
          if (left.freeGB !== right.freeGB) {
            return left.freeGB - right.freeGB;
          }
          return left.asset.id.localeCompare(right.asset.id);
        })[0];
        if (!selected) {
          throw new ResourceUnavailableError(
            `No storage resource available (${request.gigabytes} GB, tags: ${request.tags.join(",") || "any"}).${rejected.length > 0 ? ` Rejected: ${rejected.join("; ")}` : ""}`,
            originalRequest,
          );
        }
        created.push(selected.allocation);
      }

      // Reserve in memory first, then persist atomically. Roll back on write failure.
      this.records.push(...created);
      try {
        await this.save();
      } catch (error) {
        const ids = new Set(created.map((allocation) => allocation.id));
        this.records = this.records.filter((allocation) => !ids.has(allocation.id));
        throw error;
      }
      return created.map(cloneAllocation);
    });
  }

  async release(taskId: string): Promise<void> {
    await this.withLock(async () => {
      await this.ensureLoaded();
      const before = this.records.length;
      this.records = this.records.filter((allocation) => allocation.taskId !== taskId);
      if (this.records.length !== before) {
        await this.save();
      }
    });
  }

  async allocations(taskId?: string): Promise<TaskResourceAllocation[]> {
    return this.withLock(async () => {
      await this.ensureLoaded();
      return this.records
        .filter((allocation) => !taskId || allocation.taskId === taskId)
        .map(cloneAllocation);
    });
  }

  /**
   * Drop reservations whose tasks no longer exist. Used after restart for
   * allocations that were written just before a crash.
   */
  async reconcile(activeTaskIds: ReadonlySet<string>): Promise<void> {
    await this.withLock(async () => {
      await this.ensureLoaded();
      const before = this.records.length;
      this.records = this.records.filter((allocation) => activeTaskIds.has(allocation.taskId));
      if (this.records.length !== before) {
        await this.save();
      }
    });
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) {
      return;
    }
    let raw: string;
    try {
      raw = await readFile(resolve(this.options.allocationsPath), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      this.loaded = true;
      return;
    }
    if (raw.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        throw new Error(
          `Resource allocation store is not valid JSON (${this.options.allocationsPath}): ${errorMessage(error)}`,
        );
      }
      const file = parsed as Partial<ResourceAllocationFile>;
      if (file.version !== 1 || !Array.isArray(file.allocations)) {
        throw new Error(`Unsupported resource allocation format: ${this.options.allocationsPath}`);
      }
      for (const allocation of file.allocations) {
        if (!isAllocation(allocation)) {
          throw new Error(
            `Stored resource allocation is invalid: ${JSON.stringify(allocation).slice(0, 200)}`,
          );
        }
        this.records.push(cloneAllocation(allocation));
      }
    }
    this.loaded = true;
  }

  private async save(): Promise<void> {
    const path = resolve(this.options.allocationsPath);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.tmp`;
    const file: ResourceAllocationFile = {
      version: 1,
      allocations: this.records.map(cloneAllocation),
    };
    await writeFile(temp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    await chmod(temp, 0o600);
    await rename(temp, path);
    await chmod(path, 0o600);
  }

  private async withLock<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation, operation);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
