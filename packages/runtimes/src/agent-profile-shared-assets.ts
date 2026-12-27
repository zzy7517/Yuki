/*
 * Read-only snapshot synchronization of allowlisted host skills and instruction
 * files into an isolated account profile's `home/`.
 *
 * Uses verified per-file copies (never mutable symlinks back to host originals)
 * so an isolated profile can read host skills and instructions without ever
 * mutating the host's native files. Ownership markers live outside `profileHome`
 * in `<profileDir>/shared-asset-markers/`.
 */
import type { Stats } from "node:fs";
import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  rmdir,
  stat,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { IsolatedProfileRuntime } from "@yuki/client-contracts";
import { errnoCode, writeJsonAtomic } from "./profile-fs";

interface SharedFileSpec {
  readonly targetRelPath: string;
  readonly sourcePath: string;
  readonly sourceMtimeMs: number;
  readonly sourceSize: number;
}

interface SharedAssetMarker {
  readonly kind: "copy";
  readonly targetRelPath: string;
  readonly sourcePath: string;
  readonly sha256: string;
  readonly sourceMtimeMs: number;
  readonly sourceSize: number;
}

export interface SyncAgentProfileSharedAssetsOptions {
  readonly runtime: IsolatedProfileRuntime;
  readonly profileHome: string;
  readonly profileDir: string;
  readonly enabled: boolean;
  readonly hostHomeDir?: string;
  /** Optional host environment used to resolve custom `CLAUDE_CONFIG_DIR` / `CODEX_HOME` / `GROK_HOME`. */
  readonly hostEnv?: NodeJS.ProcessEnv;
}

const MARKERS_DIR_NAME = "shared-asset-markers";
/** Cap recursive skill tree depth/count to guard against pathological host directories. */
const MAX_SHARED_FILES = 2000;
const MAX_DIR_DEPTH = 12;

interface SharedAssetAllowlistRule {
  readonly hostSubdir: string;
  readonly envVar: string;
  readonly instructionFile: string;
  /** Codex stores built-in `.system` inside `skills/`; sync only non-dot user skill dirs. */
  readonly skipDotTopSkills?: boolean;
}

/**
 * Strict allowlist matching UI documentation: only instruction files and skills
 * directories. Credentials, lockfiles, settings, and session histories are never
 * listed here.
 */
const SHARED_ASSET_RULES: Record<
  IsolatedProfileRuntime,
  SharedAssetAllowlistRule
> = {
  codex: {
    hostSubdir: ".codex",
    envVar: "CODEX_HOME",
    instructionFile: "AGENTS.md",
    skipDotTopSkills: true,
  },
  claude: {
    hostSubdir: ".claude",
    envVar: "CLAUDE_CONFIG_DIR",
    instructionFile: "CLAUDE.md",
  },
  grok: {
    hostSubdir: ".grok",
    envVar: "GROK_HOME",
    instructionFile: "AGENTS.md",
  },
};

async function ifPresent<T>(operation: Promise<T>): Promise<T | undefined> {
  try {
    return await operation;
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return undefined;
    }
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
    obj.kind === "copy" &&
    typeof obj.targetRelPath === "string" &&
    typeof obj.sourcePath === "string" &&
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

async function readMarkerFileStrict(
  filePath: string,
): Promise<SharedAssetMarker> {
  const existing = await lstat(filePath);
  if (existing.isSymbolicLink() || !existing.isFile()) {
    throw new Error(`Invalid shared asset marker file: ${filePath}`);
  }
  let parsed: SharedAssetMarker | undefined;
  try {
    parsed = parseMarker(JSON.parse(await readFile(filePath, "utf8")));
  } catch {
    parsed = undefined;
  }
  if (!parsed) {
    throw new Error(`Corrupted shared asset marker file: ${filePath}`);
  }
  return parsed;
}

async function resolveSafePath(targetPath: string): Promise<string> {
  return (await ifPresent(realpath(targetPath))) ?? resolve(targetPath);
}

async function ensureNotSymlinkDir(dirPath: string): Promise<void> {
  const existing = await ifPresent(lstat(dirPath));
  if (existing?.isSymbolicLink() === true) {
    throw new Error(
      `Refusing symbolic link on isolated profile directory: ${dirPath}`,
    );
  }
}

/**
 * Resolve `targetRelPath` inside `profileHome` and reject any symlink along
 * intermediate parent segments so writes/removals can never escape `profileHome`.
 */
async function resolveTargetInsideHome(
  profileHome: string,
  targetRelPath: string,
): Promise<string> {
  const root = resolve(profileHome);
  const destination = resolve(root, targetRelPath);
  if (!isWithinDirectory(root, destination) || destination === root) {
    throw new Error(
      `Invalid shared asset destination outside profile home: ${targetRelPath}`,
    );
  }
  const rel = relative(root, destination);
  const segments = rel.split(sep).filter(Boolean);
  let cursor = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    cursor = join(cursor, segments[i]!);
    const info = await ifPresent(lstat(cursor));
    if (info && (info.isSymbolicLink() || !info.isDirectory())) {
      throw new Error(
        `Refusing non-directory or symlink intermediate path inside profile home: ${cursor}`,
      );
    }
  }
  return destination;
}

