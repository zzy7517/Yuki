import { readCommandBytes } from "./commands";
import { copyFile, mkdtemp, rm, writeFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "./git";
import { checkpointWorkspace } from "./layerfs/mount";

export interface WorkspaceSnapshot {
  headSha: string;
  ref: string | null;
  treeOid: string;
  /** Linked checkouts share objects and refs, but each has a private index. */
  indexPath: string;
  indexOid: string;
  capturedAt: number;
  layer: boolean;
}

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
export function isWorkspaceSnapshot(
  value: unknown,
): value is WorkspaceSnapshot {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const v: Record<string, unknown> = Object.fromEntries(Object.entries(value));
  return (
    [v.headSha, v.treeOid, v.indexOid].every(
      (x) => typeof x === "string" && oid.test(x),
    ) &&
    (v.ref === null ||
      (typeof v.ref === "string" && v.ref.startsWith("refs/heads/"))) &&
    typeof v.indexPath === "string" &&
    v.indexPath.length > 0 &&
    typeof v.capturedAt === "number" &&
    typeof v.layer === "boolean"
  );
}

/** Use the repository object database, but give Git a private index and attributes.
 * Filters (including CRLF conversion) must never normalize the bytes we restore. */
async function inspect(
  path: string,
  saved?: WorkspaceSnapshot,
): Promise<WorkspaceSnapshot> {
  const temp = await mkdtemp(join(tmpdir(), "yuki-review-"));
  const env = gitEnv(process.env);
  const run = async (
    args: string[],
    extra: NodeJS.ProcessEnv = {},
  ): Promise<Buffer> => {
    const bytes = await readCommandBytes("git", args, {
      cwd: path,
      env: { ...env, ...extra },
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    return bytes;
  };
  const git = async (...args: string[]): Promise<string> => {
    const bytes = await run(args);
    return bytes.toString().trim();
  };
  try {
    if (await git("rev-parse", "--show-prefix")) {
      throw new Error("Expected a worktree root");
    }
    const file = async (name: string): Promise<string> => {
      const location = await git(
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        name,
      );
      return location;
    };
    const index = await file("index");
    if (saved && saved.indexPath !== index) {
      throw new Error("This snapshot belongs to a different worktree");
    }
    if (saved?.ref !== undefined && saved.ref !== null && saved.ref !== "") {
      await git("check-ref-format", saved.ref);
    }
    const headSha = await git("rev-parse", "--verify", "HEAD");
    const ref = await git("rev-parse", "--symbolic-full-name", "HEAD");
    const indexOid = await git("hash-object", "-w", "--no-filters", index);
    const dir = join(temp, "git");
    const staging = { GIT_INDEX_FILE: join(temp, "index") };
    let staged = saved?.treeOid;
    if (staged === undefined || staged === "") {
      await copyFile(index, staging.GIT_INDEX_FILE);
      staged = (await run(["write-tree"], staging)).toString().trim();
    }
    await git(
      "init",
      "-q",
      "--bare",
      `--object-format=${await git("rev-parse", "--show-object-format")}`,
      dir,
    );
    await writeFile(
      join(dir, "info", "attributes"),
      "* -text -filter -ident -working-tree-encoding\n",
    );
    await copyFile(
      await file("info/exclude"),
      join(dir, "info", "exclude"),
    ).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") {
        throw e;
      }
    });
    const work = {
      GIT_DIR: dir,
      GIT_WORK_TREE: path,
      GIT_INDEX_FILE: join(temp, "work"),
      GIT_OBJECT_DIRECTORY: await file("objects"),
    };
    const raw = async (...args: string[]): Promise<string> =>
      (await run(["-c", "core.autocrlf=false", ...args], work))
        .toString()
        .trim();
    await raw("read-tree", staged);
    // Restore existing paths (especially .gitignore) before deciding which new
    // files to remove. Changed ignore rules must never turn a cache into trash.
    let modified: string | undefined;
    if (saved) {
      await raw("add", "-u", "--", ".");
      const tracked = await raw("write-tree");
      if (tracked !== saved.treeOid) {
        modified = tracked;
        await raw("read-tree", "--reset", "-u", saved.treeOid);
      }
    }
    await raw("add", "-A", "--", ".");
    const treeOid = await raw("write-tree");
    const snapshot = {
      headSha,
      ref: ref === "HEAD" ? null : ref,
      indexPath: index,
      indexOid,
      treeOid: modified ?? treeOid,
      capturedAt: Date.now(),
      layer: false,
    };
    if (saved) {
      if (treeOid !== saved.treeOid) {
        await raw("read-tree", "--reset", "-u", saved.treeOid);
      }
      if (snapshot.ref !== saved.ref || headSha !== saved.headSha) {
        if (saved.ref !== null && saved.ref !== "") {
          await git("update-ref", saved.ref, saved.headSha);
          await git("symbolic-ref", "HEAD", saved.ref);
        } else {
          await git("update-ref", "--no-deref", "HEAD", saved.headSha);
        }
      }
      if (indexOid !== saved.indexOid) {
        const bytes = await run(["cat-file", "blob", saved.indexOid]);
        await writeFile(`${index}.lock`, bytes, { flag: "wx" });
        await rename(`${index}.lock`, index);
      }
    }
    return snapshot;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function captureSnapshot(
  path: string,
  root?: string,
): Promise<WorkspaceSnapshot> {
  const layer =
    root !== undefined && root !== ""
      ? await checkpointWorkspace(path, root)
      : false;
  return { ...(await inspect(path)), layer };
}

function matches(a: WorkspaceSnapshot, b: WorkspaceSnapshot): boolean {
  return (
    a.headSha === b.headSha &&
    a.ref === b.ref &&
    a.treeOid === b.treeOid &&
    a.indexPath === b.indexPath &&
    a.indexOid === b.indexOid
  );
}

export async function verifyAndRestoreIfMutated(
  path: string,
  saved: WorkspaceSnapshot,
  root?: string,
): Promise<boolean> {
  if (!isWorkspaceSnapshot(saved)) {
    throw new Error("Invalid workspace snapshot");
  }
  const changed = !matches(await inspect(path, saved), saved);
  // Removing a newly created ignore file can expose additional untracked files.
  if (
    changed &&
    !matches(await inspect(path, saved), saved) &&
    !matches(await inspect(path), saved)
  ) {
    throw new Error("Could not restore the reviewed worktree");
  }
  if (
    saved.layer &&
    (root === undefined ||
      root === "" ||
      !(await checkpointWorkspace(path, root)))
  ) {
    throw new Error("Could not save the restored LayerFS workspace");
  }
  return changed;
}
