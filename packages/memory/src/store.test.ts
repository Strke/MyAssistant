import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "./store";

const dirs: string[] = [];

function setup(): { store: MemoryStore; root: string } {
  const dir = mkdtempSync(join(tmpdir(), "myassistant-memory-"));
  dirs.push(dir);
  const root = join(dir, "memory");
  return { store: new MemoryStore({ root }), root };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("MemoryStore", () => {
  it("creates the memory layout and skips empty templates in boot", async () => {
    const { store, root } = setup();
    await store.init();
    expect(readFileSync(join(root, "instructions.md"), "utf8")).toContain("User instructions");
    expect(readFileSync(join(root, "notes/index.md"), "utf8")).toContain("Notes index");
    expect(await store.loadBoot()).toBe("");
  });

  it("loads instructions, note index, progress index and recent reports", async () => {
    const { store, root } = setup();
    await store.init();
    writeFileSync(join(root, "instructions.md"), "# Rules\n\nAlways reply in Chinese.\n");
    await store.writeNote("work", "Current work context", "# Work\n\nBuilding MyAssistant.\n");
    await store.writeProgress(
      "issue-1234",
      "Following GitHub issue 1234",
      "# Issue 1234\n\nDone: reproduced.\nRemaining: fix.\nhttps://github.com/acme/repo/issues/1234\n",
    );
    await store.appendReported("Sent the first update", "dingtalk", "msg-1");

    const boot = await store.loadBoot();
    expect(boot).toContain("Always reply in Chinese.");
    expect(boot).toContain("notes/work.md");
    expect(boot).toContain("progress/issue-1234.md");
    expect(boot).not.toContain("Sent the first update");
    expect(boot).not.toContain("Building MyAssistant.");

    const reported = await store.searchReported("first update", "dingtalk");
    expect(reported.join("\n")).toContain("Sent the first update");
  });

  it("searches notes and progress without loading every file into boot", async () => {
    const { store } = setup();
    await store.init();
    await store.writeNote("work", "Needle work context", "# Work\n\nNeedle in the work note.\n", {
      tags: ["job", "assistant"],
      scope: "work",
    });
    await store.writeProgress("issue-1234", "Issue 1234", "# Issue 1234\n\nNeedle in progress.\n", {
      tags: ["github"],
      scope: "work",
    });

    const hits = await store.search("needle", { scope: "work", limit: 5 });
    expect(hits.map((hit) => hit.path)).toEqual(["notes/work.md", "progress/issue-1234.md"]);
    expect(hits[0]?.snippet).toContain("Needle");

    const github = await store.search("", { tags: ["github"] });
    expect(github.map((hit) => hit.path)).toEqual(["progress/issue-1234.md"]);
  });

  it("updates indexes without duplicating entries", async () => {
    const { store, root } = setup();
    await store.init();
    await store.writeNote("work", "First summary", "# Work\n\nOne.\n");
    await store.writeNote("work", "Second summary", "# Work\n\nTwo.\n");
    const index = readFileSync(join(root, "notes/index.md"), "utf8");
    expect(index.match(/notes\/work\.md/g) ?? []).toHaveLength(1);
    expect(index).toContain("Second summary");
    expect(index).not.toContain("First summary");
  });

  it("protects instructions.md from agent writes", async () => {
    const { store } = setup();
    await store.init();
    await expect(store.write("instructions.md", "overwrite")).rejects.toThrow("read-only");
    await expect(store.read("instructions.md")).resolves.toContain("User instructions");
  });

  it("forgets notes/progress files and removes their index entries", async () => {
    const { store, root } = setup();
    await store.init();
    await store.writeNote("old-topic", "Old note", "# Old\n");
    await store.writeProgress("old-task", "Old task", "# Old task\n");

    expect(await store.forget("notes/old-topic.md")).toBe(true);
    expect(await store.forget("notes/old-topic.md")).toBe(false);
    expect(await store.forget("progress/old-task.md")).toBe(true);
    expect(readFileSync(join(root, "notes/index.md"), "utf8")).not.toContain("old-topic");
    expect(readFileSync(join(root, "progress/index.md"), "utf8")).not.toContain("old-task");
    await expect(store.forget("instructions.md")).rejects.toThrow("read-only");
    await expect(store.forget("reported.md")).rejects.toThrow("Only notes");
  });

  it("rejects path traversal and non-markdown paths", async () => {
    const { store } = setup();
    await store.init();
    await expect(store.read("../../secret.md")).rejects.toThrow("Invalid memory path");
    await expect(store.read("notes/../secret.md")).rejects.toThrow("Invalid memory path");
    await expect(store.read("notes/readme.txt")).rejects.toThrow(".md");
    await expect(store.write("notes/nested/file.md", "x")).rejects.toThrow("Memory path");
  });

  it("prunes reported.md to a bounded size", async () => {
    const { store, root } = setup();
    await store.init();
    for (let index = 0; index < 250; index += 1) {
      await store.appendReported(`Report ${index}`);
    }
    const lines = readFileSync(join(root, "reported.md"), "utf8").trimEnd().split("\n");
    expect(lines.length).toBeLessThanOrEqual(200);
    expect(lines.join("\n")).toContain("Report 249");
  });
});
