import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { type Asset, type AssetAccess, runAssetCommand } from "@myassistant/assets";
import type {
  ResourceDisk,
  ResourceGpu,
  ResourceProbeCache,
  ResourceProbeOptions,
  ResourceSnapshot,
} from "./types";

const PROBE_COMMAND = `export LC_ALL=C
printf 'OS=%s\\n' "$(uname -s 2>/dev/null)"
printf 'ARCH=%s\\n' "$(uname -m 2>/dev/null)"
printf 'CPU=%s\\n' "$( (sysctl -n hw.ncpu 2>/dev/null) || nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null )"
printf 'MEM_BYTES=%s\\n' "$( (sysctl -n hw.memsize 2>/dev/null) || (awk '/MemTotal/{print $2*1024}' /proc/meminfo 2>/dev/null) )"
printf 'LOAD=%s\\n' "$( (cat /proc/loadavg 2>/dev/null | cut -d' ' -f1-3) || (sysctl -n vm.loadavg 2>/dev/null | tr -d '{}') )"
printf 'HOME=%s\\n' "$HOME"
printf 'GPU_BEGIN\\n'
nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits 2>/dev/null || true
printf 'GPU_END\\n'
printf 'DF_BEGIN\\n'
df -kP 2>/dev/null || df -k 2>/dev/null || true
printf 'DF_END\\n'
`;

function findSshAccess(asset: Asset): AssetAccess | undefined {
  return asset.access.find((access) => access.method === "ssh" && access.execEnabled === true);
}

function numberValue(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseGpuLines(lines: string[]): ResourceGpu[] {
  const byType = new Map<string, ResourceGpu>();
  for (const line of lines) {
    const parts = line.split(",").map((part) => part.trim());
    if (!parts[0]) {
      continue;
    }
    const memoryMiB = Number.parseFloat(parts[1] ?? "");
    const type = parts[0];
    const existing = byType.get(type);
    if (existing) {
      existing.count += 1;
      if (existing.memoryGB === undefined && Number.isFinite(memoryMiB)) {
        existing.memoryGB = Math.round((memoryMiB / 1024) * 10) / 10;
      }
    } else {
      byType.set(type, {
        type,
        count: 1,
        memoryGB: Number.isFinite(memoryMiB) ? Math.round((memoryMiB / 1024) * 10) / 10 : undefined,
      });
    }
  }
  return [...byType.values()];
}

function parseDiskLines(lines: string[]): ResourceDisk[] {
  const disks: ResourceDisk[] = [];
  for (const line of lines) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 6 || /^Filesystem$/i.test(parts[0] ?? "")) {
      continue;
    }
    const sizeKB = Number(parts[1]);
    const availableKB = Number(parts[3]);
    if (!Number.isFinite(sizeKB) || !Number.isFinite(availableKB) || sizeKB <= 0) {
      continue;
    }
    disks.push({
      mount: parts.slice(5).join(" "),
      sizeGB: Math.round((sizeKB / 1024 / 1024) * 10) / 10,
      availableGB: Math.round((availableKB / 1024 / 1024) * 10) / 10,
    });
  }
  return disks;
}

export function parseProbeOutput(assetId: string, stdout: string, now: number): ResourceSnapshot {
  const values = new Map<string, string>();
  const gpuLines: string[] = [];
  const diskLines: string[] = [];
  let section: "gpu" | "df" | undefined;
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    if (line === "GPU_BEGIN") {
      section = "gpu";
      continue;
    }
    if (line === "GPU_END") {
      section = undefined;
      continue;
    }
    if (line === "DF_BEGIN") {
      section = "df";
      continue;
    }
    if (line === "DF_END") {
      section = undefined;
      continue;
    }
    if (section === "gpu") {
      gpuLines.push(line);
      continue;
    }
    if (section === "df") {
      diskLines.push(line);
      continue;
    }
    const colon = line.indexOf("=");
    if (colon > 0) {
      values.set(line.slice(0, colon), line.slice(colon + 1));
    }
  }

  const cpuCores = Math.max(0, Math.floor(numberValue(values.get("CPU")) ?? 0));
  const memoryBytes = Math.max(0, numberValue(values.get("MEM_BYTES")) ?? 0);
  const loadavg = (values.get("LOAD") ?? "")
    .split(/\s+/)
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value))
    .slice(0, 3);

  return {
    assetId,
    os: values.get("OS") ?? "unknown",
    arch: values.get("ARCH") ?? "unknown",
    cpuCores,
    memoryGB: Math.round((memoryBytes / 1024 / 1024 / 1024) * 10) / 10,
    gpus: parseGpuLines(gpuLines),
    disks: parseDiskLines(diskLines),
    loadavg: loadavg.length > 0 ? loadavg : undefined,
    home: values.get("HOME") || undefined,
    probedAt: now,
  };
}

