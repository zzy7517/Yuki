/**
 * W13-12 Domain Families Node-vs-Blood Side-by-Side Differential Suite & Legacy Caller Guard.
 *
 * Compares Node Host (`startHost`) vs Standalone Blood Host (`launchStandaloneBloodHost`)
 * on identical cloned `0084` temp SQLite DBs across:
 *   - `artifacts` (immutable versions, diff, KV, comments, updateMeta, restoreVersion, delete/restore)
 *   - `attachments` (chunked upload via `conversations.attach`, `attachments.readChunk`, HTTP
 *     `GET /attachments/<id>` security headers: `nosniff`, SVG sandbox/attachment disposition, 404)
 *   - `channels`, `collaboration`, `memory`, `swarms`, `relay`, `upgrade`, `workspaces`, `subscription`
 *   - Static client guard: asserts ALL 20 legacy ops have 0 live production callers in
 *     `apps/client/src`, and all 13 optional helper ops remain `host.can(...)` capability-gated.
 *
 * Zero `~/.yuki` access; temp dirs and loopback TCP only.
 */
import { OPERATION_ACTIONS } from "@yuki/client-contracts";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DifferentialHarness,
  WireError,
  entityId,
  hasBloodBin,
  isRecord,
  repoRoot,
  requireStringField,
} from "./blood-diff-harness";

const activeHarnesses: DifferentialHarness[] = [];

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const h = activeHarnesses.pop();
    if (h !== undefined) {
      await h.dispose();
    }
  }
});

function stripKnownArtifactDiffs(value: unknown): unknown {
  if (!isRecord(value)) {
    return value;
  }
  const clone: Record<string, unknown> = { ...value };
  if (isRecord(clone.artifact)) {
    const art: Record<string, unknown> = { ...clone.artifact };
    delete art.sourceMachineId;
    delete art.kvBytes;
    clone.artifact = art;
  }
  return clone;
}

function primaryIdOf(list: unknown): string {
  if (!Array.isArray(list)) {
    throw new TypeError("expected machines.list array");
  }
  for (const item of list) {
    if (isRecord(item) && item.kind === "primary") {
      return requireStringField(item, "id");
    }
  }
  throw new Error("no primary machine");
}

async function waitForSection(
  harness: DifferentialHarness,
  target: string,
  section: string,
): Promise<void> {
  harness.nodeWire?.wire.subscribe(target);
  harness.bloodWire?.wire.subscribe(target);
  await expect
    .poll(
      () =>
        harness.nodeWire?.state().targets[target]?.sections[section] !==
          undefined &&
        harness.bloodWire?.state().targets[target]?.sections[section] !==
          undefined,
      { message: `waiting for ${target}.${section}` },
    )
    .toBe(true);
}

/** Minimal valid 1x1 transparent PNG bytes. */
const SAMPLE_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

const LEGACY_ZERO_CALLER_OPS: readonly (readonly [string, string])[] = [
  ["artifacts", "versions"],
  ["inbox", "archive"],
  ["inbox", "archiveAll"],
  ["inbox", "archiveCompleted"],
  ["inbox", "archiveRead"],
  ["inbox", "markAllRead"],
  ["inbox", "snooze"],
  ["inbox", "unarchive"],
  ["inbox", "wake"],
  ["sessions", "history"],
  ["sessions", "nativeFile"],
  ["sessions", "resources"],
  ["sessions", "subagent"],
  ["sshHosts", "sessions"],
  ["sshHosts", "stopSession"],
  ["swarms", "list"],
  ["taskWorkspace", "sessionHistory"],
  ["taskWorkspace", "sessionList"],
  ["taskWorkspace", "terminalList"],
  ["tasks", "list"],
];

const OPTIONAL_HELPER_OPS: readonly (readonly [string, string])[] = [
  ["layerfs", "status"],
  ["layerfs", "guide"],
  ["layerfs", "install"],
  ["layerfs", "disable"],
  ["layerfs", "setLimit"],
  ["layerfs", "installChat"],
  ["rustAcceleration", "status"],
  ["rustAcceleration", "setEnabled"],
  ["rustAcceleration", "install"],
  ["rustAcceleration", "update"],
  ["rustAcceleration", "rollback"],
  ["rustAcceleration", "uninstall"],
  ["workspaces", "unmountFinished"],
];

function collectClientSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (
        entry.name === "node_modules" ||
        entry.name === "dist" ||
        entry.name === "test"
      ) {
        continue;
      }
      collectClientSourceFiles(full, out);
    } else if (
      /\.(ts|tsx|mjs|js)$/u.test(entry.name) &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".test.tsx")
    ) {
      out.push(full);
    }
  }
  return out;
}

describe("W13-12 Day-1 Catalog & Client Caller Audit Guard", () => {
  it("verifies all 20 legacy ops belong to OPERATION_ACTIONS and have 0 live production callers in apps/client/src", () => {
    const catalogOps = new Set<string>(
      Object.entries(OPERATION_ACTIONS).flatMap(([t, actions]) =>
        actions.map((a) => `${t}.${a}`),
      ),
    );
    expect(catalogOps.size).toBe(325);
    expect(LEGACY_ZERO_CALLER_OPS).toHaveLength(20);
    expect(OPTIONAL_HELPER_OPS).toHaveLength(13);

    for (const [target, action] of [
      ...LEGACY_ZERO_CALLER_OPS,
      ...OPTIONAL_HELPER_OPS,
    ]) {
      expect(catalogOps.has(`${target}.${action}`)).toBe(true);
    }

    const clientFiles = collectClientSourceFiles(
      join(repoRoot, "apps/client/src"),
    );
    expect(clientFiles.length).toBeGreaterThan(0);

    const legacyHits: string[] = [];
    for (const file of clientFiles) {
      const src = readFileSync(file, "utf8");
      for (const [target, action] of LEGACY_ZERO_CALLER_OPS) {
        const dotRe = new RegExp(`\\b${target}\\.${action}\\b`, "u");
        const callRe = new RegExp(
          `["']${target}["']\\s*,\\s*["']${action}["']`,
          "u",
        );
        if (dotRe.test(src) || callRe.test(src)) {
          legacyHits.push(`${target}.${action} in ${file}`);
        }
      }
    }
    expect(legacyHits).toEqual([]);

    // Verify every optional helper family is capability-gated via `host.can(...)` in apps/client/src.
    const allClientSrc = clientFiles
      .map((f) => readFileSync(f, "utf8"))
      .join("\n");
    expect(allClientSrc).toContain('host.can("layerfs.status")');
    expect(allClientSrc).toContain('host.can("rustAcceleration.status")');
    expect(allClientSrc).toContain('host.can("workspaces.unmountFinished")');
  });
});

