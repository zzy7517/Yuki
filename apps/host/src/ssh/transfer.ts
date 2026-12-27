import { createHash, randomUUID } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { SshConnectionStage } from "@yuki/client-contracts";
import { REMOTE_ROOT_NAME } from "@yuki/remote-protocol";
import { shellQuote, type SshRun, type SshStream } from "./run";
import { afterFence, FENCE } from "./shell-output";

/** What a kept connection lets the deploy do (`ssh/connection.ts`, `Link`). */
export interface LinkAccess {
  /** A script through `sh -c` over the connection, as it ended. */
  command(script: string): Promise<SshRun>;
  /** A script over the connection with its stdio as pipes: given its input, or streaming. */
  stream(script: string): Promise<SshStream>;
  deploying(stage: SshConnectionStage): void;
  note(line: string): void;
  /**
   * How long a file being put through the connection has before it is stopped (`writeThrough`);
   * left out, the fifteen minutes. A test gives less.
   */
  readonly transferMs?: number | undefined;
}

/** How long a file has to be put over a connection: a machine that stops taking it is not waited on forever. */
const TRANSFER_MS = 15 * 60_000;

/** A path under the program's root on the machine, as a word of a script there: `$HOME` is read there. */
export const remotePath = (...parts: string[]): string =>
  `"$HOME/${REMOTE_ROOT_NAME}/${parts.join("/")}"`;

/**
 * Whether `remote` (a shell word) is already a file of this many bytes. Prints the path when it
 * is, and `absent` when it is not: a file of the same size is not written again.
 */
function sameSizeScript(remote: string, bytes: number): string {
  return [
    `printf '%s\\n' ${shellQuote(FENCE)}`,
    `f=${remote}`,
    // `wc` is only asked of a file that is there: a missing one is absent, not an error.
    `if [ -f "$f" ]; then b="$(wc -c < "$f" | tr -d '[:space:]')"; if [ "$b" = ${bytes} ]; then printf '%s\\n' "$f"; exit 0; fi; fi`,
    `printf 'absent\\n'`,
  ].join("\n");
}

/** Allocate on the same filesystem as the final name. Even a UUID collision
 * may only fail the transfer, never take ownership of an existing path. */
function privateStage(): string[] {
  return [
    "umask 077",
    `stage="$d/.yuki-transfer-${randomUUID()}"`,
    'mkdir -m 700 "$stage" || exit 1',
    `trap 'rm -rf "$stage"' EXIT`,
    "trap 'exit 1' HUP INT TERM",
  ];
}

function transferScript(remote: string, bytes: number, sha256: string): string {
  if (!HASH.test(sha256)) {
    throw new Error("Invalid transfer digest");
  }
  return [
    `printf '%s\\n' ${shellQuote(FENCE)}`,
    `f=${remote}`,
    'd="$(dirname "$f")"',
    'mkdir -p "$d" && chmod 700 "$d" || exit 1',
    ...privateStage(),
    'cat > "$stage/file" || exit 1',
    "if command -v sha256sum >/dev/null 2>&1; then",
    '  got="$(sha256sum "$stage/file" | cut -d" " -f1)"',
    `  expected="${sha256}"`,
    "else",
    `  got="bytes=$(wc -c < "$stage/file" | tr -d '[:space:]')"`,
    `  expected="bytes=${bytes}"`,
    "fi",
    `[ "$got" = "$expected" ] || { printf 'wrong %s\\n' "$got"; exit 1; }`,
    '[ ! -d "$f" ] && mv -f "$stage/file" "$f" || exit 1',
    `printf '%s\\n' "$got"`,
    `printf '%s\\n' "$f"`,
  ].join("\n");
}

/** Unpack privately. Serialise only publication of a runtime with this digest.
 * A competing installer may already have fixed the binary while tar ran. */
