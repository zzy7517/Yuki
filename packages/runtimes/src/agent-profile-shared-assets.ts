import type { Stats } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { IsolatedProfileRuntime } from "@yuki/client-contracts";

interface SharedAssetEntrySpec {
  readonly targetRelPath: string;
  readonly sourcePath: string;
  readonly entryType: "file" | "dir";
}

type SharedAssetMarker =
  | {
      readonly kind: "symlink" | "junction";
      readonly targetRelPath: string;
      readonly sourcePath: string;
    }
  | {
      readonly kind: "copy";
      readonly targetRelPath: string;
      readonly sourcePath: string;
      readonly sha256: string;
      readonly sourceMtimeMs: number;
      readonly sourceSize: number;
    };

export interface SyncAgentProfileSharedAssetsOptions {
  readonly runtime: IsolatedProfileRuntime;
  readonly profileHome: string;
  readonly profileDir: string;
  readonly enabled: boolean;
  readonly hostHomeDir?: string;
  readonly platform?: NodeJS.Platform;
  /** @internal Test hook to simulate platform symlink restrictions (e.g. Windows EPERM). */
  readonly createSymlink?: typeof symlink;
}

const MARKERS_DIR_NAME = "shared-asset-markers";

interface SharedAssetAllowlistRule {
  readonly hostSubdir: string;
  readonly staticEntries: readonly {
    readonly targetRelPath: string;
    readonly entryType: "file" | "dir";
  }[];
  /** Codex stores built-in `.system` inside `skills/`; link only user skill subdirectories. */
  readonly includeCodexSkillsDir?: boolean;
}

/**
 * Strict allowlist of read-only skills and instruction files that may be linked
 * from the host's native home into an isolated profile home. Credentials,
 * lockfiles, settings, and session histories are never listed here.
 */
const SHARED_ASSET_RULES: Record<
  IsolatedProfileRuntime,
  SharedAssetAllowlistRule
> = {
  codex: {
    hostSubdir: ".codex",
    staticEntries: [{ targetRelPath: "AGENTS.md", entryType: "file" }],
    includeCodexSkillsDir: true,
  },
  claude: {
    hostSubdir: ".claude",
    staticEntries: [
      { targetRelPath: "CLAUDE.md", entryType: "file" },
      { targetRelPath: "skills", entryType: "dir" },
      { targetRelPath: "agents", entryType: "dir" },
      { targetRelPath: "commands", entryType: "dir" },
    ],
  },
  grok: {
    hostSubdir: ".grok",
    staticEntries: [
      { targetRelPath: "AGENTS.md", entryType: "file" },
      { targetRelPath: "skills", entryType: "dir" },
    ],
  },
};

function errnoCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : undefined
    : undefined;
}

