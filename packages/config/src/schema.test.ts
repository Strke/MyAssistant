import { describe, expect, it } from "vitest";
import { loadConfig } from "./schema";

describe("loadConfig", () => {
  it("applies defaults when env is empty", () => {
    const config = loadConfig({});
    expect(config.app.env).toBe("development");
    expect(config.app.logLevel).toBe("info");
    expect(config.model.provider).toBe("anthropic");
    expect(config.rag.topK).toBe(8);
    expect(config.dingtalk.enabled).toBe(false);
    expect(config.tasks.backend).toBe("local");
    expect(config.tasks.dispatcherEnabled).toBe(true);
    expect(config.tasks.maxSubtasks).toBe(8);
    expect(config.assets.enabled).toBe(true);
    expect(config.assets.path).toBe("./data/assets.json");
    expect(config.assetExec.enabled).toBe(false);
    expect(config.assetExec.timeoutSeconds).toBe(60);
    expect(config.resources.enabled).toBe(true);
    expect(config.resources.probeTtlMinutes).toBe(15);
    expect(config.resources.probePath).toBe("./data/resource-probes.json");
    expect(config.resources.allocationsPath).toBe("./data/resource-allocations.json");
    expect(config.memory.enabled).toBe(true);
    expect(config.memory.path).toBe("./data/memory");
    expect(config.memory.manifestLimit).toBe(24);
    expect(config.permissions.enabled).toBe(true);
    expect(config.permissions.mode).toBe("auto");
  });

  it("parses booleans and numbers from env strings", () => {
    const config = loadConfig({
      DINGTALK_ENABLED: "true",
      DINGTALK_CLIENT_ID: "client-id",
      DINGTALK_CLIENT_SECRET: "client-secret",
      RAG_TOP_K: "12",
      VAULT_AUTO_LOCK_MINUTES: "30",
    });
    expect(config.dingtalk.enabled).toBe(true);
    expect(config.rag.topK).toBe(12);
    expect(config.vault.autoLockMinutes).toBe(30);
    expect(config.vault.fetchAllowedHosts).toEqual([]);
    expect(config.vault.fetchTimeoutSeconds).toBe(30);
  });

  it("rejects dingtalk enabled without credentials", () => {
    expect(() => loadConfig({ DINGTALK_ENABLED: "true" })).toThrow();
  });

  it("treats empty strings as unset", () => {
    const config = loadConfig({ MODEL_API_KEY: "", RAG_DB_PATH: "" });
    expect(config.model.apiKey).toBeUndefined();
    expect(config.rag.dbPath).toBe("./data/assistant.db");
  });

  it("parses daemon and dingtalk hardening settings", () => {
    const config = loadConfig({
      DAEMON_ENABLED: "true",
      DAEMON_SOCKET_PATH: "/tmp/assistant.sock",
      DINGTALK_RATE_LIMIT_PER_MINUTE: "5",
      DINGTALK_SESSION_IDLE_MINUTES: "30",
      TASKS_CONCURRENCY: "3",
      TASKS_TIMEOUT_MINUTES: "10",
    });
    expect(config.daemon.enabled).toBe(true);
    expect(config.daemon.socketPath).toBe("/tmp/assistant.sock");
    expect(config.dingtalk.rateLimitPerMinute).toBe(5);
    expect(config.dingtalk.sessionIdleMinutes).toBe(30);
    expect(config.tasks.concurrency).toBe(3);
    expect(config.tasks.timeoutMinutes).toBe(10);
  });

  it("requires a URL for the http-a2a task backend", () => {
    expect(() => loadConfig({ TASKS_BACKEND: "http-a2a" })).toThrow(/TASKS_HTTP_URL/);
    const config = loadConfig({
      TASKS_BACKEND: "http-a2a",
      TASKS_HTTP_URL: "http://127.0.0.1:8787/tasks",
    });
    expect(config.tasks.httpUrl).toBe("http://127.0.0.1:8787/tasks");
  });

  it("parses DWS history configuration", () => {
    const config = loadConfig({
      DWS_ENABLED: "true",
      DWS_GATEWAY_URL: "https://dws-b.example",
      DWS_HISTORY_GROUPS: "cid-1, cid-2",
      DWS_PAGE_SIZE: "50",
      DWS_MAX_ITEMS_PER_SYNC: "1000",
    });
    expect(config.dws.enabled).toBe(true);
    expect(config.dws.gatewayUrl).toBe("https://dws-b.example");
    expect(config.dws.historyGroups).toEqual(["cid-1", "cid-2"]);
    expect(config.dws.pageSize).toBe(50);
    expect(config.dws.maxItemsPerSync).toBe(1000);
  });

  it("parses review server configuration", () => {
    const config = loadConfig({
      REVIEW_ENABLED: "true",
      REVIEW_PORT: "9999",
      REVIEW_TOP_K: "3",
      REVIEW_TOKEN: "review-token",
      REVIEW_AUTO_REPLY_DMS: "open-1, cid-2",
      BLACKBOARD_PROMPT_LIMIT: "10",
      REVIEW_REPLY_DEBOUNCE_SECONDS: "12",
      REVIEW_REPLY_DEBOUNCE_MAX_SECONDS: "45",
      REVIEW_BLOCK_CONTINUATION_SECONDS: "240",
    });
    expect(config.review.enabled).toBe(true);
    expect(config.review.port).toBe(9999);
    expect(config.review.topK).toBe(3);
    expect(config.review.recentMessages).toBe(15);
    expect(config.review.summaryPath).toBe("./data/conversation-summaries.json");
    expect(config.review.summaryMaxChars).toBe(800);
    expect(config.review.autoReplyDms).toEqual(["open-1", "cid-2"]);
    expect(config.review.replyDebounceSeconds).toBe(12);
    expect(config.review.replyDebounceMaxSeconds).toBe(45);
    expect(config.review.blockContinuationSeconds).toBe(240);
    expect(config.review.blockPath).toBe("./data/reply-blocks.json");
    expect(config.review.blackboardPromptLimit).toBe(10);
    expect(config.review.token).toBe("review-token");
  });
});