export function installNodeScript(
  archive: string,
  digest: string,
  compressed: "tar.xz" | "tar.gz",
): string {
  if (!HASH.test(digest)) {
    throw new Error("Invalid Node digest");
  }
  const flag = compressed === "tar.xz" ? "-J" : "-z";
  return [
    `d=${remotePath("runtimes")}`,
    `runtime="$d/node-${digest}"`,
    'node="$runtime/bin/node"',
    'works() { [ -x "$node" ] && "$node" --version 2>/dev/null; }',
    "works && exit 0",
    ...privateStage(),
    'mkdir -m 700 "$stage/runtime" || exit 1',
    `tar ${flag} -xf ${archive} -C "$stage/runtime" --strip-components=1 || exit 1`,
    '"$stage/runtime/bin/node" --version >/dev/null || exit 1',
    'lock="$runtime.install"',
    "tries=0",
    'until mkdir -m 700 "$lock" 2>/dev/null; do',
    "  works && exit 0",
    "  tries=$((tries+1))",
    '  [ "$tries" -lt 6 ] || exit 1',
    "  sleep 1",
    "done",
    `trap 'rmdir "$lock"; rm -rf "$stage"' EXIT`,
    "works && exit 0",
    'if [ -e "$runtime" ] || [ -L "$runtime" ]; then',
    // Only replace the known damaged executable. Keep unrelated files, and
    // never follow a redirected directory while repairing an installation.
    '  [ ! -L "$runtime" ] && [ ! -L "$runtime/bin" ] && [ -f "$node" ] && [ ! -L "$node" ] || exit 1',
    '  mv -f "$stage/runtime/bin/node" "$node" || exit 1',
    "else",
    '  mv "$stage/runtime" "$runtime" || exit 1',
    "fi",
    "works",
  ].join("\n");
}

/** Stream a bundled LayerFS archive. Only its verified digest enters the SSH command. */
export async function sendLayerPackage(
  link: LinkAccess,
  dir: string,
  digest: string,
): Promise<void> {
  if (!HASH.test(digest)) {
    throw new Error("Invalid LayerFS digest");
  }
  const name = `${digest}.tar.gz`;
  const path = join(dir, name);
  const bytes = statSync(path).size;
  if (bytes <= 0 || bytes > 2 * 1024 ** 3) {
    throw new Error("Invalid LayerFS package size");
  }
  const stream = await link.stream(
    transferScript(remotePath("tools", "layerfs", name), bytes, digest),
  );
  const timer = setTimeout(() => {
    stream.kill();
  }, link.transferMs ?? TRANSFER_MS);
  try {
    await pipeline(createReadStream(path), stream.stdin);
    const result = await stream.done;
    const checked = afterFence(result.stdout)?.[0];
    if (
      result.code !== 0 ||
      (checked !== digest && checked !== `bytes=${bytes}`)
    ) {
      throw new Error("LayerFS transfer failed");
    }
  } finally {
    clearTimeout(timer);
    if (!stream.ended()) {
      stream.kill();
    }
  }
}

/** What a transfer said of itself, read after the fence. */
interface Transfer {
  code: number;
  stdout: string;
  stderr: string;
  /** The first line after the fence: the check, or why it was not. */
  said: string;
  /** The path the script printed last, when it took the name. */
  path: string;
}

/**
 * Write `bytes` through the connection to `remote`, checking them before they take the name.
 * The caller reads `said`: this does not decide that the transfer went. As with a LayerFS package
 * (`sendLayerPackage`), a machine that stops taking them is not waited on past the connection's
 * `transferMs`: the stream is stopped, and it is a transfer that did not go.
 */
export async function writeThrough(
  link: LinkAccess,
  remote: string,
  bytes: Buffer,
  sha256: string,
): Promise<Transfer> {
  const stream = await link.stream(
    transferScript(remote, bytes.length, sha256),
  );
  const timer = setTimeout(() => {
    stream.kill();
  }, link.transferMs ?? TRANSFER_MS);
  try {
    stream.stdin.on("error", () => undefined);
    stream.stdin.end(bytes);
    const run = await stream.done;
    const lines = afterFence(run.stdout) ?? [];
    return {
      code: run.code,
      stdout: run.stdout,
      stderr: run.stderr,
      said: lines[0] ?? "",
      path: lines.length > 1 ? (lines[lines.length - 1] ?? "") : "",
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Put `bytes` at `remote` (a shell word on the machine). A file of the same size already there is
 * left as it is and its path is returned: writing it again would only wear the link. Undefined
 * when what arrived was not what was sent, or when the machine stopped taking it (`writeThrough`).
 * Throws only when the connection itself fails.
 */
export async function putBytes(
  link: LinkAccess,
  remote: string,
  bytes: Buffer,
): Promise<string | undefined> {
  const looked = await link.command(sameSizeScript(remote, bytes.length));
  const there = afterFence(looked.stdout) ?? [];
  if (looked.code === 0 && there[0] !== undefined && there[0] !== "absent") {
    return there[0];
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const written = await writeThrough(link, remote, bytes, sha256);
  const checked =
    written.said === sha256 || written.said === `bytes=${bytes.length}`;
  if (written.code !== 0 || !checked || written.path === "") {
    return undefined;
  }
  return written.path;
}

/** Whether a word is a content hash, as a build's file is named by. */
export const HASH = /^[0-9a-f]{64}$/u;
