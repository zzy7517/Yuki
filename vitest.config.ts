import { defineConfig } from "vitest/config";

// The host's tests, the remote program's and the package tests run on Node. The
// client's tests are nsh's: they open the app on an engine (`nsh test`, `pnpm test:client`).
export default defineConfig({
  test: {
    // Give real git / World.start() integration tests adequate headroom under CI shard contention.
    testTimeout: 15_000,
    // Never mount real task filesystems during the offline suite.
    env: { YUKI_LAYERFS_BIN: "" },
    include: [
      "apps/host/test/**/*.test.ts",
      "apps/relay/test/**/*.test.ts",
      "apps/relay-cloudflare/test/**/*.test.ts",
      "apps/remote/test/**/*.test.ts",
      "packages/*/test/**/*.test.ts",
    ],
    exclude: ["**/node_modules/**", "**/apps/client/**"],
    // Local runs may refresh snapshots. CI must not rewrite them.
    // There are no snapshot tests today; this still holds if one is added.
    update: process.env.CI === undefined ? "all" : "none",
  },
});
