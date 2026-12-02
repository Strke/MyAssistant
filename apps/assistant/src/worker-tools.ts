import { type Asset, type AssetStore, createAssetExecTool } from "@myassistant/assets";
import type { AppConfig } from "@myassistant/config";
import type { ToolDefinition } from "@myassistant/core";
import type { AgentTask } from "@myassistant/tasks";
import type { Vault } from "@myassistant/vault";

function scopedAsset(asset: Asset, accessId: string | undefined): Asset {
  return {
    ...asset,
    access: asset.access.filter(
      (access) =>
        access.method === "ssh" &&
        access.execEnabled === true &&
        (!accessId || access.id === accessId),
    ),
  };
}

/**
 * Worker sessions get a scoped asset_exec: only the assets/access entries that
 * the task actually reserved are visible, and only SSH execution is exposed.
 */
export function createWorkerToolFactory(
  config: AppConfig,
  inventory: AssetStore,
  vault: Vault,
): (task: AgentTask) => ToolDefinition[] {
  return (task) => {
    const allocations = task.resourceAllocations ?? [];
    if (!config.assetExec.enabled || allocations.length === 0) {
      return [];
    }
    const scoped = new Map<string, string | undefined>();
    for (const allocation of allocations) {
      scoped.set(allocation.assetId, allocation.accessId);
    }
    const scopedStore: AssetStore = {
      list: async () => {
        const assets = await inventory.list();
        return assets
          .filter((asset) => scoped.has(asset.id))
          .map((asset) => scopedAsset(asset, scoped.get(asset.id)));
      },
      get: async (id) => {
        if (!scoped.has(id)) {
          return undefined;
        }
        const asset = await inventory.get(id);
        return asset ? scopedAsset(asset, scoped.get(id)) : undefined;
      },
      save: async () => {
        throw new Error("Worker sessions cannot modify the asset inventory.");
      },
      delete: async () => {
        throw new Error("Worker sessions cannot modify the asset inventory.");
      },
    };
    return [
      createAssetExecTool(scopedStore, vault, {
        enabled: true,
        timeoutMs: config.assetExec.timeoutSeconds * 1_000,
        maxOutputChars: config.assetExec.maxOutputChars,
        auditPath: config.assetExec.auditPath,
      }),
    ];
  };
}
