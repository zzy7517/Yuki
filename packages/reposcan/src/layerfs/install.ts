import type {
  LayerAction,
  LayerStatus,
  LayerGuide,
} from "@yuki/client-contracts";
import { runCommand } from "../commands";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  LAYERFS_VERSION,
  LayerCli,
  completeLayerBinary,
  installedLayer,
  layerRequirements,
  layerSettings,
  managedLayerBuildDir,
  managedLayerDir,
  packageFolder,
  type LayerSettings,
} from "./cli";
import { layerChecks, layerIssue, layerSystem } from "./checks";
import { layerMountSnapshot } from "./slots";
import { layerStorage } from "./storage";
import { serializeLayer } from "./serialize";

const defaultBusy = new Set<string>();
export type LayerGuard = Set<string>;
export type LayerPackages = Record<string, { url: string; sha256: string }>;

/** Create an isolated in-progress guard so callers and tests do not share module-level state. */
export function createLayerGuard(): LayerGuard {
  return new Set<string>();
}

// Only the primary host's distribution catalog can name downloads. Never accept
// paths or addresses from a client, or share credentials with the execution machine.
export function layerPackageDir(dataDir: string): string {
  return (
    (process.env.YUKI_LAYERFS_PACKAGES ?? "") ||
    join(dataDir, "tools", "layerfs")
  );
}

export async function layerPackages(
  dataDir: string,
  release: unknown = {},
): Promise<LayerPackages> {
  const directory = layerPackageDir(dataDir);
  // Explicit directories and even empty local catalogs are authoritative.
  // Only absence on an unconfigured host permits the shipped release pins.
  const raw = await readFile(join(directory, "packages.json"), "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        return;
      }
      throw error;
    },
  );
  const packages = parseLayerPackages(
    raw !== undefined
      ? JSON.parse(raw)
      : process.env.YUKI_LAYERFS_PACKAGES !== undefined
        ? {}
        : release,
  );
  for (const [target, pin] of Object.entries(packages)) {
    const archive = await stat(join(directory, `${pin.sha256}.tar.gz`)).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") {
          return;
        }
        throw error;
      },
    );
    if (archive?.isFile() === true) {
      pin.url = "";
    } else if (!pin.url) {
      delete packages[target];
    }
  }
  return packages;
}

export function parseLayerPackages(catalog: unknown): LayerPackages {
  if (
    catalog === null ||
    typeof catalog !== "object" ||
    Array.isArray(catalog)
  ) {
    throw new Error("Invalid LayerFS catalog");
  }
  const packages: LayerPackages = {};
  for (const [key, item] of Object.entries(catalog)) {
    if (!/^(linux|darwin)-(arm64|x64)$/u.test(key) || !valid(item)) {
      throw new Error("Invalid LayerFS package");
    }
    packages[key] = { url: item.url, sha256: item.sha256 };
  }
  return packages;
}

function valid(item: unknown): item is { url: string; sha256: string } {
  if (
    !item ||
    typeof item !== "object" ||
    !("url" in item) ||
    typeof item.url !== "string" ||
    !("sha256" in item) ||
    typeof item.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(item.sha256)
  ) {
    return false;
  }
  if (item.url === "") {
    return true;
  }
  const url = URL.parse(item.url);
  return (
    !!url &&
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  );
}

