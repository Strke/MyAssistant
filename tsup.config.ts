import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    assistant: "apps/assistant/src/index.ts",
    assets: "apps/assistant/src/asset-cli.ts",
    resources: "apps/assistant/src/resource-cli.ts",
    permissions: "apps/assistant/src/permission-cli.ts",
    vault: "apps/assistant/src/cli.ts",
    client: "apps/assistant/src/client.ts",
    launchd: "apps/assistant/src/launchd.ts",
    "dingtalk-check": "apps/assistant/src/dingtalk-check.ts",
    "model-check": "apps/assistant/src/model-check.ts",
    "dws-gateway": "apps/dws-gateway/src/index.ts",
    "dws-watch": "apps/dws-watch/src/index.ts",
  },
  outDir: "dist",
  format: ["esm"],
  platform: "node",
  target: "node22",
  splitting: false,
  sourcemap: true,
  clean: true,
  dts: false,
  skipNodeModulesBundle: true,
  noExternal: [/^@myassistant\//],
  external: ["better-sqlite3", "sqlite-vec", "@napi-rs/keyring"],
  banner: { js: "#!/usr/bin/env node" },
});
