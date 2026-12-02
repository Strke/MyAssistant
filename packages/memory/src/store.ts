import { randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import type {
  MemoryBootOptions,
  MemoryFileInfo,
  MemorySearchHit,
  MemorySearchOptions,
  MemoryStoreOptions,
  MemoryWriteResult,
} from "./types";

const MAX_FILE_BYTES = 128 * 1024;
const MAX_SUMMARY_CHARS = 300;
const REPORTED_MAX_LINES = 200;
const REPORTED_MAX_BYTES = 32 * 1024;
const DEFAULT_BOOT: Required<MemoryBootOptions> = {
  instructionsChars: 4_000,
  manifestChars: 3_000,
  manifestLimit: 24,
};
const INDEX_FILE = "index.json";

const DEFAULT_FILES: Record<string, string> = {
  "instructions.md": `# User instructions

<!-- Long-lived rules for the assistant. Loaded first on every run. -->
`,
  "notes/index.md": `# Notes index

<!-- Human-readable index. The assistant uses memory_search/manifest instead. -->
`,
  "progress/index.md": `# Active task progress

<!-- Human-readable index. The assistant uses memory_search/manifest instead. -->
`,
  "reported.md": `# Reported

<!-- One line per report already sent. -->
`,
};

const SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/;

type MemoryType = "note" | "progress";

interface MemoryIndexEntry {
  path: string;
  type: MemoryType;
  id: string;
  scope: string;
  tags: string[];
  summary: string;
  updatedAt: number;
  staleAfter?: number;
}

interface MemoryIndexFile {
  version: 1;
  entries: MemoryIndexEntry[];
}

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function hasMeaningfulContent(text: string): boolean {
  return text
    .split("\n")
    .map((line) => line.trim())
    .some((line) => line && !line.startsWith("#") && !line.startsWith("<!--"));
}

function readCapped(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  return `${text.slice(0, max)}\n… (truncated)`;
}

function firstMeaningfulLine(text: string): string | undefined {
  return text
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith("#") && !line.startsWith("<!--"));
}

function parseTags(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
}

function formatTags(tags: string[] | undefined): string {
  return (tags ?? [])
    .map((tag) => tag.trim())
    .filter(Boolean)
    .join(", ");
}

