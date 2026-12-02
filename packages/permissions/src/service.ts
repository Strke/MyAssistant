import { classifyToolCall, hashArgs } from "./policy";
import { PermissionStore } from "./store";
import type { PermissionEffect, PermissionOutcome, PermissionServiceOptions } from "./types";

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
