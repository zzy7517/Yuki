/*
 * Tests for the remote daemon Artifact RPCs:
 * - `artifact.pullChunk`: multi-chunk read, symlink rejection, path traversal rejection,
 *   `file_changed` mid-read detection, 20 MiB size cap, and live daemon RPC dispatch.
 * - `artifact.writeWorkspace`: nested directory creation, `file_exists` refusal without
 *   `overwrite`, overwrite when requested, symlink rejection, and live daemon RPC dispatch.
 */
import { expectPresent } from "../../../test/expect-present";
import { MAX_BINARY_ARTIFACT_BYTES } from "@yuki/client-contracts";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  artifactPullChunk,
  artifactWriteWorkspace,
} from "../src/daemon/artifacts";
import { runDaemon } from "../src/daemon/daemon";
import { Refused } from "../src/daemon/errors";
import {
  decodeAllFrames,
  encodeJson,
  FrameDecoder,
  FrameType,
  parseJson,
} from "@yuki/remote-protocol";
import { paths } from "../src/self";

let root: string;
let workspace: string;
let outside: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "yuki-remote-artifacts-"));
  workspace = join(root, "workspace");
  outside = join(root, "outside");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(outside, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function expectRefusedCode(
  promise: Promise<unknown>,
  code: string,
): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Refused);
  expect((caught as Refused).shape.data?.code).toBe(code);
}

describe("artifact.pullChunk", () => {
  it("reads a file across multiple bounded chunks with stat continuity", async () => {
    const payload = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz");
    writeFileSync(join(workspace, "notes.txt"), payload);

    const chunks: Buffer[] = [];
    let offset = 0;
    let done = false;
    let expectedStat;

    while (!done) {
      const reply = await artifactPullChunk({
        root: workspace,
        path: "notes.txt",
        offset,
        limit: 10,
        ...(expectedStat === undefined ? {} : { expectedStat }),
      });
      expect(reply.offset).toBe(offset);
      expect(reply.size).toBe(payload.byteLength);
      chunks.push(Buffer.from(reply.dataBase64, "base64"));
      expectedStat ??= reply.stat;
      offset = reply.nextOffset;
      done = reply.done;
    }

    expect(chunks.length).toBe(4);
    expect(Buffer.concat(chunks).equals(payload)).toBe(true);
  });

  it("rejects symlinks on leaf files and intermediate directories", async () => {
    const secret = join(outside, "secret.txt");
    writeFileSync(secret, "top-secret");
    symlinkSync(secret, join(workspace, "leaf-link.txt"));
    symlinkSync(outside, join(workspace, "dir-link"));

    await expectRefusedCode(
      artifactPullChunk({ root: workspace, path: "leaf-link.txt" }),
      "bad_path",
    );
    await expectRefusedCode(
      artifactPullChunk({ root: workspace, path: "dir-link/secret.txt" }),
      "bad_path",
    );
  });

  it("rejects path traversal, .git paths, and absolute paths", async () => {
    writeFileSync(join(outside, "escape.txt"), "nope");
    await expectRefusedCode(
      artifactPullChunk({ root: workspace, path: "../outside/escape.txt" }),
      "bad_path",
    );
    await expectRefusedCode(
      artifactPullChunk({ root: workspace, path: ".git/config" }),
      "bad_path",
    );
    await expectRefusedCode(
      artifactPullChunk({ root: workspace, path: join(outside, "escape.txt") }),
      "bad_path",
    );
  });

  it("refuses with file_changed when modified mid-read", async () => {
    const file = join(workspace, "growing.bin");
    writeFileSync(file, "first-half-second-half");

    const first = await artifactPullChunk({
      root: workspace,
      path: "growing.bin",
      offset: 0,
      limit: 10,
    });
    expect(first.done).toBe(false);

    // Modify file content & size before pulling the next chunk.
    writeFileSync(file, "first-half-MUTATED-CONTENT-LONGER");

    await expectRefusedCode(
      artifactPullChunk({
        root: workspace,
        path: "growing.bin",
        offset: first.nextOffset,
        limit: 10,
        expectedStat: first.stat,
      }),
      "file_changed",
    );
  });

  it("enforces the 20 MiB MAX_BINARY_ARTIFACT_BYTES ceiling", async () => {
    const huge = join(workspace, "huge.bin");
    writeFileSync(huge, "");
    truncateSync(huge, MAX_BINARY_ARTIFACT_BYTES + 1);

    await expectRefusedCode(
      artifactPullChunk({ root: workspace, path: "huge.bin" }),
      "too_large",
    );
  });
});

