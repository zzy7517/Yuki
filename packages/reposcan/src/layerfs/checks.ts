import type { LayerChecks } from "@yuki/client-contracts";
import { constants } from "node:fs";
import { access, readFile, stat, statfs } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";

// Linux statfs filesystem types for ext, XFS, and Btrfs.
const SUPPORTED_VOLUMES = new Set([61_267, 1_481_003_842, 2_435_016_766]);

// Never source os-release or forward shell text from the execution machine.
export function linuxDistribution(
  release: string,
): Pick<LayerChecks, "system" | "manager"> {
  const id = /^ID=["']?([a-z0-9_-]+)["']?$/mu.exec(release)?.[1];
  const version = /^VERSION_ID=["']?([0-9.]{1,20})["']?$/mu.exec(release)?.[1];
  const name = (value: string): string =>
    version !== undefined && version !== "" ? `${value} ${version}` : value;
  switch (id) {
    case "rocky":
      return { system: name("Rocky Linux"), manager: "dnf" };
    case "almalinux":
      return { system: name("AlmaLinux"), manager: "dnf" };
    case "fedora":
      return { system: name("Fedora"), manager: "dnf" };
    case "rhel":
      return { system: name("RHEL"), manager: "dnf" };
    case "centos":
      return { system: name("CentOS"), manager: "dnf" };
    case "ubuntu":
      return { system: name("Ubuntu"), manager: "apt" };
    case "debian":
      return { system: name("Debian"), manager: "apt" };
    default:
      return { system: "Linux" };
  }
}

export async function layerSystem(): Promise<
  Pick<LayerChecks, "system" | "manager">
> {
  if (process.platform !== "linux") {
    return {
      system: process.platform === "darwin" ? "macOS" : process.platform,
    };
  }
  return linuxDistribution(
    await readFile("/etc/os-release", "utf8").catch(() => ""),
  );
}

async function helperState(): Promise<NonNullable<LayerChecks["helper"]>> {
  let found = false;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) {
      continue;
    }
    const file = join(dir, "fusermount3");
    const info = await stat(file).catch(() => undefined);
    if (info?.isFile() !== true) {
      continue;
    }
    found = true;
    if (
      !(await access(file, constants.X_OK).then(
        () => true,
        () => false,
      ))
    ) {
      continue;
    }
    return info.uid === 0 && (info.mode & 0o4000) !== 0
      ? "ready"
      : "permissions";
  }
  return found ? "permissions" : "missing";
}

// A new machine may not have a task directory yet. Inspect its containing
// filesystem without creating the directory merely by opening a project.
async function taskVolume(root: string): Promise<number | undefined> {
  try {
    return (await statfs(root)).type >>> 0;
  } catch (error) {
    const parent = dirname(root);
    if (
      parent !== root &&
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return taskVolume(parent);
    }
    return undefined;
  }
}

export async function layerChecks(root: string): Promise<LayerChecks> {
  const system = process.platform === "darwin" ? "macOS" : process.platform;
  if (
    !["linux", "darwin"].includes(process.platform) ||
    !["x64", "arm64"].includes(process.arch)
  ) {
    return { system, block: "platform" };
  }
  if (process.getuid?.() === 0) {
    return { system, block: "user" };
  }
  if (process.platform === "darwin") {
    return { system };
  }
  const volume = await taskVolume(root);
  if (volume === undefined || !SUPPORTED_VOLUMES.has(volume)) {
    return { system, block: "disk" };
  }
  const device = await access(
    "/dev/fuse",
    constants.R_OK | constants.W_OK,
  ).then(
    () => true,
    () => false,
  );
  return { system, device, helper: await helperState() };
}

export function layerIssue(
  checks: LayerChecks,
): "unsupported" | "needsFuse" | undefined {
  if (checks.block) {
    return "unsupported";
  }
  if (checks.device === false || (checks.helper && checks.helper !== "ready")) {
    return "needsFuse";
  }
  return undefined;
}
