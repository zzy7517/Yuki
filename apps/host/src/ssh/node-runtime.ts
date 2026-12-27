/*
 * Node for a machine that has none: the official builds of nodejs.org, pinned here by version
 * and checksum, as `scripts/nsh.mjs` pins nsh. The host fetches the one a machine needs when it
 * needs it (nothing is downloaded before), checks it against the checksum published with it, keeps
 * it under the data directory, and sends the archive to the machine as it is, where it is unpacked
 * under the remote program's root (`ssh/deploy.ts`). Nothing of it runs on this computer.
 *
 * Only the builds the remote program is known to run on are pinned: Linux on glibc, x64 and arm64.
 * A musl Linux (alpine) has no build here and is refused in a sentence, as is anything else; a
 * machine with a Node of its own, on the PATH of a command or of its login shell, needs none.
 * `.tar.xz` is a quarter smaller and is sent when the machine has `xz`; `.tar.gz` otherwise.
 *
 * A new Node is a new line here (`NODE_VERSION` and the four checksums of its SHASUMS256.txt),
 * nothing else: the file is named by its version, and a machine that has the one it was sent is
 * not sent another until the host's pin moves.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { Refusal } from "@yuki/host-core/wire";

/** The Node the host brings to a machine that has none. */
export const NODE_VERSION = "24.22.3";

/** The checksums of one platform's archives, as nodejs.org publishes them beside the files. */
export interface NodeArchive {
  readonly file: string;
  /** Its checksum in the release's `SHASUMS256.txt`. */
  readonly sha256: string;
}

export type NodeKind = "tar.gz" | "tar.xz";
export type NodeTarget = "linux-x64" | "linux-arm64";

/** The pinned builds (`https://nodejs.org/dist/v<version>/SHASUMS256.txt`). */
export const NODE_BUILDS: Record<NodeTarget, Record<NodeKind, NodeArchive>> = {
  "linux-x64": {
    "tar.gz": {
      file: `node-v${NODE_VERSION}-linux-x64.tar.gz`,
      sha256:
        "061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2",
    },
    "tar.xz": {
      file: `node-v${NODE_VERSION}-linux-x64.tar.xz`,
      sha256:
        "4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb",
    },
  },
  "linux-arm64": {
    "tar.gz": {
      file: `node-v${NODE_VERSION}-linux-arm64.tar.gz`,
      sha256:
        "261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8",
    },
    "tar.xz": {
      file: `node-v${NODE_VERSION}-linux-arm64.tar.xz`,
      sha256:
        "6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c",
    },
  },
};

/** Where the releases are. */
const NODE_DIST = `https://nodejs.org/dist/v${NODE_VERSION}`;

/**
 * The least Node the remote program runs on: what the program is made of asks for, as oar does
 * (`engines.node` of `@botiverse/oar`, `>=24.0.0`; a test holds this to it). A machine with an
 * older one, on the PATH of a command or of its login shell, is brought this one instead.
 */
export const MIN_NODE = 24;

/** What a machine needs to unpack what is sent: glibc this late, and `tar`. */
export const MIN_GLIBC = "2.28";

export interface NodeOptions {
  /** Where fetched archives are kept: the host's data directory. */
  readonly dir: string;
  /** The program that fetches (`curl`, which reads this computer's proxy settings itself); a test hands in a scripted one. */
  readonly fetch?: string | undefined;
  /** The release's address; a test serves its own. */
  readonly dist?: string | undefined;
  /** The builds to send; a test pins a small archive of its own. */
  readonly builds?:
    | Record<NodeTarget, Record<NodeKind, NodeArchive>>
    | undefined;
}

/**
 * Why Node could not be brought to a machine, in a sentence and a step, as a page shows a failure.
 * What the fetch program said of it (`said`) is for the Details of the host alone: a page has the
 * sentence, which names no program, code or path.
 */
export class NodeFailure extends Refusal {
  readonly text: string;
  readonly next: string;
  /** What the fetch program or this computer said, as it came; null when nothing did. */
  readonly said: string | null;
  constructor(text: string, next: string, said: string | null = null) {
    super("node_unavailable", text);
    this.text = text;
    this.next = next;
    this.said = said;
  }
}

/** The checksum of a file, read in one go: an archive is tens of megabytes, and this runs once per connect at the most. */
export const sha256Of = (path: string): string =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

/** The last few lines of what a program said, as a detail keeps them. */
const lastLines = (text: string): string => {
  const lines = text
    .trim()
    .split("\n")
    .filter((one) => one !== "");
  return lines.slice(-3).join(" | ").slice(0, 300);
};

/** Sharing ends with the fetch. A file replaced later must pass the pin again. */
const downloads = new Map<string, Promise<void>>();

