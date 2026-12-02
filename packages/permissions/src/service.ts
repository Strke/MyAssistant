import { classifyToolCall, hashArgs } from "./policy";
import { PermissionStore } from "./store";
import type { PermissionEffect, PermissionOutcome, PermissionServiceOptions } from "./types";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function redactPreview(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.slice(0, 10).map(redactPreview);
  }
  const record = asRecord(value);
  if (!record) {
    return value;
  }
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (/token|secret|password|authorization|api[-_]?key/i.test(key)) {
      output[key] = "[redacted]";
    } else if (key === "content" && typeof entry === "string") {
      output[key] = `${entry.slice(0, 120)}${entry.length > 120 ? "…" : ""}`;
    } else {
      output[key] = redactPreview(entry);
    }
  }
  return output;
}

function previewArgs(toolName: string, input: unknown): string {
  const record = asRecord(input);
  if (toolName === "bash" || toolName === "powershell" || toolName === "asset_exec") {
    const command = typeof record?.command === "string" ? record.command : "";
    const asset = typeof record?.id === "string" ? ` (${record.id})` : "";
    return `${command.slice(0, 500)}${command.length > 500 ? "…" : ""}${asset}`;
  }
  if (toolName === "delegate_task") {
    const description = typeof record?.description === "string" ? record.description : "";
    const agent = typeof record?.agent === "string" ? ` [${record.agent}]` : "";
    return `${description.slice(0, 500)}${description.length > 500 ? "…" : ""}${agent}`;
  }
  if (toolName === "vault_get") {
    return `secret: ${String(record?.name ?? "")}`;
  }
  if (toolName === "write" || toolName === "edit") {
    return `path: ${String(record?.path ?? record?.file_path ?? "")}`;
  }
  try {
    return JSON.stringify(redactPreview(input)).slice(0, 800);
  } catch {
    return "";
  }
}

export class PermissionService {
  private readonly store: PermissionStore;
  private readonly mode: PermissionServiceOptions["mode"];
  private readonly cwd: string;

  constructor(options: PermissionServiceOptions) {
    this.store = new PermissionStore({
      path: options.path,
      auditPath: options.auditPath,
      ttlMinutes: options.ttlMinutes,
      now: options.now,
    });
    this.mode = options.mode;
    this.cwd = options.cwd;
  }

  async authorize(toolName: string, input: unknown): Promise<PermissionOutcome> {
    if (this.mode === "off") {
      return { effect: "allow", reason: "Permissions are off.", risk: "low" };
    }
    const decision = classifyToolCall(toolName, input, this.cwd, this.mode);
    if (decision.effect === "allow") {
      return { effect: "allow", reason: decision.reason, risk: decision.risk };
    }
    if (decision.effect === "deny") {
      return { effect: "deny", reason: decision.reason, risk: decision.risk };
    }

    const argsHash = hashArgs(input);
    if (await this.store.isDenied(toolName, argsHash)) {
      return {
        effect: "deny",
        reason:
          "This exact call was denied recently. Ask the user to review it or change the action.",
        risk: decision.risk,
      };
    }
    if (await this.store.consumeGrant(toolName, argsHash)) {
      return {
        effect: "allow",
        reason: "One-time approval consumed.",
        risk: decision.risk,
      };
    }
    const request = await this.store.request({
      toolName,
      argsHash,
      argsPreview: previewArgs(toolName, input),
      risk: decision.risk,
      reason: decision.reason,
    });
    return {
      effect: "ask" satisfies PermissionEffect,
      reason: `Approval required (#${request.id}). Approve with: npm run permissions -- approve ${request.id} — then retry the same tool call.`,
      requestId: request.id,
      risk: decision.risk,
    };
  }

  async list() {
    return this.store.list();
  }

  async approve(id: string) {
    return this.store.approve(id);
  }

  async deny(id: string) {
    return this.store.deny(id);
  }
}
