/** Runs on the machine holding the checkout. A preview is never a write token. */
import { checkoutMatches } from "./workspace-search";
import { workspaceImage } from "./workspace-image";
import { MAX_FILES, walkProjectFiles, workspaceFilesFs } from "./project-files";
import {
  validWorkspaceSearch,
  WORKSPACE_MATCH_LIMIT,
  type WorkspaceSearch,
  type WorkspaceSearchResult,
  WORKSPACE_IMAGE_BYTES,
  workspaceImageMime,
  type WorkspaceFileView,
} from "@yuki/client-contracts";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, open, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, sep } from "node:path";

export type WorkspaceOp = {
  op: "workspace";
  root: string;
  scope: string;
  search?: WorkspaceSearch;
  path?: string;
  image?: boolean;
  save?: { version: string; text: string };
};

export type WorkspaceReply =
  | { root: true; git: boolean }
  | { search: WorkspaceSearchResult }
  | { file: WorkspaceFileView }
  | {
      error:
        | "no_workspace"
        | "bad_path"
        | "file_changed"
        | "read_only"
        | "file_io"
        | "too_large";
    };

const limit = 512 * 1024;
const bom = Buffer.from([0xef, 0xbb, 0xbf]);
const saving = new Set<string>();

export function validWorkspacePath(path: string): boolean {
  return (
    typeof path === "string" &&
    path.length <= 4096 &&
    !/[\0:]/u.test(path) &&
    !isAbsolute(path) &&
    (sep === "\\" || !path.includes("\\")) &&
    path
      .split(/[\\/]/u)
      .every(
        (part) =>
          part !== "" &&
          part !== "." &&
          part !== ".." &&
          !/^\.git$/iu.test(part) &&
          (sep !== "\\" || !/[ .]$/u.test(part)),
      )
  );
}

async function regular(root: string, path: string): Promise<boolean> {
  const parts = path.split(/[\\/]/u);
  let here = root;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === undefined) {
      return false;
    }
    here = join(here, part);
    const entry = await lstat(here);
    if (entry.isSymbolicLink()) {
      return false;
    }
    if (i === parts.length - 1) {
      return entry.isFile();
    }
    if (!entry.isDirectory()) {
      return false;
    }
  }
  return false;
}

function decode(path: string, bytes: Buffer): WorkspaceFileView {
  const view: WorkspaceFileView = {
    path,
    kind: "text",
    lines: [],
    truncated: bytes.length > limit,
  };
  if (bytes.includes(0)) {
    return { ...view, kind: "binary" };
  }
  const text = bytes
    .subarray(bytes.subarray(0, 3).equals(bom) ? 3 : 0, limit)
    .toString("utf8");
  const lines = text.split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  if (lines.length > 8000) {
    view.truncated = true;
  }
  view.lines = lines.slice(0, 8000).map((line) => {
    const body = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (body.length > 2000) {
      view.truncated = true;
    }
    return body.slice(0, 2000);
  });
  return view;
}

async function snapshot(op: WorkspaceOp, path: string) {
  const full = join(op.root, path);
  if (!(await regular(op.root, path))) {
    return;
  }
  const handle = await open(
    full,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) {
      return;
    }
    const mime =
      op.image === true &&
      !op.save &&
      stat.size <= BigInt(WORKSPACE_IMAGE_BYTES)
        ? workspaceImageMime(path)
        : undefined;
    const buffer = Buffer.alloc(
      !mime && stat.size > BigInt(limit) ? limit + 1 : Number(stat.size),
    );
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        length,
        buffer.length - length,
      );
      if (!bytesRead) {
        break;
      }
      length += bytesRead;
    }
    const bytes = buffer.subarray(0, length);
    const view = decode(path, bytes.subarray(0, limit + 1));
    if (mime && length === buffer.length && view.kind === "binary") {
      const image = await workspaceImage(mime, bytes);
      if (image) {
        view.image = image;
        view.truncated = false;
      }
    }
    const text =
      !op.search && view.kind === "text" && !view.truncated
        ? bytes.toString("utf8")
        : "";
    const crlf = text.includes("\r\n");
    const writable =
      !op.search &&
      view.kind === "text" &&
      !view.truncated &&
      length === buffer.length &&
      stat.nlink === 1n &&
      Buffer.from(text).equals(bytes) &&
      !text.replaceAll("\r\n", "").includes("\r") &&
      (!crlf || !text.replaceAll("\r\n", "").includes("\n")) &&
      (await access(full, constants.W_OK).then(
        () => true,
        () => false,
      )) &&
      (await access(dirname(full), constants.W_OK).then(
        () => true,
        () => false,
      ));
    if (op.search === undefined) {
      const latest = await lstat(full, { bigint: true });
      if (
        latest.dev !== stat.dev ||
        latest.ino !== stat.ino ||
        latest.ctimeNs !== stat.ctimeNs ||
        latest.size !== stat.size
      ) {
        throw new Error("File changed during read");
      }
    }
    if (writable) {
      const version = createHash("sha256")
        .update(
          JSON.stringify([
            op.scope,
            op.root,
            path,
            String(stat.dev),
            String(stat.ino),
            String(stat.ctimeNs),
          ]),
        )
        .update(bytes)
        .digest("hex");
      view.edit = { version, finalNewline: text.endsWith("\n") };
    }
    return {
      view,
      crlf,
      hasBom: bytes.subarray(0, 3).equals(bom),
      mode: Number(stat.mode & 0o777n),
    };
  } finally {
    await handle.close();
  }
}

