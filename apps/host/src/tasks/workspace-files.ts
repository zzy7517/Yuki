/*
 * A directory's files as its panel reads them, which a repository has no part in: the files it
 * holds, walked on the machine the directory is on (`Machine.files`), and one file's words. So
 * they read the same where the directory is a plain folder as where git knows it.
 *
 * Machines with a workspace operation read and write complete snapshots in workspace-file.ts.
 * The legacy adapter below only returns previews. On SSH it uses git grep --no-index, which
 * also works outside a repository. No version for editing is derived from those lines.
 *
 * An empty file makes grep answer 1 with nothing said — grep's word for "no match", not a
 * failure — and so does a file that is not there. In a repository the path's own status tells
 * them apart, and the index where that says nothing (an unchanged tracked file and a missing one
 * read alike). Where there is no repository git knows nothing of any path, and the silence reads
 * as an empty file: the listing named the path, and one gone since is not worth more.
 *
 * A file that is there and cannot be read is never said to be missing: it is refused as one that
 * could not be read (`file_io`, the word of `workspace-file.ts` too), for the page's word for
 * `missing` is that the file was deleted.
 */
import type { TaskWorkspaceTreeResult } from "@yuki/client-contracts";
import { LINE_CHARS_MAX, rowsOf } from "@yuki/reposcan/workspace-ops";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { messageOf } from "@yuki/host-core/store";
import { Refusal } from "@yuki/host-core/wire";
import {
  gitFailed,
  isRepository,
  knownToGit,
  readCheckoutEntry,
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
  return checkout.machine.files(checkout.path, TREE_FILES_MAX, true);
}

/**
 * One file's words. This host's own files are read from the disk as they are; a machine reached
 * over SSH has them read by `git grep --no-index` (the file's header). A file of bytes reads as
 * `binary`; none at the path as `missing`; one that is there and could not be read is refused.
 */
export async function readWorkspaceFile(
  checkout: Checkout,
  path: string,
): Promise<ReadFile> {
  if (checkout.local) {
    // None at the path is `missing`. Anything else that went wrong is not known to be that: it
    // is refused, and the system's own word for it is for the log.
    const bytes = await (checkout.read ?? readDisk)(
      join(checkout.path, path),
    ).catch((error: unknown) => {
      if (noneThere(error)) {
        return null;
      }
      checkout.warn(`[taskWorkspace] reading ${path}: ${messageOf(error)}`);
      throw new Refusal("file_io", "the file is there and could not be read");
    });
    return readBytes(bytes);
  }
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
      throw gitFailed(
        checkout,
        what,
        reply.said,
        "Could not read workspace file.",
      );
    }
    // Grep matched nothing: an empty file, or none at the path.
    const empty: ReadFile = { kind: "text", lines: [], truncated: false };
    // Where there is no repository git knows nothing of any path: the listing named this one.
    if (!(await isRepository(checkout))) {
      return empty;
    }
    const entry = await readCheckoutEntry(checkout, path);
    if (entry !== undefined) {
      return empty;
    }
    return (await knownToGit(checkout, path)) ? empty : { kind: "missing" };
  }
  const raw: string[] = [];
  let truncated = false;
  for (const line of rowsOf(reply.stdout)) {
    if (line === `Binary file ${path} matches`) {
      return { kind: "binary" };
    }
    if (raw.length >= READ_LINES_MAX) {
      truncated = true;
      break;
    }
    const rest = line.startsWith(`${path}:`)
      ? line.slice(path.length + 1)
      : line;
    const numbered = /^(\d+):/u.exec(rest);
    // As the disk is read: a line of a file with Windows' endings has no `\r` of its own.
    const text = (
      numbered === null ? rest : rest.slice(numbered[0].length)
    ).replace(/\r$/u, "");
    if (text.length > LINE_CHARS_MAX) {
      truncated = true;
      raw.push(text.slice(0, LINE_CHARS_MAX));
    } else {
      raw.push(text);
    }
  }
  return { kind: "text", lines: raw, truncated };
}

/* ---------------------------------------------------------------- the disk */

/** Whether nothing is at a path: no file there, or no directory on the way to it. */
const noneThere = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
};

/**
 * This machine's own read of a file, as bytes; null where there is none. What else goes wrong
 * is the system's error, thrown as it came for `readWorkspaceFile` to say.
 */
async function readDisk(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (error) {
    if (noneThere(error)) {
      return null;
    }
    throw error;
  }
}

/** A file's bytes read to be read: cut at the byte limit, split to lines, each line held readable. Null is none at the path. */
function readBytes(bytes: Buffer | null): ReadFile {
  if (bytes === null) {
    return { kind: "missing" };
  }
  if (
    bytes.length > 0 &&
    bytes.subarray(0, FILE_TYPE_SAMPLE_BYTES).includes(0)
  ) {
    return { kind: "binary" };
  }
  let truncated = bytes.length > READ_BYTES_MAX;
  const text = (truncated ? bytes.subarray(0, READ_BYTES_MAX) : bytes).toString(
    "utf8",
  );
  let split = text.split("\n");
  if (split.at(-1) === "") {
    split = split.slice(0, -1);
  }
  if (split.length > READ_LINES_MAX) {
    split = split.slice(0, READ_LINES_MAX);
    truncated = true;
  }
  const lines: string[] = [];
  for (const line of split) {
    if (line.length > LINE_CHARS_MAX) {
      truncated = true;
      lines.push(line.slice(0, LINE_CHARS_MAX));
    } else {
      lines.push(line.replace(/\r$/u, ""));
    }
  }
  return { kind: "text", lines, truncated };
}
