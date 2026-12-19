import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, realpath, stat, statfs } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { gitEnv } from "../git";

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

export interface LayerSettings {
  enabled: boolean;
  packageId?: string;
}

export async function layerSettings(
  root: string,
): Promise<LayerSettings | undefined> {
  const raw = await readFile(
    join(root, ".layerfs", "settings.json"),
    "utf8",
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (raw === undefined) return undefined;
  const value: unknown = JSON.parse(raw);
  if (
    !value ||
    typeof value !== "object" ||
    !("enabled" in value) ||
    typeof value.enabled !== "boolean"
  )
    throw new Error("Invalid LayerFS settings");
  if (!("packageId" in value)) return { enabled: value.enabled };
  if (
    typeof value.packageId !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.packageId)
  )
    throw new Error("Invalid LayerFS package");
  return { enabled: value.enabled, packageId: value.packageId };
}

export function packageFolder(root: string, id: string): string {
  return join(root, ".layerfs", "tools", id);
}

export async function layerRequirements(
  root: string,
): Promise<"unsupported" | "needsFuse" | undefined> {
  if (
    process.getuid?.() === 0 ||
    !["x64", "arm64"].includes(process.arch) ||
    !["linux", "darwin"].includes(process.platform)
  )
    return "unsupported";
  if (process.platform === "darwin") return undefined;
  const volume = await statfs(root).catch(() => undefined);
  if (!volume || ![0xef53, 0x58465342, 0x9123683e].includes(volume.type >>> 0))
    return "unsupported";
  const helper = await find("fusermount3");
  const permissions = helper && (await stat(helper));
  if (!permissions || permissions.uid !== 0 || !(permissions.mode & 0o4000))
    return "needsFuse";
  return access("/dev/fuse", constants.R_OK | constants.W_OK).then(
    () => undefined,
    () => "needsFuse",
  );
}

export async function completeLayerBinary(cli: string): Promise<boolean> {
  if (!(await executable(cli))) return false;
  const folder = dirname(await realpath(cli));
  if (process.platform === "darwin")
    return executable(join(folder, "layerfs-daemon"));
  const arch = process.arch === "x64" ? "x86_64" : "aarch64";
  const bundle = join(folder, "..", "bundle", "linux-" + arch);
  return (
    (await executable(join(bundle, "layerfs-daemon"))) &&
    (await stat(join(bundle, "bundle.json")).then(
      (s) => s.isFile(),
      () => false,
    ))
  );
}

export async function installedLayer(
  root: string,
  settings?: LayerSettings,
): Promise<string | undefined> {
  const selected = process.env.YUKI_LAYERFS_BIN;
  if (selected === "") return undefined;
  if (selected !== undefined) {
    if (!isAbsolute(selected))
      throw new Error("Expected an absolute LayerFS executable path");
    return selected;
  }
  if (settings?.packageId) {
    const bin = join(packageFolder(root, settings.packageId), "bin", "layerfs");
    return (await completeLayerBinary(bin)) ? bin : undefined;
  }
  const cli = await find("layerfs");
  return cli && (await completeLayerBinary(cli)) ? cli : undefined;
}

// Disabling the backend never strands a task that already owns a layer.
export async function layerBinary(
  root: string,
  existing = false,
): Promise<string | undefined> {
  const settings = await layerSettings(root);
  if (!existing && settings?.enabled === false) return undefined;
  if (
    !settings &&
    process.platform !== "linux" &&
    process.env.YUKI_LAYERFS_BIN === undefined &&
    !existing
  )
    return undefined;
  const bin = await installedLayer(root, settings);
  if (
    bin &&
    !existing &&
    process.env.YUKI_LAYERFS_BIN === undefined &&
    (await layerRequirements(root))
  )
    return undefined;
  return bin;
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
