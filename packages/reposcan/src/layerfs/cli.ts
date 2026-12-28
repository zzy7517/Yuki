import { runCommand } from "../commands";
import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { layerChecks, layerIssue } from "./checks";
import release from "./release.json" with { type: "json" };
import { gitEnv } from "../git";

const executable = async (path: string): Promise<boolean> =>
  access(path, constants.X_OK).then(
    () => true,
    () => false,
  );

async function find(name: string): Promise<string | undefined> {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) {
      continue;
    }
    const path = join(dir, name);
    if (await executable(path)) {
      return path;
    }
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
    if (error.code === "ENOENT") {
      return;
    }
    throw error;
  });
  if (raw === undefined) {
    return undefined;
  }
  const value: unknown = JSON.parse(raw);
  if (
    !value ||
    typeof value !== "object" ||
    !("enabled" in value) ||
    typeof value.enabled !== "boolean"
  ) {
    throw new Error("Invalid LayerFS settings");
  }
  if (!("packageId" in value)) {
    return { enabled: value.enabled };
  }
  if (
    typeof value.packageId !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value.packageId)
  ) {
    throw new Error("Invalid LayerFS package");
  }
  return { enabled: value.enabled, packageId: value.packageId };
}

export function packageFolder(root: string, id: string): string {
  return join(root, ".layerfs", "tools", id);
}

/** Private directory where Yuki-assisted source installs place LayerFS without touching PATH. */
export function managedLayerDir(root: string): string {
  return join(root, ".layerfs", "tools", "local");
}

export function managedLayerBin(root: string): string {
  return join(managedLayerDir(root), "bin", "layerfs");
}

/** Scratch build directory under Yuki's own LayerFS state, outside all project checkouts. */
export function managedLayerBuildDir(root: string): string {
  return join(root, ".layerfs", "build");
}

export async function layerRequirements(
  root: string,
): Promise<"unsupported" | "needsFuse" | undefined> {
  return layerIssue(await layerChecks(root));
}

/** Shipped LayerFS upstream release tag used by managed bundles and install prompts. */
export const LAYERFS_VERSION = `v${release.version}`;

/** Built-in LayerFS host machine identifier for the current OS, or undefined when unsupported. */
export function hostMachineName(
  platform: NodeJS.Platform = process.platform,
): "linux-host" | "macos-host" | undefined {
  if (platform === "linux") {
    return "linux-host";
  }
  if (platform === "darwin") {
    return "macos-host";
  }
  return undefined;
}

export interface LayerCliError {
  readonly error?: string;
  readonly message?: string;
  readonly fix?: string;
}

/** True when a serialized error detail string carries a LayerFS `Capacity` refusal. */
export function isLayerCapacityDetail(detail: string): boolean {
  const trimmed = detail.trimStart();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = parse(trimmed);
      if (parsed.error === "Capacity") {
        return true;
      }
    } catch {
      // Fall through to embedded JSON check for legacy error wrappers.
    }
  }
  return /"error"\s*:\s*"Capacity"/u.test(detail);
}

/** True when LayerFS reports retained teardown custody (`do not resend`). */
export function isRetainedTeardownError(
  parsed: LayerCliError | undefined,
): boolean {
  return (
    parsed?.error === "Failed" &&
    typeof parsed.message === "string" &&
    /teardown custody retained|do not resend/iu.test(parsed.message)
  );
}

/** Parse a LayerFS JSON refusal (exit 125) from execFile stderr/stdout. */
export function parseLayerCliError(error: unknown): LayerCliError | undefined {
  if (!(error instanceof Error) || !("code" in error) || error.code !== 125) {
    return undefined;
  }
  for (const output of [
    "stderr" in error ? error.stderr : undefined,
    "stdout" in error ? error.stdout : undefined,
  ]) {
    if (typeof output !== "string") {
      continue;
    }
    const trimmed = output.trimStart();
    if (!trimmed.startsWith("{")) {
      continue;
    }
    try {
      const parsed = parse(trimmed);
      return {
        ...(typeof parsed.error === "string" ? { error: parsed.error } : {}),
        ...(typeof parsed.message === "string"
          ? { message: parsed.message }
          : {}),
        ...(typeof parsed.fix === "string" ? { fix: parsed.fix } : {}),
      };
    } catch {
      // Fall through and inspect other streams.
    }
  }
  return undefined;
}

