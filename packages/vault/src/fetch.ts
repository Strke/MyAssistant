import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { obj, opt, str } from "@earendil-works/pi-schema";

const PLACEHOLDER_PATTERN = /\$\{vault:([A-Za-z0-9_.-]+)\}/g;
const VAULT_REF = "${" + "vault:name}";
const ALLOWED_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);

export interface VaultFetchOptions {
  allowedHosts: string[];
  timeoutMs?: number;
  maxResponseChars?: number;
  fetchImpl?: typeof fetch;
}

interface VaultFetchParams {
  url: string;
  method?: string;
  headers?: string;
  body?: string;
}

interface SecretReader {
  get(name: string): Promise<string | undefined>;
}

function collectNames(...values: Array<string | undefined>): string[] {
  const names = new Set<string>();
  for (const value of values) {
    if (!value) {
      continue;
    }
    for (const match of value.matchAll(PLACEHOLDER_PATTERN)) {
      if (match[1]) {
        names.add(match[1]);
      }
    }
  }
  return [...names];
}

function replaceAll(input: string, values: Map<string, string>): string {
  let output = input;
  for (const [name, value] of values) {
    output = output.replaceAll(`\${vault:${name}}`, value);
  }
  return output;
}

function hostAllowed(hostname: string, patterns: string[]): boolean {
  const host = hostname.toLowerCase();
  return patterns.some((pattern) => {
    const normalized = pattern.trim().toLowerCase();
    if (!normalized) {
      return false;
    }
    if (normalized === "*") {
      return true;
    }
    if (normalized.startsWith("*.")) {
      return host.endsWith(normalized.slice(1));
    }
    return host === normalized;
  });
}

function cap(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  return `${text.slice(0, max)}\n… (truncated)`;
}

function redact(text: string, secrets: string[]): string {
  let output = text;
  for (const secret of secrets) {
    if (secret.length >= 4) {
      output = output.replaceAll(secret, "[redacted]");
    }
  }
  return output;
}

export function createVaultFetchTool(
  vault: SecretReader,
  options: VaultFetchOptions,
): ToolDefinition {
  const fetchImpl = options.fetchImpl ?? fetch;

  const tool = defineTool({
    name: "vault_fetch",
    label: "Vault Fetch",
    description: `HTTP credential proxy. Send a request to an allowlisted host using ${VAULT_REF} placeholders in the URL, headers or body. The tool resolves placeholders from the encrypted vault internally; secret values never enter the model context and are redacted from the response.`,
    parameters: obj({
      url: str({ description: `Target URL. May contain ${VAULT_REF} placeholders.` }),
      method: opt(str({ description: "GET, POST, PUT, PATCH, DELETE or HEAD. Defaults to GET." })),
      headers: opt(
        str({
          description: `Optional JSON object of request headers, for example {"Authorization":"Bearer ${VAULT_REF}"}.`,
        }),
      ),
      body: opt(
        str({ description: `Optional request body. May contain ${VAULT_REF} placeholders.` }),
      ),
    }),
    execute: async (_toolCallId, rawParams) => {
      const params = rawParams as VaultFetchParams;
      const method = (params.method ?? "GET").toUpperCase();
      if (!ALLOWED_METHODS.has(method)) {
        return {
          content: [{ type: "text", text: `Unsupported method: ${method}` }],
          details: { sent: false } as Record<string, unknown>,
        };
      }

      const headers: Record<string, string> = {};
      if (params.headers?.trim()) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(params.headers);
        } catch {
          return {
            content: [{ type: "text", text: "headers must be a JSON object." }],
            details: { sent: false } as Record<string, unknown>,
          };
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return {
            content: [{ type: "text", text: "headers must be a JSON object." }],
            details: { sent: false } as Record<string, unknown>,
          };
        }
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value !== "string") {
            return {
              content: [{ type: "text", text: `Header ${key} must be a string.` }],
              details: { sent: false } as Record<string, unknown>,
            };
          }
          headers[key] = value;
        }
      }

      const names = collectNames(params.url, params.headers, params.body);
      const secrets = new Map<string, string>();
      const secretValues: string[] = [];
      try {
        for (const name of names) {
          const value = await vault.get(name);
          if (value === undefined) {
            return {
              content: [{ type: "text", text: `Vault secret not found: ${name}` }],
              details: { sent: false } as Record<string, unknown>,
            };
          }
          secrets.set(name, value);
          secretValues.push(value);
        }
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Vault read failed: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          details: { sent: false } as Record<string, unknown>,
        };
      }

      let resolvedUrl: string;
      try {
        resolvedUrl = replaceAll(params.url, secrets);
      } catch {
        resolvedUrl = params.url;
      }
      let target: URL;
      try {
        target = new URL(resolvedUrl);
      } catch {
        return {
          content: [{ type: "text", text: "Invalid URL." }],
          details: { sent: false } as Record<string, unknown>,
        };
      }
      if (target.protocol !== "http:" && target.protocol !== "https:") {
        return {
          content: [{ type: "text", text: "Only http and https URLs are allowed." }],
          details: { sent: false } as Record<string, unknown>,
        };
      }
      if (target.username || target.password) {
        return {
          content: [
            {
              type: "text",
              text: `Do not put credentials in the URL; use ${VAULT_REF} placeholders in headers.`,
            },
          ],
          details: { sent: false } as Record<string, unknown>,
        };
      }
      if (!hostAllowed(target.hostname, options.allowedHosts)) {
        return {
          content: [
            {
              type: "text",
              text: `Host not allowed for vault_fetch: ${target.hostname}. Add it to VAULT_FETCH_ALLOWED_HOSTS.`,
            },
          ],
          details: { sent: false } as Record<string, unknown>,
        };
      }
      if ((method === "GET" || method === "HEAD") && params.body) {
        return {
          content: [{ type: "text", text: `${method} requests cannot have a body.` }],
          details: { sent: false } as Record<string, unknown>,
        };
      }

      const resolvedHeaders: Record<string, string> = {};
      for (const [key, value] of Object.entries(headers)) {
        resolvedHeaders[key] = replaceAll(value, secrets);
      }
      const resolvedBody = params.body ? replaceAll(params.body, secrets) : undefined;
      const timeoutMs = options.timeoutMs ?? 30_000;
      const maxChars = options.maxResponseChars ?? 20_000;

      let response: Response;
      try {
        response = await fetchImpl(target.toString(), {
          method,
          headers: resolvedHeaders,
          body: resolvedBody,
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Request failed: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          details: { sent: true, status: null } as Record<string, unknown>,
        };
      }

      const contentType = response.headers.get("content-type") ?? "";
      const location = response.headers.get("location");
      const safeLocation = location ? redact(location, secretValues) : undefined;
      let text = "";
      if (method !== "HEAD") {
        try {
          text = await response.text();
        } catch {
          text = "";
        }
      }
      const bodyText = cap(redact(text, secretValues), maxChars);
      const result = [
        `status: ${response.status}`,
        `content-type: ${contentType || "(none)"}`,
        location ? `location: ${safeLocation}` : undefined,
        "",
        "body:",
        bodyText || "(empty)",
      ]
        .filter((line): line is string => line !== undefined)
        .join("\n");

      return {
        content: [{ type: "text", text: result }],
        details: {
          sent: true,
          status: response.status,
          host: target.hostname,
          method,
        } as Record<string, unknown>,
      };
    },
  });

  return tool as unknown as ToolDefinition;
}
