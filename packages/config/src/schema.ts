import { existsSync } from "node:fs";
import { z } from "zod";

const envBoolean = z.preprocess((value) => {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(normalized)) {
      return true;
    }
    if (["false", "0", "no", "off", ""].includes(normalized)) {
      return false;
    }
  }
  return value;
}, z.boolean());

const optionalString = z.string().min(1).optional();

const envCsv = z.preprocess((value) => {
  if (typeof value === "string") {
    return value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return value;
}, z.array(z.string()).default([]));

export const appConfigSchema = z.object({
  app: z.object({
    env: z.enum(["development", "test", "production"]).default("development"),
    logLevel: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
  }),
  model: z.object({
    provider: z.string().min(1).default("anthropic"),
    id: z.string().min(1).default("claude-sonnet-4-6"),
    apiKey: optionalString,
    thinkingLevel: z
      .enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"])
      .default("off"),
  }),
  agent: z.object({
    workspace: z.string().min(1).default("."),
    systemPromptFile: optionalString,
  }),
  dingtalk: z
    .object({
      enabled: envBoolean.default(false),
      clientId: optionalString,
      clientSecret: optionalString,
      robotCode: optionalString,
      rateLimitPerMinute: z.coerce.number().int().nonnegative().default(20),
      maxMessageChars: z.coerce.number().int().positive().default(8_000),
      sessionIdleMinutes: z.coerce.number().int().positive().default(120),
      maxSessions: z.coerce.number().int().positive().default(100),
    })
    .superRefine((value, ctx) => {
      if (value.enabled && (!value.clientId || !value.clientSecret)) {
        ctx.addIssue({
          code: "custom",
          path: ["clientId", "clientSecret"],
          message:
            "DINGTALK_CLIENT_ID and DINGTALK_CLIENT_SECRET are required when DingTalk is enabled",
        });
      }
    }),
  rag: z.object({
    enabled: envBoolean.default(true),
    dbPath: z.string().min(1).default("./data/assistant.db"),
    topK: z.coerce.number().int().positive().default(8),
    embedding: z.object({
      provider: z.string().min(1).default("openai"),
      model: z.string().min(1).default("text-embedding-3-large"),
      dimensions: z.coerce.number().int().positive().default(3072),
      apiKey: optionalString,
      baseUrl: z.string().min(1).default("https://api.openai.com/v1"),
    }),
  }),
  vault: z.object({
    path: z.string().min(1).default("./data/vault.enc"),
    keychainService: z.string().min(1).default("com.myassistant.vault"),
    keychainAccount: z.string().min(1).default("default"),
    autoLockMinutes: z.coerce.number().int().positive().default(15),
    fetchAllowedHosts: envCsv,
    fetchTimeoutSeconds: z.coerce.number().int().positive().max(300).default(30),
    fetchMaxResponseChars: z.coerce.number().int().positive().max(200_000).default(20_000),
  }),
  assets: z.object({
    enabled: envBoolean.default(true),
    path: z.string().min(1).default("./data/assets.json"),
  }),
  assetExec: z.object({
    enabled: envBoolean.default(false),
    timeoutSeconds: z.coerce.number().int().positive().max(600).default(60),
    maxOutputChars: z.coerce.number().int().positive().max(100_000).default(12_000),
    auditPath: z.string().min(1).default("./data/asset-exec-audit.log"),
  }),
  resources: z.object({
    enabled: envBoolean.default(true),
    probeTtlMinutes: z.coerce.number().int().positive().max(1_440).default(15),
    probePath: z.string().min(1).default("./data/resource-probes.json"),
    allocationsPath: z.string().min(1).default("./data/resource-allocations.json"),
  }),
  memory: z.object({
    enabled: envBoolean.default(true),
    path: z.string().min(1).default("./data/memory"),
    manifestLimit: z.coerce.number().int().positive().max(100).default(24),
  }),
  permissions: z.object({
    enabled: envBoolean.default(true),
    mode: z.enum(["auto", "strict", "off"]).default("auto"),
    path: z.string().min(1).default("./data/permissions.json"),
    auditPath: z.string().min(1).default("./data/permissions-audit.log"),
    ttlMinutes: z.coerce.number().int().positive().max(1_440).default(30),
  }),
  daemon: z.object({
    enabled: envBoolean.default(false),
    socketPath: z.string().min(1).default("./data/assistant.sock"),
    localSessionDir: z.string().min(1).default("./data/local-sessions"),
    localSessionIdleMinutes: z.coerce.number().int().positive().default(120),
  }),
  dws: z.object({
    enabled: envBoolean.default(false),
    gatewayUrl: z.string().min(1).default("http://127.0.0.1:8787"),
    gatewayToken: optionalString,
    historyGroups: envCsv,
    historyIntervalMinutes: z.coerce.number().int().positive().default(60),
    historyOverlapMinutes: z.coerce.number().int().nonnegative().default(10),
    historyBackfillDays: z.coerce.number().int().positive().default(30),
    requestTimeoutSeconds: z.coerce.number().int().positive().default(120),
    pageSize: z.coerce.number().int().positive().max(500).default(100),
    maxItemsPerSync: z.coerce.number().int().positive().default(5_000),
  }),
  review: z.object({
    enabled: envBoolean.default(false),
    host: z.string().min(1).default("127.0.0.1"),
    port: z.coerce.number().int().positive().max(65_535).default(8788),
    token: optionalString,
    selfName: optionalString,
    selfOpenDingTalkId: optionalString,
    topK: z.coerce.number().int().positive().max(50).default(8),
    recentMessages: z.coerce.number().int().positive().max(50).default(15),
    summaryPath: z.string().min(1).default("./data/conversation-summaries.json"),
    summaryMaxChars: z.coerce.number().int().positive().max(4_000).default(800),
    maxContentChars: z.coerce.number().int().positive().default(8_000),
    timeoutSeconds: z.coerce.number().int().positive().default(90),
    autoReply: envBoolean.default(false),
    autoReplyDms: envCsv,
    replyDebounceSeconds: z.coerce.number().int().nonnegative().max(300).default(8),
    replyDebounceMaxSeconds: z.coerce.number().int().positive().max(600).default(30),
    blockContinuationSeconds: z.coerce.number().int().nonnegative().max(3_600).default(180),
    blockPath: z.string().min(1).default("./data/reply-blocks.json"),
    blackboardEnabled: envBoolean.default(false),
    blackboardPath: z.string().min(1).default("./data/blackboard.json"),
    blackboardGroupId: optionalString,
    blackboardPromptLimit: z.coerce.number().int().positive().max(100).default(20),
    maxCompleted: z.coerce.number().int().positive().default(5),
  }),
  tasks: z
    .object({
      enabled: envBoolean.default(true),
      backend: z.enum(["local", "pi-subagent", "pi-rpc", "http-a2a"]).default("local"),
      defaultAgent: optionalString,
      dispatcherEnabled: envBoolean.default(true),
      maxSubtasks: z.coerce.number().int().positive().max(50).default(8),
      maxDepth: z.coerce.number().int().positive().max(5).default(2),
      dispatcherWaitSeconds: z.coerce.number().int().positive().max(600).default(300),
      path: z.string().min(1).default("./data/tasks.json"),
      sessionDir: z.string().min(1).default("./data/task-sessions"),
      concurrency: z.coerce.number().int().positive().max(16).default(2),
      timeoutMinutes: z.coerce.number().int().positive().default(30),
      maxRecords: z.coerce.number().int().positive().default(500),
      httpUrl: optionalString,
      piRpcCli: optionalString,
    })
    .superRefine((value, ctx) => {
      if (value.backend === "http-a2a" && !value.httpUrl) {
        ctx.addIssue({
          code: "custom",
          path: ["httpUrl"],
          message: "TASKS_HTTP_URL is required when TASKS_BACKEND=http-a2a",
        });
      }
    }),
});

export type AppConfig = z.infer<typeof appConfigSchema>;

const clean = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const raw = {
    app: {
      env: clean(env.NODE_ENV),
      logLevel: clean(env.LOG_LEVEL),
    },
    model: {
      provider: clean(env.MODEL_PROVIDER),
      id: clean(env.MODEL_ID),
      apiKey: clean(env.MODEL_API_KEY),
      thinkingLevel: clean(env.MODEL_THINKING_LEVEL),
    },
    agent: {
      workspace: clean(env.AGENT_WORKSPACE),
      systemPromptFile: clean(env.AGENT_SYSTEM_PROMPT_FILE),
    },
    dingtalk: {
      enabled: clean(env.DINGTALK_ENABLED),
      clientId: clean(env.DINGTALK_CLIENT_ID),
      clientSecret: clean(env.DINGTALK_CLIENT_SECRET),
      robotCode: clean(env.DINGTALK_ROBOT_CODE),
      rateLimitPerMinute: clean(env.DINGTALK_RATE_LIMIT_PER_MINUTE),
      maxMessageChars: clean(env.DINGTALK_MAX_MESSAGE_CHARS),
      sessionIdleMinutes: clean(env.DINGTALK_SESSION_IDLE_MINUTES),
      maxSessions: clean(env.DINGTALK_MAX_SESSIONS),
    },
    rag: {
      enabled: clean(env.RAG_ENABLED),
      dbPath: clean(env.RAG_DB_PATH),
      topK: clean(env.RAG_TOP_K),
      embedding: {
        provider: clean(env.RAG_EMBEDDING_PROVIDER),
        model: clean(env.RAG_EMBEDDING_MODEL),
        dimensions: clean(env.RAG_EMBEDDING_DIMENSIONS),
        apiKey: clean(env.RAG_EMBEDDING_API_KEY),
        baseUrl: clean(env.RAG_EMBEDDING_BASE_URL),
      },
    },
    vault: {
      path: clean(env.VAULT_PATH),
      keychainService: clean(env.VAULT_KEYCHAIN_SERVICE),
      keychainAccount: clean(env.VAULT_KEYCHAIN_ACCOUNT),
      autoLockMinutes: clean(env.VAULT_AUTO_LOCK_MINUTES),
      fetchAllowedHosts: clean(env.VAULT_FETCH_ALLOWED_HOSTS),
      fetchTimeoutSeconds: clean(env.VAULT_FETCH_TIMEOUT_SECONDS),
      fetchMaxResponseChars: clean(env.VAULT_FETCH_MAX_RESPONSE_CHARS),
    },
    assets: {
      enabled: clean(env.ASSETS_ENABLED),
      path: clean(env.ASSETS_PATH),
    },
    assetExec: {
      enabled: clean(env.ASSET_EXEC_ENABLED),
      timeoutSeconds: clean(env.ASSET_EXEC_TIMEOUT_SECONDS),
      maxOutputChars: clean(env.ASSET_EXEC_MAX_OUTPUT_CHARS),
      auditPath: clean(env.ASSET_EXEC_AUDIT_PATH),
    },
    resources: {
      enabled: clean(env.RESOURCES_ENABLED),
      probeTtlMinutes: clean(env.RESOURCES_PROBE_TTL_MINUTES),
      probePath: clean(env.RESOURCES_PROBE_PATH),
      allocationsPath: clean(env.RESOURCES_ALLOCATIONS_PATH),
    },
    memory: {
      enabled: clean(env.MEMORY_ENABLED),
      path: clean(env.MEMORY_PATH),
      manifestLimit: clean(env.MEMORY_MANIFEST_LIMIT),
    },
    permissions: {
      enabled: clean(env.PERMISSIONS_ENABLED),
      mode: clean(env.PERMISSIONS_MODE),
      path: clean(env.PERMISSIONS_PATH),
      auditPath: clean(env.PERMISSIONS_AUDIT_PATH),
      ttlMinutes: clean(env.PERMISSIONS_TTL_MINUTES),
    },
    daemon: {
      enabled: clean(env.DAEMON_ENABLED),
      socketPath: clean(env.DAEMON_SOCKET_PATH),
      localSessionDir: clean(env.DAEMON_LOCAL_SESSION_DIR),
      localSessionIdleMinutes: clean(env.DAEMON_LOCAL_SESSION_IDLE_MINUTES),
    },
    dws: {
      enabled: clean(env.DWS_ENABLED),
      gatewayUrl: clean(env.DWS_GATEWAY_URL),
      gatewayToken: clean(env.DWS_GATEWAY_TOKEN),
      historyGroups: clean(env.DWS_HISTORY_GROUPS),
      historyIntervalMinutes: clean(env.DWS_HISTORY_INTERVAL_MINUTES),
      historyOverlapMinutes: clean(env.DWS_HISTORY_OVERLAP_MINUTES),
      historyBackfillDays: clean(env.DWS_HISTORY_BACKFILL_DAYS),
      requestTimeoutSeconds: clean(env.DWS_REQUEST_TIMEOUT_SECONDS),
      pageSize: clean(env.DWS_PAGE_SIZE),
      maxItemsPerSync: clean(env.DWS_MAX_ITEMS_PER_SYNC),
    },
    review: {
      enabled: clean(env.REVIEW_ENABLED),
      host: clean(env.REVIEW_HOST),
      port: clean(env.REVIEW_PORT),
      token: clean(env.REVIEW_TOKEN),
      selfName: clean(env.REVIEW_SELF_NAME),
      selfOpenDingTalkId: clean(env.REVIEW_SELF_OPEN_DINGTALK_ID),
      topK: clean(env.REVIEW_TOP_K),
      recentMessages: clean(env.REVIEW_RECENT_MESSAGES),
      summaryPath: clean(env.REVIEW_SUMMARY_PATH),
      summaryMaxChars: clean(env.REVIEW_SUMMARY_MAX_CHARS),
      maxContentChars: clean(env.REVIEW_MAX_CONTENT_CHARS),
      timeoutSeconds: clean(env.REVIEW_TIMEOUT_SECONDS),
      autoReply: clean(env.REVIEW_AUTO_REPLY),
      autoReplyDms: clean(env.REVIEW_AUTO_REPLY_DMS),
      replyDebounceSeconds: clean(env.REVIEW_REPLY_DEBOUNCE_SECONDS),
      replyDebounceMaxSeconds: clean(env.REVIEW_REPLY_DEBOUNCE_MAX_SECONDS),
      blockContinuationSeconds: clean(env.REVIEW_BLOCK_CONTINUATION_SECONDS),
      blockPath: clean(env.REVIEW_BLOCK_PATH),
      blackboardEnabled: clean(env.BLACKBOARD_ENABLED),
      blackboardPath: clean(env.BLACKBOARD_PATH),
      blackboardGroupId: clean(env.BLACKBOARD_GROUP_ID),
      blackboardPromptLimit: clean(env.BLACKBOARD_PROMPT_LIMIT),
      maxCompleted: clean(env.BLACKBOARD_MAX_COMPLETED),
    },
    tasks: {
      enabled: clean(env.TASKS_ENABLED),
      backend: clean(env.TASKS_BACKEND),
      defaultAgent: clean(env.TASKS_DEFAULT_AGENT),
      dispatcherEnabled: clean(env.TASKS_DISPATCHER_ENABLED),
      maxSubtasks: clean(env.TASKS_MAX_SUBTASKS),
      maxDepth: clean(env.TASKS_MAX_DEPTH),
      dispatcherWaitSeconds: clean(env.TASKS_DISPATCHER_WAIT_SECONDS),
      path: clean(env.TASKS_PATH),
      sessionDir: clean(env.TASKS_SESSION_DIR),
      concurrency: clean(env.TASKS_CONCURRENCY),
      timeoutMinutes: clean(env.TASKS_TIMEOUT_MINUTES),
      maxRecords: clean(env.TASKS_MAX_RECORDS),
      httpUrl: clean(env.TASKS_HTTP_URL),
      piRpcCli: clean(env.TASKS_PI_RPC_CLI),
    },
  };

  return appConfigSchema.parse(raw);
}

export function loadConfigFromEnvFile(
  path = ".env",
  env: NodeJS.ProcessEnv = process.env,
): AppConfig {
  if (existsSync(path)) {
    process.loadEnvFile(path);
  }
  return loadConfig(env);
}
