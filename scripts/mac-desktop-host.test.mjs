import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  DARWIN_NODE,
  NODE_VERSION,
  assertEmbedded,
  hostLayout,
  launcherScript,
  verifyArchive,
} from "./mac-desktop-host.mjs";
import { readFileSync as readLaunch } from "node:fs";
import { resolve } from "node:path";

test("pins the same Node the rest of the product runs", () => {
  assert.equal(NODE_VERSION, "24.22.3");
  assert.match(DARWIN_NODE.arm64.sha256, /^[0-9a-f]{64}$/);
  assert.match(DARWIN_NODE.x64.sha256, /^[0-9a-f]{64}$/);
});

test("refuses a Node archive whose checksum does not match", () => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-node-pin-"));
  try {
    const file = join(dir, "node.tar.gz");
    writeFileSync(file, "not node");
    const digest = createHash("sha256").update("not node").digest("hex");
    verifyArchive(file, digest);
    assert.throws(() => verifyArchive(file, "0".repeat(64)), /checksum/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("places the launcher beside the nsh bundle and Node beside the host", () => {
  const layout = hostLayout("/App/Contents/Resources");
  assert.equal(layout.launcher, "/App/Contents/Resources/nsh/yuki-bootstrap");
  assert.equal(
    layout.node("arm64"),
    "/App/Contents/Resources/host/node/arm64/bin/node",
  );
  assert.equal(layout.runtime, "/App/Contents/Resources/host/runtime");
});

test("the launcher starts the packaged host with the matching Node", () => {
  const script = launcherScript();
  assert.match(script, /yuki-bootstrap|desktop-launch\.mjs/);
  assert.match(script, /node\/arm64\/bin\/node/);
  assert.match(script, /node\/x64\/bin\/node/);
  const launch = readLaunch(
    resolve(import.meta.dirname, "../apps/host/desktop-launch.mjs"),
    "utf8",
  );
  assert.match(launch, /YUKI_PACKAGED/);
  assert.match(launch, /127\.0\.0\.1:8788/);
  assert.match(launch, /supervisor\.mjs/);
});

test("a bundle without the host payload is not a packaged desktop host", () => {
  assert.throws(() => assertEmbedded("/missing/Yuki.app"), /missing/);
});