/**
 * The archive of Node for `target`, fetched if the host has it not, checked against its
 * checksum; where it is on this computer. The directory it is kept in is the host's own to make
 * (`dir`, under the data directory). A corrupt archive is replaced only
 * after the new file has been verified. `fetch` has `timeoutMs` to end.
 */
export async function obtainNode(
  target: NodeTarget,
  kind: NodeKind,
  options: NodeOptions,
  timeoutMs = 15 * 60_000,
): Promise<{ path: string; archive: NodeArchive }> {
  const builds = options.builds ?? NODE_BUILDS;
  const archive = builds[target][kind];
  const path = join(options.dir, archive.file);
  if (!kept(path, archive)) {
    const key = `${path}\0${archive.sha256}`;
    const pending = downloads.get(key);
    if (pending) {
      await pending;
    } else {
      const download = downloadNode(path, archive, options, timeoutMs);
      downloads.set(key, download);
      try {
        await download;
      } finally {
        downloads.delete(key);
      }
    }
  }
  return { path, archive };
}

function downloadDirectory(dir: string): string {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return mkdtempSync(join(dir, ".download-"));
  } catch (error) {
    throw new NodeFailure(
      "Node.js could not be kept under Yuki's data directory on this computer, so it was not fetched to be brought to the host.",
      "Check that Yuki's data directory can be written to, then connect again.",
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function downloadNode(
  path: string,
  archive: NodeArchive,
  options: NodeOptions,
  timeoutMs: number,
): Promise<void> {
  const stage = downloadDirectory(options.dir);
  try {
    const part = join(stage, "archive");
    await fetchNode(part, archive, options, timeoutMs);
    const sum = sha256Of(part);
    if (sum !== archive.sha256) {
      throw new NodeFailure(
        "The Node.js package fetched from nodejs.org did not match its published checksum, so it was not used.",
        "Connect again later; if it persists, install Node.js on the host instead.",
        `sha256 ${sum} for ${archive.file}, pinned ${archive.sha256}`,
      );
    }
    renameSync(part, path);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function fetchNode(
  part: string,
  archive: NodeArchive,
  options: NodeOptions,
  timeoutMs: number,
): Promise<void> {
  const url = `${options.dist ?? NODE_DIST}/${archive.file}`;
  const program = options.fetch ?? "curl";
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      program,
      [
        "--fail",
        "--silent",
        "--show-error",
        "--location",
        "--max-time",
        String(Math.ceil(timeoutMs / 1000)),
        "--output",
        part,
        url,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let said = "";
    child.stderr.on("data", (chunk: Buffer) => {
      said += chunk.toString("utf8");
    });
    child.once("error", (error) => {
      reject(
        new NodeFailure(
          `${program} is not on this computer, so Node.js could not be fetched to be brought to the host.`,
          `Install ${program}, or install Node.js ${MIN_NODE} or later on the host, then connect again.`,
          error instanceof Error ? error.message : String(error),
        ),
      );
    });
    child.once("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      const detail = lastLines(said);
      reject(
        new NodeFailure(
          "Node.js could not be fetched from nodejs.org to be brought to the host.",
          "Check this computer's network connection and its proxy settings, or install Node.js on the host, then connect again.",
          `${program} ended with status ${code ?? "none"}${detail === "" ? "" : `: ${detail}`}`,
        ),
      );
    });
  });
}

/** Whether the file at `path` is the archive pinned, by its checksum; false when there is none. */
function kept(path: string, archive: NodeArchive): boolean {
  try {
    statSync(path);
  } catch {
    return false;
  }
  return sha256Of(path) === archive.sha256;
}

/** Whether a version is one the remote program runs on (`v24.1.3`, `24`): `MIN_NODE` or later. */
export function nodeOk(version: string): boolean {
  const major = Number(/^v?(\d+)/u.exec(version.trim())?.[1]);
  return Number.isInteger(major) && major >= MIN_NODE;
}

/** Whether a glibc version (`2.31`) is late enough for the official builds. */
export function glibcOk(version: string): boolean {
  const read = /^(\d+)\.(\d+)$/u.exec(version.trim());
  if (read === null) {
    return false;
  }
  const [major, minor] = MIN_GLIBC.split(".").map(Number) as [number, number];
  return (
    Number(read[1]) > major ||
    (Number(read[1]) === major && Number(read[2]) >= minor)
  );
}

/** The machine a build is for, from what it said of itself; null when none is pinned for it. */
export function targetOf(
  platform: string,
  arch: string,
  libc: string | null,
): NodeTarget | null {
  if (platform !== "linux" || libc !== "glibc") {
    return null;
  }
  if (arch === "x64" || arch === "x86_64") {
    return "linux-x64";
  }
  if (arch === "arm64" || arch === "aarch64") {
    return "linux-arm64";
  }
  return null;
}
