import {
  ARTIFACT_CHUNK_BYTES,
  MAX_TEXT_ARTIFACT_BYTES,
  type ArtifactActor,
} from "@yuki/client-contracts";
import {
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Artifacts } from "../src/artifacts";
import { resourceChunk } from "../src/artifacts/preview";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { Store } from "@yuki/host-core/store";

const fs = vi.hoisted(() => ({ allowLinks: true, bytesRead: 0 }));
vi.mock("@yuki/reposcan/workspace-artifact", async (original) => {
  const api =
    await original<typeof import("@yuki/reposcan/workspace-artifact")>();
  return {
    ...api,
    async readWorkspaceArtifactLocal(
      ...args: Parameters<typeof api.readWorkspaceArtifactLocal>
    ) {
      const result = await api.readWorkspaceArtifactLocal(...args);
      fs.bytesRead += result.bytes.length;
      return result;
    },
    async pullWorkspaceArtifactChunk(
      ...args: Parameters<typeof api.pullWorkspaceArtifactChunk>
    ) {
      const result = await api.pullWorkspaceArtifactChunk(...args);
      fs.bytesRead += result.nextOffset - result.offset;
      return result;
    },
  };
});
vi.mock("node:fs/promises", async (original) => {
  const api = await original<typeof import("node:fs/promises")>();
  return {
    ...api,
    async link(...args: Parameters<typeof api.link>) {
      if (!fs.allowLinks) {
        throw Object.assign(new Error("no links"), { code: "EPERM" });
      }
      await api.link(...args);
    },
  };
});

const actor: ArtifactActor = { kind: "user", agentId: null };
const entry = {
  title: "Demo",
  kind: "html" as const,
  actor,
  bytes: Buffer.from("<p>one</p>"),
};
let root: string;
let store: Store;
let art: Artifacts;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "yuki-packages-"));
  const db = openDatabase(join(root, "host.db"));
  applyMigrations(
    db,
    loadMigrations(
      fileURLToPath(new URL("../src/migrations/", import.meta.url)),
    ),
  );
  store = new Store(db);
  art = new Artifacts(store, { dir: join(root, "artifacts") });
});
afterEach(() => {
  fs.allowLinks = true;
  store.db.close();
  rmSync(root, { recursive: true, force: true });
});

it("publishes file-only changes even when the HTML entry has not changed", async () => {
  const v1 = await art.write({
    ...entry,
    filename: "index.html",
    files: [{ path: "src/a.js", content: "a" }],
  });
  const artifactId = v1.artifact.id;
  const request = {
    actor,
    artifactId,
    bytes: entry.bytes,
    files: [{ path: "src/a.js", content: "b" }],
  };
  const v2 = await art.write(request);
  expect(v2.version.version).toBe(2);
  expect((await art.readSource(artifactId, 1, "src/a.js")).text).toBe("a");
  expect((await art.readSource(artifactId, 2, "src/a.js")).text).toBe("b");
  expect((await art.write(request)).unchanged).toBe(true);
  expect(
    (
      await art.write({
        actor,
        artifactId,
        capabilities: ["assets", "db", "assets"],
      })
    ).version.version,
  ).toBe(3);
  expect(
    (await art.write({ actor, artifactId, capabilities: ["db", "assets"] }))
      .unchanged,
  ).toBe(true);
});

it("keeps untouched inodes, copies if links are unavailable, and restores the entire selected version", async () => {
  const v1 = await art.write({
    actor,
    title: "Bundle",
    kind: "html",
    capabilities: ["db"],
    files: [
      { path: "index.html", content: "<script src='app.js'></script>" },
      { path: "app.js", content: "app()" },
      { path: "data/1.json", content: "{}" },
    ],
  });
  const artifactId = v1.artifact.id;
  const inode = (version: number) =>
    statSync(join(art.versionDir(artifactId, version), "data/1.json")).ino;
  const v2 = await art.write({
    actor,
    artifactId,
    capabilities: [],
    files: [
      { path: "app.js", delete: true },
      { path: "other.js", content: "ok()" },
    ],
  });
  expect(inode(2)).toBe(inode(1));
  expect(v2.version.files?.map((f) => f.path)).toEqual([
    "data/1.json",
    "other.js",
  ]);
  await expect(art.readPart(artifactId, 2, "app.js")).rejects.toMatchObject({
    problem: { code: "not_found" },
  });
  fs.allowLinks = false;
  const v3 = await art.restoreVersion(artifactId, 1, actor);
  expect(inode(3)).not.toBe(inode(1));
  expect(v3.version.files).toEqual(v1.version.files);
  expect(v3.version.capabilities).toEqual(["db"]);
  expect((await art.readSource(artifactId, 3, "app.js")).text).toBe("app()");
  expect((await art.readText(artifactId, 3)).text).toContain("app.js");
  expect((await art.readPart(artifactId, 3, "data/1.json")).contentType).toBe(
    "application/json",
  );
});