async function replace(
  op: WorkspaceOp,
  path: string,
  save: NonNullable<WorkspaceOp["save"]>,
): Promise<WorkspaceReply> {
  const base = await snapshot(op, path);
  if (!base?.view.edit) {
    return { error: "read_only" };
  }
  if (base.view.edit.version !== save.version) {
    return { error: "file_changed" };
  }
  if (
    typeof save.text !== "string" ||
    /[\0\r]/u.test(save.text) ||
    (!base.hasBom && save.text.startsWith("\uFEFF")) ||
    !save.text.isWellFormed()
  ) {
    return { error: "read_only" };
  }
  const text =
    (base.hasBom ? "\uFEFF" : "") +
    (base.crlf ? save.text.replaceAll("\n", "\r\n") : save.text);
  const bytes = Buffer.from(text);
  if (bytes.length > limit || decode(path, bytes).truncated) {
    return { error: "too_large" };
  }
  const full = join(op.root, path);
  const temp = join(dirname(full), `.yuki-${randomUUID()}`);
  const handle = await open(temp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.chmod(base.mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    // External editors do not participate in our lock. Recheck after the slow write, immediately
    // before publishing the file, including replacements with the same contents.
    const current = await snapshot(op, path);
    if (current?.view.edit?.version !== save.version) {
      return { error: "file_changed" };
    }
    await rename(temp, full);
  } finally {
    await unlink(temp).catch(() => undefined);
  }
  const after = await snapshot(op, path);
  if (
    !after?.view.edit ||
    after.view.lines.join("\n") + (after.view.edit.finalNewline ? "\n" : "") !==
      save.text
  ) {
    return { error: "file_changed" };
  }
  return { file: after.view };
}

/** Search on the checkout machine. Reuse the editor's confinement, binary detection and preview limits. */
async function searchFiles(
  op: WorkspaceOp,
  search: WorkspaceSearch,
): Promise<WorkspaceReply> {
  if (
    !validWorkspaceSearch(search) ||
    op.save ||
    op.image === true ||
    op.path !== undefined
  ) {
    return { error: "bad_path" };
  }
  const tree = await walkProjectFiles(
    workspaceFilesFs,
    op.root,
    MAX_FILES,
    "search",
  );
  const result: WorkspaceSearchResult = {
    matches: [],
    truncated: tree.truncated,
  };
  const deadline = Date.now() + 8000;
  const batch = 8;
  for (let at = 0; at < tree.files.length; at += batch) {
    const views = await Promise.all(
      tree.files.slice(at, at + batch).map(async (path) => {
        if (!validWorkspacePath(path)) {
          return null;
        }
        try {
          const read = await snapshot(op, path);
          return read?.view;
        } catch {
          return null;
        }
      }),
    );
    for (const view of views) {
      if (!view || (view.kind === "text" && view.truncated)) {
        result.truncated = true;
      }
      if (view?.kind !== "text") {
        continue;
      }
      result.matches.push(
        ...checkoutMatches(
          view.path,
          view.lines,
          search,
          WORKSPACE_MATCH_LIMIT + 1 - result.matches.length,
        ),
      );
      if (result.matches.length > WORKSPACE_MATCH_LIMIT) {
        result.matches.length = WORKSPACE_MATCH_LIMIT;
        result.truncated = true;
        return { search: result };
      }
    }
    if (Date.now() >= deadline && at + batch < tree.files.length) {
      result.truncated = true;
      break;
    }
  }
  return { search: result };
}

async function readableWorkspaceRoot(root: string): Promise<boolean> {
  try {
    if (!isAbsolute(root)) {
      return false;
    }
    const info = await lstat(root);
    if (!info.isDirectory()) {
      return false;
    }
    await access(root, constants.R_OK | constants.X_OK);
  } catch {
    return false;
  }
  return true;
}

async function hasGitMetadata(root: string): Promise<boolean> {
  try {
    const metadata = await lstat(join(root, ".git"));
    return metadata.isDirectory() || metadata.isFile();
  } catch {
    return false;
  }
}

export async function checkRoot(
  root: string,
): Promise<{ ok: true; git: boolean } | { ok: false }> {
  if (!(await readableWorkspaceRoot(root))) {
    return { ok: false };
  }
  return { ok: true, git: await hasGitMetadata(root) };
}

export async function workspaceFile(op: WorkspaceOp): Promise<WorkspaceReply> {
  const { root, path, save } = op;
  if (!(await readableWorkspaceRoot(root))) {
    return { error: "no_workspace" };
  }
  if (op.search !== undefined) {
    return searchFiles(op, op.search);
  }
  if (path === undefined) {
    return { root: true, git: await hasGitMetadata(root) };
  }
  if (!validWorkspacePath(path)) {
    return { error: "bad_path" };
  }
  try {
    if (!save) {
      const read = await snapshot(op, path);
      return read ? { file: read.view } : { error: "bad_path" };
    }
    const key = join(root, path);
    if (saving.has(key)) {
      return { error: "file_changed" };
    }
    saving.add(key);
    try {
      return await replace(op, path, save);
    } finally {
      saving.delete(key);
    }
  } catch (error) {
    // Nothing at the path (no file there, or no directory on the way to it) is missing. A file
    // that is there and cannot be read is not that: it is a file that could not be read.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return save
        ? { error: "file_changed" }
        : { file: { path, kind: "missing", lines: [], truncated: false } };
    }
    return { error: "file_io" };
  }
}
