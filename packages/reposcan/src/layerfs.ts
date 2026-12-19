import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
  unlink,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { LayerCli, layerBinary } from "./layerfs-cli";
import { depsRoot, prepareDeps } from "./deps";
import { projectMark } from "./branches";
import type { GitRunner, Worktree, WorktreeInput } from "./worktree";
import type { TakingInput, WorktreeTaking } from "./cleanup";

const hash = (...parts: string[]): string =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
const rootOf = (path: string): string =>
  join(dirname(resolve(path)), ".layerfs");
const fileOf = (path: string): string =>
  join(rootOf(path), basename(path) + ".json");
const marker = (path: string): string => join(path, ".git", "yuki-layerfs");
const missing = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

interface RecordOfLayer {
  id: string;
  project: string;
  source: string;
  directory: string;
  branch: string;
  sha: string;
  ready: boolean;
}

async function read(path: string): Promise<RecordOfLayer | undefined> {
  const text = await readFile(fileOf(path), "utf8").catch((error: unknown) => {
    if (missing(error)) return undefined;
    throw error;
  });
  if (text === undefined) return undefined;
  const data: unknown = JSON.parse(text);
  if (
    data !== null &&
    typeof data === "object" &&
    "id" in data &&
    typeof data.id === "string" &&
    /^w[a-f0-9]{32}$/.test(data.id) &&
    "project" in data &&
    typeof data.project === "string" &&
    /^tasks\/p[a-f0-9]{32}$/.test(data.project) &&
    "source" in data &&
    typeof data.source === "string" &&
    "directory" in data &&
    typeof data.directory === "string" &&
    "branch" in data &&
    typeof data.branch === "string" &&
    "sha" in data &&
    typeof data.sha === "string" &&
    "ready" in data &&
    typeof data.ready === "boolean"
  )
    return {
      id: data.id,
      project: data.project,
      source: data.source,
      directory: data.directory,
      branch: data.branch,
      sha: data.sha,
      ready: data.ready,
    };
  throw new Error("Unreadable workspace record");
}

async function git(
  runner: GitRunner,
  cwd: string,
  ...args: string[]
): Promise<string> {
  const reply = await runner.ask(args, cwd, "preparing the task repository");
  if (!reply.ok) throw new Error(reply.said);
  return reply.stdout.trim();
}

// Serialize Store initialization and each workspace separately. Different mounts can overlap.
const pending = new Map<string, Promise<void>>();
export async function serializeLayer<T>(
  key: string,
  action: () => Promise<T>,
): Promise<T> {
  const before = pending.get(key) ?? Promise.resolve();
  const result = before.then(action);
  const done = result.then(
    () => undefined,
    () => undefined,
  );
  pending.set(key, done);
  try {
    return await result;
  } finally {
    if (pending.get(key) === done) pending.delete(key);
  }
}