it("serializes concurrent file patches and keeps a rolled-back version out of the directory", async () => {
  const {
    artifact: { id: artifactId },
  } = await art.write({ ...entry, files: [{ path: "foo.css", content: "a" }] });
  const patch = (content: string) =>
    art.write({
      actor,
      artifactId,
      expectedVersion: 1,
      files: [{ path: "foo.css", content }],
    });
  const results = await Promise.allSettled([patch("x"), patch("y")]);
  expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
  expect(results[1]).toMatchObject({
    reason: { problem: { code: "version_conflict" } },
  });
  await expect(
    art.write({
      actor,
      artifactId,
      conversationId: "missing",
      files: [{ path: "new.txt", content: "b" }],
    }),
  ).rejects.toMatchObject({ problem: { code: "not_found" } });
  expect(art.get(artifactId)?.currentVersion).toBe(2);
  expect(readdirSync(art.artifactDir(artifactId))).not.toContain("v3");
  expect(readdirSync(join(root, "artifacts", ".staging"))).toEqual([]);
});

it("wraps JSX and TSX as HTML without losing the component source", async () => {
  for (const filename of ["Demo.tsx", "Demo.jsx"]) {
    const bytes = Buffer.from(
      "export default function App(){return <p>Hello</p>}",
    );
    const {
      artifact: { id },
      version,
    } = await art.write({ ...entry, filename, bytes });
    expect(version.filename).toBe("index.html");
    expect((await art.readText(id)).text).toContain(filename);
    expect((await art.readPart(id, 1, filename)).bytes).toEqual(bytes);
  }
});

it("rejects reserved paths, portable collisions, oversized or malformed changes and revoked paths", async () => {
  const {
    artifact: { id: artifactId },
  } = await art.write({ ...entry, filename: "index.html" });
  for (const path of [
    "/bad",
    "../escape",
    "a/../../b",
    "C:/etc",
    String.raw`a\b`,
    "a//b",
    "a/.hidden",
    "a/trailing.",
    "con.txt",
    "name\u0000",
    "_api/key",
    "_blob/secrets",
    "_libs/t.js",
    "a%2fb",
    "artifacts/_blob/abc",
  ]) {
    await expect(
      art.write({ actor, artifactId, files: [{ path, content: "x" }] }),
    ).rejects.toMatchObject({ problem: { code: "bad_path" } });
  }
  for (const files of [
    [{ path: "index.html", delete: true }],
    [
      { path: "foo", content: "a" },
      { path: "FOO", content: "b" },
    ],
    [
      { path: "foo", content: "a" },
      { path: "foo/x", content: "b" },
    ],
    [{ path: "foo", content: "a", delete: true }],
    [{ path: "bad", contentBase64: "abc!" }],
    [{ path: "a.ts", content: "x".repeat(MAX_TEXT_ARTIFACT_BYTES + 1) }],
    Array.from({ length: 256 }, (_, i) => ({ path: String(i), content: "a" })),
  ]) {
    await expect(art.write({ actor, artifactId, files })).rejects.toThrow();
  }
  const dir = art.versionDir(artifactId, 1);
  writeFileSync(join(dir, "extra.js"), "bad");
  await expect(art.readPart(artifactId, 1, "extra.js")).rejects.toMatchObject({
    problem: { code: "not_found" },
  });
  expect(art.get(artifactId)?.currentVersion).toBe(1);
});

it("reads a multi-chunk companion within two passes including integrity verification", async () => {
  const path = "data/video.mp4";
  const bytes = Buffer.alloc(ARTIFACT_CHUNK_BYTES * 4 + 3, 42);
  bytes.write("end", bytes.length - 3);
  const {
    artifact: { id },
  } = await art.write({
    ...entry,
    files: [{ path, contentBase64: bytes.toString("base64") }],
  });
  fs.bytesRead = 0;
  for (let offset = 0; offset < bytes.length; offset += ARTIFACT_CHUNK_BYTES) {
    const result = await resourceChunk(art, id, 1, path, offset);
    const end = Math.min(offset + ARTIFACT_CHUNK_BYTES, bytes.length);
    expect(result).toMatchObject({
      offset,
      nextOffset: end,
      done: end === bytes.length,
      size: bytes.length,
      contentType: "video/mp4",
      data: bytes.toString("base64", offset, end),
    });
  }
  expect(fs.bytesRead).toBeGreaterThanOrEqual(bytes.length);
  expect(fs.bytesRead).toBeLessThanOrEqual(2 * bytes.length);
  await expect(
    resourceChunk(art, id, 1, path, bytes.length + 1),
  ).rejects.toMatchObject({ problem: { code: "bad_args" } });
});

