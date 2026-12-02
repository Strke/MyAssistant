export interface MemoryStoreOptions {
  root: string;
  now?: () => number;
}

export interface MemoryBootOptions {
  instructionsChars?: number;
  manifestChars?: number;
  manifestLimit?: number;
}

export interface MemorySearchOptions {
  type?: "note" | "progress" | "all";
  scope?: string;
  tags?: string[];
  limit?: number;
}

export interface MemorySearchHit {
  path: string;
  type: "note" | "progress";
  id: string;
  scope: string;
  tags: string[];
  summary: string;
  updatedAt: number;
  snippet: string;
}

export interface MemoryFileInfo {
  path: string;
  size: number;
  updatedAt: number;
}

export interface MemoryWriteResult {
  path: string;
  updatedAt: number;
}
