import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import type { PermissionDecision, PermissionMode, RiskLevel } from "./types";

const SAFE_TOOLS = new Set([
  "read",
  "ls",
  "grep",
  "find",
  "memory_read",
  "memory_list",
  "memory_search",
  "memory_reported_search",
  "asset_list",
  "asset_get",
  "asset_connection",
  "vault_list",
  "vault_fetch",
  "list_tasks",
  "check_task",
  "list_agents",
]);

const ASK_TOOLS = new Set(["vault_get", "memory_forget", "delegate_task", "cancel_task"]);

const SAFE_BASH_PREFIXES = [
  "ls",
  "pwd",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "rg",
  "find",
  "git status",
  "git diff",
  "git log",
  "npm test",
  "npm run typecheck",
  "npm run lint",
  "npm run build",
  "npm run assets -- list",
  "npm run assets -- show",
];

const DENY_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\brm\s+-[a-z]*r[a-z]*f?[a-z]*\s+(\/|~|\$HOME)(\s|$)/i,
    reason: "destructive recursive delete",
  },
  { pattern: /\bmkfs(\.|\s|$)/i, reason: "filesystem format" },
  { pattern: /\bdd\s+if=/i, reason: "raw disk write" },
  { pattern: /:\s*\(\s*\)\s*\{.*\}\s*;\s*:/, reason: "fork bomb" },
  { pattern: /\b(shutdown|reboot|halt|poweroff)\b/i, reason: "host shutdown" },
  { pattern: /\bchmod\s+-R\s+777\s+\//i, reason: "permission widening on root" },
  { pattern: /\bchown\s+-R\b.*\s+\/(\s|$)/i, reason: "ownership change on root" },
  { pattern: />\s*\/dev\/sd[a-z]/i, reason: "raw disk write" },
  { pattern: /\b(curl|wget)\b[^|]*\|\s*(sh|bash)\b/i, reason: "pipe remote script to shell" },
  { pattern: /\bsudo\s+rm\b/i, reason: "sudo delete" },
  { pattern: /\bkill\s+-9\s+1\b/i, reason: "kill init" },
  { pattern: /\brm\b[^\n]*\.ssh(\/|\s|$)/i, reason: "delete SSH material" },
];

const ASK_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\bsudo\b/i, reason: "privilege escalation" },
  {
    pattern: /(^|\s)(\.env|vault\.enc|\.ssh\/|id_(rsa|ed25519))(\s|$)/i,
    reason: "sensitive credential file access",
  },
  { pattern: /\brm\b/i, reason: "delete files" },
  { pattern: /\bmv\b/i, reason: "move files" },
  { pattern: /\bchmod\b|\bchown\b/i, reason: "change permissions/ownership" },
  { pattern: /\bkill\b|\bpkill\b/i, reason: "kill processes" },
  { pattern: /\b(launchctl|systemctl|service)\b/i, reason: "control system services" },
  { pattern: /\bgit\s+push\b/i, reason: "push to remote" },
  { pattern: /\bnpm\s+publish\b/i, reason: "publish package" },
  { pattern: /\b(curl|wget|ssh|scp|rsync)\b/i, reason: "network or remote operation" },
  { pattern: /(^|[^>])>{1,2}\s*[^&]/i, reason: "shell redirection" },
  { pattern: /\btee\b/i, reason: "write through tee" },
  { pattern: /\b(docker|kubectl|terraform|aws|gcloud|az)\b/i, reason: "infrastructure operation" },
];

const SENSITIVE_PATH_PATTERNS = [
  /(^|\/)\.env(\.|$)/i,
  /(^|\/)vault\.enc$/i,
  /(^|\/)vault\.salt$/i,
  /(^|\/)\.ssh(\/|$)/i,
  /(^|\/)id_(rsa|ed25519|ecdsa)(\.|$)/i,
  /(^|\/)authorized_keys$/i,
  /(^|\/)\.aws(\/|$)/i,
  /(^|\/)\.config\/gcloud(\/|$)/i,
  /(^|\/)credentials(\.|$)/i,
];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function stringField(input: unknown, name: string): string | undefined {
  const value = asRecord(input)?.[name];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function hashArgs(input: unknown): string {
  return createHash("sha256").update(stableStringify(input)).digest("hex");
}

function pathDecision(
  input: unknown,
  cwd: string,
  action: "read" | "write",
): PermissionDecision | undefined {
  const path = stringField(input, "path") ?? stringField(input, "file_path");
  if (!path) {
    return undefined;
  }
  const absolute = isAbsolute(path) ? path : resolve(cwd, path);
  if (SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(absolute))) {
    return {
      effect: "deny",
      risk: "high",
      reason: `Sensitive path is protected: ${path}`,
      rule: "sensitive-path",
    };
  }
  if (action === "write" && /(^|\/)data\/memory\/instructions\.md$/i.test(absolute)) {
    return {
      effect: "deny",
      risk: "high",
      reason: "instructions.md is user-owned and cannot be edited by the agent.",
      rule: "instructions-readonly",
    };
  }
  const rel = relative(cwd, absolute);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    return {
      effect: "ask",
      risk: "medium",
      reason: `Path is outside the workspace: ${path}`,
      rule: "outside-workspace",
    };
  }
  return undefined;
}

