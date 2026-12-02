import { stderr, stdout } from "node:process";
import { loadConfigFromEnvFile } from "@myassistant/config";
import type { ResourceAvailability, ResourceSnapshot } from "@myassistant/resources";
import { openAssetStore } from "./asset-runtime";
import { openResourceManager } from "./resource-runtime";
import { openVault } from "./vault-runtime";

interface ParsedArgs {
  positionals: string[];
  options: Map<string, string[]>;
  json: boolean;
  refresh: boolean;
}

function usage(): void {
  stdout.write(`Usage: npm run resources -- <command> [options]

Commands:
  list [--tag <tag>] [--refresh] [--json]   List compute/storage resources
  probe <assetId> [--refresh] [--json]      Probe one asset over SSH
  allocations [--json]                      Show current task reservations
  release <taskId>                          Release reservations for a task
  doctor                                    Probe all resources and report errors

Options:
  --tag <tag>       Repeatable filter for list
  --refresh         Ignore the probe cache
  --json            Output JSON
`);
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const options = new Map<string, string[]>();
  let json = false;
  let refresh = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg) {
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--refresh") {
      refresh = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) {
        throw new Error(`${arg} requires a value.`);
      }
      const values = options.get(key) ?? [];
      values.push(value);
      options.set(key, values);
      index += 1;
      continue;
    }
    positionals.push(arg);
  }
  return { positionals, options, json, refresh };
}

function all(args: ParsedArgs, key: string): string[] {
  return args.options.get(key) ?? [];
}

function formatGpu(gpus: { count: number; type: string; memoryGB?: number }[]): string {
  return gpus.length === 0
    ? "none"
    : gpus
        .map((gpu) => `${gpu.type} x${gpu.count}${gpu.memoryGB ? ` (${gpu.memoryGB}G)` : ""}`)
        .join(", ");
}

function formatAvailability(item: ResourceAvailability): string {
  const lines = [
    `${item.assetId} (${item.name}, ${item.kind})`,
    `  cpu/memory: ${item.snapshot.cpuCores}C/${item.snapshot.memoryGB}G; free ${item.freeCpuCores}C/${item.freeMemoryGB}G`,
    `  gpu: ${formatGpu(item.snapshot.gpus)}; free ${formatGpu(item.freeGpu)}`,
    `  tasks: ${item.activeTasks}/${item.maxConcurrentTasks}`,
    `  disks: ${
      item.disks
        .map((disk) => `${disk.mount} ${disk.freeGB}G free of ${disk.sizeGB}G`)
        .join("; ") || "none"
    }`,
  ];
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
  return [
    `${snapshot.assetId}: ${snapshot.os}/${snapshot.arch}, ${snapshot.cpuCores}C/${snapshot.memoryGB}G`,
    `  gpu: ${formatGpu(snapshot.gpus)}`,
    `  disks: ${
      snapshot.disks
        .map((disk) => `${disk.mount} ${disk.availableGB}G free of ${disk.sizeGB}G`)
        .join("; ") || "none"
    }`,
    ...(snapshot.loadavg?.length ? [`  load: ${snapshot.loadavg.join(" ")}`] : []),
    ...(snapshot.error ? [`  error: ${snapshot.error}`] : []),
  ].join("\n");
}

async function requireManager(config: ReturnType<typeof loadConfigFromEnvFile>) {
  const assets = await openAssetStore(config);
  const vault = openVault(config);
  const manager = await openResourceManager(config, { assets, secrets: vault });
  if (!manager) {
    await vault.close();
    throw new Error(
      "Resource management is disabled. Set ASSET_EXEC_ENABLED=true and RESOURCES_ENABLED=true.",
    );
  }
  return { manager, vault };
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  const [command, ...rest] = rawArgs;
  if (!command || command === "help" || command === "--help") {
    usage();
    if (!command) {
      process.exitCode = 1;
    }
    return;
  }

  const args = parseArgs(rest);
  const config = loadConfigFromEnvFile();
  const { manager, vault } = await requireManager(config);
  try {
    switch (command) {
      case "list": {
        const resources = await manager.list({
          tags: all(args, "tag"),
          refresh: args.refresh,
        });
        stdout.write(
          args.json
            ? `${JSON.stringify(resources, null, 2)}\n`
            : resources.length === 0
              ? "No matching resources.\n"
              : `${resources.map(formatAvailability).join("\n\n")}\n`,
        );
        break;
      }
      case "probe": {
        const assetId = args.positionals[0];
        if (!assetId) {
          throw new Error("probe requires an asset id.");
        }
        const snapshot = await manager.probe(assetId, args.refresh);
        stdout.write(
          args.json ? `${JSON.stringify(snapshot, null, 2)}\n` : `${formatProbe(snapshot)}\n`,
        );
        break;
      }
      case "allocations": {
        const allocations = await manager.allocations();
        stdout.write(
          args.json
            ? `${JSON.stringify(allocations, null, 2)}\n`
            : allocations.length === 0
              ? "No active resource allocations.\n"
              : `${allocations
                  .map(
                    (allocation) =>
                      `- ${allocation.taskId}: ${allocation.kind} on ${allocation.assetId}` +
                      `${allocation.mode ? ` (${allocation.mode})` : ""}` +
                      `${allocation.cpuCores ? ` ${allocation.cpuCores}C` : ""}` +
                      `${allocation.memoryGB ? `/${allocation.memoryGB}G` : ""}` +
                      `${allocation.storageGB ? ` ${allocation.storageGB}GB` : ""}` +
                      `${allocation.path ? ` path=${allocation.path}` : ""}`,
                  )
                  .join("\n")}\n`,
        );
        break;
      }
      case "release": {
        const taskId = args.positionals[0];
        if (!taskId) {
          throw new Error("release requires a task id.");
        }
        await manager.release(taskId);
        stdout.write(`Released resources for ${taskId}.\n`);
        break;
      }
      case "doctor": {
        const resources = await manager.list({ refresh: true });
        const failed = resources.filter((item) => item.snapshot.error);
        if (resources.length === 0) {
          stdout.write("No compute resources with executable SSH.\n");
          process.exitCode = 1;
        } else {
          stdout.write(`${resources.map(formatAvailability).join("\n\n")}\n`);
        }
        if (failed.length > 0) {
          process.exitCode = 1;
        }
        break;
      }
      default:
        usage();
        process.exitCode = 1;
    }
  } finally {
    await vault.close();
  }
}

try {
  await main();
} catch (error) {
  stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