export class ResourceProbe {
  private readonly options: ResourceProbeOptions;
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly maxOutputChars: number;
  private readonly now: () => number;
  private cache: ResourceProbeCache = { version: 1, snapshots: {} };
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: ResourceProbeOptions) {
    this.options = options;
    this.ttlMs = Math.max(1, options.ttlMinutes ?? 15) * 60_000;
    this.timeoutMs = Math.max(5_000, options.timeoutMs ?? 60_000);
    this.maxOutputChars = Math.max(1_000, options.maxOutputChars ?? 20_000);
    this.now = options.now ?? Date.now;
  }

  async init(): Promise<void> {
    try {
      const raw = await readFile(this.options.path, "utf8");
      const parsed = JSON.parse(raw) as Partial<ResourceProbeCache>;
      if (parsed.version === 1 && parsed.snapshots && typeof parsed.snapshots === "object") {
        this.cache = { version: 1, snapshots: parsed.snapshots };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.cache = { version: 1, snapshots: {} };
      }
    }
  }

  async probe(assetId: string, refresh = false): Promise<ResourceSnapshot> {
    const cached = this.cache.snapshots[assetId];
    if (!refresh && cached && this.now() - cached.probedAt < this.ttlMs) {
      return structuredClone(cached);
    }

    const asset = await this.options.assets.get(assetId);
    if (!asset) {
      throw new Error(`Asset not found: ${assetId}`);
    }
    const access = findSshAccess(asset);
    if (!access) {
      const snapshot: ResourceSnapshot = {
        assetId,
        os: "unknown",
        arch: "unknown",
        cpuCores: 0,
        memoryGB: 0,
        gpus: [],
        disks: [],
        probedAt: this.now(),
        error: "No executable SSH access configured.",
      };
      await this.save(assetId, snapshot);
      return snapshot;
    }

    try {
      const result = await runAssetCommand(asset, access, this.options.secrets, PROBE_COMMAND, {
        timeoutMs: this.timeoutMs,
        maxOutputChars: this.maxOutputChars,
        sshBin: this.options.sshBin,
        now: this.now,
      });
      if (result.error || result.exitCode !== 0) {
        const snapshot: ResourceSnapshot = {
          assetId,
          os: "unknown",
          arch: "unknown",
          cpuCores: 0,
          memoryGB: 0,
          gpus: [],
          disks: [],
          probedAt: this.now(),
          error: result.error ?? (result.stderr.trim() || "Probe failed."),
        };
        await this.save(assetId, snapshot);
        return snapshot;
      }
      const snapshot = parseProbeOutput(assetId, result.stdout, this.now());
      await this.save(assetId, snapshot);
      return snapshot;
    } catch (error) {
      const snapshot: ResourceSnapshot = {
        assetId,
        os: "unknown",
        arch: "unknown",
        cpuCores: 0,
        memoryGB: 0,
        gpus: [],
        disks: [],
        probedAt: this.now(),
        error: error instanceof Error ? error.message : String(error),
      };
      await this.save(assetId, snapshot);
      return snapshot;
    }
  }

  private async save(assetId: string, snapshot: ResourceSnapshot): Promise<void> {
    this.cache.snapshots[assetId] = snapshot;
    const run = this.writeQueue.then(
      () => this.writeCache(),
      () => this.writeCache(),
    );
    this.writeQueue = run.catch(() => undefined);
    await run;
  }

  private async writeCache(): Promise<void> {
    const path = resolve(this.options.path);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.tmp`;
    await writeFile(temp, `${JSON.stringify(this.cache, null, 2)}\n`, { mode: 0o600 });
    await chmod(temp, 0o600);
    await rename(temp, path);
    await chmod(path, 0o600);
  }
}
