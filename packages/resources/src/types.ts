import type { Asset, AssetKind, AssetResourcePolicy } from "@myassistant/assets";
import type { TaskResourceAllocation } from "@myassistant/tasks";

export interface ResourceGpu {
  type: string;
  count: number;
  memoryGB?: number;
}

export interface ResourceDisk {
  mount: string;
  sizeGB: number;
  availableGB: number;
}

export interface ResourceSnapshot {
  assetId: string;
  os: string;
  arch: string;
  cpuCores: number;
  memoryGB: number;
  gpus: ResourceGpu[];
  disks: ResourceDisk[];
  loadavg?: number[];
  home?: string;
  probedAt: number;
  error?: string;
}

export interface ResourceProbeCache {
  version: 1;
  snapshots: Record<string, ResourceSnapshot>;
}

export interface ResourceProbeOptions {
  assets: {
    get(id: string): Promise<Asset | undefined>;
    list(): Promise<Asset[]>;
  };
  secrets: { get(name: string): Promise<string | undefined> };
  path: string;
  ttlMinutes?: number;
  timeoutMs?: number;
  maxOutputChars?: number;
  sshBin?: string;
  now?: () => number;
}

export interface ResourceDiskAvailability extends ResourceDisk {
  freeGB: number;
}

export interface ResourceAvailability {
  assetId: string;
  name: string;
  kind: AssetKind;
  tags: string[];
  policy: AssetResourcePolicy;
  snapshot: ResourceSnapshot;
  allocations: TaskResourceAllocation[];
  activeTasks: number;
  maxConcurrentTasks: number;
  freeCpuCores: number;
  freeMemoryGB: number;
  freeGpu: ResourceGpu[];
  disks: ResourceDiskAvailability[];
  freeStorageGB: number;
}

export interface ResourceListFilter {
  tags?: string[];
  refresh?: boolean;
}

export interface ResourceManagerOptions {
  assets: {
    get(id: string): Promise<Asset | undefined>;
    list(): Promise<Asset[]>;
  };
  probe: { probe(assetId: string, refresh?: boolean): Promise<ResourceSnapshot> };
  allocationsPath: string;
  now?: () => number;
  idFactory?: (now: number) => string;
}

export interface ResourceAllocationFile {
  version: 1;
  allocations: TaskResourceAllocation[];
}