it("revalidates companion chunks across versions, deletion, file replacement and symlinks", async () => {
  const path = "nested/data.bin";
  const offset = ARTIFACT_CHUNK_BYTES;
  const content = (end: string) =>
    Buffer.concat([Buffer.alloc(offset, 42), Buffer.from(end)]).toString(
      "base64",
    );
  const {
    artifact: { id },
  } = await art.write({
    ...entry,
    files: [{ path, contentBase64: content("one") }],
  });
  const read = (version: number) =>
    resourceChunk(art, id, version, path, offset);
  await resourceChunk(art, id, 1, path, 0);
  await art.write({ actor, artifactId: id, bytes: Buffer.from("changed") });
  // Carrying a hard link may change the original inode's ctime.
  expect((await read(1)).data).toBe(Buffer.from("one").toString("base64"));
  await art.write({
    actor,
    artifactId: id,
    files: [{ path, contentBase64: content("two") }],
  });
  expect((await read(3)).data).toBe(Buffer.from("two").toString("base64"));
  expect((await read(1)).data).toBe(Buffer.from("one").toString("base64"));
  art.softDelete(id);
  await expect(read(1)).rejects.toMatchObject({
    problem: { code: "not_found" },
  });
  art.restore(id);
  const file = join(art.versionDir(id, 1), path);
  writeFileSync(file, Buffer.from(content("bad"), "base64"));
  await expect(read(1)).rejects.toMatchObject({
    problem: { code: "unreadable" },
  });
  writeFileSync(file, Buffer.from(content("one"), "base64"));
  await resourceChunk(art, id, 1, path, 0);
  const external = join(root, "other.bin");
  writeFileSync(external, Buffer.from(content("one"), "base64"));
  rmSync(file);
  symlinkSync(external, file, "file");
  await expect(read(1)).rejects.toMatchObject({
    problem: { code: "unreadable" },
  });
});

it("rejects symlinks when reading and when carrying files into a new snapshot", async () => {
  const {
    artifact: { id: artifactId },
  } = await art.write({ ...entry, files: [{ path: "a.txt", content: "abc" }] });
  const source = join(art.versionDir(artifactId, 1), "a.txt");
  const other = join(root, "outside.txt");
  writeFileSync(other, "abc");
  rmSync(source);
  symlinkSync(other, source, "file");
  await expect(art.readPart(artifactId, 1, "a.txt")).rejects.toThrow();
  await expect(
    art.write({ actor, artifactId, bytes: Buffer.from("next") }),
  ).rejects.toThrow();
  expect(art.get(artifactId)?.currentVersion).toBe(1);
});

async function put(
  artifactId: string,
  contentType: string,
  body: string | Buffer,
): Promise<string> {
  const { asset } = await art.asset(artifactId, {
    action: "put",
    filename: "upload",
    contentType,
    contentBase64: Buffer.from(body).toString("base64"),
  });
  if (!asset) {
    throw new Error("missing asset");
  }
  return asset.id;
}

it("keeps uploaded bytes across versions and scopes reads, lists, deletion and owner lookups", async () => {
  const {
    artifact: { id: artifactId },
  } = await art.write(entry);
  const {
    artifact: { id: other },
  } = await art.write(entry);
  const data = `${"x".repeat(ARTIFACT_CHUNK_BYTES)}end`;
  const id = await put(artifactId, "text/plain", data);
  expect(art.assetOwner(id)).toBe(artifactId);
  await art.write({ actor, artifactId, bytes: Buffer.from("changed") });
  const { chunk } = await art.asset(artifactId, {
    action: "read",
    id,
    offset: ARTIFACT_CHUNK_BYTES,
  });
  expect(chunk).toMatchObject({
    done: true,
    size: data.length,
    data: Buffer.from("end").toString("base64"),
  });
  await expect(art.asset(other, { action: "read", id })).rejects.toMatchObject({
    problem: { code: "not_found" },
  });
  expect(await art.asset(other, { action: "delete", id })).toEqual({
    deleted: false,
  });
  expect(
    (await art.asset(artifactId, { action: "list" })).assets?.map((a) => a.id),
  ).toEqual([id]);
  art.softDelete(artifactId);
  expect(art.assetOwner(id)).toBeUndefined();
  await expect(
    art.asset(artifactId, { action: "read", id }),
  ).rejects.toMatchObject({ problem: { code: "not_found" } });
  art.restore(artifactId);
  expect(await art.asset(artifactId, { action: "delete", id })).toEqual({
    deleted: true,
  });
  expect(art.assetOwner(id)).toBeUndefined();
  expect(readdirSync(join(art.artifactDir(artifactId), "assets"))).toEqual([]);
});

