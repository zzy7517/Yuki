import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function stageManagedCodex(dataDir: string) {
  const managed = join(dataDir, "managed-clis", "codex");
  const version = "1.0.0";
  const dir = join(managed, "versions", version);
  const vendor = "#!/bin/sh\nexit 0\n";
  const sha256 = sha256Hex(vendor);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "codex"), vendor, { mode: 0o700 });
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      runtime: "codex",
      version,
      binaryName: "codex",
      sha256,
    }),
  );
  writeFileSync(
    join(managed, "active.json"),
    JSON.stringify({ currentVersion: version, sha256 }),
  );
  const readLeases = (): unknown =>
    JSON.parse(readFileSync(join(managed, "leases.json"), "utf8"));
  return { version, readLeases };
}

// Stand in for the restricted CLI bridge while exercising the Host's real Leader selection.
export function mockLeaderEnv(
  dataDir: string,
  contextFile?: string,
  extraArgs: readonly string[] = [],
): NodeJS.ProcessEnv {
  stageManagedCodex(dataDir);
  const bridge = join(dataDir, "leader.mjs");
  const mock = new URL("mock-acp-agent.mjs", import.meta.url);
  const args = ["--load-session", ...extraArgs];
  if (contextFile !== undefined) {
    args.push("--context-file", contextFile);
  }
  writeFileSync(
    bridge,
    [
      `#!${process.execPath}`,
      'import assert from "node:assert/strict";',
      'assert.deepEqual(process.argv.slice(2, 4), ["leader-acp", "codex"]);',
      'assert.equal(process.env.YUKI_LEADER, "1");',
      'assert.equal(process.env.YUKI_CODEX_SANDBOX, "read-only");',
      `process.argv.push(...${JSON.stringify(args)});`,
      `await import(${JSON.stringify(mock.href)});`,
    ].join("\n"),
    { mode: 0o700 },
  );
  return { YUKI_ADAPTER_BUNDLE_DIR: dataDir, YUKI_BLOOD_SERVER_BIN: bridge };
}
