import { resolve } from "node:path";
import type { AssetStore } from "@myassistant/assets";
import type { AppConfig } from "@myassistant/config";
import type { Logger } from "@myassistant/core";
import { ResourceManager, ResourceProbe } from "@myassistant/resources";
import type { Vault } from "@myassistant/vault";

export interface OpenResourceManagerOptions {
  assets: AssetStore;
  secrets: Pick<Vault, "get">;
  logger?: Logger;
}

export async function openResourceManager(
  config: AppConfig,
  options: OpenResourceManagerOptions,
): Promise<ResourceManager | undefined> {
  if (!config.resources.enabled) {
    return undefined;
  }
  if (!config.assetExec.enabled) {
    options.logger?.warn(
      "resource management disabled because ASSET_EXEC_ENABLED is false; probes and allocations need SSH execution",
    );
    return undefined;
  }

  const probe = new ResourceProbe({
    assets: options.assets,
    secrets: options.secrets,
    path: resolve(config.resources.probePath),
    ttlMinutes: config.resources.probeTtlMinutes,
    timeoutMs: config.assetExec.timeoutSeconds * 1_000,
    maxOutputChars: config.assetExec.maxOutputChars,
  });
  await probe.init();

  const manager = new ResourceManager({
    assets: options.assets,
    probe,
    allocationsPath: resolve(config.resources.allocationsPath),
  });
  await manager.init();
  options.logger?.info(
    {
      probePath: config.resources.probePath,
      allocationsPath: config.resources.allocationsPath,
      ttlMinutes: config.resources.probeTtlMinutes,
    },
    "resource management enabled",
  );
  return manager;
}
