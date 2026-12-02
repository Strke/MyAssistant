export type PermissionMode = "auto" | "strict" | "off";
export type RiskLevel = "low" | "medium" | "high";
export type PermissionEffect = "allow" | "ask" | "deny";
export type PermissionStatus = "pending" | "approved" | "denied";

export interface PermissionDecision {
  effect: PermissionEffect;
  risk: RiskLevel;
  reason: string;
  rule: string;
}

export interface PermissionRequest {
  id: string;
  createdAt: number;
  expiresAt: number;
  toolName: string;
  argsHash: string;
  argsPreview?: string;
  risk: RiskLevel;
  reason: string;
  status: PermissionStatus;
  decidedAt?: number;
}

export interface PermissionGrant {
  toolName: string;
  argsHash: string;
  expiresAt: number;
}

export interface PermissionStoreOptions {
  path: string;
  auditPath?: string;
  ttlMinutes?: number;
  now?: () => number;
}

export interface PermissionServiceOptions extends PermissionStoreOptions {
  mode: PermissionMode;
  cwd: string;
}

export interface PermissionOutcome {
  effect: PermissionEffect;
  reason: string;
  requestId?: string;
  risk: RiskLevel;
}

export interface PermissionAuditEvent {
  at: number;
  action: "allow" | "ask" | "deny" | "request" | "approve" | "deny-request" | "consume";
  toolName?: string;
  argsHash?: string;
  risk?: RiskLevel;
  reason?: string;
  requestId?: string;
}