async function unpack(
  root: string,
  packageDir: string,
  pin: { url: string; sha256: string },
): Promise<"checksumFailed" | "downloadFailed" | undefined> {
  const final = packageFolder(root, pin.sha256);
  const tools = join(root, ".layerfs", "tools");
  await mkdir(tools, { recursive: true, mode: 0o700 });
  const temp = await mkdtemp(join(tools, "download-"));
  const archive = join(temp, "layerfs.tar.gz");
  const build = join(temp, "build");
  try {
    const reply = pin.url
      ? await fetch(pin.url, {
          signal: AbortSignal.timeout(15 * 60_000),
          redirect: "error",
        })
      : undefined;
    if (reply && (!reply.ok || !reply.body)) {
      return "downloadFailed";
    }
    const hash = createHash("sha256");
    let size = 0;
    const body =
      reply?.body ?? createReadStream(join(packageDir, `${pin.sha256}.tar.gz`));
    async function* checked() {
      for await (const bytes of body) {
        size += bytes.byteLength;
        if (size > 2 * 1024 ** 3) {
          throw new Error("Oversized LayerFS package");
        }
        hash.update(bytes);
        yield bytes;
      }
    }
    await pipeline(
      checked(),
      createWriteStream(archive, { flags: "wx", mode: 0o600 }),
    );
    if (hash.digest("hex") !== pin.sha256) {
      return "checksumFailed";
    }
    const options = {
      timeout: 180_000,
      maxBuffer: 8 * 1024 ** 2,
      env: { ...process.env, TAR_OPTIONS: "", LC_ALL: "C" },
    };
    const listing = await runCommand("tar", ["-tzf", archive], options);
    const types = await runCommand("tar", ["-tvzf", archive], options);
    if (
      listing.stdout
        .trimEnd()
        .split("\n")
        .some(
          (name) =>
            !/^(bin\/|bundle\/|LICENSE$)/u.test(name) ||
            name.includes("\\") ||
            name.split("/").includes(".."),
        ) ||
      types.stdout
        .trimEnd()
        .split("\n")
        .some((line) => !/^[-d]/u.test(line))
    ) {
      return "checksumFailed";
    }
    await mkdir(build, { mode: 0o700 });
    await runCommand("tar", ["-xzf", archive, "-C", build], options);
    if (!(await completeLayerBinary(join(build, "bin", "layerfs")))) {
      return "checksumFailed";
    }
    await rename(build, final);
    return undefined;
  } catch {
    return "downloadFailed";
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

// The probe writes only synthetic data. Keep a busy mount intact on failure.
// A stable seed bounds Store growth across enable/disable cycles.
async function verify(root: string, bin: string): Promise<void> {
  const base = join(root, ".layerfs");
  const cli = new LayerCli(bin, base);
  const source = await mkdtemp(join(base, "source-"));
  const project = "tasks/check";
  try {
    await writeFile(join(source, "check"), "ready");
    await serializeLayer(base, () => cli.seed(project, async () => source));
  } finally {
    await rm(source, { recursive: true, force: true });
  }
  const home = await cli.call("home", "get");
  if (home.state !== "ready") {
    throw new Error("LayerFS home is not ready");
  }
  // home get omits the release tag's leading "v".
  if (home.version !== LAYERFS_VERSION.slice(1)) {
    throw new Error(`LayerFS version mismatch: expected ${LAYERFS_VERSION}`);
  }
  const name = `check${randomUUID().replaceAll("-", "")}`;
  const target = await realpath(await mkdtemp(join(base, "check-")));
  const handle = `host:${name}`;
  let mounted;
  try {
    await cli.call("branch", "fork", project, name, "main");
    mounted = await cli.call(
      "workspace",
      "mount",
      project,
      name,
      "--host",
      "--path",
      target,
      "--name",
      name,
    );
  } catch (error) {
    // Only an empty, unmounted directory can be removed. A busy mount owns its branch.
    await rmdir(target);
    await cli.call("branch", "remove", project, name);
    throw error;
  }
  if (mounted.workspace !== handle || mounted.path !== target) {
    throw new Error("Unexpected LayerFS mount");
  }
  try {
    if ((await readFile(join(target, "check"), "utf8")) !== "ready") {
      throw new Error("Invalid mount");
    }
    await writeFile(join(target, "check"), name);
    const saved = await cli.call(
      "workspace",
      "commit",
      handle,
      "-m",
      "Check workspace",
    );
    if (
      typeof saved.commit !== "string" ||
      (await readFile(join(target, "check"), "utf8")) !== name
    ) {
      throw new Error("Invalid save");
    }
  } finally {
    const reply = await cli.call("workspace", "unmount", handle);
    if (reply.ok !== true) {
      throw new Error("Unmount failed");
    }
    await rmdir(target);
    await cli.call("branch", "remove", project, name);
  }
}

async function persist(dir: string, settings: LayerSettings): Promise<void> {
  const file = join(dir, "settings.json");
  const tmp = `${file}.${randomUUID()}`;
  await writeFile(tmp, JSON.stringify(settings), { flag: "wx", mode: 0o600 });
  await rename(tmp, file);
}

function selection(
  bin: string | undefined,
  settings: LayerSettings | undefined,
  packages: LayerPackages,
): LayerStatus {
  if (bin === undefined || bin === "") {
    return valid(packages[process.platform + "-" + process.arch])
      ? "installable"
      : "noPackage";
  }
  if (settings) {
    return settings.enabled ? "enabled" : "disabled";
  }
  return process.platform === "linux" ||
    (process.env.YUKI_LAYERFS_BIN !== undefined &&
      process.env.YUKI_LAYERFS_BIN !== "")
    ? "automatic"
    : "available";
}

export interface LayerManageResult {
  status: LayerStatus;
  detail?: string;
}

function errorSummary(error: unknown): string | undefined {
  if (error instanceof Error) {
    const stderr =
      "stderr" in error && typeof error.stderr === "string"
        ? error.stderr.trim()
        : "";
    const text = (stderr || error.message).replaceAll(/\s+/gu, " ").trim();
    return text ? text.slice(0, 400) : undefined;
  }
  const text = String(error).replaceAll(/\s+/gu, " ").trim();
  return text ? text.slice(0, 400) : undefined;
}

export async function manageLayerDetailed(
  directory: string,
  action: LayerAction,
  packages: LayerPackages = {},
  requirements = layerRequirements,
  packageDir = join(dirname(directory), "tools", "layerfs"),
  busy: LayerGuard = defaultBusy,
): Promise<LayerManageResult> {
  const root = resolve(directory);
  const dir = join(root, ".layerfs");
  if (busy.has(root)) {
    return { status: "installing" };
  }
  if (action !== "status") {
    busy.add(root);
  }
  try {
    const settings = await layerSettings(root);
    if (action === "disable") {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await persist(dir, { ...settings, enabled: false });
      return { status: "disabled" };
    }
    if (process.env.YUKI_LAYERFS_BIN === "") {
      return { status: "locked" };
    }
    if (process.env.YUKI_LAYERFS_BIN === undefined) {
      if (action === "install") {
        await mkdir(root, { recursive: true, mode: 0o700 });
      }
      const issue = await requirements(root);
      if (issue) {
        return { status: issue };
      }
    }
    let bin = await installedLayer(root, settings);
    if (action === "status") {
      return { status: selection(bin, settings, packages) };
    }
    if (bin !== undefined && bin !== "" && settings?.enabled === true) {
      return { status: "enabled" };
    }
    const pkg = packages[`${process.platform}-${process.arch}`];
    await mkdir(dir, { recursive: true, mode: 0o700 });
    let packageId = settings?.packageId;
    if (bin === undefined || bin === "") {
      if (!valid(pkg)) {
        return { status: "noPackage" };
      }
      packageId = pkg.sha256;
      bin = join(packageFolder(root, packageId), "bin", "layerfs");
      if (!(await completeLayerBinary(bin))) {
        const failure = await unpack(root, packageDir, pkg);
        if (failure) {
          return { status: failure };
        }
      }
    }
    try {
      await verify(root, bin);
    } catch (error) {
      const detail = errorSummary(error);
      return {
        status: "verifyFailed",
        ...(detail !== undefined && detail !== "" ? { detail } : {}),
      };
    }
    await persist(dir, {
      enabled: true,
      ...(packageId !== undefined && packageId !== "" ? { packageId } : {}),
    });
    return { status: "enabled" };
  } catch (error) {
    const detail = errorSummary(error);
    return {
      status: "failed",
      ...(detail !== undefined && detail !== "" ? { detail } : {}),
    };
  } finally {
    if (action !== "status") {
      busy.delete(root);
    }
  }
}

export async function manageLayer(
  directory: string,
  action: LayerAction,
  packages: LayerPackages = {},
  requirements = layerRequirements,
  packageDir = join(dirname(directory), "tools", "layerfs"),
  busy: LayerGuard = defaultBusy,
): Promise<LayerStatus> {
  return (
    await manageLayerDetailed(
      directory,
      action,
      packages,
      requirements,
      packageDir,
      busy,
    )
  ).status;
}

// Only the guide reads OS identity and checks for LayerFS even if FUSE is missing.
export async function layerGuide(
  directory: string,
  packages: LayerPackages,
  busy: LayerGuard = defaultBusy,
): Promise<LayerGuide> {
  const root = resolve(directory);
  const installDir = managedLayerDir(root);
  const buildDir = managedLayerBuildDir(root);
  if (busy.has(root) || process.env.YUKI_LAYERFS_BIN === "") {
    return {
      status: await manageLayer(
        root,
        "status",
        packages,
        layerRequirements,
        join(dirname(root), "tools", "layerfs"),
        busy,
      ),
      installDir,
      buildDir,
    };
  }
  const settings = await layerSettings(root);
  const [requirements, system, bin, storage, snapshot] = await Promise.all([
    layerChecks(root),
    layerSystem(),
    installedLayer(root, settings),
    layerStorage(root),
    layerMountSnapshot(root, { includeWhenInactive: true }).catch(
      () => undefined,
    ),
  ]);
  const status =
    process.env.YUKI_LAYERFS_BIN !== undefined
      ? selection(bin, settings, packages)
      : (layerIssue(requirements) ?? selection(bin, settings, packages));
  return {
    status,
    checks: {
      ...requirements,
      ...system,
      installed: bin !== undefined,
      ...(storage && { storage }),
      ...(snapshot && { slots: snapshot.slots }),
    },
    installDir,
    buildDir,
  };
}