function hostConfigRoot(
  runtime: IsolatedProfileRuntime,
  hostHomeDir: string,
  hostEnv: NodeJS.ProcessEnv | undefined,
  profileDir: string,
): string {
  const rule = SHARED_ASSET_RULES[runtime];
  const fromEnv = hostEnv?.[rule.envVar]?.trim();
  if (
    fromEnv !== undefined &&
    fromEnv !== "" &&
    !isWithinDirectory(profileDir, resolve(fromEnv))
  ) {
    return resolve(fromEnv);
  }
  return join(hostHomeDir, rule.hostSubdir);
}

async function walkRegularFiles(
  sourceRoot: string,
  relPrefix: string,
  allowedRoots: readonly string[],
  out: SharedFileSpec[],
  depth = 0,
): Promise<void> {
  if (depth > MAX_DIR_DEPTH || out.length >= MAX_SHARED_FILES) {
    return;
  }
  const items = await ifPresent(readdir(sourceRoot, { withFileTypes: true }));
  if (!items) {
    return;
  }
  for (const item of items) {
    if (out.length >= MAX_SHARED_FILES) {
      break;
    }
    if (item.name === "." || item.name === "..") {
      continue;
    }
    const entryPath = join(sourceRoot, item.name);
    const entryRel = join(relPrefix, item.name);
    const linkInfo = await ifPresent(lstat(entryPath));
    if (!linkInfo) {
      continue;
    }
    // Reject symlinks escaping outside the host's trusted allowlist roots.
    if (linkInfo.isSymbolicLink()) {
      const targetReal = await ifPresent(realpath(entryPath));
      if (
        targetReal === undefined ||
        targetReal === "" ||
        !allowedRoots.some((root) => isWithinDirectory(root, targetReal))
      ) {
        continue;
      }
      const targetStat = await ifPresent(stat(targetReal));
      if (!targetStat) {
        continue;
      }
      if (targetStat.isFile()) {
        out.push({
          targetRelPath: entryRel,
          sourcePath: targetReal,
          sourceMtimeMs: targetStat.mtimeMs,
          sourceSize: targetStat.size,
        });
      } else if (targetStat.isDirectory()) {
        await walkRegularFiles(
          targetReal,
          entryRel,
          allowedRoots,
          out,
          depth + 1,
        );
      }
      continue;
    }
    if (linkInfo.isFile()) {
      out.push({
        targetRelPath: entryRel,
        sourcePath: resolve(entryPath),
        sourceMtimeMs: linkInfo.mtimeMs,
        sourceSize: linkInfo.size,
      });
    } else if (linkInfo.isDirectory()) {
      await walkRegularFiles(entryPath, entryRel, allowedRoots, out, depth + 1);
    }
  }
}