async function ifPresent<T>(operation: Promise<T>): Promise<T | undefined> {
  try {
    return await operation;
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

function isWithinDirectory(rootDir: string, candidatePath: string): boolean {
  const rel = relative(resolve(rootDir), resolve(candidatePath));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function markerFilePath(markersDir: string, targetRelPath: string): string {
  const digest = createHash("sha256").update(targetRelPath).digest("hex");
  return join(markersDir, `${digest}.json`);
}

async function sha256File(filePath: string): Promise<string> {
  return createHash("sha256")
    .update(await readFile(filePath))
    .digest("hex");
}

function parseMarker(raw: unknown): SharedAssetMarker | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.targetRelPath !== "string" ||
    typeof obj.sourcePath !== "string"
  ) {
    return undefined;
  }
  if (obj.kind === "symlink" || obj.kind === "junction") {
    return {
      kind: obj.kind,
      targetRelPath: obj.targetRelPath,
      sourcePath: obj.sourcePath,
    };
  }
  if (
    obj.kind === "copy" &&
    typeof obj.sha256 === "string" &&
    typeof obj.sourceMtimeMs === "number" &&
    typeof obj.sourceSize === "number"
  ) {
    return {
      kind: "copy",
      targetRelPath: obj.targetRelPath,
      sourcePath: obj.sourcePath,
      sha256: obj.sha256,
      sourceMtimeMs: obj.sourceMtimeMs,
      sourceSize: obj.sourceSize,
    };
  }
  return undefined;
}

async function writeMarkerFile(
  filePath: string,
  marker: SharedAssetMarker,
): Promise<void> {
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(marker), { mode: 0o600 });
    await rename(temporary, filePath);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function readMarkerFile(
  filePath: string,
): Promise<SharedAssetMarker | undefined> {
  const existing = await ifPresent(lstat(filePath));
  if (!existing || existing.isSymbolicLink() || !existing.isFile()) {
    return undefined;
  }
  const raw = await ifPresent(readFile(filePath, "utf8"));
  if (!raw) return undefined;
  try {
    return parseMarker(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

async function resolveSafePath(targetPath: string): Promise<string> {
  return (await ifPresent(realpath(targetPath))) ?? resolve(targetPath);
}

async function ensureNotSymlinkDir(dirPath: string): Promise<void> {
  const existing = await ifPresent(lstat(dirPath));
  if (existing?.isSymbolicLink()) {
    throw new Error(
      `Refusing symbolic link on isolated profile directory: ${dirPath}`,
    );
  }
}

function resolveTargetInsideHome(
  profileHome: string,
  targetRelPath: string,
): string {
  const destination = resolve(profileHome, targetRelPath);
  if (
    !isWithinDirectory(profileHome, destination) ||
    destination === resolve(profileHome)
  ) {
    throw new Error(
      `Invalid shared asset destination outside profile home: ${targetRelPath}`,
    );
  }
  return destination;
}

async function collectAllowedEntries(
  runtime: IsolatedProfileRuntime,
  hostHomeDir: string,
): Promise<SharedAssetEntrySpec[]> {
  const rule = SHARED_ASSET_RULES[runtime];
  const agentHostRoot = join(hostHomeDir, rule.hostSubdir);
  const entries: SharedAssetEntrySpec[] = rule.staticEntries.map((item) => ({
    targetRelPath: item.targetRelPath,
    sourcePath: join(agentHostRoot, item.targetRelPath),
    entryType: item.entryType,
  }));
  if (!rule.includeCodexSkillsDir) return entries;

  const skillsRoot = join(agentHostRoot, "skills");
  const skillItems = await ifPresent(
    readdir(skillsRoot, { withFileTypes: true }),
  );
  if (!skillItems) return entries;

  for (const item of skillItems) {
    if (item.name === ".system" || item.name.startsWith(".")) continue;
    const sourcePath = join(skillsRoot, item.name);
    const resolvedStat = await ifPresent(stat(sourcePath));
    if (!resolvedStat?.isDirectory()) continue;
    entries.push({
      targetRelPath: join("skills", item.name),
      sourcePath,
      entryType: "dir",
    });
  }
  return entries;
}

async function matchesManagedDestination(
  destination: string,
  existing: Stats,
  marker: SharedAssetMarker,
): Promise<boolean> {
  if (marker.kind === "copy") {
    if (!existing.isFile() || existing.isSymbolicLink()) return false;
    return (await sha256File(destination)) === marker.sha256;
  }
  if (!existing.isSymbolicLink()) return false;
  const linkTarget = await ifPresent(readlink(destination));
  if (!linkTarget) return false;
  return (
    resolve(dirname(destination), linkTarget) === resolve(marker.sourcePath)
  );
}

async function pruneEmptyParents(
  destination: string,
  profileHome: string,
): Promise<void> {
  const stopAt = resolve(profileHome);
  let cursor = dirname(destination);
  while (cursor !== stopAt && isWithinDirectory(stopAt, cursor)) {
    try {
      await rmdir(cursor);
    } catch {
      break;
    }
    cursor = dirname(cursor);
  }
}

async function removeManagedEntry(
  profileHome: string,
  markerPath: string,
  marker: SharedAssetMarker,
): Promise<void> {
  const destination = resolveTargetInsideHome(
    profileHome,
    marker.targetRelPath,
  );
  const existing = await ifPresent(lstat(destination));
  if (
    existing &&
    (await matchesManagedDestination(destination, existing, marker))
  ) {
    await rm(destination, { force: true, recursive: existing.isDirectory() });
    await pruneEmptyParents(destination, profileHome);
  }
  await rm(markerPath, { force: true });
}

async function readAllMarkers(
  markersDir: string,
): Promise<{ markerPath: string; marker: SharedAssetMarker }[]> {
  const entries = await ifPresent(readdir(markersDir, { withFileTypes: true }));
  if (!entries) return [];
  const results: { markerPath: string; marker: SharedAssetMarker }[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const markerPath = join(markersDir, entry.name);
    const marker = await readMarkerFile(markerPath);
    if (marker) results.push({ markerPath, marker });
  }
  return results;
}

async function copyFileAndWriteMarker(
  entry: SharedAssetEntrySpec,
  destination: string,
  markerPath: string,
  sourceStats: Stats,
): Promise<void> {
  const sha256 = await sha256File(entry.sourcePath);
  await copyFile(entry.sourcePath, destination);
  await writeMarkerFile(markerPath, {
    kind: "copy",
    targetRelPath: entry.targetRelPath,
    sourcePath: entry.sourcePath,
    sha256,
    sourceMtimeMs: sourceStats.mtimeMs,
    sourceSize: sourceStats.size,
  });
}

async function materializeEntry(options: {
  readonly entry: SharedAssetEntrySpec;
  readonly destination: string;
  readonly markerPath: string;
  readonly platform: NodeJS.Platform;
  readonly symlinkImpl: typeof symlink;
}): Promise<void> {
  const { entry, destination, markerPath, platform, symlinkImpl } = options;
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  if (entry.entryType === "dir") {
    const linkKind = platform === "win32" ? "junction" : "dir";
    try {
      await symlinkImpl(entry.sourcePath, destination, linkKind);
    } catch (error) {
      const code = errnoCode(error);
      if (code === "EEXIST") return;
      if (platform === "win32" && (code === "EPERM" || code === "EACCES")) {
        return;
      }
      throw error;
    }
    const created = await ifPresent(lstat(destination));
    if (created?.isSymbolicLink()) {
      await writeMarkerFile(markerPath, {
        kind: platform === "win32" ? "junction" : "symlink",
        targetRelPath: entry.targetRelPath,
        sourcePath: entry.sourcePath,
      });
    }
    return;
  }

  try {
    await symlinkImpl(entry.sourcePath, destination, "file");
    const created = await ifPresent(lstat(destination));
    if (created?.isSymbolicLink()) {
      await writeMarkerFile(markerPath, {
        kind: "symlink",
        targetRelPath: entry.targetRelPath,
        sourcePath: entry.sourcePath,
      });
    }
    return;
  } catch (error) {
    const code = errnoCode(error);
    if (code === "EEXIST") return;
    if (code !== "EPERM" && code !== "EACCES") throw error;
  }

  const sourceStats = await ifPresent(stat(entry.sourcePath));
  if (!sourceStats?.isFile()) return;
  await copyFileAndWriteMarker(entry, destination, markerPath, sourceStats);
}

/**
 * Synchronize allowlisted read-only host skills and instruction files into an
 * isolated profile home while keeping ownership markers outside `profileHome`.
 */
export async function syncAgentProfileSharedAssets(
  options: SyncAgentProfileSharedAssetsOptions,
): Promise<void> {
  const profileHome = resolve(options.profileHome);
  const profileDir = resolve(options.profileDir);
  await ensureNotSymlinkDir(profileDir);
  await ensureNotSymlinkDir(profileHome);

  const markersDir = join(profileDir, MARKERS_DIR_NAME);
  await ensureNotSymlinkDir(markersDir);

  if (!options.enabled) {
    const existingMarkers = await readAllMarkers(markersDir);
    for (const { markerPath, marker } of existingMarkers) {
      await removeManagedEntry(profileHome, markerPath, marker);
    }
    return;
  }

  const platform = options.platform ?? process.platform;
  const symlinkImpl = options.createSymlink ?? symlink;
  const hostHomeDir = resolve(options.hostHomeDir ?? homedir());
  const resolvedProfileDir = await resolveSafePath(profileDir);
  const candidates = await collectAllowedEntries(options.runtime, hostHomeDir);

  const activeEntries = new Map<string, SharedAssetEntrySpec>();
  for (const entry of candidates) {
    const sourceStats = await ifPresent(stat(entry.sourcePath));
    if (!sourceStats) continue;
    if (entry.entryType === "file" && !sourceStats.isFile()) continue;
    if (entry.entryType === "dir" && !sourceStats.isDirectory()) continue;

    const resolvedSource = await resolveSafePath(entry.sourcePath);
    if (
      isWithinDirectory(profileDir, resolvedSource) ||
      isWithinDirectory(resolvedProfileDir, resolvedSource)
    ) {
      continue;
    }
    activeEntries.set(entry.targetRelPath, {
      ...entry,
      sourcePath: resolve(entry.sourcePath),
    });
  }

  const existingMarkers = await readAllMarkers(markersDir);
  const existingMarkerByRelPath = new Map(
    existingMarkers.map((item) => [item.marker.targetRelPath, item]),
  );

  for (const { markerPath, marker } of existingMarkers) {
    const active = activeEntries.get(marker.targetRelPath);
    if (!active || active.sourcePath !== marker.sourcePath) {
      await removeManagedEntry(profileHome, markerPath, marker);
      existingMarkerByRelPath.delete(marker.targetRelPath);
    }
  }

  if (activeEntries.size === 0) return;

  await mkdir(profileHome, { recursive: true, mode: 0o700 });
  await mkdir(markersDir, { recursive: true, mode: 0o700 });

  for (const entry of activeEntries.values()) {
    const destination = resolveTargetInsideHome(
      profileHome,
      entry.targetRelPath,
    );
    const markerPath = markerFilePath(markersDir, entry.targetRelPath);
    const markerRecord = existingMarkerByRelPath.get(entry.targetRelPath);
    const existing = await ifPresent(lstat(destination));

    if (!markerRecord) {
      if (existing) {
        // Never overwrite native or user-created files/directories without a Yuki marker.
        continue;
      }
      await materializeEntry({
        entry,
        destination,
        markerPath,
        platform,
        symlinkImpl,
      });
      continue;
    }

    if (!existing) {
      await materializeEntry({
        entry,
        destination,
        markerPath,
        platform,
        symlinkImpl,
      });
      continue;
    }

    if (markerRecord.marker.kind === "copy" && entry.entryType === "file") {
      const sourceStats = await ifPresent(stat(entry.sourcePath));
      if (!sourceStats?.isFile()) continue;
      if (
        markerRecord.marker.sourceMtimeMs === sourceStats.mtimeMs &&
        markerRecord.marker.sourceSize === sourceStats.size
      ) {
        continue;
      }
      if (
        !(await matchesManagedDestination(
          destination,
          existing,
          markerRecord.marker,
        ))
      ) {
        // Destination copy was modified locally inside the profile; leave it untouched.
        continue;
      }
      await copyFileAndWriteMarker(entry, destination, markerPath, sourceStats);
    }
  }
}
