import { randomBytes } from "node:crypto";
import { appendFile, chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type {
  PermissionAuditEvent,
  PermissionGrant,
  PermissionRequest,
  PermissionStoreOptions,
} from "./types";

interface PermissionFile {
  version: 1;
  requests: PermissionRequest[];
  grants: PermissionGrant[];
}

const MAX_REQUESTS = 200;

function emptyFile(): PermissionFile {
  return { version: 1, requests: [], grants: [] };
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export class PermissionStore {
  private readonly path: string;
  private readonly auditPath?: string;
  private readonly ttlMinutes: number;
  private readonly now: () => number;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: PermissionStoreOptions) {
    this.path = resolve(options.path);
    this.auditPath = options.auditPath ? resolve(options.auditPath) : undefined;
    this.ttlMinutes = Math.max(1, options.ttlMinutes ?? 30);
    this.now = options.now ?? Date.now;
  }

  async init(): Promise<void> {
    await this.exclusive(async () => {
      await this.writeFile(this.prune(await this.readFile()));
    });
  }

  async list(): Promise<PermissionRequest[]> {
    return this.exclusive(async () => {
      const file = this.prune(await this.readFile());
      await this.writeFile(file);
      return file.requests
        .slice()
        .sort((left, right) => right.createdAt - left.createdAt)
        .map(clone);
    });
  }

  async request(input: {
    toolName: string;
    argsHash: string;
    argsPreview?: string;
    risk: PermissionRequest["risk"];
    reason: string;
  }): Promise<PermissionRequest> {
    return this.exclusive(async () => {
      const file = this.prune(await this.readFile());
      const existing = file.requests.find(
        (request) =>
          request.status === "pending" &&
          request.toolName === input.toolName &&
          request.argsHash === input.argsHash,
      );
      if (existing) {
        await this.writeFile(file);
        return clone(existing);
      }
      const timestamp = this.now();
      const request: PermissionRequest = {
        id: `perm_${timestamp.toString(36)}_${randomBytes(4).toString("hex")}`,
        createdAt: timestamp,
        expiresAt: timestamp + this.ttlMinutes * 60_000,
        toolName: input.toolName,
        argsHash: input.argsHash,
        argsPreview: input.argsPreview,
        risk: input.risk,
        reason: input.reason,
        status: "pending",
      };
      file.requests.unshift(request);
      await this.writeFile(file);
      await this.audit({
        at: timestamp,
        action: "request",
        toolName: request.toolName,
        argsHash: request.argsHash,
        risk: request.risk,
        reason: request.reason,
        requestId: request.id,
      });
      return clone(request);
    });
  }

  async approve(id: string): Promise<PermissionRequest | undefined> {
    return this.exclusive(async () => {
      const file = this.prune(await this.readFile());
      const request = file.requests.find(
        (candidate) => candidate.id === id && candidate.status === "pending",
      );
      if (!request) {
        await this.writeFile(file);
        return undefined;
      }
      const timestamp = this.now();
      request.status = "approved";
      request.decidedAt = timestamp;
      const grant: PermissionGrant = {
        toolName: request.toolName,
        argsHash: request.argsHash,
        expiresAt: timestamp + this.ttlMinutes * 60_000,
      };
      file.grants = file.grants.filter(
        (candidate) =>
          !(candidate.toolName === grant.toolName && candidate.argsHash === grant.argsHash),
      );
      file.grants.push(grant);
      await this.writeFile(file);
      await this.audit({
        at: timestamp,
        action: "approve",
        toolName: request.toolName,
        argsHash: request.argsHash,
        risk: request.risk,
        requestId: request.id,
      });
      return clone(request);
    });
  }

  async deny(id: string): Promise<PermissionRequest | undefined> {
    return this.exclusive(async () => {
      const file = this.prune(await this.readFile());
      const request = file.requests.find(
        (candidate) => candidate.id === id && candidate.status === "pending",
      );
      if (!request) {
        await this.writeFile(file);
        return undefined;
      }
      request.status = "denied";
      request.decidedAt = this.now();
      await this.writeFile(file);
      await this.audit({
        at: request.decidedAt,
        action: "deny-request",
        toolName: request.toolName,
        argsHash: request.argsHash,
        risk: request.risk,
        requestId: request.id,
      });
      return clone(request);
    });
  }

  async consumeGrant(toolName: string, argsHash: string): Promise<boolean> {
    return this.exclusive(async () => {
      const file = this.prune(await this.readFile());
      const index = file.grants.findIndex(
        (grant) =>
          grant.toolName === toolName &&
          grant.argsHash === argsHash &&
          grant.expiresAt > this.now(),
      );
      if (index < 0) {
        await this.writeFile(file);
        return false;
      }
      file.grants.splice(index, 1);
      await this.writeFile(file);
      await this.audit({
        at: this.now(),
        action: "consume",
        toolName,
        argsHash,
      });
      return true;
    });
  }

  async isDenied(toolName: string, argsHash: string): Promise<boolean> {
    return this.exclusive(async () => {
      const file = this.prune(await this.readFile());
      await this.writeFile(file);
      const cutoff = this.now() - this.ttlMinutes * 60_000;
      return file.requests.some(
        (request) =>
          request.status === "denied" &&
          request.toolName === toolName &&
          request.argsHash === argsHash &&
          (request.decidedAt ?? request.createdAt) > cutoff,
      );
    });
  }

  private prune(file: PermissionFile): PermissionFile {
    const timestamp = this.now();
    file.grants = file.grants.filter((grant) => grant.expiresAt > timestamp).slice(-100);
    file.requests = file.requests
      .filter((request) =>
        request.status === "pending"
          ? request.expiresAt > timestamp
          : request.createdAt > timestamp - 7 * 24 * 60 * 60_000,
      )
      .slice(0, MAX_REQUESTS);
    return file;
  }

  private async readFile(): Promise<PermissionFile> {
    try {
      const raw = await readFile(this.path, "utf8");
      if (!raw.trim()) {
        return emptyFile();
      }
      const parsed = JSON.parse(raw) as Partial<PermissionFile>;
      if (
        parsed.version !== 1 ||
        !Array.isArray(parsed.requests) ||
        !Array.isArray(parsed.grants)
      ) {
        throw new Error(`Unsupported permission file: ${this.path}`);
      }
      return {
        version: 1,
        requests: parsed.requests as PermissionRequest[],
        grants: parsed.grants as PermissionGrant[],
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return emptyFile();
      }
      throw error;
    }
  }

  private async writeFile(file: PermissionFile): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.tmp-${randomBytes(4).toString("hex")}`;
    await writeFile(temp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    await chmod(temp, 0o600);
    await rename(temp, this.path);
    await chmod(this.path, 0o600);
  }

  private async audit(event: PermissionAuditEvent): Promise<void> {
    if (!this.auditPath) {
      return;
    }
    try {
      await mkdir(dirname(this.auditPath), { recursive: true, mode: 0o700 });
      await appendFile(this.auditPath, `${JSON.stringify(event)}\n`, { mode: 0o600 });
      await chmod(this.auditPath, 0o600).catch(() => undefined);
    } catch {
      // Audit failures must not block the tool call path.
    }
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