describe("artifact.writeWorkspace", () => {
  it("keeps the previous file when an overwrite contains invalid base64", async () => {
    const file = join(workspace, "existing.txt");
    writeFileSync(file, "original");
    await expectRefusedCode(
      artifactWriteWorkspace({
        root: workspace,
        path: "existing.txt",
        dataBase64: "YQ==truncated",
        overwrite: true,
      }),
      "file_io",
    );
    expect(readFileSync(file, "utf8")).toBe("original");
  });

  it("creates missing parent directories and writes bytes atomically", async () => {
    const bytes = Buffer.from("# Architecture\n\nHello workspace.\n", "utf8");
    const reply = await artifactWriteWorkspace({
      root: workspace,
      path: "docs/plans/v1.md",
      dataBase64: bytes.toString("base64"),
    });
    expect(reply).toEqual({
      path: "docs/plans/v1.md",
      size: bytes.byteLength,
    });
    expect(
      readFileSync(join(workspace, "docs/plans/v1.md")).equals(bytes),
    ).toBe(true);
  });

  it("refuses with file_exists without overwrite and overwrites when requested", async () => {
    writeFileSync(join(workspace, "existing.txt"), "original");

    await expectRefusedCode(
      artifactWriteWorkspace({
        root: workspace,
        path: "existing.txt",
        dataBase64: Buffer.from("updated").toString("base64"),
      }),
      "file_exists",
    );
    expect(readFileSync(join(workspace, "existing.txt"), "utf8")).toBe(
      "original",
    );

    const overwritten = await artifactWriteWorkspace({
      root: workspace,
      path: "existing.txt",
      dataBase64: Buffer.from("updated").toString("base64"),
      overwrite: true,
    });
    expect(overwritten).toEqual({ path: "existing.txt", size: 7 });
    expect(readFileSync(join(workspace, "existing.txt"), "utf8")).toBe(
      "updated",
    );
  });

  it("rejects symlink targets and symlinked parent directories", async () => {
    const target = join(outside, "target.txt");
    writeFileSync(target, "outside-content");
    symlinkSync(target, join(workspace, "linked.txt"));
    symlinkSync(outside, join(workspace, "linked-dir"));

    await expectRefusedCode(
      artifactWriteWorkspace({
        root: workspace,
        path: "linked.txt",
        dataBase64: Buffer.from("overwrite-attempt").toString("base64"),
        overwrite: true,
      }),
      "bad_path",
    );
    await expectRefusedCode(
      artifactWriteWorkspace({
        root: workspace,
        path: "linked-dir/escape.txt",
        dataBase64: Buffer.from("escape-attempt").toString("base64"),
      }),
      "bad_path",
    );
    expect(readFileSync(target, "utf8")).toBe("outside-content");
  });

  it("enforces atomic no-overwrite under concurrent writers and pre-checks oversized Base64", async () => {
    const settled = await Promise.allSettled([
      artifactWriteWorkspace({
        root: workspace,
        path: "race.txt",
        dataBase64: Buffer.from("writer-A").toString("base64"),
        overwrite: false,
      }),
      artifactWriteWorkspace({
        root: workspace,
        path: "race.txt",
        dataBase64: Buffer.from("writer-B").toString("base64"),
        overwrite: false,
      }),
    ]);
    const ok = settled.filter((r) => r.status === "fulfilled");
    const err = settled.filter((r) => r.status === "rejected");
    expect(ok).toHaveLength(1);
    expect(err).toHaveLength(1);
    expect((expectPresent(err[0]).reason as Refused).shape.data?.code).toBe(
      "file_exists",
    );
    expect(["writer-A", "writer-B"]).toContain(
      readFileSync(join(workspace, "race.txt"), "utf8"),
    );

    // Oversized Base64 string is rejected before Buffer.from allocates decoded bytes.
    const maxBase64Len = Math.ceil(MAX_BINARY_ARTIFACT_BYTES / 3) * 4 + 4;
    await expectRefusedCode(
      artifactWriteWorkspace({
        root: workspace,
        path: "too-big.bin",
        dataBase64: "A".repeat(maxBase64Len + 8),
      }),
      "too_large",
    );
  });
});