async function collectAllowedFiles(
  runtime: IsolatedProfileRuntime,
  hostHomeDir: string,
  hostEnv: NodeJS.ProcessEnv | undefined,
  profileDir: string,
  resolvedProfileDir: string,
): Promise<SharedFileSpec[]> {
  const rule = SHARED_ASSET_RULES[runtime];
  const agentHostRoot = hostConfigRoot(
    runtime,
    hostHomeDir,
    hostEnv,
    profileDir,
  );
  const resolvedHostRoot = await resolveSafePath(agentHostRoot);
  const resolvedAgentsSkills = await resolveSafePath(
    join(hostHomeDir, ".agents", "skills"),
  );
  // Allow host runtime root and Yuki's `~/.agents/skills` canonical skill store.
  const allowedRoots = [resolvedHostRoot, resolvedAgentsSkills];
  const files: SharedFileSpec[] = [];

  // 1. Allowlisted instruction file (`CLAUDE.md` / `AGENTS.md`).
  const instrPath = join(agentHostRoot, rule.instructionFile);
  const instrLstat = await ifPresent(lstat(instrPath));
  if (instrLstat) {
    const resolvedInstr = await ifPresent(realpath(instrPath));
    const instrStat =
      resolvedInstr !== undefined && resolvedInstr !== ""
        ? await ifPresent(stat(resolvedInstr))
        : undefined;
    if (
      resolvedInstr !== undefined &&
      resolvedInstr !== "" &&
      instrStat?.isFile() === true &&
      !isWithinDirectory(profileDir, resolvedInstr) &&
      !isWithinDirectory(resolvedProfileDir, resolvedInstr) &&
      (!instrLstat.isSymbolicLink() ||
        allowedRoots.some((root) => isWithinDirectory(root, resolvedInstr)))
    ) {
      files.push({
        targetRelPath: rule.instructionFile,
        sourcePath: resolvedInstr,
        sourceMtimeMs: instrStat.mtimeMs,
        sourceSize: instrStat.size,
      });
    }
  }

  // 2. Allowlisted `skills/` directory.
  const skillsRoot = join(agentHostRoot, "skills");
  const skillsLstat = await ifPresent(lstat(skillsRoot));
  if (!skillsLstat) {
    return files;
  }
  const resolvedSkillsRoot = await ifPresent(realpath(skillsRoot));
  if (
    resolvedSkillsRoot === undefined ||
    resolvedSkillsRoot === "" ||
    isWithinDirectory(profileDir, resolvedSkillsRoot) ||
    isWithinDirectory(resolvedProfileDir, resolvedSkillsRoot)
  ) {
    return files;
  }
  if (
    skillsLstat.isSymbolicLink() &&
    !allowedRoots.some((root) => isWithinDirectory(root, resolvedSkillsRoot))
  ) {
    return files;
  }

  if (rule.skipDotTopSkills === true) {
    const topItems = await ifPresent(
      readdir(resolvedSkillsRoot, { withFileTypes: true }),
    );
    if (!topItems) {
      return files;
    }
    for (const item of topItems) {
      if (item.name === ".system" || item.name.startsWith(".")) {
        continue;
      }
      const itemPath = join(resolvedSkillsRoot, item.name);
      const itemLstat = await ifPresent(lstat(itemPath));
      if (!itemLstat) {
        continue;
      }
      const itemReal = await ifPresent(realpath(itemPath));
      if (itemReal === undefined || itemReal === "") {
        continue;
      }
      if (
        itemLstat.isSymbolicLink() &&
        !allowedRoots.some((root) => isWithinDirectory(root, itemReal))
      ) {
        continue;
      }
      const itemStat = await ifPresent(stat(itemReal));
      if (itemStat?.isDirectory() !== true) {
        continue;
      }
      await walkRegularFiles(
        itemReal,
        join("skills", item.name),
        allowedRoots,
        files,
      );
    }
  } else {
    await walkRegularFiles(resolvedSkillsRoot, "skills", allowedRoots, files);
  }

  return files;
}

async function matchesManagedCopy(
  destination: string,
  existing: Stats,
  marker: SharedAssetMarker,
): Promise<boolean> {
  if (!existing.isFile() || existing.isSymbolicLink()) {
    return false;
  }
  return (await sha256File(destination)) === marker.sha256;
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
  const destination = await resolveTargetInsideHome(
    profileHome,
    marker.targetRelPath,
  );
  const existing = await ifPresent(lstat(destination));
  if (existing && (await matchesManagedCopy(destination, existing, marker))) {
    // Restore write bit temporarily if read-only so unlinking succeeds on Windows.
    await chmod(destination, 0o600).catch(() => undefined);
    await rm(destination, { force: true });
    await pruneEmptyParents(destination, profileHome);
  }
  await rm(markerPath, { force: true });
}