async function temporary<T>(
  root: string,
  use: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(root, "seed-"));
  try {
    return await use(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function cliFor(path: string): Promise<LayerCli> {
  const bin = await layerBinary(dirname(resolve(path)), true);
  if (!bin)
    throw new Error("The saved workspace needs LayerFS on this machine");
  return new LayerCli(bin, rootOf(path));
}

async function owned(path: string, layer: RecordOfLayer): Promise<void> {
  if (
    !(await lstat(path)).isDirectory() ||
    !(await lstat(join(path, ".git"))).isDirectory() ||
    (await readFile(marker(path), "utf8")) !== layer.id
  )
    throw new Error("The workspace does not match its mount record");
}

async function save(
  cli: LayerCli,
  path: string,
  layer: RecordOfLayer,
): Promise<void> {
  await owned(path, layer);
  const saved = await cli.call(
    "workspace",
    "commit",
    "host:" + layer.id,
    "-m",
    "Save task workspace",
  );
  if (typeof saved.commit !== "string")
    throw new Error("LayerFS did not confirm the checkpoint");
}

export async function checkpointWorkspace(
  path: string,
  root: string,
): Promise<boolean> {
  if (dirname(resolve(path)) !== resolve(root)) return false;
  return serializeLayer(fileOf(path), async () => {
    const layer = await read(path);
    if (!layer) {
      await checkOrphan(path);
      return false;
    }
    if (!layer.ready) throw new Error("The task workspace is not ready");
    await save(await cliFor(path), path, layer);
    return true;
  });
}

async function checkOrphan(path: string): Promise<void> {
  try {
    await lstat(marker(path));
  } catch (error) {
    // A linked Git worktree has a .git file, so the marker lookup returns ENOTDIR.
    if (
      missing(error) ||
      (error instanceof Error && "code" in error && error.code === "ENOTDIR")
    )
      return;
    throw error;
  }
  throw new Error("Missing LayerFS task record");
}

export async function hasLayer(path: string): Promise<boolean> {
  if (await read(path)) return true;
  await checkOrphan(path);
  return false;
}

/** Git can only enumerate linked worktrees. Include active independent task directories too. */
export async function layerPaths(
  root: string,
  source: string,
): Promise<string[]> {
  const entries = await readdir(join(root, ".layerfs")).catch(
    (error: unknown) => {
      if (missing(error)) return [];
      throw error;
    },
  );
  const paths: string[] = [];
  for (const file of entries) {
    if (!/^task-\d+(?:-[a-zA-Z0-9]+)?\.json$/.test(file)) continue;
    const path = join(root, basename(file, ".json"));
    const layer = await read(path);
    if (layer?.ready && layer.source === source && (await mounted(path))) {
      await owned(path, layer);
      paths.push(path);
    }
  }
  return paths;
}

// A task branch lives in its own repository. A dependency can refer to it even after unmount.
async function fromTask<T>(
  input: WorktreeInput,
  base: string,
  cli: LayerCli,
  use: (source: string) => Promise<T>,
): Promise<T | undefined> {
  const number = /^yuki\/task-(\d+)(?:-|$)/.exec(base)?.[1];
  if (!number || Number(number) === input.number) return undefined;
  const name = "task-" + number;
  for (const path of [
    join(input.root, name),
    join(input.root, name + "-" + projectMark(input.projectId)),
  ]) {
    const record = await read(path);
    if (
      !record ||
      record.branch !== base ||
      record.source !== input.projectPath ||
      record.directory !== input.projectId
    )
      continue;
    if (!record.ready) throw new Error("The dependency is not ready");
    if (await mounted(path)) {
      await owned(path, record);
      return use(path);
    }
    return temporary(cli.root, async (dir) => {
      await cli.call(
        "project",
        "export",
        record.project,
        dir,
        "--branch",
        record.id,
      );
      await owned(dir, record);
      return use(dir);
    });
  }
  return undefined;
}

async function mounted(path: string): Promise<boolean> {
  const entry = await lstat(path).catch((error: unknown) => {
    if (missing(error)) return undefined;
    throw error;
  });
  if (!entry) return false;
  if (!entry.isDirectory()) throw new Error("Unexpected mount point");
  return (await readdir(path)).length > 0;
}

async function originOf(
  runner: GitRunner,
  source: string,
): Promise<string | undefined> {
  const remotes = await git(runner, source, "remote");
  if (!remotes.split("\n").includes("origin")) return undefined;
  const url = await git(runner, source, "config", "--get", "remote.origin.url");
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    const parsed = new URL(url);
    if (
      (parsed.username && parsed.protocol !== "ssh:") ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    )
      throw new Error(
        "Use a credential helper for the project remote before creating a snapshot",
      );
  }
  return url;
}

async function seed(
  runner: GitRunner,
  cli: LayerCli,
  input: Pick<WorktreeInput, "projectId" | "projectPath" | "root">,
  source: string,
  base: string,
  branch: string,
): Promise<RecordOfLayer> {
  const sha = await git(
    runner,
    source,
    "rev-parse",
    "--verify",
    "--end-of-options",
    base + "^{commit}",
  );
  const origin = await originOf(runner, input.projectPath);
  const prefix = await git(
    runner,
    input.projectPath,
    "rev-parse",
    "--show-prefix",
  );
  const refs = await git(
    runner,
    source,
    "for-each-ref",
    "--format=%(refname) %(objectname) %(symref)",
    "refs/remotes",
  );
  const project =
    "tasks/p" +
    hash(input.projectId, input.projectPath, sha, origin ?? "", refs);
  await serializeLayer(cli.root, () =>
    temporary(cli.root, async (dir) => {
      await cli.seed(project, async () => {
        // Import only the selected Git history and tracked files. Never walk the project directory.
        await git(
          runner,
          dir,
          "init",
          "-q",
          "--object-format=" + (sha.length === 64 ? "sha256" : "sha1"),
        );
        await git(
          runner,
          dir,
          "fetch",
          "--no-tags",
          "--no-write-fetch-head",
          "--no-recurse-submodules",
          "--",
          await git(runner, source, "rev-parse", "--show-toplevel"),
          sha,
          "+refs/remotes/*:refs/remotes/*",
        );
        const defaultRef =
          /^refs\/remotes\/origin\/HEAD [a-f0-9]+ (refs\/remotes\/origin\/\S+)$/m.exec(
            refs,
          )?.[1];
        if (defaultRef)
          await git(
            runner,
            dir,
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            defaultRef,
          );
        await git(runner, dir, "checkout", "--detach", "-q", sha);
        // A cold install still runs at the final path via the host's normal dependency step.
        await prepareDeps({
          cacheRoot: depsRoot(input.root),
          projectPath: input.projectPath,
          worktreePath: join(dir, prefix),
          projectId: input.projectId,
          cachedOnly: true,
          // The normal dependency pass reports failures at the final path.
          warn: () => {},
        });
        return dir;
      });
    }),
  );
  return {
    id: "w" + randomUUID().replaceAll("-", ""),
    project,
    branch,
    sha,
    source: input.projectPath,
    directory: input.projectId,
    ready: false,
  };
}

async function openLayer(
  runner: GitRunner,
  cli: LayerCli,
  path: string,
  layer: RecordOfLayer,
): Promise<void> {
  if (await mounted(path)) {
    // A directory left by a failed mount must not be mistaken for a live workspace.
    await cli.call("workspace", "status", "host:" + layer.id);
  } else {
    await mkdir(path, { recursive: true, mode: 0o700 });
    const actual = await realpath(path);
    const mountedAt = await cli.call(
      "workspace",
      "mount",
      layer.project,
      layer.id,
      "--host",
      "--path",
      actual,
      "--name",
      layer.id,
    );
    if (mountedAt.workspace !== "host:" + layer.id || mountedAt.path !== actual)
      throw new Error("LayerFS mounted an unexpected workspace");
  }
  if (!layer.ready) {
    if (
      !(await lstat(join(path, ".git"))).isDirectory() ||
      (await git(runner, path, "rev-parse", "HEAD")) !== layer.sha
    )
      throw new Error("Workspace base changed during creation");
    const current = await git(runner, path, "branch", "--show-current");
    if (current === "") await git(runner, path, "switch", "-c", layer.branch);
    else if (current !== layer.branch)
      throw new Error("Unexpected task branch");
    // A project may have its own author identity. Never copy the whole config (hooks, tokens).
    for (const key of ["user.name", "user.email"]) {
      const identity = await runner.ask(
        ["config", "--local", "--get", key],
        layer.source,
        "reading Git identity",
      );
      if (identity.ok)
        await git(
          runner,
          path,
          "config",
          "--local",
          key,
          identity.stdout.trim(),
        );
    }
    const origin = await originOf(runner, layer.source);
    if (origin) await git(runner, path, "config", "remote.origin.url", origin);
    if (origin)
      await git(
        runner,
        path,
        "config",
        "remote.origin.fetch",
        "+refs/heads/*:refs/remotes/origin/*",
      );
    await writeFile(marker(path), layer.id);
    await save(cli, path, layer);
    const temp = fileOf(path) + "." + randomUUID();
    await writeFile(temp, JSON.stringify({ ...layer, ready: true }), {
      flag: "wx",
      mode: 0o600,
    });
    await rename(temp, fileOf(path));
  }
  await owned(path, layer);
}

export async function prepareLayer(
  runner: GitRunner,
  input: WorktreeInput,
  path: string,
  cwd: string,
  branch?: string,
  base?: string,
  baseGone?: true,
): Promise<Worktree | undefined> {
  return serializeLayer(fileOf(path), async () => {
    let layer = await read(path);
    const created = !layer || !layer.ready || !(await mounted(path));
    if (!layer) {
      if (!branch) {
        await checkOrphan(path);
        return undefined;
      }
      const bin = await layerBinary(dirname(resolve(path)));
      if (!bin) {
        if (
          baseGone &&
          base &&
          (await hasLayer(join(input.root, base.replace("yuki/", ""))))
        )
          throw new Error("The dependency requires LayerFS");
        return undefined;
      }
      const cli = new LayerCli(bin, rootOf(path));
      await mkdir(cli.root, { recursive: true, mode: 0o700 });
      const dependency =
        base && !input.known
          ? await fromTask(input, base, cli, (source) =>
              seed(runner, cli, input, source, base, branch),
            )
          : undefined;
      if (dependency) baseGone = undefined;
      layer =
        dependency ??
        (await seed(
          runner,
          cli,
          input,
          input.projectPath,
          baseGone ? "HEAD" : base || "HEAD",
          branch,
        ));
      await cli.call("branch", "fork", layer.project, layer.id, "main");
      await writeFile(fileOf(path), JSON.stringify(layer), {
        flag: "wx",
        mode: 0o600,
      });
    }
    if (
      layer.source !== input.projectPath ||
      layer.directory !== input.projectId
    )
      throw new Error("The task directory belongs to a different project");
    await openLayer(runner, await cliFor(path), path, layer);
    const on = await git(runner, path, "branch", "--show-current");
    return {
      path,
      cwd,
      created,
      branch: on || layer.branch,
      layerfs: true,
      ...(baseGone ? { baseGone } : {}),
    };
  });
}

export async function takeLayer(
  runner: GitRunner,
  input: TakingInput,
): Promise<WorktreeTaking | undefined> {
  const { path } = input;
  return serializeLayer(fileOf(path), async () => {
    const layer = await read(path);
    if (!layer) {
      await checkOrphan(path);
      return undefined;
    }
    if (
      !layer.ready ||
      (input.projectPath && layer.source !== input.projectPath)
    )
      throw new Error("Cannot verify the task workspace");
    const cli = await cliFor(path);
    await owned(path, layer);
    const status = await git(runner, path, "status", "--porcelain");
    if (status !== "" && !input.discardChanges)
      return { result: "kept", why: "uncommitted" };
    const head = await git(runner, path, "rev-parse", "HEAD");
    const branchRef = "refs/heads/" + layer.branch;
    const onlyTask =
      (await git(
        runner,
        path,
        "for-each-ref",
        "--format=%(refname)",
        "refs/heads",
        "refs/tags",
        "refs/stash",
      )) === branchRef &&
      (await git(runner, path, "branch", "--show-current")) === layer.branch;
    // Never drop the only copy of a commit. Verify ancestry in the original project itself.
    const landed =
      input.deleteBranch &&
      onlyTask &&
      input.branch === layer.branch &&
      !input.base?.trim().startsWith("-") &&
      input.projectPath &&
      (
        await runner.ask(
          ["merge-base", "--is-ancestor", head, input.base?.trim() || "HEAD"],
          input.projectPath,
          "checking the task branch",
        )
      ).ok;
    if (status !== "" && !onlyTask)
      return { result: "kept", why: "uncommitted" };
    await save(cli, path, layer);
    if (
      (await git(runner, path, "rev-parse", "HEAD")) !== head ||
      (await git(runner, path, "status", "--porcelain")) !== status
    )
      throw new Error("Task changed while saving");
    // A requested discard retains the Git tip but must not restore a dirty index on reopen.
    const fresh =
      status !== "" && !landed
        ? await seed(
            runner,
            cli,
            {
              projectId: layer.directory,
              projectPath: layer.source,
              root: dirname(path),
            },
            path,
            head,
            layer.branch,
          )
        : undefined;
    const reply = await cli.call("workspace", "unmount", "host:" + layer.id);
    if (reply.ok !== true)
      throw new Error("LayerFS did not confirm the unmount");
    await rmdir(path);
    if (fresh) {
      await cli.call("branch", "fork", fresh.project, fresh.id, "main");
      const temp = fileOf(path) + "." + randomUUID();
      await writeFile(temp, JSON.stringify(fresh), { flag: "wx", mode: 0o600 });
      await rename(temp, fileOf(path));
    }
    if (landed || fresh) {
      const removed = await cli.call(
        "branch",
        "remove",
        layer.project,
        layer.id,
      );
      if (removed.ok !== true)
        throw new Error("LayerFS did not confirm branch removal");
      if (landed) await unlink(fileOf(path));
    }
    return {
      result: "removed",
      branch: landed ? "deleted" : input.deleteBranch ? "kept" : "none",
    };
  });
}