describe("daemon JSON-RPC integration for artifact methods", () => {
  it("advertises and serves artifact.pullChunk and artifact.writeWorkspace over the daemon socket", async () => {
    const daemonHome = mkdtempSync(join(tmpdir(), "yuki-art-daemon-"));
    const at = paths(daemonHome);
    const daemonPromise = runDaemon({
      paths: at,
      idleMs: 60_000,
      unattendedMs: 60_000,
      loginShell: false,
      build: "remote",
    });

    // Wait for daemon Unix socket to start accepting connections.
    const socket = await new Promise<ReturnType<typeof createConnection>>(
      (resolve, reject) => {
        const deadline = Date.now() + 10_000;
        const attempt = (): void => {
          const s = createConnection(at.socket);
          s.once("connect", () => {
            resolve(s);
          });
          s.once("error", () => {
            s.destroy();
            if (Date.now() > deadline) {
              reject(new Error("timed out connecting to test daemon"));
              return;
            }
            setTimeout(attempt, 25);
          });
        };
        attempt();
      },
    );

    const decoder = new FrameDecoder();
    const pending = new Map<
      number,
      {
        resolve: (value: unknown) => void;
        reject: (err: unknown) => void;
      }
    >();
    socket.on("data", (chunk: Buffer) => {
      for (const frame of decodeAllFrames(decoder, chunk)) {
        if (frame.type !== FrameType.Regular) {
          continue;
        }
        const msg = parseJson(frame.payload);
        if ("id" in msg && !("method" in msg)) {
          const entry = pending.get(msg.id as number);
          if (!entry) {
            continue;
          }
          pending.delete(msg.id as number);
          if (msg.error !== undefined) {
            entry.reject(msg.error);
          } else {
            entry.resolve(msg.result);
          }
        }
      }
    });

    let reqId = 1;
    const rpc = <T>(
      method: string,
      params: Record<string, unknown>,
    ): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const id = reqId++;
        pending.set(id, {
          resolve: (v) => {
            resolve(v as T);
          },
          reject,
        });
        socket.write(encodeJson({ jsonrpc: "2.0", id, method, params }, id, 0));
      });

    try {
      const hello = await rpc<{ capabilities: string[] }>("hello", {});
      expect(hello.capabilities).toContain("artifact.pullChunk");
      expect(hello.capabilities).toContain("artifact.writeWorkspace");

      const written = await rpc<{ path: string; size: number }>(
        "artifact.writeWorkspace",
        {
          root: workspace,
          path: "out/report.md",
          dataBase64: Buffer.from("hello over rpc").toString("base64"),
        },
      );
      expect(written).toEqual({ path: "out/report.md", size: 14 });

      const pulled = await rpc<{
        dataBase64: string;
        done: boolean;
        size: number;
      }>("artifact.pullChunk", {
        root: workspace,
        path: "out/report.md",
        offset: 0,
        limit: 1024,
      });
      expect(pulled.done).toBe(true);
      expect(pulled.size).toBe(14);
      expect(Buffer.from(pulled.dataBase64, "base64").toString("utf8")).toBe(
        "hello over rpc",
      );

      await rpc("daemon.stop", { force: true });
    } finally {
      socket.destroy();
      await daemonPromise;
      rmSync(daemonHome, { recursive: true, force: true });
    }
  });
});
