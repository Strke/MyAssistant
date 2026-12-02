import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "./store";
import { createMemoryTools } from "./tools";

const dirs: string[] = [];

type ExecutableTool = {
  name: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
  ) => Promise<{ content: Array<{ type: string; text?: string }>; details: unknown }>;
};

async function setup(): Promise<{ tools: ExecutableTool[]; store: MemoryStore }> {
  const dir = mkdtempSync(join(tmpdir(), "myassistant-memory-tools-"));
  dirs.push(dir);
  const store = new MemoryStore({ root: join(dir, "memory") });
  await store.init();
  return { tools: createMemoryTools(store) as unknown as ExecutableTool[], store };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("memory tools", () => {
  it("writes and reads notes, progress and reported entries", async () => {
    const { tools } = await setup();
    const note = tools.find((tool) => tool.name === "memory_note");
    const progress = tools.find((tool) => tool.name === "memory_progress");
    const reported = tools.find((tool) => tool.name === "memory_reported");
    const read = tools.find((tool) => tool.name === "memory_read");
    const list = tools.find((tool) => tool.name === "memory_list");

    const noteResult = await note?.execute("call", {
      name: "work",
      summary: "Work context",
      content: "# Work\n\nBuilding an assistant.\n",
    });
    expect(noteResult?.content[0]?.text).toContain("notes/work.md");

    const progressResult = await progress?.execute("call", {
      taskId: "issue-1234",
      summary: "Following issue 1234",
      content: "# Issue 1234\n\nDone: reproduced.\n",
    });
    expect(progressResult?.content[0]?.text).toContain("progress/issue-1234.md");

    await reported?.execute("call", {
      text: "Sent first update",
      channel: "dingtalk",
      reference: "msg-1",
    });

    const noteRead = await read?.execute("call", { path: "notes/work.md" });
    expect(noteRead?.content[0]?.text).toContain("Building an assistant.");
    const reportedRead = await read?.execute("call", { path: "reported.md" });
    expect(reportedRead?.content[0]?.text).toContain("Sent first update");

    const listed = await list?.execute("call", {});
    expect(listed?.content[0]?.text).toContain("notes/work.md");
    expect(listed?.content[0]?.text).toContain("progress/issue-1234.md");
  });

  it("returns a clear error for unknown memory files", async () => {
    const { tools } = await setup();
    const read = tools.find((tool) => tool.name === "memory_read");
    const result = await read?.execute("call", { path: "notes/missing.md" });
    expect(result?.content[0]?.text).toContain("not found");
  });

  it("searches notes, progress and reported entries", async () => {
    const { tools } = await setup();
    const note = tools.find((tool) => tool.name === "memory_note");
    const progress = tools.find((tool) => tool.name === "memory_progress");
    const search = tools.find((tool) => tool.name === "memory_search");
    const reported = tools.find((tool) => tool.name === "memory_reported");
    const reportedSearch = tools.find((tool) => tool.name === "memory_reported_search");

    await note?.execute("call", {
      name: "work",
      summary: "Work context",
      content: "# Work\n\nNeedle in a note.\n",
      tags: "work,assistant",
      scope: "job",
    });
    await progress?.execute("call", {
      taskId: "issue-1234",
      summary: "Issue 1234",
      content: "# Issue\n\nNeedle in progress.\n",
      tags: "github",
      scope: "job",
    });
    await reported?.execute("call", {
      text: "Sent issue 1234 update",
      channel: "dingtalk",
      reference: "msg-1",
    });

    const found = await search?.execute("call", { query: "needle", scope: "job" });
    expect(found?.content[0]?.text).toContain("notes/work.md");
    expect(found?.content[0]?.text).toContain("progress/issue-1234.md");

    const foundReported = await reportedSearch?.execute("call", {
      query: "issue 1234",
      channel: "dingtalk",
    });
    expect(foundReported?.content[0]?.text).toContain("Sent issue 1234 update");
  });

  it("forgets a note and its index entry", async () => {
    const { tools } = await setup();
    const note = tools.find((tool) => tool.name === "memory_note");
    const forget = tools.find((tool) => tool.name === "memory_forget");
    const read = tools.find((tool) => tool.name === "memory_read");

    await note?.execute("call", {
      name: "temporary",
      summary: "Temporary",
      content: "# Temporary\n",
    });
    const removed = await forget?.execute("call", { path: "notes/temporary.md" });
    expect(removed?.content[0]?.text).toContain("Forgot");
    const result = await read?.execute("call", { path: "notes/temporary.md" });
    expect(result?.content[0]?.text).toContain("not found");
  });
});
