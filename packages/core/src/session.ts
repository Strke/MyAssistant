import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { AppConfig } from "@myassistant/config";
import { MemoryStore } from "@myassistant/memory";
import { createPermissionExtension } from "@myassistant/permissions";
import type { Logger } from "./logging";
import { DEFAULT_ASSISTANT_SYSTEM_PROMPT } from "./prompt";

export interface AssistantSession {
  session: AgentSession;
  modelRuntime: ModelRuntime;
}

export interface CreateAssistantSessionOptions {
  config: AppConfig;
  customTools?: ToolDefinition[];
  sessionDir?: string;
  /** Start a fresh session instead of continuing the most recent one. */
  newSession?: boolean;
  /** Replace the configured system prompt, for example for a task sub-agent. */
  systemPrompt?: string;
  /** Include the durable memory boot block. Defaults to true. */
  includeMemory?: boolean;
  /** Include the permission policy extension. Defaults to true. */
  includePermissions?: boolean;
  /** Tool names to disable for this session. */
  excludeTools?: string[];
  logger?: Logger;
}

async function loadSystemPrompt(
  config: AppConfig,
  override?: string,
  logger?: Logger,
): Promise<string> {
  if (override) {
    return override;
  }
  const file = config.agent.systemPromptFile;
  if (!file) {
    return DEFAULT_ASSISTANT_SYSTEM_PROMPT;
  }
  try {
    return await readFile(resolve(file), "utf8");
  } catch {
    logger?.warn({ file }, "system prompt file not found, using default");
    return DEFAULT_ASSISTANT_SYSTEM_PROMPT;
  }
}

async function loadMemoryContext(config: AppConfig, logger?: Logger): Promise<string> {
  if (!config.memory.enabled) {
    return "";
  }
  try {
    const memory = new MemoryStore({ root: config.memory.path });
    return await memory.loadBoot({ manifestLimit: config.memory.manifestLimit });
  } catch (error) {
    logger?.warn({ err: error }, "failed to load durable memory; continuing without it");
    return "";
  }
}

export async function createAssistantSession(
  options: CreateAssistantSessionOptions,
): Promise<AssistantSession> {
  const { config } = options;
  const cwd = resolve(config.agent.workspace);
  const modelRuntime = await ModelRuntime.create();

  if (config.model.apiKey) {
    await modelRuntime.setRuntimeApiKey(config.model.provider, config.model.apiKey);
  }

  const model = modelRuntime.getModel(config.model.provider, config.model.id);
  if (!model) {
    const available = await modelRuntime.getAvailable();
    const ids = available.map((item) => `${item.provider}/${item.id}`).join(", ");
    throw new Error(
      `Model "${config.model.provider}/${config.model.id}" is not available. ` +
        (ids
          ? `Available models: ${ids}`
          : "No model credentials configured. Set MODEL_API_KEY or run `pi` and use `/login`."),
    );
  }

  const basePrompt = await loadSystemPrompt(config, options.systemPrompt, options.logger);
  const memoryContext =
    options.includeMemory === false ? "" : await loadMemoryContext(config, options.logger);
  const systemPrompt = [basePrompt.trim(), memoryContext.trim()].filter(Boolean).join("\n\n");
  const permissionExtensions =
    options.includePermissions !== false &&
    config.permissions.enabled &&
    config.permissions.mode !== "off"
      ? [
          createPermissionExtension({
            enabled: true,
            mode: config.permissions.mode,
            path: config.permissions.path,
            auditPath: config.permissions.auditPath,
            ttlMinutes: config.permissions.ttlMinutes,
            cwd,
          }),
        ]
      : [];
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: getAgentDir(),
    systemPromptOverride: () => systemPrompt,
    appendSystemPromptOverride: () => [],
    extensionFactories: permissionExtensions,
  });
  await resourceLoader.reload();

  const sessionManager = options.newSession
    ? SessionManager.create(cwd, options.sessionDir)
    : SessionManager.continueRecent(cwd, options.sessionDir);

  const { session, modelFallbackMessage } = await createAgentSession({
    cwd,
    model,
    modelRuntime,
    thinkingLevel: config.model.thinkingLevel,
    resourceLoader,
    sessionManager,
    customTools: options.customTools,
    excludeTools: options.excludeTools,
  });

  if (modelFallbackMessage) {
    options.logger?.warn({ message: modelFallbackMessage }, "model fallback");
  }

  return { session, modelRuntime };
}