it("rebuilds an inert SVG, keeping local fragments and dropping scripts, animation and external links", async () => {
  const {
    artifact: { id: artifactId },
  } = await art.write(entry);
  const id = await put(
    artifactId,
    "image/svg+xml",
    `<?xml version="1.0"?>
    <svg xmlns="http://www.w3.org/2000/svg" onload="bad()">
      <defs><path id="shape" d="M1 2"/></defs><use xlink:href="#shape"/>
      <script>bad()</script><foreignObject><p>bad</p></foreignObject>
      <style>@import 'https://bad';</style><animate attributeName="href"/>
      <use href="java&#10;script:bad()"/><image href="data:text/html,bad"/>
      <path fill="url(https://bad)" onclick="bad()"/><rect fill="url(#paint)"/>
      <text>A &amp; B</text>
    </svg>`,
  );
  const { chunk } = await art.asset(artifactId, { action: "read", id });
  const text = Buffer.from(chunk?.data ?? "", "base64").toString("utf8");
  expect(text).toContain('href="#shape"');
  expect(text).toContain('fill="url(#paint)"');
  expect(text).toContain("A &amp; B");
  expect(text).not.toMatch(
    /bad|script|onload|animate|foreignObject|onclick|https:|data:/iu,
  );
});

it("refuses active, mismatched, malformed, empty and oversized assets before indexing", async () => {
  const {
    artifact: { id },
  } = await art.write(entry);
  for (const [type, body] of [
    ["text/html", "<script>"],
    ["text/javascript", "alert(1)"],
    ["text/plain;charset=utf-8", "a"],
    ["image/png", "<svg/>"],
    ["image/svg+xml", "<svg>"],
    ["image/svg+xml", "<svg/><svg/>"],
    ["image/svg+xml", "<!DOCTYPE svg><svg/>"],
    ["application/json", "{"],
    ["text/csv", ""],
    ["text/plain", "\0"],
    ["text/plain", "a".repeat(MAX_TEXT_ARTIFACT_BYTES + 1)],
  ] as const) {
    await expect(put(id, type, body)).rejects.toThrow();
  }
  expect((await art.asset(id, { action: "list" })).assets).toEqual([]);
  for (const [type, body] of [
    ["application/pdf", "%PDF-1.4"],
    ["audio/ogg", "OggS"],
    ["video/webm", "\x1a\x45\xdf\xa3"],
    ["image/png", "\x89PNG\r\n\x1a\n"],
    ["text/csv", "a,b"],
  ] as const) {
    expect(await put(id, type, Buffer.from(body, "latin1"))).toBeTruthy();
  }
});

it("checks the page version inside the publication lock before accepting an asset mutation", async () => {
  const {
    artifact: { id: artifactId },
  } = await art.write({ ...entry, capabilities: ["assets"] });
  const id = await put(artifactId, "text/plain", "keep");
  const revoke = art.write({ actor, artifactId, capabilities: [] });
  const stale = art.asset(artifactId, { action: "delete", id }, 1);
  await expect(revoke).resolves.toMatchObject({ version: { version: 2 } });
  await expect(stale).rejects.toMatchObject({
    problem: { code: "version_conflict" },
  });
  expect(art.assetOwner(id)).toBe(artifactId);
});

it("retains single-file TypeScript as source and loads it as an external script", async () => {
  const bytes = Buffer.from(
    "const n:number = 1; document.body.textContent = String(n)",
  );
  const {
    artifact: { id },
  } = await art.write({ ...entry, filename: "Main.ts", bytes });
  const page = await art.readText(id);
  expect(page.filename).toBe("index.html");
  expect(page.text).toContain('<script src="Main.ts">');
  expect((await art.readSource(id, 1, "Main.ts")).text).toBe(bytes.toString());
});

