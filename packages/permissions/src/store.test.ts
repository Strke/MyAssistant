import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PermissionStore } from "./store";

const dirs: string[] = [];

function store(clock = { now: 1_000 }): PermissionStore {
  const dir = mkdtempSync(join(tmpdir(), "myassistant-permissions-"));
  dirs.push(dir);
  return new PermissionStore({
    path: join(dir, "permissions.json"),
    auditPath: join(dir, "audit.log"),
    ttlMinutes: 30,
    now: () => clock.now,
  });
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("PermissionStore", () => {
  it("deduplicates pending requests and approves a one-time grant", async () => {
    const clock = { now: 1_000 };
    const permissions = store(clock);
    await permissions.init();

    const first = await permissions.request({
      toolName: "asset_exec",
      argsHash: "hash-1",
      risk: "medium",
      reason: "remote command",
    });
    const duplicate = await permissions.request({
      toolName: "asset_exec",
      argsHash: "hash-1",
      risk: "medium",
      reason: "remote command",
    });
    expect(duplicate.id).toBe(first.id);

    expect(await permissions.consumeGrant("asset_exec", "hash-1")).toBe(false);
    const approved = await permissions.approve(first.id);
    expect(approved?.status).toBe("approved");
    expect(await permissions.consumeGrant("asset_exec", "hash-1")).toBe(true);
    expect(await permissions.consumeGrant("asset_exec", "hash-1")).toBe(false);
  });

  it("denies requests and expires old grants", async () => {
    const clock = { now: 1_000 };
    const permissions = store(clock);
    await permissions.init();
    const request = await permissions.request({
      toolName: "vault_get",
      argsHash: "hash-2",
      risk: "medium",
      reason: "secret",
    });
    expect((await permissions.deny(request.id))?.status).toBe("denied");

    const second = await permissions.request({
      toolName: "asset_exec",
      argsHash: "hash-3",
      risk: "medium",
      reason: "remote",
    });
    await permissions.approve(second.id);
    clock.now += 31 * 60_000;
    expect(await permissions.consumeGrant("asset_exec", "hash-3")).toBe(false);
  });
});
