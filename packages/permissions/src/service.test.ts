import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PermissionService } from "./service";

const dirs: string[] = [];

function service(): PermissionService {
  const dir = mkdtempSync(join(tmpdir(), "myassistant-permission-service-"));
  dirs.push(dir);
  return new PermissionService({
    mode: "auto",
    path: join(dir, "permissions.json"),
    auditPath: join(dir, "audit.log"),
    ttlMinutes: 30,
    cwd: "/tmp/workspace",
  });
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("PermissionService", () => {
  it("asks, then allows the same call once after approval", async () => {
    const permissions = service();
    const first = await permissions.authorize("asset_exec", { command: "uptime" });
    expect(first.effect).toBe("ask");
    expect(first.requestId).toBeTruthy();
    const listed = await permissions.list();
    expect(listed[0]?.argsPreview).toContain("uptime");

    await permissions.approve(first.requestId ?? "");
    const second = await permissions.authorize("asset_exec", { command: "uptime" });
    expect(second.effect).toBe("allow");
    const third = await permissions.authorize("asset_exec", { command: "uptime" });
    expect(third.effect).toBe("ask");
  });

  it("blocks dangerous commands immediately", async () => {
    const permissions = service();
    const result = await permissions.authorize("asset_exec", { command: "rm -rf /" });
    expect(result.effect).toBe("deny");
  });

  it("keeps a denial for the same call during the TTL", async () => {
    const permissions = service();
    const first = await permissions.authorize("asset_exec", { command: "uptime" });
    await permissions.deny(first.requestId ?? "");
    const second = await permissions.authorize("asset_exec", { command: "uptime" });
    expect(second.effect).toBe("deny");
  });
});