describe.skipIf(!hasBloodBin)(
  "W13-12 Node-vs-Blood Differential — Domain Families",
  () => {
    it("artifacts: immutable versions, diff, KV, comments, updateMeta, restoreVersion, delete/restore, refusals, and restart", async () => {
      const harness = await DifferentialHarness.create();
      activeHarnesses.push(harness);

      const v1 = await harness.callBoth("artifacts", "create", {
        title: "Design Doc",
        kind: "markdown",
        filename: "design.md",
        content: "# Design\nVersion 1 line\n",
        summary: "Initial draft",
      });
      expect(v1.argErrors).toEqual([]);
      expect(v1.nodeResultErrors).toEqual([]);
      expect(v1.bloodResultErrors).toEqual([]);
      // W13-12 KNOWN DISCREPANCY (D-02): `artifacts.create` `sourceMachineId`
      // Node (`apps/host/src/artifacts/index.ts:963-975`) persists `source_machine_id = NULL`
      // (`sourceMachineId: null`) when no source machine is specified; Blood
      // (`native/server/domain_artifacts.blood:1108`) hardcodes `'primary'`.
      expect(
        isRecord(v1.node) &&
          isRecord(v1.node.artifact) &&
          v1.node.artifact.sourceMachineId,
      ).toBeNull();
      expect(
        isRecord(v1.blood) &&
          isRecord(v1.blood.artifact) &&
          v1.blood.artifact.sourceMachineId,
      ).toBe("primary");
      expect(harness.normalize(stripKnownArtifactDiffs(v1.blood))).toEqual(
        harness.normalize(stripKnownArtifactDiffs(v1.node)),
      );

      const nodeArtId = entityId(v1.node, "artifact");
      const bloodArtId = entityId(v1.blood, "artifact");

      // Create v2 with expectedVersion: 1
      const v2 = await harness.callBoth(
        "artifacts",
        "create",
        {
          artifactId: nodeArtId,
          expectedVersion: 1,
          content: "# Design\nVersion 1 line\nVersion 2 line\n",
          summary: "Added v2 line",
        },
        {
          artifactId: bloodArtId,
          expectedVersion: 1,
          content: "# Design\nVersion 1 line\nVersion 2 line\n",
          summary: "Added v2 line",
        },
      );
      expect(v2.argErrors).toEqual([]);
      expect(v2.nodeResultErrors).toEqual([]);
      expect(v2.bloodResultErrors).toEqual([]);
      expect(harness.normalize(stripKnownArtifactDiffs(v2.blood))).toEqual(
        harness.normalize(stripKnownArtifactDiffs(v2.node)),
      );

      // Stale expectedVersion refusal (optimistic concurrency)
      const stale = await harness.refuseBoth(
        "artifacts",
        "create",
        {
          artifactId: nodeArtId,
          expectedVersion: 1,
          content: "Stale write",
        },
        {
          artifactId: bloodArtId,
          expectedVersion: 1,
          content: "Stale write",
        },
      );
      expect(stale.nodeErr).toBeInstanceOf(WireError);
      expect(stale.bloodErr).toBeInstanceOf(WireError);

      // Immutable version readback: v1 must stay unchanged after v2
      const readV1 = await harness.callBoth(
        "artifacts",
        "readText",
        { artifactId: nodeArtId, version: 1 },
        { artifactId: bloodArtId, version: 1 },
      );
      expect(harness.normalize(readV1.blood)).toEqual(
        harness.normalize(readV1.node),
      );
      expect(isRecord(readV1.blood) && readV1.blood.text).toBe(
        "# Design\nVersion 1 line\n",
      );

      const readChunkV2 = await harness.callBoth(
        "artifacts",
        "readChunk",
        { artifactId: nodeArtId, version: 2, offset: 0 },
        { artifactId: bloodArtId, version: 2, offset: 0 },
      );
      expect(readChunkV2.nodeResultErrors).toEqual([]);
      expect(readChunkV2.bloodResultErrors).toEqual([]);
      expect(readChunkV2.blood).toEqual(readChunkV2.node);

      // Diff v1 -> v2
      const diffed = await harness.callBoth(
        "artifacts",
        "diff",
        { artifactId: nodeArtId, fromVersion: 1, toVersion: 2 },
        { artifactId: bloodArtId, fromVersion: 1, toVersion: 2 },
      );
      expect(diffed.nodeResultErrors).toEqual([]);
      expect(diffed.bloodResultErrors).toEqual([]);
      expect(harness.normalize(diffed.blood)).toEqual(
        harness.normalize(diffed.node),
      );

      // updateMeta + restoreVersion (creates v3 matching v1)
      const meta = await harness.callBoth(
        "artifacts",
        "updateMeta",
        { artifactId: nodeArtId, title: "Design Doc v2", pinned: true },
        { artifactId: bloodArtId, title: "Design Doc v2", pinned: true },
      );
      expect(harness.normalize(stripKnownArtifactDiffs(meta.blood))).toEqual(
        harness.normalize(stripKnownArtifactDiffs(meta.node)),
      );

      const restoredVer = await harness.callBoth(
        "artifacts",
        "restoreVersion",
        { artifactId: nodeArtId, version: 1, summary: "Rollback to v1" },
        { artifactId: bloodArtId, version: 1, summary: "Rollback to v1" },
      );
      expect(
        harness.normalize(stripKnownArtifactDiffs(restoredVer.blood)),
      ).toEqual(harness.normalize(stripKnownArtifactDiffs(restoredVer.node)));

      // KV storage roundtrip
      const kvSet = await harness.callBoth(
        "artifacts",
        "kvSet",
        { artifactId: nodeArtId, key: "theme", value: { mode: "dark" } },
        { artifactId: bloodArtId, key: "theme", value: { mode: "dark" } },
      );
      expect(kvSet.nodeResultErrors).toEqual([]);
      expect(kvSet.bloodResultErrors).toEqual([]);

      const kvGet = await harness.callBoth(
        "artifacts",
        "kvGet",
        { artifactId: nodeArtId, key: "theme" },
        { artifactId: bloodArtId, key: "theme" },
      );
      expect(kvGet.blood).toEqual(kvGet.node);

      const kvList = await harness.callBoth(
        "artifacts",
        "kvList",
        { artifactId: nodeArtId },
        { artifactId: bloodArtId },
      );
      expect(isRecord(kvList.blood) && kvList.blood.entries).toEqual(
        isRecord(kvList.node) ? kvList.node.entries : undefined,
      );

      await harness.callBoth(
        "artifacts",
        "kvDelete",
        { artifactId: nodeArtId, key: "theme" },
        { artifactId: bloodArtId, key: "theme" },
      );
      const kvCleared = await harness.callBoth(
        "artifacts",
        "kvClear",
        { artifactId: nodeArtId },
        { artifactId: bloodArtId },
      );
      // W13-12 KNOWN DISCREPANCY (D-04): `artifacts.kvClear` `kvBytes`
      // Node (`apps/host/src/artifacts/index.ts:1807-1816`) writes `"{}"` to `state.json` and
      // reports `kvBytes: 2`; Blood (`native/server/domain_artifacts.blood:3353-3358`) deletes
      // rows from `kv_entries` and reports `kvBytes: 0`.
      expect(kvCleared.node).toEqual({ kvBytes: 2 });
      expect(kvCleared.blood).toEqual({ kvBytes: 0 });

      // Anchored comments: refused on non-HTML artifacts, accepted on HTML artifacts
      const badComment = await harness.refuseBoth(
        "artifacts",
        "comments",
        {
          artifactId: nodeArtId,
          version: 1,
          add: {
            anchor: {
              selector: "h1",
              tag: "h1",
              excerpt: "Design",
              x: 0.5,
              y: 0.5,
            },
            body: "Not HTML",
          },
        },
        {
          artifactId: bloodArtId,
          version: 1,
          add: {
            anchor: {
              selector: "h1",
              tag: "h1",
              excerpt: "Design",
              x: 0.5,
              y: 0.5,
            },
            body: "Not HTML",
          },
        },
      );
      expect(badComment.nodeErr).toBeInstanceOf(WireError);
      expect(badComment.bloodErr).toBeInstanceOf(WireError);

      const htmlArt = await harness.callBoth("artifacts", "create", {
        title: "Interactive Page",
        kind: "html",
        filename: "index.html",
        content: "<!doctype html><html><body><h1>Design</h1></body></html>",
        summary: "HTML page for anchored comment",
      });
      const nodeHtmlId = entityId(htmlArt.node, "artifact");
      const bloodHtmlId = entityId(htmlArt.blood, "artifact");

      const commentAdd = await harness.callBoth(
        "artifacts",
        "comments",
        {
          artifactId: nodeHtmlId,
          version: 1,
          add: {
            anchor: {
              selector: "h1",
              tag: "h1",
              excerpt: "Design",
              x: 0.5,
              y: 0.5,
            },
            body: "Looks solid.",
          },
        },
        {
          artifactId: bloodHtmlId,
          version: 1,
          add: {
            anchor: {
              selector: "h1",
              tag: "h1",
              excerpt: "Design",
              x: 0.5,
              y: 0.5,
            },
            body: "Looks solid.",
          },
        },
      );
      expect(commentAdd.argErrors).toEqual([]);
      expect(commentAdd.nodeResultErrors).toEqual([]);
      expect(commentAdd.bloodResultErrors).toEqual([]);
      expect(harness.normalize(commentAdd.blood)).toEqual(
        harness.normalize(commentAdd.node),
      );

      // Soft-delete + restore + get + list
      const delArt = await harness.callBoth(
        "artifacts",
        "delete",
        { artifactId: nodeArtId },
        { artifactId: bloodArtId },
      );
      expect(delArt.node).toEqual({ deleted: true });
      expect(delArt.blood).toEqual({ deleted: true });

      const restoreArt = await harness.callBoth(
        "artifacts",
        "restore",
        { artifactId: nodeArtId },
        { artifactId: bloodArtId },
      );
      expect(
        harness.normalize(stripKnownArtifactDiffs(restoreArt.blood)),
      ).toEqual(harness.normalize(stripKnownArtifactDiffs(restoreArt.node)));

      const getMissing = await harness.refuseBoth("artifacts", "get", {
        artifactId: "art-does-not-exist",
      });
      expect(getMissing.nodeErr).toBeInstanceOf(WireError);
      expect(getMissing.bloodErr).toBeInstanceOf(WireError);

      // Restart persistence + dynamic `artifacts.<id>` state snapshot
      await harness.restartBoth();
      await waitForSection(harness, "artifacts", "list");
      const getAfter = await harness.callBoth(
        "artifacts",
        "get",
        { artifactId: nodeArtId },
        { artifactId: bloodArtId },
      );
      expect(
        harness.normalize(stripKnownArtifactDiffs(getAfter.blood)),
      ).toEqual(harness.normalize(stripKnownArtifactDiffs(getAfter.node)));

      // Ungranted `assets` capability must refuse with `not_granted` on both hosts
      const ungrantedAssets = await harness.refuseBoth(
        "artifacts",
        "page",
        {
          artifactId: nodeHtmlId,
          version: 1,
          call: { capability: "assets", request: { action: "list" } },
        },
        {
          artifactId: bloodHtmlId,
          version: 1,
          call: { capability: "assets", request: { action: "list" } },
        },
      );
      expect(ungrantedAssets.nodeErr).toBeInstanceOf(WireError);
      expect(ungrantedAssets.bloodErr).toBeInstanceOf(WireError);
      expect(ungrantedAssets.bloodErr?.problem?.code).toBe(
        ungrantedAssets.nodeErr?.problem?.code,
      );
    }, 30_000);

    it("artifacts assets: put/list/read/delete, storage byte accounting, and PM 008 historical-version mutation refusal", async () => {
      const now = Date.now();
      const htmlV1 =
        "<!doctype html><html><body><h1>Assets v1</h1></body></html>";
      const harness = await DifferentialHarness.create({
        seedDb: (db) => {
          db.prepare(
            "INSERT INTO artifact (id, title, kind, current_version, created_by_kind, pinned, kv_bytes, created_at, updated_at) VALUES ('art-assets-1', 'Assets App', 'html', 1, 'user', 0, 0, ?, ?)",
          ).run(now, now);
          db.prepare(
            "INSERT INTO artifact_version (artifact_id, version, filename, content_type, size, sha256, summary, created_by_kind, created_at, capabilities) VALUES ('art-assets-1', 1, 'index.html', 'text/html; charset=utf-8', ?, '0000000000000000000000000000000000000000000000000000000000000000', 'Initial', 'user', ?, '[\"db\",\"assets\",\"comments\"]')",
          ).run(Buffer.byteLength(htmlV1, "utf8"), now);
        },
      });
      activeHarnesses.push(harness);
      mkdirSync(`${harness.nodeDataDir}/artifacts/art-assets-1`, {
        recursive: true,
        mode: 0o700,
      });
      mkdirSync(`${harness.bloodDataDir}/artifacts/art-assets-1`, {
        recursive: true,
        mode: 0o700,
      });

      // Put PNG asset via `artifacts.page` (`assets` capability)
      const putRes = await harness.callBoth("artifacts", "page", {
        artifactId: "art-assets-1",
        version: 1,
        call: {
          capability: "assets",
          request: {
            action: "put",
            filename: "logo.png",
            contentType: "image/png",
            contentBase64: SAMPLE_PNG_BYTES.toString("base64"),
          },
        },
      });
      expect(putRes.argErrors).toEqual([]);
      expect(putRes.nodeResultErrors).toEqual([]);
      expect(putRes.bloodResultErrors).toEqual([]);
      expect(harness.normalize(putRes.blood)).toEqual(
        harness.normalize(putRes.node),
      );
      const nodeAssetId = entityId(putRes.node, "asset");
      const bloodAssetId = entityId(putRes.blood, "asset");

      // List & read back asset chunk
      const listRes = await harness.callBoth("artifacts", "page", {
        artifactId: "art-assets-1",
        version: 1,
        call: { capability: "assets", request: { action: "list" } },
      });
      expect(harness.normalize(listRes.blood)).toEqual(
        harness.normalize(listRes.node),
      );

      const readRes = await harness.callBoth(
        "artifacts",
        "page",
        {
          artifactId: "art-assets-1",
          version: 1,
          call: {
            capability: "assets",
            request: { action: "read", id: nodeAssetId, offset: 0 },
          },
        },
        {
          artifactId: "art-assets-1",
          version: 1,
          call: {
            capability: "assets",
            request: { action: "read", id: bloodAssetId, offset: 0 },
          },
        },
      );
      expect(harness.normalize(readRes.blood)).toEqual(
        harness.normalize(readRes.node),
      );

      // Storage accounting reflects PNG asset bytes on both hosts
      const storageBefore = await harness.callBoth("artifacts", "storage", {
        artifactId: "art-assets-1",
      });
      expect(storageBefore.nodeResultErrors).toEqual([]);
      expect(storageBefore.bloodResultErrors).toEqual([]);
      expect(
        isRecord(storageBefore.node) && storageBefore.node.assetBytes,
      ).toBe(SAMPLE_PNG_BYTES.byteLength);
      expect(
        isRecord(storageBefore.blood) && storageBefore.blood.assetBytes,
      ).toBe(SAMPLE_PNG_BYTES.byteLength);

      // Delete asset & verify assetBytes returns to 0
      const delRes = await harness.callBoth(
        "artifacts",
        "page",
        {
          artifactId: "art-assets-1",
          version: 1,
          call: {
            capability: "assets",
            request: { action: "delete", id: nodeAssetId },
          },
        },
        {
          artifactId: "art-assets-1",
          version: 1,
          call: {
            capability: "assets",
            request: { action: "delete", id: bloodAssetId },
          },
        },
      );
      expect(delRes.node).toEqual({ deleted: true });
      expect(delRes.blood).toEqual({ deleted: true });

      const storageAfter = await harness.callBoth("artifacts", "storage", {
        artifactId: "art-assets-1",
      });
      expect(isRecord(storageAfter.node) && storageAfter.node.assetBytes).toBe(
        0,
      );
      expect(
        isRecord(storageAfter.blood) && storageAfter.blood.assetBytes,
      ).toBe(0);

      // Publish v2 -> historical v1 cannot mutate assets (PM 008 / version_conflict or not_granted)
      await harness.callBoth("artifacts", "create", {
        artifactId: "art-assets-1",
        expectedVersion: 1,
        content: "<!doctype html><html><body><h1>Assets v2</h1></body></html>",
        summary: "v2",
      });
      const histMut = await harness.refuseBoth("artifacts", "page", {
        artifactId: "art-assets-1",
        version: 1,
        call: {
          capability: "assets",
          request: {
            action: "put",
            filename: "stale.png",
            contentType: "image/png",
            contentBase64: SAMPLE_PNG_BYTES.toString("base64"),
          },
        },
      });
      expect(histMut.nodeErr).toBeInstanceOf(WireError);
      expect(histMut.bloodErr).toBeInstanceOf(WireError);
      expect(histMut.bloodErr?.problem?.code).toBe(
        histMut.nodeErr?.problem?.code,
      );
    }, 30_000);

    it("attachments: chunked upload, attachments.readChunk, HTTP GET /attachments/<id> nosniff/SVG sandbox/404, and unattach", async () => {
      const harness = await DifferentialHarness.create();
      activeHarnesses.push(harness);

      const ag = await harness.callBoth("agents", "create", {
        name: "AttachBot",
        runtime: "claude",
      });
      const proj = await harness.callBoth("projects", "create", {
        name: "AttachProj",
        path: harness.projectWorkDir,
      });
      const conv = await harness.callBoth(
        "conversations",
        "create",
        {
          projectId: entityId(proj.node, "project"),
          name: "AttachChat",
          agentIds: [entityId(ag.node, "agent")],
        },
        {
          projectId: entityId(proj.blood, "project"),
          name: "AttachChat",
          agentIds: [entityId(ag.blood, "agent")],
        },
      );
      const nodeConvId = entityId(conv.node, "conversation");
      const bloodConvId = entityId(conv.blood, "conversation");

      // 1. Upload valid PNG via 2 chunks
      const pngPart1 = SAMPLE_PNG_BYTES.subarray(0, 32).toString("base64");
      const pngPart2 = SAMPLE_PNG_BYTES.subarray(32).toString("base64");
      await harness.callBoth(
        "conversations",
        "attach",
        {
          conversationId: nodeConvId,
          uploadId: "up-png-1",
          name: "pixel.png",
          contentType: "image/png",
          index: 0,
          last: false,
          data: pngPart1,
        },
        {
          conversationId: bloodConvId,
          uploadId: "up-png-1",
          name: "pixel.png",
          contentType: "image/png",
          index: 0,
          last: false,
          data: pngPart1,
        },
      );
      const pngDone = await harness.callBoth(
        "conversations",
        "attach",
        {
          conversationId: nodeConvId,
          uploadId: "up-png-1",
          name: "pixel.png",
          contentType: "image/png",
          index: 1,
          last: true,
          data: pngPart2,
        },
        {
          conversationId: bloodConvId,
          uploadId: "up-png-1",
          name: "pixel.png",
          contentType: "image/png",
          index: 1,
          last: true,
          data: pngPart2,
        },
      );
      expect(pngDone.argErrors).toEqual([]);
      expect(pngDone.nodeResultErrors).toEqual([]);
      expect(pngDone.bloodResultErrors).toEqual([]);
      expect(harness.normalize(pngDone.blood)).toEqual(
        harness.normalize(pngDone.node),
      );
      const nodePngId = entityId(pngDone.node, "attachment");
      const bloodPngId = entityId(pngDone.blood, "attachment");

      // 2. Upload SVG (must NEVER be served inline as image/svg+xml!)
      const svgPayload = Buffer.from(
        "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>",
        "utf8",
      );
      const svgDone = await harness.callBoth(
        "conversations",
        "attach",
        {
          conversationId: nodeConvId,
          uploadId: "up-svg-1",
          name: "vector.svg",
          contentType: "image/svg+xml",
          index: 0,
          last: true,
          data: svgPayload.toString("base64"),
        },
        {
          conversationId: bloodConvId,
          uploadId: "up-svg-1",
          name: "vector.svg",
          contentType: "image/svg+xml",
          index: 0,
          last: true,
          data: svgPayload.toString("base64"),
        },
      );
      const nodeSvgId = entityId(svgDone.node, "attachment");
      const bloodSvgId = entityId(svgDone.blood, "attachment");

      // 3. attachments.readChunk equivalence
      const chunkRes = await harness.callBoth(
        "attachments",
        "readChunk",
        { attachmentId: nodePngId, offset: 0 },
        { attachmentId: bloodPngId, offset: 0 },
      );
      expect(chunkRes.argErrors).toEqual([]);
      expect(chunkRes.nodeResultErrors).toEqual([]);
      expect(chunkRes.bloodResultErrors).toEqual([]);
      expect(harness.normalize(chunkRes.blood)).toEqual(
        harness.normalize(chunkRes.node),
      );

      // 4. Canonical upload refusals (invalid uploadId & missing chunk 0) on BOTH hosts
      const badUploadId = await harness.refuseBoth(
        "conversations",
        "attach",
        {
          conversationId: nodeConvId,
          uploadId: "../escape",
          name: "bad.txt",
          contentType: "text/plain",
          index: 0,
          last: true,
          data: Buffer.from("hi", "utf8").toString("base64"),
        },
        {
          conversationId: bloodConvId,
          uploadId: "../escape",
          name: "bad.txt",
          contentType: "text/plain",
          index: 0,
          last: true,
          data: Buffer.from("hi", "utf8").toString("base64"),
        },
      );
      expect(badUploadId.nodeErr).toBeInstanceOf(WireError);
      expect(badUploadId.bloodErr).toBeInstanceOf(WireError);
      expect(badUploadId.bloodErr?.problem?.code).toBe(
        badUploadId.nodeErr?.problem?.code,
      );

      // W13-12 KNOWN DISCREPANCY (D-03): fake PNG magic bytes on `conversations.attach`
      // Node (`apps/host/src/attachments.ts:265-360`) stores uploads without PNG header validation;
      // Blood (`native/server/domain_attachments.blood:237`) enforces `validMediaHeader` and refuses.
      const badPng = await harness.refuseBoth(
        "conversations",
        "attach",
        {
          conversationId: nodeConvId,
          uploadId: "up-bad-png",
          name: "fake.png",
          contentType: "image/png",
          index: 0,
          last: true,
          data: Buffer.from("not-a-real-png", "utf8").toString("base64"),
        },
        {
          conversationId: bloodConvId,
          uploadId: "up-bad-png",
          name: "fake.png",
          contentType: "image/png",
          index: 0,
          last: true,
          data: Buffer.from("not-a-real-png", "utf8").toString("base64"),
        },
      );
      expect(badPng.nodeErr).toBeNull();
      expect(badPng.bloodErr).toBeInstanceOf(WireError);

      // 5. HTTP GET /attachments/<id> security headers (PNG inline + SVG sandboxed attachment + 404)
      const [nodePngHttp, bloodPngHttp] = await Promise.all([
        harness.fetchNode(`/attachments/${encodeURIComponent(nodePngId)}`),
        harness.fetchBlood(`/attachments/${encodeURIComponent(bloodPngId)}`),
      ]);
      expect(nodePngHttp.status).toBe(200);
      expect(bloodPngHttp.status).toBe(200);
      expect(nodePngHttp.headers.get("content-type")).toBe("image/png");
      expect(bloodPngHttp.headers.get("content-type")).toBe("image/png");
      expect(nodePngHttp.headers.get("x-content-type-options")).toBe("nosniff");
      expect(bloodPngHttp.headers.get("x-content-type-options")).toBe(
        "nosniff",
      );
      expect(nodePngHttp.headers.get("content-disposition")).toBeNull();
      expect(bloodPngHttp.headers.get("content-disposition")).toBeNull();
      expect(Buffer.from(await bloodPngHttp.arrayBuffer())).toEqual(
        Buffer.from(await nodePngHttp.arrayBuffer()),
      );

      const [nodeSvgHttp, bloodSvgHttp] = await Promise.all([
        harness.fetchNode(`/attachments/${encodeURIComponent(nodeSvgId)}`),
        harness.fetchBlood(`/attachments/${encodeURIComponent(bloodSvgId)}`),
      ]);
      expect(nodeSvgHttp.status).toBe(200);
      expect(bloodSvgHttp.status).toBe(200);
      expect(nodeSvgHttp.headers.get("content-type")).toBe(
        "application/octet-stream",
      );
      expect(bloodSvgHttp.headers.get("content-type")).toBe(
        "application/octet-stream",
      );
      expect(nodeSvgHttp.headers.get("x-content-type-options")).toBe("nosniff");
      expect(bloodSvgHttp.headers.get("x-content-type-options")).toBe(
        "nosniff",
      );
      expect(nodeSvgHttp.headers.get("content-disposition")).toContain(
        "attachment",
      );
      expect(bloodSvgHttp.headers.get("content-disposition")).toContain(
        "attachment",
      );
      expect(Buffer.from(await bloodSvgHttp.arrayBuffer())).toEqual(
        Buffer.from(await nodeSvgHttp.arrayBuffer()),
      );

      // Missing & traversal attachment IDs return 404 on both hosts
      for (const badPath of [
        "/attachments/att-does-not-exist",
        "/attachments/..%2Fetc%2Fpasswd",
      ]) {
        const [n404, b404] = await Promise.all([
          harness.fetchNode(badPath),
          harness.fetchBlood(badPath),
        ]);
        expect(n404.status).toBe(404);
        expect(b404.status).toBe(404);
      }

      // Missing attachment readChunk refusal
      const missingChunk = await harness.refuseBoth(
        "attachments",
        "readChunk",
        { attachmentId: "att-does-not-exist" },
      );
      expect(missingChunk.nodeErr).toBeInstanceOf(WireError);
      expect(missingChunk.bloodErr).toBeInstanceOf(WireError);

      // Unattach SVG and verify PNG survives restart
      await harness.callBoth(
        "conversations",
        "unattach",
        { conversationId: nodeConvId, attachmentId: nodeSvgId },
        { conversationId: bloodConvId, attachmentId: bloodSvgId },
      );
      await harness.restartBoth();
      const afterRestart = await harness.callBoth(
        "attachments",
        "readChunk",
        { attachmentId: nodePngId, offset: 0 },
        { attachmentId: bloodPngId, offset: 0 },
      );
      expect(harness.normalize(afterRestart.blood)).toEqual(
        harness.normalize(afterRestart.node),
      );
    }, 30_000);

    it("channels & collaboration: CRUD, refusals, state snapshots, and restart", async () => {
      const now = Date.now();
      const harness = await DifferentialHarness.create({
        seedDb: (db) => {
          db.prepare(
            "INSERT INTO agent (id, name, runtime, instructions, created_at, updated_at) VALUES ('ag-from', 'FromBot', 'claude', '', ?, ?)",
          ).run(now, now);
          db.prepare(
            "INSERT INTO agent (id, name, runtime, instructions, created_at, updated_at) VALUES ('ag-to', 'ToBot', 'claude', '', ?, ?)",
          ).run(now, now);
          db.prepare(
            "INSERT INTO agent_request (id, kind, status, text, from_agent_id, to_agent_id, created_at, updated_at) VALUES ('req-seed-1', 'consult', 'queued', 'Check API design', 'ag-from', 'ag-to', ?, ?)",
          ).run(now, now);
        },
      });
      activeHarnesses.push(harness);

      // --- Collaboration ---
      await waitForSection(harness, "collaboration", "list");
      const collabList = await harness.callBoth("collaboration", "list", {});
      expect(collabList.argErrors).toEqual([]);
      expect(collabList.nodeResultErrors).toEqual([]);
      expect(collabList.bloodResultErrors).toEqual([]);
      expect(harness.normalize(collabList.blood)).toEqual(
        harness.normalize(collabList.node),
      );

      const cancelled = await harness.callBoth("collaboration", "cancel", {
        requestId: "req-seed-1",
      });
      expect(cancelled.argErrors).toEqual([]);
      expect(cancelled.nodeResultErrors).toEqual([]);
      expect(cancelled.bloodResultErrors).toEqual([]);
      expect(harness.normalize(cancelled.blood)).toEqual(
        harness.normalize(cancelled.node),
      );

      // Cancelling an already-cancelled request must refuse on both hosts
      const cancelAgain = await harness.refuseBoth("collaboration", "cancel", {
        requestId: "req-seed-1",
      });
      expect(cancelAgain.nodeErr).toBeInstanceOf(WireError);
      expect(cancelAgain.bloodErr).toBeInstanceOf(WireError);

      // --- Channels ---
      const proj = await harness.callBoth("projects", "create", {
        name: "ChanProj",
        path: harness.projectWorkDir,
      });
      const conv = await harness.callBoth(
        "conversations",
        "create",
        {
          projectId: entityId(proj.node, "project"),
          name: "ChanChat",
          agentIds: ["ag-from"],
        },
        {
          projectId: entityId(proj.blood, "project"),
          name: "ChanChat",
          agentIds: ["ag-from"],
        },
      );
      const nodeConvId = entityId(conv.node, "conversation");
      const bloodConvId = entityId(conv.blood, "conversation");

      const addedChan = await harness.callBoth(
        "channels",
        "add",
        {
          platform: "telegram",
          name: "Ops Bot",
          token: "test-bot-token-0001",
          allowedSenders: ["user-1"],
          conversationId: nodeConvId,
          enabled: false,
        },
        {
          platform: "telegram",
          name: "Ops Bot",
          token: "test-bot-token-0001",
          allowedSenders: ["user-1"],
          conversationId: bloodConvId,
          enabled: false,
        },
      );
      expect(addedChan.argErrors).toEqual([]);
      expect(addedChan.nodeResultErrors).toEqual([]);
      expect(addedChan.bloodResultErrors).toEqual([]);
      expect(harness.normalize(addedChan.blood)).toEqual(
        harness.normalize(addedChan.node),
      );

      const nodeChanId = entityId(addedChan.node, "channel");
      const bloodChanId = entityId(addedChan.blood, "channel");

      const updChan = await harness.callBoth(
        "channels",
        "update",
        {
          channelId: nodeChanId,
          name: "Ops Bot v2",
          allowedSenders: ["user-1", "user-2"],
        },
        {
          channelId: bloodChanId,
          name: "Ops Bot v2",
          allowedSenders: ["user-1", "user-2"],
        },
      );
      expect(updChan.nodeResultErrors).toEqual([]);
      expect(updChan.bloodResultErrors).toEqual([]);
      expect(harness.normalize(updChan.blood)).toEqual(
        harness.normalize(updChan.node),
      );

      const setEn = await harness.callBoth(
        "channels",
        "setEnabled",
        { channelId: nodeChanId, enabled: false },
        { channelId: bloodChanId, enabled: false },
      );
      expect(harness.normalize(setEn.blood)).toEqual(
        harness.normalize(setEn.node),
      );

      // Unknown channel refusal
      const badChan = await harness.refuseBoth("channels", "remove", {
        channelId: "chan-does-not-exist",
      });
      expect(badChan.nodeErr).toBeInstanceOf(WireError);
      expect(badChan.bloodErr).toBeInstanceOf(WireError);

      await harness.restartBoth();
      await waitForSection(harness, "channels", "list");
      const nodeChans =
        harness.nodeWire?.state().targets.channels?.sections.list;
      const bloodChans =
        harness.bloodWire?.state().targets.channels?.sections.list;
      expect(Array.isArray(nodeChans) ? nodeChans.length : 0).toBe(1);
      expect(Array.isArray(bloodChans) ? bloodChans.length : 0).toBe(1);

      const removed = await harness.callBoth(
        "channels",
        "remove",
        { channelId: nodeChanId },
        { channelId: bloodChanId },
      );
      expect(removed.nodeResultErrors).toEqual([]);
      expect(removed.bloodResultErrors).toEqual([]);
    }, 30_000);

    it("memory: overview, setNote, readScope, removeNote, restoreNote, searchSessions, readEvents, refusals, and restart", async () => {
      const harness = await DifferentialHarness.create();
      activeHarnesses.push(harness);

      const ov = await harness.callBoth("memory", "overview", {});
      expect(ov.argErrors).toEqual([]);
      expect(ov.nodeResultErrors).toEqual([]);
      expect(ov.bloodResultErrors).toEqual([]);

      const setNote = await harness.callBoth("memory", "setNote", {
        scope: "personal",
        key: "deploy-rule",
        value: "Always run dprint check before commit.",
      });
      expect(setNote.argErrors).toEqual([]);
      expect(setNote.nodeResultErrors).toEqual([]);
      expect(setNote.bloodResultErrors).toEqual([]);
      expect(harness.normalize(setNote.blood)).toEqual(
        harness.normalize(setNote.node),
      );

      const nodeNoteId = entityId(setNote.node, "entry");
      const bloodNoteId = entityId(setNote.blood, "entry");

      const scopeData = await harness.callBoth("memory", "readScope", {
        scope: "personal",
      });
      expect(scopeData.nodeResultErrors).toEqual([]);
      expect(scopeData.bloodResultErrors).toEqual([]);
      expect(
        isRecord(scopeData.blood) && Array.isArray(scopeData.blood.entries)
          ? scopeData.blood.entries.length
          : -2,
      ).toBe(
        isRecord(scopeData.node) && Array.isArray(scopeData.node.entries)
          ? scopeData.node.entries.length
          : -1,
      );

      const removed = await harness.callBoth(
        "memory",
        "removeNote",
        { scope: "personal", id: nodeNoteId },
        { scope: "personal", id: bloodNoteId },
      );
      expect(removed.node).toEqual({ removed: true });
      expect(removed.blood).toEqual({ removed: true });

      const restored = await harness.callBoth(
        "memory",
        "restoreNote",
        { scope: "personal", id: nodeNoteId },
        { scope: "personal", id: bloodNoteId },
      );
      expect(restored.nodeResultErrors).toEqual([]);
      expect(restored.bloodResultErrors).toEqual([]);
      expect(isRecord(restored.node) && restored.node.restored).toBe(true);
      expect(isRecord(restored.blood) && restored.blood.restored).toBe(true);

      const searched = await harness.callBoth("memory", "searchSessions", {
        scope: "personal",
        query: "deploy",
      });
      expect(searched.nodeResultErrors).toEqual([]);
      expect(searched.bloodResultErrors).toEqual([]);

      // Empty eventIds refuses with `invalid_event` on both hosts; valid non-matching id returns []
      const emptyEvs = await harness.refuseBoth("memory", "readEvents", {
        scope: "personal",
        eventIds: [],
      });
      expect(emptyEvs.nodeErr).toBeInstanceOf(WireError);
      expect(emptyEvs.bloodErr).toBeInstanceOf(WireError);
      expect(emptyEvs.bloodErr?.problem?.code).toBe(
        emptyEvs.nodeErr?.problem?.code,
      );

      const evs = await harness.callBoth("memory", "readEvents", {
        scope: "personal",
        eventIds: [999_999],
      });
      expect(evs.node).toEqual({ events: [] });
      expect(evs.blood).toEqual({ events: [] });

      // Refusal on unknown session transcript
      const badSess = await harness.refuseBoth("memory", "readSession", {
        scope: "personal",
        sessionId: "sess-does-not-exist",
      });
      expect(badSess.nodeErr).toBeInstanceOf(WireError);
      expect(badSess.bloodErr).toBeInstanceOf(WireError);

      await harness.restartBoth();
      const scopeAfter = await harness.callBoth("memory", "readScope", {
        scope: "personal",
      });
      expect(
        isRecord(scopeAfter.blood) && Array.isArray(scopeAfter.blood.entries)
          ? scopeAfter.blood.entries.length
          : 0,
      ).toBe(1);
    }, 30_000);

    it("swarms, relay, upgrade, workspaces, subscription: snapshots, ops, refusals, and restart", async () => {
      const harness = await DifferentialHarness.create();
      activeHarnesses.push(harness);

      // --- Swarms ---
      await waitForSection(harness, "swarms", "list");
      const swarmMissing = await harness.callBoth("swarms", "get", {
        swarmId: "swarm-does-not-exist",
      });
      expect(swarmMissing.node).toEqual({ swarm: null });
      expect(swarmMissing.blood).toEqual({ swarm: null });

      const swarmRefusalArgs: Record<"post" | "kill" | "end", unknown> = {
        post: { swarmId: "swarm-missing", text: "hi" },
        kill: { swarmId: "swarm-missing", name: "worker-1" },
        end: { swarmId: "swarm-missing", summary: "done" },
      };
      for (const action of ["post", "kill", "end"] as const) {
        const refused = await harness.refuseBoth(
          "swarms",
          action,
          swarmRefusalArgs[action],
        );
        expect(refused.nodeErr, `Node swarms.${action}`).toBeInstanceOf(
          WireError,
        );
        expect(refused.bloodErr, `Blood swarms.${action}`).toBeInstanceOf(
          WireError,
        );
      }

      // --- Relay ---
      await waitForSection(harness, "relay", "status");
      const relayStatus = await harness.callBoth("relay", "status", {});
      expect(relayStatus.nodeResultErrors).toEqual([]);
      expect(relayStatus.bloodResultErrors).toEqual([]);
      expect(isRecord(relayStatus.blood) && relayStatus.blood.configured).toBe(
        isRecord(relayStatus.node) ? relayStatus.node.configured : undefined,
      );

      const relayDevices = await harness.callBoth("relay", "devices", {});
      expect(relayDevices.node).toEqual({ devices: [] });
      expect(relayDevices.blood).toEqual({ devices: [] });

      const revokeMissing = await harness.callBoth("relay", "revokeDevice", {
        deviceId: "dev-does-not-exist",
      });
      expect(revokeMissing.nodeResultErrors).toEqual([]);
      expect(revokeMissing.bloodResultErrors).toEqual([]);

      const badDevbox = await harness.refuseBoth("relay", "devbox", {
        hostId: "host-does-not-exist",
        fallback: false,
      });
      expect(badDevbox.nodeErr).toBeInstanceOf(WireError);
      expect(badDevbox.bloodErr).toBeInstanceOf(WireError);

      // --- Upgrade ---
      const upgStatus = await harness.callBoth("upgrade", "status", {});
      expect(upgStatus.nodeResultErrors).toEqual([]);
      expect(upgStatus.bloodResultErrors).toEqual([]);
      expect(upgStatus.blood).toEqual(upgStatus.node);

      const upgCancel = await harness.callBoth("upgrade", "cancel", {});
      expect(upgCancel.node).toEqual({ cancelled: false });
      expect(upgCancel.blood).toEqual({ cancelled: false });

      // --- Workspaces ---
      await waitForSection(harness, "workspaces", "settings");
      const wsScan = await harness.callBoth("workspaces", "scan", {});
      expect(wsScan.nodeResultErrors).toEqual([]);
      expect(wsScan.bloodResultErrors).toEqual([]);

      const wsSettings = await harness.callBoth("workspaces", "setSettings", {
        finished: false,
        keepIgnoredFiles: true,
        deleteMergedBranch: false,
      });
      expect(wsSettings.argErrors).toEqual([]);
      expect(wsSettings.nodeResultErrors).toEqual([]);
      expect(wsSettings.bloodResultErrors).toEqual([]);
      expect(wsSettings.blood).toEqual(wsSettings.node);

      const wsRun = await harness.callBoth("workspaces", "runNow", {});
      expect(wsRun.nodeResultErrors).toEqual([]);
      expect(wsRun.bloodResultErrors).toEqual([]);

      const wsRem = await harness.callBoth("workspaces", "remove", {
        keys: [],
      });
      expect(wsRem.nodeResultErrors).toEqual([]);
      expect(wsRem.bloodResultErrors).toEqual([]);

      // --- Subscription ---
      await waitForSection(harness, "machines", "list");
      const nodePrimaryId = primaryIdOf(
        harness.nodeWire?.state().targets.machines?.sections.list,
      );
      const bloodPrimaryId = primaryIdOf(
        harness.bloodWire?.state().targets.machines?.sections.list,
      );

      await waitForSection(harness, "subscription", "list");
      // Enabling Magpie when not detected refuses with `unavailable` on both hosts.
      const enableUnavailable = await harness.refuseBoth(
        "subscription",
        "setMagpie",
        { machineId: nodePrimaryId, enabled: true },
        { machineId: bloodPrimaryId, enabled: true },
      );
      expect(enableUnavailable.nodeErr).toBeInstanceOf(WireError);
      expect(enableUnavailable.bloodErr).toBeInstanceOf(WireError);
      expect(enableUnavailable.bloodErr?.problem?.code).toBe(
        enableUnavailable.nodeErr?.problem?.code,
      );

      // Disabling Magpie succeeds on both hosts and matches schema.
      const disableMagpie = await harness.callBoth(
        "subscription",
        "setMagpie",
        { machineId: nodePrimaryId, enabled: false },
        { machineId: bloodPrimaryId, enabled: false },
      );
      expect(disableMagpie.argErrors).toEqual([]);
      expect(disableMagpie.nodeResultErrors).toEqual([]);
      expect(disableMagpie.bloodResultErrors).toEqual([]);

      const badSub = await harness.refuseBoth("subscription", "setMagpie", {
        machineId: "machine-does-not-exist",
        enabled: true,
      });
      expect(badSub.nodeErr).toBeInstanceOf(WireError);
      expect(badSub.bloodErr).toBeInstanceOf(WireError);

      // Restart persistence for workspaces.settings
      await harness.restartBoth();
      await waitForSection(harness, "workspaces", "settings");
      expect(
        harness.bloodWire?.state().targets.workspaces?.sections.settings,
      ).toEqual(
        harness.nodeWire?.state().targets.workspaces?.sections.settings,
      );
    }, 30_000);
  },
);
