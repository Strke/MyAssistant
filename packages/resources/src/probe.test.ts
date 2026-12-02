import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonAssetStore } from "@myassistant/assets";
import { afterEach, describe, expect, it } from "vitest";
import { parseProbeOutput, ResourceProbe } from "./probe";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseProbeOutput", () => {
  it("parses a Linux host with GPUs and multiple disks", () => {
    const stdout = `OS=Linux
ARCH=x86_64
CPU=16
MEM_BYTES=34359738368
LOAD=0.10 0.20 0.30
HOME=/home/lin
GPU_BEGIN
NVIDIA A10, 23028
NVIDIA A10, 23028
GPU_END
DF_BEGIN
Filesystem 1024-blocks Used Available Capacity Mounted on
/dev/sda1 104857600 10485760 94371840 10% /
/dev/sdb1 209715200 10485760 199229440 5% /data
DF_END
`;
    const snapshot = parseProbeOutput("build-1", stdout, 1_000);
    expect(snapshot).toMatchObject({
      assetId: "build-1",
      os: "Linux",
      arch: "x86_64",
      cpuCores: 16,
      memoryGB: 32,
      home: "/home/lin",
      loadavg: [0.1, 0.2, 0.3],
      probedAt: 1_000,
    });
    expect(snapshot.gpus).toEqual([{ type: "NVIDIA A10", count: 2, memoryGB: 22.5 }]);
    expect(snapshot.disks).toEqual([
      { mount: "/", sizeGB: 100, availableGB: 90 },
      { mount: "/data", sizeGB: 200, availableGB: 190 },
    ]);
  });

  it("parses a macOS host without GPUs", () => {
    const stdout = `OS=Darwin
ARCH=arm64
CPU=8
MEM_BYTES=17179869184
LOAD=1.20 1.10 0.90
HOME=/Users/renzelin
GPU_BEGIN
GPU_END
DF_BEGIN
Filesystem 1024-blocks Used Available Capacity Mounted on
/dev/disk3s1s1 971350180 10485760 899000000 2% /
DF_END
`;
    const snapshot = parseProbeOutput("mac-mini", stdout, 2_000);
    expect(snapshot).toMatchObject({
      os: "Darwin",
      arch: "arm64",
      cpuCores: 8,
      memoryGB: 16,
      home: "/Users/renzelin",
      gpus: [],
      loadavg: [1.2, 1.1, 0.9],
    });
    expect(snapshot.disks).toHaveLength(1);
    expect(snapshot.disks[0]?.mount).toBe("/");
  });

  it("keeps unknown values safe", () => {
    const snapshot = parseProbeOutput("odd", "OS=\nCPU=\nMEM_BYTES=\n", 3_000);
    expect(snapshot.cpuCores).toBe(0);
    expect(snapshot.memoryGB).toBe(0);
    expect(snapshot.gpus).toEqual([]);
    expect(snapshot.disks).toEqual([]);
  });

  it("probes over SSH, persists the cache and refreshes on demand", async () => {
    const dir = mkdtempSync(join(tmpdir(), "myassistant-probe-"));
    dirs.push(dir);
    const ssh = join(dir, "ssh");
    writeFileSync(
      ssh,
      `#!/bin/sh
echo "OS=Linux"
echo "ARCH=x86_64"
echo "CPU=4"
echo "MEM_BYTES=8589934592"
echo "LOAD=0.50 0.40 0.30"
echo "HOME=/home/worker"
echo "GPU_BEGIN"
echo "GPU_END"
echo "DF_BEGIN"
echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
echo "/dev/sda1 104857600 10485760 94371840 10% /"
echo "DF_END"
`,
    );
    chmodSync(ssh, 0o755);

    const store = new JsonAssetStore(join(dir, "assets.json"));
    await store.init();
    await store.save({
      id: "node-1",
      name: "Node 1",
      addresses: ["10.0.0.20"],
      access: [
        {
          id: "ssh",
          method: "ssh",
          username: "worker",
          secretName: "node_key",
          secretKind: "ssh_key",
          execEnabled: true,
        },
      ],
    });
    await store.save({
      id: "node-2",
      name: "Node 2",
      addresses: ["10.0.0.21"],
      access: [
        {
          id: "ssh",
          method: "ssh",
          username: "worker",
          secretName: "node_key",
          secretKind: "ssh_key",
          execEnabled: true,
        },
      ],
    });

    const cachePath = join(dir, "probes.json");
    const probe = new ResourceProbe({
      assets: store,
      secrets: {
        get: async (name) =>
          name === "node_key"
            ? "-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----\n"
            : undefined,
      },
      path: cachePath,
      sshBin: ssh,
    });
    await probe.init();
    const [snapshot] = await Promise.all([probe.probe("node-1"), probe.probe("node-2")]);
    expect(snapshot).toMatchObject({ cpuCores: 4, memoryGB: 8, os: "Linux" });
    const cache = JSON.parse(readFileSync(cachePath, "utf8"));
    expect(cache.snapshots["node-1"].cpuCores).toBe(4);
    expect(cache.snapshots["node-2"].cpuCores).toBe(4);
  });
});
