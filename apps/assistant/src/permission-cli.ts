import { stdout } from "node:process";
import { loadConfigFromEnvFile } from "@myassistant/config";
import { type PermissionRequest, PermissionStore } from "@myassistant/permissions";

function usage(): void {
  stdout.write(`Usage: npm run permissions -- <command>

Commands:
  list [--json]        List permission requests
  approve <id>         Approve a pending request (one-time grant)
  deny <id>            Deny a pending request

After approving, tell the agent to retry the same tool call.
`);
}

function formatRequest(request: PermissionRequest): string {
  const created = new Date(request.createdAt).toISOString();
  const expires = new Date(request.expiresAt).toISOString();
  return [
    `${request.id}  [${request.status}] risk=${request.risk}`,
    `  tool: ${request.toolName}`,
    `  args: ${request.argsHash.slice(0, 12)}…`,
    request.argsPreview ? `  preview: ${request.argsPreview}` : undefined,
    `  created: ${created}`,
    `  expires: ${expires}`,
    `  reason: ${request.reason}`,
  ].join("\n");
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "help" || command === "--help") {
    usage();
    if (!command) {
      process.exitCode = 1;
    }
    return;
  }
  const config = loadConfigFromEnvFile();
  const store = new PermissionStore({
    path: config.permissions.path,
    auditPath: config.permissions.auditPath,
    ttlMinutes: config.permissions.ttlMinutes,
  });
  await store.init();

  switch (command) {
    case "list": {
      const requests = await store.list();
      if (rest.includes("--json")) {
        stdout.write(`${JSON.stringify(requests, null, 2)}\n`);
        break;
      }
      if (requests.length === 0) {
        stdout.write("No permission requests.\n");
        break;
      }
      stdout.write(`${requests.map(formatRequest).join("\n\n")}\n`);
      break;
    }
    case "approve": {
      const id = rest[0];
      if (!id) {
        throw new Error("approve requires a request id.");
      }
      const request = await store.approve(id);
      if (!request) {
        throw new Error(`Pending request not found: ${id}`);
      }
      stdout.write(
        `Approved ${request.id}. One-time grant created; tell the agent to retry the same tool call.\n`,
      );
      break;
    }
    case "deny": {
      const id = rest[0];
      if (!id) {
        throw new Error("deny requires a request id.");
      }
      const request = await store.deny(id);
      if (!request) {
        throw new Error(`Pending request not found: ${id}`);
      }
      stdout.write(`Denied ${request.id}.\n`);
      break;
    }
    default:
      usage();
      process.exitCode = 1;
  }
}

main().catch((error) => {
  stdout.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