async function readAllMarkersStrict(
  markersDir: string,
): Promise<{ markerPath: string; marker: SharedAssetMarker }[]> {
  const entries = await ifPresent(readdir(markersDir, { withFileTypes: true }));
  if (!entries) {
    return [];
  }
  const results: { markerPath: string; marker: SharedAssetMarker }[] = [];
  for (const entry of entries) {
    if (!entry.name.endsWith(".json")) {
      continue;
    }
    const markerPath = join(markersDir, entry.name);
    const marker = await readMarkerFileStrict(markerPath);
    results.push({ markerPath, marker });
  }
  return results;
}

async function copyFileAndWriteMarker(
  entry: SharedFileSpec,
  destination: string,
  markerPath: string,
): Promise<void> {
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  const sha256 = await sha256File(entry.sourcePath);
  // Write ownership marker first so a failure cannot leave an untracked file behind.
  await writeJsonAtomic(markerPath, {
    kind: "copy",
    targetRelPath: entry.targetRelPath,
    sourcePath: entry.sourcePath,
    sha256,
    sourceMtimeMs: entry.sourceMtimeMs,
    sourceSize: entry.sourceSize,
  } satisfies SharedAssetMarker);
  try {
    await chmod(destination, 0o600).catch(() => undefined);
    await copyFile(entry.sourcePath, destination);
    if (process.platform !== "win32") {
      await chmod(destination, 0o444).catch(() => undefined);
    }
  } catch (error) {
    await rm(markerPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Synchronize allowlisted read-only host skills and instruction files into an
 * isolated profile home as verified snapshots while keeping ownership markers
 * outside `profileHome`.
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
    const existingMarkers = await readAllMarkersStrict(markersDir);
    for (const { markerPath, marker } of existingMarkers) {
      await removeManagedEntry(profileHome, markerPath, marker);
    }
    return;
  }

  const hostHomeDir = resolve(options.hostHomeDir ?? homedir());
  const resolvedProfileDir = await resolveSafePath(profileDir);
  const candidates = await collectAllowedFiles(
    options.runtime,
    hostHomeDir,
    options.hostEnv,
    profileDir,
    resolvedProfileDir,
  );

  const activeEntries = new Map<string, SharedFileSpec>();
  for (const entry of candidates) {
    activeEntries.set(entry.targetRelPath, entry);
  }

  const existingMarkers = await readAllMarkersStrict(markersDir);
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

  if (activeEntries.size === 0) {
    return;
  }

  await mkdir(profileHome, { recursive: true, mode: 0o700 });
  await mkdir(markersDir, { recursive: true, mode: 0o700 });

  for (const entry of activeEntries.values()) {
    const destination = await resolveTargetInsideHome(
      profileHome,
      entry.targetRelPath,
    );
    const markerPath = markerFilePath(markersDir, entry.targetRelPath);
    const markerRecord = existingMarkerByRelPath.get(entry.targetRelPath);
    const existing = await ifPresent(lstat(destination));

    if (!markerRecord) {
      if (existing) {
        // Never overwrite native or user-created files without a Yuki marker.
        continue;
      }
      await copyFileAndWriteMarker(entry, destination, markerPath);
      continue;
    }

    if (!existing) {
      await copyFileAndWriteMarker(entry, destination, markerPath);
      continue;
    }

    if (
      markerRecord.marker.sourceMtimeMs === entry.sourceMtimeMs &&
      markerRecord.marker.sourceSize === entry.sourceSize
    ) {
      continue;
    }
    if (
      !(await matchesManagedCopy(destination, existing, markerRecord.marker))
    ) {
      // Destination copy was modified locally inside the profile; leave it untouched.
      continue;
    }
    await copyFileAndWriteMarker(entry, destination, markerPath);
  }
}