/** Map Node `process.arch` names (`x64` / `arm64`) to LayerFS Linux bundle architecture names. */
export function linuxBundleArch(arch: string): string {
  if (arch === "x64") {
    return "x86_64";
  }
  if (arch === "arm64") {
    return "aarch64";
  }
  return arch;
}

export async function completeLayerBinary(
  cli: string,
  existing = false,
): Promise<boolean> {
  if (!(await executable(cli))) {
    return false;
  }
  const folder = dirname(await realpath(cli));
  if (process.platform === "darwin") {
    return executable(join(folder, "layerfs-daemon"));
  }
  const arch = linuxBundleArch(process.arch);
  const bundle = join(folder, "..", "bundle", `linux-${arch}`);
  // Existing tasks retain the earlier lookup contract even if other bundle
  // components have disappeared. Only new installs and tasks require all files.
  const programs = existing
    ? ["layerfs-daemon"]
    : ["layerfs", "layerfs-daemon", "layerfs-sandbox-helper"];
  const data = existing
    ? ["bundle.json"]
    : ["bundle.json", "sandbox-image.tar"];
  const files = await Promise.all([
    ...programs.map((name) => executable(join(bundle, name))),
    ...data.map((name) =>
      stat(join(bundle, name)).then(
        (info) => info.isFile(),
        () => false,
      ),
    ),
  ]);
  return files.every(Boolean);
}

export async function installedLayer(
  root: string,
  settings?: LayerSettings,
  existing = false,
): Promise<string | undefined> {
  const selected = process.env.YUKI_LAYERFS_BIN;
  if (selected === "") {
    return undefined;
  }
  if (selected !== undefined) {
    if (!isAbsolute(selected)) {
      throw new Error("Expected an absolute LayerFS executable path");
    }
    return selected;
  }
  if (settings?.packageId !== undefined && settings.packageId !== "") {
    const bin = join(packageFolder(root, settings.packageId), "bin", "layerfs");
    if (await completeLayerBinary(bin, existing)) {
      return bin;
    }
  }
  const managed = managedLayerBin(root);
  if (await completeLayerBinary(managed, existing)) {
    return managed;
  }
  const cli = await find("layerfs");
  return cli !== undefined &&
    cli !== "" &&
    (await completeLayerBinary(cli, existing))
    ? cli
    : undefined;
}

// Disabling the backend never strands a task that already owns a layer.
export async function layerBinary(
  root: string,
  existing = false,
): Promise<string | undefined> {
  const settings = await layerSettings(root);
  if (!existing && settings?.enabled === false) {
    return undefined;
  }
  if (
    !settings &&
    process.platform !== "linux" &&
    process.env.YUKI_LAYERFS_BIN === undefined &&
    !existing
  ) {
    return undefined;
  }
  const bin = await installedLayer(root, settings, existing);
  if (
    bin !== undefined &&
    bin !== "" &&
    !existing &&
    process.env.YUKI_LAYERFS_BIN === undefined &&
    (await layerRequirements(root))
  ) {
    return undefined;
  }
  return bin;
}

function parse(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Invalid LayerFS reply");
  }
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
    const { stdout } = await runCommand(this.bin, [...args, "--json"], {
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
      if (reply.state !== "ready") {
        throw new Error("LayerFS " + kind + " is not ready");
      }
      return true;
    } catch (error) {
      if (parseLayerCliError(error)?.error === "NotFound") {
        return false;
      }
      throw error;
    }
  }

  /** Ensure the LayerFS project exists; returns true when freshly initialized. */
  async seed(project: string, create: () => Promise<string>): Promise<boolean> {
    await this.call("home", "init");
    if (!(await this.exists("store", "tasks"))) {
      await this.call("store", "create", "tasks");
    }
    if (!(await this.exists("project", project))) {
      await this.call("project", "init", project, await create());
      return true;
    }
    return false;
  }
}