function parseFrontMatter(text: string): {
  meta: Record<string, string>;
  body: string;
} {
  if (!text.startsWith("---\n")) {
    return { meta: {}, body: text };
  }
  const end = text.indexOf("\n---\n", 4);
  if (end < 0) {
    return { meta: {}, body: text };
  }
  const meta: Record<string, string> = {};
  for (const line of text.slice(4, end).split("\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) {
      continue;
    }
    meta[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return { meta, body: text.slice(end + 5) };
}

function serializeFrontMatter(meta: Record<string, string | undefined>, body: string): string {
  const lines = ["---"];
  for (const [key, value] of Object.entries(meta)) {
    if (value !== undefined && value !== "") {
      lines.push(`${key}: ${value.replace(/\s+/g, " ").trim()}`);
    }
  }
  lines.push("---", "");
  return `${lines.join("\n")}${body.replace(/^\n+/, "")}\n`;
}

export class MemoryStore {
  private readonly root: string;
  private readonly now: () => number;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: MemoryStoreOptions | string) {
    this.root = resolve(typeof options === "string" ? options : options.root);
    this.now = typeof options === "string" ? Date.now : (options.now ?? Date.now);
  }

  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await mkdir(join(this.root, "notes"), { recursive: true, mode: 0o700 });
    await mkdir(join(this.root, "progress"), { recursive: true, mode: 0o700 });
    for (const [relative, content] of Object.entries(DEFAULT_FILES)) {
      await this.ensureFile(relative, content);
    }
    await this.rebuildIndex();
  }

  async loadBoot(options: MemoryBootOptions = {}): Promise<string> {
    await this.init();
    const limits = { ...DEFAULT_BOOT, ...options };
    const instructions = await this.read("instructions.md");
    const index = await this.loadIndex();
    const entries = [...index.entries]
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, Math.max(1, limits.manifestLimit));

    const sections: string[] = [];
    const instructionValue = instructions?.trim();
    if (instructionValue && hasMeaningfulContent(instructionValue)) {
      sections.push(
        `### User instructions (follow these)\n${readCapped(instructionValue, limits.instructionsChars)}`,
      );
    }

    if (entries.length > 0) {
      const lines = entries.map(
        (entry) =>
          `- [${entry.type}] ${entry.path} | scope=${entry.scope} | tags=${entry.tags.join(",") || "-"} | ${new Date(entry.updatedAt).toISOString().slice(0, 10)} | ${entry.summary}`,
      );
      const shown = lines.join("\n");
      const omitted = index.entries.length - entries.length;
      sections.push(
        `### Memory manifest (recent notes and progress)\n${readCapped(shown, limits.manifestChars)}${omitted > 0 ? `\n… (${omitted} more entries; use memory_search)` : ""}`,
      );
    }

    if (sections.length === 0) {
      return "";
    }

    return [
      "## Long-term memory",
      "",
      "This block is loaded from durable local memory files. Store only facts that cannot be looked up later, plus links or IDs. Do not copy raw logs, issue bodies, or secrets into memory.",
      "",
      ...sections,
      "",
      "Use memory_search(query) for details. Use memory_reported_search before sending a report to avoid duplicates. Full note and progress files live under data/memory.",
    ].join("\n");
  }

  async read(relativePath: string): Promise<string | undefined> {
    const { full } = this.validatePath(relativePath, "read");
    try {
      return await readFile(full, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
  }

  async list(): Promise<MemoryFileInfo[]> {
    const files: MemoryFileInfo[] = [];
    const visit = async (relativeDir: string): Promise<void> => {
      const directory = join(this.root, relativeDir);
      let entries: Dirent[];
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return;
        }
        throw error;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink() || entry.isDirectory() || !entry.name.endsWith(".md")) {
          continue;
        }
        const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
        const info = await stat(join(this.root, relative));
        files.push({ path: relative, size: info.size, updatedAt: info.mtimeMs });
      }
    };
    for (const relative of ["", "notes", "progress"]) {
      await visit(relative);
    }
    return files.sort((a, b) => a.path.localeCompare(b.path));
  }

  async search(query: string, options: MemorySearchOptions = {}): Promise<MemorySearchHit[]> {
    const index = await this.loadIndex();
    const tokens = query
      .toLowerCase()
      .split(/\s+/)
      .map((token) => token.trim())
      .filter(Boolean);
    const type = options.type ?? "all";
    const scope = clean(options.scope);
    const tags = (options.tags ?? []).map((tag) => tag.toLowerCase()).filter(Boolean);
    const limit = Math.max(1, Math.min(20, options.limit ?? 5));
    const scored: Array<{ entry: MemoryIndexEntry; score: number; snippet: string }> = [];

    for (const entry of index.entries) {
      if (type !== "all" && entry.type !== type) {
        continue;
      }
      if (scope && entry.scope !== scope) {
        continue;
      }
      if (
        tags.length > 0 &&
        !tags.every((tag) => entry.tags.some((candidate) => candidate.toLowerCase() === tag))
      ) {
        continue;
      }

      const text = (await this.read(entry.path)) ?? "";
      const body = parseFrontMatter(text).body;
      const haystack = [
        entry.id,
        entry.path,
        entry.summary,
        entry.tags.join(" "),
        entry.scope,
        body,
      ]
        .join("\n")
        .toLowerCase();

      let score = 0;
      let matched = tokens.length === 0;
      for (const token of tokens) {
        if (!haystack.includes(token)) {
          continue;
        }
        matched = true;
        if (entry.summary.toLowerCase().includes(token)) {
          score += 5;
        }
        if (entry.id.toLowerCase().includes(token) || entry.path.toLowerCase().includes(token)) {
          score += 2;
        }
        if (entry.tags.some((tag) => tag.toLowerCase().includes(token))) {
          score += 3;
        }
        score += Math.min(5, body.toLowerCase().split(token).length - 1);
      }
      if (!matched) {
        continue;
      }

      const hay = [entry.summary, body].join("\n");
      const first = tokens.length > 0 ? hay.toLowerCase().indexOf(tokens[0] ?? "") : 0;
      const start = Math.max(0, first - 60);
      const snippet = hay
        .slice(start, Math.min(hay.length, start + 220))
        .replace(/\s+/g, " ")
        .trim();
      scored.push({ entry, score, snippet });
    }

    scored.sort(
      (left, right) =>
        right.score - left.score ||
        right.entry.updatedAt - left.entry.updatedAt ||
        left.entry.path.localeCompare(right.entry.path),
    );
    return scored.slice(0, limit).map(({ entry, snippet }) => ({ ...entry, snippet }));
  }

  async searchReported(query?: string, channel?: string, limit = 10): Promise<string[]> {
    const text = (await this.read("reported.md")) ?? "";
    const q = clean(query)?.toLowerCase();
    const ch = clean(channel)?.toLowerCase();
    return text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("- "))
      .filter((line) => (ch ? line.toLowerCase().includes(`[${ch}]`) : true))
      .filter((line) => (q ? line.toLowerCase().includes(q) : true))
      .slice(-Math.max(1, Math.min(50, limit)))
      .reverse();
  }

  async write(relativePath: string, content: string): Promise<MemoryWriteResult> {
    const { relative, full } = this.validatePath(relativePath, "write");
    if (relative === "instructions.md") {
      throw new Error("instructions.md is user-owned and read-only for the agent.");
    }
    if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) {
      throw new Error("Memory file is too large (max 128 KB).");
    }
    return this.exclusive(async () => {
      await this.writeFile(full, content);
      return { path: relative, updatedAt: this.now() };
    });
  }

  async writeNote(
    name: string,
    summary: string,
    content: string,
    options: { tags?: string[]; scope?: string } = {},
  ): Promise<MemoryWriteResult> {
    const key = name.trim().toLowerCase();
    if (!SLUG.test(key) || key === "index") {
      throw new Error(
        "Note name must start with a letter or digit and use lowercase letters, digits, dot, underscore or hyphen; 'index' is reserved.",
      );
    }
    const summaryValue = clean(summary);
    if (!summaryValue) {
      throw new Error("Note summary is required.");
    }
    const body = parseFrontMatter(content).body;
    const file = serializeFrontMatter(
      {
        id: key,
        type: "note",
        scope: clean(options.scope) ?? "global",
        tags: formatTags(options.tags),
        summary: summaryValue,
        updatedAt: String(this.now()),
      },
      body,
    );
    const result = await this.write(`notes/${key}.md`, file);
    await this.updateIndex("notes/index.md", `notes/${key}.md`, summaryValue);
    await this.rebuildIndex();
    return result;
  }

  async writeProgress(
    taskId: string,
    summary: string,
    content: string,
    options: { tags?: string[]; scope?: string } = {},
  ): Promise<MemoryWriteResult> {
    const key = taskId.trim().toLowerCase();
    if (!SLUG.test(key) || key === "index") {
      throw new Error(
        "Task id must start with a letter or digit and use lowercase letters, digits, dot, underscore or hyphen; 'index' is reserved.",
      );
    }
    const summaryValue = clean(summary);
    if (!summaryValue) {
      throw new Error("Progress summary is required.");
    }
    const body = parseFrontMatter(content).body;
    const file = serializeFrontMatter(
      {
        id: key,
        type: "progress",
        scope: clean(options.scope) ?? "global",
        tags: formatTags(options.tags),
        summary: summaryValue,
        updatedAt: String(this.now()),
      },
      body,
    );
    const result = await this.write(`progress/${key}.md`, file);
    await this.updateIndex("progress/index.md", `progress/${key}.md`, summaryValue);
    await this.rebuildIndex();
    return result;
  }

  async forget(relativePath: string): Promise<boolean> {
    const { relative, full } = this.validatePath(relativePath, "write");
    if (!relative.startsWith("notes/") && !relative.startsWith("progress/")) {
      throw new Error("Only notes and progress files can be forgotten.");
    }
    if (relative === "notes/index.md" || relative === "progress/index.md") {
      throw new Error("Human-readable index files cannot be forgotten.");
    }
    try {
      await unlink(full);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return false;
      }
      throw error;
    }
    await this.removeIndex(
      relative.startsWith("notes/") ? "notes/index.md" : "progress/index.md",
      relative,
    );
    await this.rebuildIndex();
    return true;
  }

  async appendReported(
    text: string,
    channel?: string,
    reference?: string,
  ): Promise<MemoryWriteResult> {
    const value = clean(text)?.replace(/\s+/g, " ");
    if (!value) {
      throw new Error("Reported text is required.");
    }
    const channelValue = clean(channel)?.replace(/\s+/g, " ");
    const referenceValue = clean(reference)?.replace(/\s+/g, " ");
    const line = `- ${new Date(this.now()).toISOString()}${channelValue ? ` [${channelValue}]` : ""} ${value}${referenceValue ? ` (${referenceValue})` : ""}`;
    return this.exclusive(async () => {
      const full = join(this.root, "reported.md");
      let current = "";
      try {
        current = await readFile(full, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
      const next = `${current.trimEnd()}\n${line}\n`;
      await this.writeFile(full, this.trimReported(next));
      return { path: "reported.md", updatedAt: this.now() };
    });
  }

  private async ensureFile(relativePath: string, content: string): Promise<void> {
    const full = join(this.root, relativePath);
    try {
      await readFile(full);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    await this.writeFile(full, content);
  }

  private async rebuildIndex(): Promise<MemoryIndexEntry[]> {
    const entries: MemoryIndexEntry[] = [];
    for (const [directoryName, type] of [
      ["notes", "note"],
      ["progress", "progress"],
    ] as const) {
      const directory = join(this.root, directoryName);
      let names: string[];
      try {
        names = await readdir(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          continue;
        }
        throw error;
      }
      for (const name of names) {
        if (!name.endsWith(".md") || name === "index.md") {
          continue;
        }
        const full = join(directory, name);
        const info = await stat(full);
        const { meta, body } = parseFrontMatter(await readFile(full, "utf8"));
        const id = clean(meta.id) ?? basename(name, ".md");
        const summary = (clean(meta.summary) ?? firstMeaningfulLine(body) ?? id).slice(
          0,
          MAX_SUMMARY_CHARS,
        );
        const updatedAtValue = Number(meta.updatedAt);
        const updatedAt =
          meta.updatedAt && Number.isFinite(updatedAtValue) ? updatedAtValue : info.mtimeMs;
        const staleAfterValue = Number(meta.staleAfter);
        entries.push({
          path: `${directoryName}/${name}`,
          type,
          id,
          scope: clean(meta.scope) ?? "global",
          tags: parseTags(meta.tags),
          summary,
          updatedAt,
          staleAfter:
            meta.staleAfter && Number.isFinite(staleAfterValue) ? staleAfterValue : undefined,
        });
      }
    }
    entries.sort(
      (left, right) => right.updatedAt - left.updatedAt || left.path.localeCompare(right.path),
    );
    await this.writeIndex(entries);
    return entries;
  }

  private async loadIndex(): Promise<MemoryIndexFile> {
    try {
      const raw = await readFile(join(this.root, INDEX_FILE), "utf8");
      const parsed = JSON.parse(raw) as Partial<MemoryIndexFile>;
      if (parsed.version !== 1 || !Array.isArray(parsed.entries)) {
        throw new Error(`Unsupported memory index: ${join(this.root, INDEX_FILE)}`);
      }
      return { version: 1, entries: parsed.entries as MemoryIndexEntry[] };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return { version: 1, entries: await this.rebuildIndex() };
      }
      return { version: 1, entries: await this.rebuildIndex() };
    }
  }

  private async writeIndex(entries: MemoryIndexEntry[]): Promise<void> {
    await this.writeFile(
      join(this.root, INDEX_FILE),
      `${JSON.stringify({ version: 1, entries }, null, 2)}\n`,
    );
  }

  private async updateIndex(indexPath: string, fileName: string, summary: string): Promise<void> {
    await this.exclusive(async () => {
      const full = join(this.root, indexPath);
      let current = "";
      try {
        current = await readFile(full, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
      const head = current.trimEnd();
      const filtered = head.split("\n").filter((line) => !line.includes(`](${fileName})`));
      while (filtered.length > 0 && filtered[filtered.length - 1]?.trim() === "") {
        filtered.pop();
      }
      const title = fileName.split("/").pop()?.replace(/\.md$/, "") ?? fileName;
      const summaryValue = summary.trim().replace(/\s+/g, " ").slice(0, MAX_SUMMARY_CHARS);
      filtered.push(`- [${title}](${fileName}): ${summaryValue}`);
      await this.writeFile(full, `${filtered.join("\n")}\n`);
    });
  }

  private async removeIndex(indexPath: string, fileName: string): Promise<void> {
    await this.exclusive(async () => {
      const full = join(this.root, indexPath);
      let current = "";
      try {
        current = await readFile(full, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
      const filtered = current.split("\n").filter((line) => !line.includes(`](${fileName})`));
      while (filtered.length > 0 && filtered[filtered.length - 1]?.trim() === "") {
        filtered.pop();
      }
      await this.writeFile(full, `${filtered.join("\n")}\n`);
    });
  }

  private trimReported(text: string): string {
    let lines = text.split("\n");
    if (lines.length > REPORTED_MAX_LINES) {
      lines = lines.slice(-REPORTED_MAX_LINES);
    }
    let value = lines.join("\n");
    if (Buffer.byteLength(value, "utf8") > REPORTED_MAX_BYTES) {
      value = value.slice(-REPORTED_MAX_BYTES);
    }
    return value.endsWith("\n") ? value : `${value}\n`;
  }

  private validatePath(
    relativePath: string,
    mode: "read" | "write",
  ): { relative: string; full: string } {
    const normalized = relativePath.trim().replaceAll("\\", "/").replace(/^\/+/, "");
    if (!normalized?.endsWith(".md")) {
      throw new Error("Memory path must be a .md file.");
    }
    const parts = normalized.split("/");
    if (parts.some((part) => !part || part === "." || part === "..")) {
      throw new Error("Invalid memory path.");
    }
    const top = parts[0];
    const allowedTop =
      top === "instructions.md" ||
      top === "reported.md" ||
      (top === "notes" && parts.length === 2) ||
      (top === "progress" && parts.length === 2);
    if (!allowedTop) {
      throw new Error(
        "Memory path must be instructions.md, reported.md, notes/<name>.md or progress/<task>.md.",
      );
    }
    if (mode === "write" && normalized === "instructions.md") {
      throw new Error("instructions.md is user-owned and read-only for the agent.");
    }
    const full = resolve(this.root, normalized);
    if (full !== this.root && !full.startsWith(`${this.root}${sep}`)) {
      throw new Error("Invalid memory path.");
    }
    return { relative: normalized, full };
  }

  private async writeFile(full: string, content: string): Promise<void> {
    await mkdir(dirname(full), { recursive: true, mode: 0o700 });
    const temp = `${full}.tmp-${randomBytes(4).toString("hex")}`;
    await writeFile(temp, content, { mode: 0o600 });
    await chmod(temp, 0o600);
    await rename(temp, full);
    await chmod(full, 0o600);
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
