import { type AssetStore, createAssetExecTool, createAssetTools } from "@myassistant/assets";
import { loadConfigFromEnvFile } from "@myassistant/config";
import { createLogger, describeRuntime, runRepl, type ToolDefinition } from "@myassistant/core";
import { createMemoryTools } from "@myassistant/memory";
import {
  type ChatMessageRecord,
  createEmbedder,
  createMemorySearchTool,
  openRagStore,
} from "@myassistant/rag";
import { createResourceTools, type ResourceManager } from "@myassistant/resources";
import { createTaskTools, type TaskManager } from "@myassistant/tasks";
import { createVaultFetchTool, createVaultTools, type Vault } from "@myassistant/vault";
import { openAssetStore } from "./asset-runtime";
import { runDaemon } from "./daemon";
import { runDingTalkMode } from "./dingtalk-mode";
import { openMemoryStore } from "./memory-runtime";
import { openResourceManager } from "./resource-runtime";
import { openTaskManager } from "./task-runtime";
import { openVault } from "./vault-runtime";
import { createWorkerToolFactory } from "./worker-tools";

const config = loadConfigFromEnvFile();
const logger = createLogger({ level: config.app.logLevel });
logger.info({ runtime: describeRuntime(config) }, "assistant starting");
const daemonMode = process.argv.includes("--daemon") || config.daemon.enabled;

const customTools: ToolDefinition[] = [];
let store: ReturnType<typeof openRagStore> | undefined;

if (config.rag.enabled) {
  try {
    const embedder = createEmbedder(config.rag.embedding);
    store = openRagStore({ dbPath: config.rag.dbPath, embedder });
    customTools.push(createMemorySearchTool(store, config.rag.topK) as ToolDefinition);
    logger.info(
      {
        path: config.rag.dbPath,
        provider: config.rag.embedding.provider,
        model: config.rag.embedding.model,
      },
      "rag enabled",
    );
  } catch (error) {
    logger.warn({ err: error }, "rag disabled");
  }
}

const ragStore = store;

let vault: Vault | undefined;
try {
  vault = openVault(config);
  logger.info({ path: config.vault.path }, "vault enabled");
} catch (error) {
  logger.warn({ err: error }, "vault disabled");
}

const activeVault = vault;
const protectedSecrets = new Set<string>();
let inventory: AssetStore | undefined;

if (config.assets.enabled) {
  try {
    inventory = await openAssetStore(config);
    customTools.push(...createAssetTools(inventory));
    for (const asset of await inventory.list()) {
      for (const access of asset.access) {
        if (access.secretName && access.secretKind === "ssh_key") {
          protectedSecrets.add(access.secretName);
        }
      }
    }
    logger.info(
      { path: config.assets.path, protectedKeyCount: protectedSecrets.size },
      "asset inventory enabled",
    );
    if (config.assetExec.enabled) {
      if (activeVault) {
        customTools.push(
          createAssetExecTool(inventory, activeVault, {
            enabled: true,
            timeoutMs: config.assetExec.timeoutSeconds * 1_000,
            maxOutputChars: config.assetExec.maxOutputChars,
            auditPath: config.assetExec.auditPath,
          }),
        );
        logger.info(
          {
            timeoutSeconds: config.assetExec.timeoutSeconds,
            auditPath: config.assetExec.auditPath,
          },
          "asset execution enabled",
        );
      } else {
        logger.warn("asset execution disabled because vault is unavailable");
      }
    }
  } catch (error) {
    logger.warn({ err: error }, "asset inventory disabled");
  }
}

let resourceManager: ResourceManager | undefined;
if (inventory && activeVault) {
  try {
    resourceManager = await openResourceManager(config, {
      assets: inventory,
      secrets: activeVault,
      logger,
    });
    if (resourceManager) {
      customTools.push(...createResourceTools(resourceManager));
    }
  } catch (error) {
    logger.warn({ err: error }, "resource management disabled");
  }
}

if (activeVault) {
  const protectedInventory = inventory;
  customTools.push(
    ...createVaultTools(activeVault, {
      protectedSecrets,
      isProtected: protectedInventory
        ? async (name) => {
            for (const asset of await protectedInventory.list()) {
              if (
                asset.access.some(
                  (access) => access.secretName === name && access.secretKind === "ssh_key",
                )
              ) {
                return true;
              }
            }
            return false;
          }
        : undefined,
    }),
  );
  if (config.vault.fetchAllowedHosts.length > 0) {
    customTools.push(
      createVaultFetchTool(activeVault, {
        allowedHosts: config.vault.fetchAllowedHosts,
        timeoutMs: config.vault.fetchTimeoutSeconds * 1_000,
        maxResponseChars: config.vault.fetchMaxResponseChars,
      }),
    );
    logger.info(
      { hosts: config.vault.fetchAllowedHosts.length },
      "vault_fetch credential proxy enabled",
    );
  }
}

if (config.memory.enabled) {
  try {
    const memory = await openMemoryStore(config);
    customTools.push(...createMemoryTools(memory));
    logger.info({ path: config.memory.path }, "memory files enabled");
  } catch (error) {
    logger.warn({ err: error }, "memory files disabled");
  }
}

let taskManager: TaskManager | undefined;
try {
  taskManager = await openTaskManager(config, {
    onError: (error) => {
      logger.error({ err: error }, "task manager error");
    },
    resources: resourceManager,
    workerToolsForTask:
      inventory && activeVault
        ? createWorkerToolFactory(config, inventory, activeVault)
        : undefined,
    logger,
  });
  if (taskManager) {
    logger.info(
      {
        backend: config.tasks.backend,
        path: config.tasks.path,
        concurrency: config.tasks.concurrency,
      },
      "tasks enabled",
    );
  }
} catch (error) {
  logger.warn({ err: error }, "tasks disabled");
}

const activeTaskManager = taskManager;

const onMessage = ragStore ? (record: ChatMessageRecord) => ragStore.addMessage(record) : undefined;
const dingtalkTools = customTools.filter((tool) => {
  const name = (tool as { name?: string }).name;
  return (
    name !== "asset_exec" &&
    name !== "vault_fetch" &&
    name !== "list_resources" &&
    name !== "probe_resource"
  );
});

try {
  if (daemonMode) {
    await runDaemon({
      config,
      customTools,
      dingtalkCustomTools: dingtalkTools,
      taskManager: activeTaskManager,
      ragStore,
      onMessage,
      logger,
    });
  } else if (config.dingtalk.enabled) {
    await runDingTalkMode({
      config,
      customTools: dingtalkTools,
      taskManager: activeTaskManager,
      onMessage,
      logger,
    });
  } else {
    const localTools = [
      ...customTools,
      ...(activeTaskManager ? createTaskTools(activeTaskManager) : []),
    ];
    await runRepl(config, { customTools: localTools, onMessage, logger });
  }
} finally {
  await activeTaskManager?.close();
  await ragStore?.close();
  await activeVault?.close();
}
