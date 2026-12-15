/*
 * A directory's files as its panel reads them, which a repository has no part in: the files it
 * holds, walked on the machine the directory is on (`Machine.files`), and one file's words. So
 * they read the same where the directory is a plain folder as where git knows it.
 *
 * Reading a file's words is the one thing the machine interface has no call for. This host's own
 * files are read from the disk as they are; a machine reached over SSH has its words read by
 * `git grep --no-index`, which prints a file's lines numbered (`path:line:words`, "Binary file …
 * matches" for one of bytes) and needs no protocol the remote program does not already have
 * (`git.run`) — nor a repository: it is git's grep, not its index.
 *
 * An empty file makes grep answer 1 with nothing said — grep's word for "no match", not a
 * failure — and so does a file that is not there. In a repository the path's own status tells
 * them apart, and the index where that says nothing (an unchanged tracked file and a missing one
 * read alike). Where there is no repository git knows nothing of any path, and the silence reads
 * as an empty file: the listing named the path, and one gone since is not worth more.
 */
import type { TaskWorkspaceTreeResult } from "@eta/client-contracts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Refusal } from "../wire";
import {
  isRepository,
  knownToGit,
  LINE_CHARS_MAX,
  readCheckoutEntry,
  rowsOf,
  type Checkout,
} from "./workspace-git";

/** One file of a directory, read to be read. */
export type ReadFile =
  | { kind: "text"; lines: string[]; truncated: boolean }
  | { kind: "binary" }
  | { kind: "missing" };

/** The most lines of one file read to be read, and the most bytes of it. */
const READ_LINES_MAX = 8000;
const READ_BYTES_MAX = 512 * 1024;

/** The most files one walk lists, as the walk itself caps it (`project-files.ts`). */
const TREE_FILES_MAX = 5000;

/** How many of a file's first bytes say whether it is one of bytes. */
const FILE_TYPE_SAMPLE_BYTES = 8192;

/** The directory's files, relative to it, shallow ones first, as its machine walks them. */
export async function listFiles(
  checkout: Checkout,
): Promise<TaskWorkspaceTreeResult> {
  return await checkout.machine.files(checkout.path, TREE_FILES_MAX);
}

/**
 * One file's words. This host's own files are read from the disk as they are; a machine reached
 * over SSH has them read by `git grep --no-index` (the file's header). A file of bytes reads as
 * `binary`; none at the path as `missing`.
 */
export async function readWorkspaceFile(
  checkout: Checkout,
  path: string,
): Promise<ReadFile> {
  if (checkout.local)
    return readBytes((checkout.read ?? readDisk)(join(checkout.path, path)));
  const what = "reading the file";
  const reply = await checkout.machine.git(
    [
      // The path as it is written: git would C-quote one with a character outside ASCII, and
      // the rows are read by it.
      "-c",
      "core.quotePath=false",
      "grep",
      "--no-index",
      "-n",
      "-m",
      String(READ_LINES_MAX + 1),
      "-e",
      ".*",
      "--",
      path,
    ],
    checkout.path,
    what,
  );
  if (!reply.ok) {
    if (reply.said !== `${what} (exit 1)`) {
      checkout.warn(`[taskWorkspace] ${what}: ${reply.said}`);
      throw new Refusal("git_failed", `git would not answer: ${reply.said}`, {
        detail: reply.said.slice(0, 300),
      });
    }
    // Grep matched nothing: an empty file, or none at the path.
    const empty: ReadFile = { kind: "text", lines: [], truncated: false };
    // Where there is no repository git knows nothing of any path: the listing named this one.
    if (!(await isRepository(checkout))) return empty;
    const entry = await readCheckoutEntry(checkout, path);
    if (entry !== undefined) return empty;
    return (await knownToGit(checkout, path)) ? empty : { kind: "missing" };
  }
  const raw: string[] = [];
  let truncated = false;
  for (const line of rowsOf(reply.stdout)) {
    if (line === `Binary file ${path} matches`) return { kind: "binary" };
    if (raw.length >= READ_LINES_MAX) {
      truncated = true;
      break;
    }
    const rest = line.startsWith(`${path}:`)
      ? line.slice(path.length + 1)
      : line;
    const numbered = /^(\d+):/.exec(rest);
    // As the disk is read: a line of a file with Windows' endings has no `\r` of its own.
    const text = (
      numbered === null ? rest : rest.slice(numbered[0].length)
    ).replace(/\r$/, "");
    if (text.length > LINE_CHARS_MAX) {
      truncated = true;
      raw.push(text.slice(0, LINE_CHARS_MAX));
    } else raw.push(text);
  }
  return { kind: "text", lines: raw, truncated };
}

/* ---------------------------------------------------------------- the disk */

/** This machine's own read of a file, as bytes; null where there is none. */
async function readDisk(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch {
    return null;
  }
}

/** A file's bytes read to be read: cut at the byte limit, split to lines, each line held readable. */
async function readBytes(waiting: Promise<Buffer | null>): Promise<ReadFile> {
  const bytes = await waiting;
  if (bytes === null) return { kind: "missing" };
  if (bytes.length > 0 && bytes.subarray(0, FILE_TYPE_SAMPLE_BYTES).includes(0))
    return { kind: "binary" };
  let truncated = bytes.length > READ_BYTES_MAX;
  const text = (truncated ? bytes.subarray(0, READ_BYTES_MAX) : bytes).toString(
    "utf8",
  );
  let split = text.split("\n");
  if (split.at(-1) === "") split = split.slice(0, -1);
  if (split.length > READ_LINES_MAX) {
    split = split.slice(0, READ_LINES_MAX);
    truncated = true;
  }
  const lines: string[] = [];
  for (const line of split) {
    if (line.length > LINE_CHARS_MAX) {
      truncated = true;
      lines.push(line.slice(0, LINE_CHARS_MAX));
    } else lines.push(line.replace(/\r$/, ""));
  }
  return { kind: "text", lines, truncated };
}
