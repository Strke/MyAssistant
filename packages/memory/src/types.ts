export interface MemoryStoreOptions {
  root: string;
  now?: () => number;
}

export interface MemoryBootOptions {
  instructionsChars?: number;
  indexChars?: number;
  reportedChars?: number;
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
