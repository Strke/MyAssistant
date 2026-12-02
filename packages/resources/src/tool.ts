import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import type { ResourceManager } from "./manager";
import type { ResourceAvailability, ResourceSnapshot } from "./types";

interface ListResourcesParams {
  tags?: string;
  refresh?: boolean;
}

interface ProbeResourceParams {
  assetId: string;
  refresh?: boolean;
}

function formatGpu(gpus: { count: number; type: string; memoryGB?: number }[]): string {
  if (gpus.length === 0) {
    return "none";
  }
  return gpus
    .map((gpu) => `${gpu.type} x${gpu.count}${gpu.memoryGB ? ` (${gpu.memoryGB}G)` : ""}`)
    .join(", ");
}

function formatAvailability(item: ResourceAvailability): string {
  const lines = [
    `- ${item.assetId} (${item.kind}): ${item.snapshot.cpuCores}C/${item.snapshot.memoryGB}G, GPU ${formatGpu(item.snapshot.gpus)}`,
    `  free: ${item.freeCpuCores}C/${item.freeMemoryGB}G, GPU ${formatGpu(item.freeGpu)}; tasks ${item.activeTasks}/${item.maxConcurrentTasks}`,
  ];
  const disks = item.disks
    .map((disk) => `${disk.mount} ${disk.freeGB}G free of ${disk.sizeGB}G`)
    .join("; ");
  lines.push(`  storage: ${disks || "none"}`);
  if (item.tags.length > 0) {
    lines.push(`  tags: ${item.tags.join(", ")}`);
  }
  if (item.snapshot.loadavg?.length) {
    lines.push(`  load: ${item.snapshot.loadavg.join(" ")}`);
  }
  if (item.snapshot.error) {
    lines.push(`  error: ${item.snapshot.error}`);
  }
  return lines.join("\n");
}

function formatProbe(snapshot: ResourceSnapshot): string {
  const lines = [
    `${snapshot.assetId}: ${snapshot.os}/${snapshot.arch}, ${snapshot.cpuCores}C/${snapshot.memoryGB}G`,
    `GPU: ${formatGpu(snapshot.gpus)}`,
    `disks: ${snapshot.disks.map((disk) => `${disk.mount} ${disk.availableGB}G free of ${disk.sizeGB}G`).join("; ") || "none"}`,
  ];
  if (snapshot.loadavg?.length) {
    lines.push(`load: ${snapshot.loadavg.join(" ")}`);
  }
  if (snapshot.error) {
    lines.push(`error: ${snapshot.error}`);
  }
  return lines.join("\n");
}

export function createResourceTools(manager: ResourceManager) {
  const listResources = defineTool({
    name: "list_resources",
    label: "List Resources",
    description:
      "List compute/storage resources discovered from the asset inventory. Probes each machine over SSH and returns live CPU, memory, GPU, disk, load and current reservations. Use this before assigning resource-heavy tasks.",
    parameters: obj({
      tags: opt(
        str({ description: "Comma-separated tags that must all match, e.g. linux,build." }),
      ),
      refresh: opt(bool({ description: "Ignore the probe cache and probe now." })),
    }),
    execute: async (_toolCallId, rawParams) => {
      const params = rawParams as ListResourcesParams;
      const tags = (params.tags ?? "")
        .split(",")
        .map((tag) => tag.trim())
        .filter(Boolean);
      const resources = await manager.list({ tags, refresh: params.refresh });
      if (resources.length === 0) {
        return {
          content: [{ type: "text", text: "No matching compute resources with executable SSH." }],
          details: { count: 0 } as Record<string, unknown>,
        };
      }
      return {
        content: [{ type: "text", text: resources.map(formatAvailability).join("\n") }],
        details: { count: resources.length, resources } as Record<string, unknown>,
      };
    },
  });

  const probeResource = defineTool({
    name: "probe_resource",
    label: "Probe Resource",
    description:
      "Probe one asset over SSH and return live CPU, memory, GPU, disk and load. Read-only; no secrets are returned.",
    parameters: obj({
      assetId: str({ description: "Asset id, for example mac-mini." }),
      refresh: opt(bool({ description: "Ignore the probe cache and probe now." })),
    }),
    execute: async (_toolCallId, rawParams) => {
      const params = rawParams as ProbeResourceParams;
      const snapshot = await manager.probe(params.assetId, params.refresh);
      return {
        content: [{ type: "text", text: formatProbe(snapshot) }],
        details: snapshot as unknown as Record<string, unknown>,
      };
    },
  });

  return [listResources, probeResource] as unknown as ToolDefinition[];
}