it("rejects illegal entrypoints, duplicate NFC/NFD paths, and deleting wrapped component entries", async () => {
  // Entry supplied twice (bytes + files entry)
  await expect(
    art.write({
      ...entry,
      filename: "index.html",
      files: [{ path: "index.html", content: "<p>dup</p>" }],
    }),
  ).rejects.toMatchObject({ problem: { code: "bad_args" } });

  // Wrapped script entry collides with explicit index.html in files
  await expect(
    art.write({
      ...entry,
      filename: "App.tsx",
      bytes: Buffer.from("export default function App(){return <p>hi</p>}"),
      files: [{ path: "index.html", content: "<p>explicit</p>" }],
    }),
  ).rejects.toMatchObject({ problem: { code: "bad_args" } });

  // Script entry with illegal part path (Windows reserved name / forbidden char)
  for (const illegalScript of ["con.tsx", "bad#name.tsx", "bad%20name.ts"]) {
    await expect(
      art.write({
        ...entry,
        filename: illegalScript,
        bytes: Buffer.from("export default function App(){return null}"),
      }),
    ).rejects.toMatchObject({ problem: { code: "bad_path" } });
  }

  const {
    artifact: { id: htmlId },
  } = await art.write({ ...entry, filename: "index.html" });

  // Duplicate path in single write (exact & NFC/NFD) and case collision with entry
  await expect(
    art.write({
      actor,
      artifactId: htmlId,
      files: [
        { path: "a.js", content: "1" },
        { path: "a.js", content: "2" },
      ],
    }),
  ).rejects.toMatchObject({ problem: { code: "bad_args" } });
  await expect(
    art.write({
      actor,
      artifactId: htmlId,
      files: [
        { path: "caf\u00E9.js", content: "1" },
        { path: "cafe\u0301.js", content: "2" },
      ],
    }),
  ).rejects.toMatchObject({ problem: { code: "bad_path" } });
  await expect(
    art.write({
      actor,
      artifactId: htmlId,
      files: [{ path: "INDEX.HTML", content: "<p>collision</p>" }],
    }),
  ).rejects.toMatchObject({ problem: { code: "bad_path" } });

  // Deleting wrapped JSX/TSX component entry on update is refused
  const wrapped = await art.write({
    ...entry,
    filename: "Widget.tsx",
    bytes: Buffer.from("export default function Widget(){return <p>ok</p>}"),
  });
  await expect(
    art.write({
      actor,
      artifactId: wrapped.artifact.id,
      files: [{ path: "Widget.tsx", delete: true }],
    }),
  ).rejects.toMatchObject({ problem: { code: "bad_args" } });
});

it("trims incomplete multibyte UTF-8 when readText truncates an oversized text file", async () => {
  // MAX_TEXT_ARTIFACT_BYTES - 1 ASCII bytes + 3-byte CJK char ("中") straddles the 2 MiB boundary.
  const payload = Buffer.concat([
    Buffer.alloc(MAX_TEXT_ARTIFACT_BYTES - 1, 0x61),
    Buffer.from("中", "utf8"),
  ]);
  const {
    artifact: { id },
  } = await art.write({
    actor,
    title: "Large Log",
    kind: "file",
    filename: "large.txt",
    bytes: payload,
  });
  const read = await art.readText(id);
  expect(read.binary).toBe(false);
  expect(read.truncated).toBe(true);
  expect(read.text.includes("\uFFFD")).toBe(false);
  expect(read.text.length).toBe(MAX_TEXT_ARTIFACT_BYTES - 1);
});

it("rejects package total budget overflow (> 64 MiB) without committing partial state", async () => {
  const chunk18MiB = Buffer.alloc(18 * 1024 * 1024, 0x42).toString("base64");
  const {
    artifact: { id },
  } = await art.write({
    ...entry,
    filename: "index.html",
    files: [
      { path: "part1.bin", contentBase64: chunk18MiB },
      { path: "part2.bin", contentBase64: chunk18MiB },
      { path: "part3.bin", contentBase64: chunk18MiB },
    ],
  });
  expect(art.get(id)?.currentVersion).toBe(1);

  // Adding an 11 MiB companion pushes total version size to 65 MiB (> 64 MiB),
  // exercising the carried-forward total manifest budget guard.
  const chunk11MiB = Buffer.alloc(11 * 1024 * 1024, 0x43).toString("base64");
  await expect(
    art.write({
      actor,
      artifactId: id,
      files: [{ path: "part4.bin", contentBase64: chunk11MiB }],
    }),
  ).rejects.toMatchObject({ problem: { code: "artifact_too_large" } });

  expect(art.get(id)?.currentVersion).toBe(1);
  expect(readdirSync(art.artifactDir(id))).toEqual(["meta.json", "v1"]);
  expect(readdirSync(join(root, "artifacts", ".staging"))).toEqual([]);
});
