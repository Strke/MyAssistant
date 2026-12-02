import type { InlineExtension, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { PermissionService } from "./service";
import type { PermissionMode } from "./types";

export interface PermissionExtensionOptions {
  enabled: boolean;
  mode: PermissionMode;
  path: string;
  auditPath?: string;
  ttlMinutes?: number;
  cwd: string;
  now?: () => number;
}

export function createPermissionExtension(options: PermissionExtensionOptions): InlineExtension {
  return {
    name: "permissions",
    factory: (pi) => {
      if (!options.enabled || options.mode === "off") {
        return;
      }
      const service = new PermissionService({
        mode: options.mode,
        path: options.path,
        auditPath: options.auditPath,
        ttlMinutes: options.ttlMinutes,
        cwd: options.cwd,
        now: options.now,
      });
      pi.on("tool_call", async (event): Promise<ToolCallEventResult | undefined> => {
        const outcome = await service.authorize(event.toolName, event.input);
        if (outcome.effect === "allow") {
          return undefined;
        }
        return {
          block: true,
          reason: outcome.reason,
          terminate: false,
        };
      });
    },
  };
}
