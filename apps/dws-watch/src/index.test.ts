import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  type EventMessage,
  extractEvent,
  loadWatchConfig,
  postReviewWithRetry,
  type WatchConfig,
} from "./index";

const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function message(): EventMessage {
  return {
    messageId: "msg-1",
    conversationId: "cid-1",
    chatType: "direct",
    sender: "林雨涛",
    senderOpenDingTalkId: "user-1",
    content: "hello",
    createdAt: Date.now(),
    aiSend: false,
    senderIsSelf: false,
  };
}

async function reviewServer(
  handler: (attempt: number, res: import("node:http").ServerResponse) => void,
): Promise<{ config: WatchConfig; attempts: () => number }> {
  let attempts = 0;
  const server = createServer((_req, res) => {
    attempts += 1;
    handler(attempts, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("No test server address");
  }
  return {
    attempts: () => attempts,
    config: {
      dwsBin: "dws",
      groups: [],
      watchAllDirect: true,
      ignoreSenders: new Set(),
      ignoreOpenIds: new Set(),
      reviewUrl: `http://127.0.0.1:${address.port}`,
      reviewToken: "token",
      reviewRetries: 3,
      reviewRetryMs: 1,
      logPath: "/tmp/reviews.jsonl",
      restartMs: 1_000,
    },
  };
}

describe("extractEvent", () => {
  it("extracts flat DWS event fields", () => {
    const event = extractEvent(
      {
        event_id: "event-1",
        message_id: "msg-1",
        conversation_id: "cid-1",
        sender: "Alice",
        sender_open_dingtalk_id: "u1",
        content: "hello",
        create_time: "2026-01-01 10:00:00",
      },
      "group:cid-1",
    );

    expect(event).toMatchObject({
      eventId: "event-1",
      messageId: "msg-1",
      conversationId: "cid-1",
      chatType: "group",
      sender: "Alice",
      senderOpenDingTalkId: "u1",
      content: "hello",
    });
    expect(event?.createdAt).toBeGreaterThan(0);
  });

  it("extracts nested payload fields and resolves text objects", () => {
    const event = extractEvent(
      {
        type: "message",
        payload: {
          messageId: "msg-2",
          conversationId: "cid-2",
          senderNick: "Bob",
          text: { content: "nested text" },
        },
      },
      "direct:all",
    );
    expect(event).toMatchObject({
      messageId: "msg-2",
      conversationId: "cid-2",
      content: "nested text",
      chatType: "direct",
    });
  });

  it("detects AI-sent messages for loop prevention", () => {
    const event = extractEvent(
      {
        message_id: "msg-ai",
        conversation_id: "cid",
        content: "assistant reply",
        message_ai_send_flag: true,
      },
      "group:cid",
    );
    expect(event?.aiSend).toBe(true);
  });

  it("rejects events without message id or content", () => {
    expect(extractEvent({ message_id: "msg-1", content: "x" }, "group:cid")).toBeUndefined();
    expect(
      extractEvent({ message_id: "msg-1", conversation_id: "cid" }, "group:cid"),
    ).toBeUndefined();
  });
});

describe("loadWatchConfig", () => {
  it("requires a review endpoint and token", () => {
    expect(() => loadWatchConfig({ DWS_WATCH_GROUPS: "cid" })).toThrow("A_REVIEW_URL");
    expect(() =>
      loadWatchConfig({ DWS_WATCH_GROUPS: "cid", A_REVIEW_URL: "https://a.example" }),
    ).toThrow("A_REVIEW_TOKEN");
  });

  it("supports a group watch and all direct messages", () => {
    const config = loadWatchConfig({
      A_REVIEW_URL: "https://a.example/",
      A_REVIEW_TOKEN: "token",
      DWS_WATCH_GROUPS: "cid-1,cid-2",
      DWS_WATCH_DMS: "all",
      DWS_WATCH_LOG: "/tmp/reviews.jsonl",
      DWS_WATCH_IGNORE_SENDERS: "邮箱助手, 钉钉助手",
      DWS_WATCH_SELF_NAME: "林仁泽",
      DWS_WATCH_SELF_OPEN_DINGTALK_ID: "self-1",
    });
    expect(config.groups).toEqual(["cid-1", "cid-2"]);
    expect(config.watchAllDirect).toBe(true);
    expect([...config.ignoreSenders]).toEqual(["邮箱助手", "钉钉助手"]);
    expect(config.selfName).toBe("林仁泽");
    expect(config.selfOpenDingTalkId).toBe("self-1");
    expect(config.reviewUrl).toBe("https://a.example");
    expect(config.logPath).toBe("/tmp/reviews.jsonl");
    expect(config.reviewRetries).toBe(4);
    expect(config.reviewRetryMs).toBe(3_000);
  });
});

describe("postReviewWithRetry", () => {
  it("retries a 502 and succeeds", async () => {
    const { config, attempts } = await reviewServer((attempt, res) => {
      if (attempt < 3) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ success: false, error: "restarting" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ success: true, duplicate: false, decision: { related: true } }));
    });

    const result = await postReviewWithRetry(config, message(), "direct:all");
    expect(attempts()).toBe(3);
    expect(result.decision).toEqual({ related: true });
  });

  it("does not retry a 400", async () => {
    const { config, attempts } = await reviewServer((_attempt, res) => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ success: false, error: "bad request" }));
    });

    await expect(postReviewWithRetry(config, message(), "direct:all")).rejects.toThrow(
      "bad request",
    );
    expect(attempts()).toBe(1);
  });
});