function commandDecision(command: string, toolName: string): PermissionDecision | undefined {
  for (const rule of DENY_PATTERNS) {
    if (rule.pattern.test(command)) {
      return {
        effect: "deny",
        risk: "high",
        reason: `Blocked ${toolName}: ${rule.reason}.`,
        rule: "dangerous-command",
      };
    }
  }
  const normalized = command.trim().replace(/\s+/g, " ");
  for (const rule of ASK_PATTERNS) {
    if (rule.pattern.test(command)) {
      return {
        effect: "ask",
        risk: "medium",
        reason: `${rule.reason} requires approval.`,
        rule: "risky-command",
      };
    }
  }
  if (
    SAFE_BASH_PREFIXES.some(
      (prefix) => normalized === prefix || normalized.startsWith(`${prefix} `),
    )
  ) {
    return {
      effect: "allow",
      risk: "low",
      reason: "Read-only command.",
      rule: "safe-command",
    };
  }
  return undefined;
}

function riskEffect(mode: PermissionMode, risk: RiskLevel): PermissionDecision["effect"] {
  if (mode === "off") {
    return "allow";
  }
  if (mode === "strict") {
    return risk === "low" ? "allow" : "ask";
  }
  if (risk === "low") {
    return "allow";
  }
  return risk === "high" ? "deny" : "ask";
}

export function classifyToolCall(
  toolName: string,
  input: unknown,
  cwd: string,
  mode: PermissionMode,
): PermissionDecision {
  if (mode === "off") {
    return { effect: "allow", risk: "low", reason: "Permissions are off.", rule: "off" };
  }

  if (toolName === "bash" || toolName === "powershell") {
    const command = stringField(input, "command") ?? "";
    const commandRule = commandDecision(command, toolName);
    if (commandRule) {
      return commandRule;
    }
    return {
      effect: riskEffect(mode, "medium"),
      risk: "medium",
      reason: "Shell command is not in the read-only allowlist and requires approval.",
      rule: "shell-default",
    };
  }

  if (toolName === "asset_exec") {
    const command = stringField(input, "command") ?? "";
    const commandRule = commandDecision(command, toolName);
    if (commandRule?.effect === "deny") {
      return commandRule;
    }
    return {
      effect: riskEffect(mode, "medium"),
      risk: "medium",
      reason: "Remote command execution requires approval.",
      rule: "asset-exec",
    };
  }

  if (
    toolName === "read" ||
    toolName === "write" ||
    toolName === "edit" ||
    toolName === "grep" ||
    toolName === "find" ||
    toolName === "ls"
  ) {
    const decision = pathDecision(
      input,
      cwd,
      toolName === "read" || toolName === "grep" || toolName === "find" || toolName === "ls"
        ? "read"
        : "write",
    );
    if (decision) {
      return decision;
    }
    if (toolName !== "write" && toolName !== "edit") {
      return { effect: "allow", risk: "low", reason: "Workspace read.", rule: "workspace-read" };
    }
    return {
      effect: "allow",
      risk: "low",
      reason: "Workspace file mutation.",
      rule: "workspace-write",
    };
  }

  if (SAFE_TOOLS.has(toolName)) {
    return {
      effect: "allow",
      risk: "low",
      reason: "Read-only or local metadata tool.",
      rule: "safe-tool",
    };
  }

  if (ASK_TOOLS.has(toolName)) {
    return {
      effect: riskEffect(mode, "medium"),
      risk: "medium",
      reason: `${toolName} requires approval.`,
      rule: "ask-tool",
    };
  }

  if (toolName.startsWith("memory_")) {
    return { effect: "allow", risk: "low", reason: "Local memory tool.", rule: "memory-tool" };
  }

  return {
    effect: riskEffect(mode, "medium"),
    risk: "medium",
    reason: `Unknown tool ${toolName} requires approval.`,
    rule: "unknown-tool",
  };
}
