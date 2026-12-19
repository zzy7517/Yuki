import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, realpath, stat, statfs } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { gitEnv } from "./git";

const run = promisify(execFile);
const executable = async (path: string): Promise<boolean> =>
  access(path, constants.X_OK).then(
    () => true,
    () => false,
  );

async function find(name: string): Promise<string | undefined> {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const path = join(dir, name);
    if (await executable(path)) return path;
  }
  return undefined;
}

// Discovery applies to new tasks only. A saved mount must never turn into a fresh checkout.
export async function layerBinary(root: string): Promise<string | undefined> {
  const selected = process.env.YUKI_LAYERFS_BIN;
  if (selected !== undefined) {
    if (selected === "") return undefined;
    if (!isAbsolute(selected))
      throw new Error("Expected an absolute LayerFS executable path");
    return selected;
  }
  if (process.platform !== "linux" || process.getuid?.() === 0)
    return undefined;
  const cli = await find("layerfs");
  if (!cli) return undefined;
  // The v2 SQLite Store requires a local ext4, XFS or Btrfs volume on Linux.
  const volume = await statfs(root).catch(() => undefined);
  if (!volume || ![0xef53, 0x58465342, 0x9123683e].includes(volume.type >>> 0))
    return undefined;
  const helper = await find("fusermount3");
  if (!helper) return undefined;
  const permissions = await stat(helper);
  if (permissions.uid !== 0 || !(permissions.mode & 0o4000)) return undefined;
  const folder = dirname(await realpath(cli));

  if (process.arch !== "x64" && process.arch !== "arm64") return undefined;
  const arch = process.arch === "x64" ? "x86_64" : "aarch64";
  const bundle = join(folder, "..", "bundle", "linux-" + arch);
  if (!(await executable(join(bundle, "layerfs-daemon")))) return undefined;
  if (
    !(await stat(join(bundle, "bundle.json")).then(
      (s) => s.isFile(),
      () => false,
    ))
  )
    return undefined;
  return access("/dev/fuse", constants.R_OK | constants.W_OK).then(
    () => cli,
    () => undefined,
  );
}

function parse(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Invalid LayerFS reply");
  return Object.fromEntries(Object.entries(value));
}

/** LayerFS v2 host mode. The home is private to this execution machine's task root. */
export class LayerCli {
  constructor(
    readonly bin: string,
    readonly root: string,
  ) {}

  async call(...args: string[]): Promise<Record<string, unknown>> {
    const env = gitEnv(process.env);
    delete env.LAYERFS_HOME;
    env.LAYERFS_ROOT = join(this.root, "runtime");
    env.LAYERFS_CALLER = "yuki";
    const { stdout } = await run(this.bin, [...args, "--json"], {
      cwd: this.root,
      env,
      timeout: 120_000,
      maxBuffer: 2 ** 20,
    });
    return parse(stdout);
  }

  private async exists(
    kind: "project" | "store",
    name: string,
  ): Promise<boolean> {
    try {
      const reply = await this.call(kind, "get", name);
      if (reply.state !== "ready")
        throw new Error("LayerFS " + kind + " is not ready");
      return true;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === 125) {
        for (const output of [
          "stderr" in error && error.stderr,
          "stdout" in error && error.stdout,
        ]) {
          if (
            typeof output === "string" &&
            output.trimStart().startsWith("{") &&
            parse(output).error === "NotFound"
          )
            return false;
        }
      }
      throw error;
    }
  }

  async seed(project: string, create: () => Promise<string>): Promise<void> {
    await this.call("home", "init");
    if (!(await this.exists("store", "tasks")))
      await this.call("store", "create", "tasks");
    if (!(await this.exists("project", project)))
      await this.call("project", "init", project, await create());
  }
}
