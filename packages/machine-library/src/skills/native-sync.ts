import { writeCatalog } from "../catalog-store";
/*
 * Native cross-runtime skill discovery, symlink sharing, `~/.agents/skills` deduplication,
 * and ownership tracking (`skill_applied`), aligned with Magpie's `skills.go` & `skills_shared.go`.
 *
 * Core guarantees:
 * 1. Skills already living in a runtime's skills directory or `~/.agents/skills` appear directly
 *    in the unified list without being moved or copied out of their original folder.
 * 2. Toggling another runtime creates a symlink (or marked copy where symlinks are unsupported)
 *    from that runtime's skills directory directly to the original folder and records ownership in
 *    `skill_applied`.
 * 3. Unchecking a runtime removes ONLY links/copies recorded in `skill_applied` and verified as
 *    Yuki-owned. Originals are never deleted or moved.
 * 4. If a skill lives in `~/.agents/skills`, every runtime with `readsShared: true` already reads
 *    it natively; Yuki reports those runtimes in `sharedRuntimes` and skips creating duplicate
 *    symlinks inside their individual directories.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { SkillNativePlace } from "@yuki/client-contracts";
import type { ResolvedSkillRoot } from "@yuki/runtimes";
import {
  skillDedupNative,
  skillPlanNativeSync,
  type NativeSkillDiskEntryInput,
} from "@yuki/native";
import {
  messageOf,
  type Store,
  sqlText,
  sqlNumber,
  rowOf,
} from "@yuki/host-core/store";
import { skillFile } from "./files";
import { identityOf } from "./frontmatter";
import {
  ensurePlaced,
  isOurs,
  MARKER,
  sharedSkillsDir,
  standingAt,
  takeAway,
  type Symlink,
} from "./place";

export const NATIVE_SKILL_PREFIX = "native:";

/** Stable ID for a native skill folder on disk. */
export function nativeSkillId(realPath: string): string {
  const normalized =
    process.platform === "win32"
      ? resolve(realPath).toLowerCase()
      : resolve(realPath);
  return `${NATIVE_SKILL_PREFIX}${createHash("sha256").update(normalized).digest("hex").slice(0, 16)}`;
}

export interface AppliedSkillRecord {
  sourcePath: string;
  skillName: string;
  runtime: string;
  targetPath: string;
  mode: "link" | "copy";
  updatedAt: number;
}

const readSqlSkillAppliedRow = rowOf({
  source_path: sqlText,
  skill_name: sqlText,
  runtime: sqlText,
  target_path: sqlText,
  mode: sqlText,
  updated_at: sqlNumber,
});

/** Persistent ownership table for Yuki-synced links/copies of native skills. */
export class SkillAppliedStore {
  constructor(
    private readonly store: Store,
    private readonly now: () => number = Date.now,
  ) {}

  async change(work: () => void): Promise<void> {
    await writeCatalog(this.store, work);
  }

  list(): AppliedSkillRecord[] {
    return this.store
      .readAll(
        readSqlSkillAppliedRow,
        "SELECT source_path, skill_name, runtime, target_path, mode, updated_at FROM skill_applied ORDER BY runtime, target_path",
      )
      .map((row) => ({
        sourcePath: row.source_path,
        skillName: row.skill_name,
        runtime: row.runtime,
        targetPath: row.target_path,
        mode: row.mode === "copy" ? "copy" : "link",
        updatedAt: Number(row.updated_at),
      }));
  }

  forSource(sourcePath: string): AppliedSkillRecord[] {
    return this.store
      .readAll(
        readSqlSkillAppliedRow,
        "SELECT source_path, skill_name, runtime, target_path, mode, updated_at FROM skill_applied WHERE source_path = ? ORDER BY runtime, target_path",
        sourcePath,
      )
      .map((row) => ({
        sourcePath: row.source_path,
        skillName: row.skill_name,
        runtime: row.runtime,
        targetPath: row.target_path,
        mode: row.mode === "copy" ? "copy" : "link",
        updatedAt: Number(row.updated_at),
      }));
  }

  record(input: {
    sourcePath: string;
    skillName: string;
    runtime: string;
    targetPath: string;
    mode: "link" | "copy";
  }): void {
    this.store.run(
      `INSERT INTO skill_applied (source_path, skill_name, runtime, target_path, mode, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(runtime, target_path) DO UPDATE SET
         source_path = excluded.source_path,
         skill_name = excluded.skill_name,
         mode = excluded.mode,
         updated_at = excluded.updated_at`,
      input.sourcePath,
      input.skillName,
      input.runtime,
      input.targetPath,
      input.mode,
      this.now(),
    );
  }

  forget(runtime: string, targetPath: string): void {
    this.store.run(
      "DELETE FROM skill_applied WHERE runtime = ? AND target_path = ?",
      runtime,
      targetPath,
    );
  }
}

export interface NativeSkill {
  id: string;
  name: string;
  description: string;
  frontmatter: "ok" | "unreadable";
  realPath: string;
  /** Original places where this skill lives (excluding Yuki-synced target links/copies). */
  places: SkillNativePlace[];
  /** True when the skill is present in `~/.agents/skills`. */
  inShared: boolean;
  /** Runtimes whose own directory holds the original (never deleted by Yuki). */
  nativeRuntimes: string[];
  /** Runtimes that automatically read this skill from `~/.agents/skills` (deduplicated). */
  sharedRuntimes: string[];
}

const norm = (value: string): string => {
  const resolved = resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

/** Whether `path` sits directly inside or under `root`. */
function isWithin(path: string, root: string): boolean {
  const a = norm(path);
  const b = norm(root);
  return a === b || a.startsWith(`${b}${sep}`);
}

/** Whether `real` holds a `.yuki-skill.json` marker belonging to a catalog skill. */
function isCatalogMarkedCopy(real: string): boolean {
  try {
    const markerPath = join(real, MARKER);
    if (!statSync(markerPath).isFile()) {
      return false;
    }
    const parsed: unknown = JSON.parse(readFileSync(markerPath, "utf8"));
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      "id" in parsed &&
      typeof parsed.id === "string" &&
      !parsed.id.startsWith(NATIVE_SKILL_PREFIX)
    );
  } catch {
    return false;
  }
}

/**
 * Scan every runtime's skills directory and `~/.agents/skills` for user-owned skills that are
 * not managed inside Yuki's `<dataDir>/skills/` library.
 * Entries recorded in `skill_applied` (links/copies created by Yuki for cross-runtime sharing)
 * are skipped as original owners so unchecking can cleanly remove them.
 */
export function discoverNativeSkills(options: {
  home: string;
  roots: readonly ResolvedSkillRoot[];
  libraryDir: string;
  catalogTaken: (name: string) => boolean;
  applied: readonly AppliedSkillRecord[];
}): NativeSkill[] {
  const { home, roots, libraryDir, catalogTaken, applied } = options;
  const sharedDir = sharedSkillsDir(home);
  const appliedByTarget = new Map<string, AppliedSkillRecord>();
  for (const rec of applied) {
    appliedByTarget.set(`${rec.runtime}\u0000${resolve(rec.targetPath)}`, rec);
  }

  const placesToScan: { where: string; directory: string }[] = [
    ...roots.map((root) => ({
      where: root.runtime,
      directory: root.directory,
    })),
    { where: "agents", directory: sharedDir },
  ];

  const scanned: {
    where: string;
    targetPath: string;
    realPath: string;
    entryName: string;
    fact: NativeSkillDiskEntryInput;
  }[] = [];

  for (const scan of placesToScan) {
    let entries;
    try {
      entries = readdirSync(scan.directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const targetPath = join(scan.directory, entry.name);
      const appliedRec = appliedByTarget.get(
        `${scan.where}\u0000${resolve(targetPath)}`,
      );
      const skipAppliedOurs =
        appliedRec !== undefined &&
        isOurs(
          standingAt(
            nativeSkillId(appliedRec.sourcePath),
            appliedRec.sourcePath,
            targetPath,
          ),
        );
      const skipCatalogTaken = catalogTaken(entry.name);
      if (
        skipAppliedOurs ||
        skipCatalogTaken ||
        skillFile(targetPath) === undefined
      ) {
        continue;
      }
      let real: string;
      try {
        real = realpathSync(targetPath);
      } catch {
        continue;
      }
      const skipLibraryOrCatalogCopy =
        isWithin(real, libraryDir) || isCatalogMarkedCopy(real);
      const targetKey = norm(targetPath).replace(/^\\\\\?\\/u, "");
      scanned.push({
        where: scan.where,
        targetPath,
        realPath: real,
        entryName: entry.name,
        fact: {
          where: scan.where,
          targetPathKey: targetKey,
          realPathKey: real,
          isWithinShared: isWithin(real, sharedDir),
          skipAppliedOurs,
          skipCatalogTaken,
          skipLibraryOrCatalogCopy,
        },
      });
    }
  }

  const groups = skillDedupNative(
    scanned.map((item) => item.fact),
    roots,
  );
  const result: NativeSkill[] = [];
  for (const group of groups) {
    const first = scanned[group.firstEntryIndex];
    if (first === undefined) {
      continue;
    }
    let about: ReturnType<typeof identityOf> = undefined;
    try {
      about = identityOf(
        readFileSync(skillFile(first.realPath) ?? "", "utf8"),
        first.entryName,
      );
    } catch {
      about = undefined;
    }
    const places: SkillNativePlace[] = [];
    for (const idx of group.placeIndices) {
      const item = scanned[idx];
      if (item !== undefined) {
        places.push({ where: item.where, path: item.targetPath });
      }
    }
    result.push({
      id: nativeSkillId(first.realPath),
      name: about?.name ?? first.entryName,
      description: about?.description ?? "",
      frontmatter: about?.frontmatter ?? "ok",
      realPath: first.realPath,
      places,
      inShared: group.inShared,
      nativeRuntimes: group.nativeRuntimes,
      sharedRuntimes: group.sharedRuntimes,
    });
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Whether a catalog skill with `name` is already present in `~/.agents/skills/<name>` (either
 * user-placed or linked), meaning `readsShared` runtimes read it without a second link.
 */
export function isPresentInSharedDir(home: string, skillName: string): boolean {
  const candidate = join(sharedSkillsDir(home), skillName);
  return skillFile(candidate) !== undefined;
}

/**
 * Synchronize a native skill to the desired runtimes:
 * - Removes Yuki-synced links/copies (`skill_applied`) for runtimes no longer wanted (or already
 *   covered natively / via `~/.agents/skills`), never touching originals.
 * - Creates symlinks (or marked copies) for newly selected runtimes not already covered natively
 *   or via `~/.agents/skills` deduplication, recording ownership in `skill_applied`.
 */
export async function syncNativeSkill(options: {
  skill: NativeSkill;
  wantedRuntimes: ReadonlySet<string>;
  roots: readonly ResolvedSkillRoot[];
  applied: SkillAppliedStore;
  symlink: Symlink;
  toBackups: (label: string) => (copy: string) => Promise<void>;
  warn: (message: string) => void;
}): Promise<{ errors: Record<string, string> }> {
  const { skill, wantedRuntimes, roots, applied, symlink, toBackups, warn } =
    options;
  const errors: Record<string, string> = {};
  const rootByRuntime = new Map(roots.map((root) => [root.runtime, root]));
  const existingApplied = applied.forSource(skill.realPath);
  const wantedList = [...wantedRuntimes];
  const plan = skillPlanNativeSync({
    nativeRuntimes: skill.nativeRuntimes,
    sharedRuntimes: skill.sharedRuntimes,
    wantedRuntimes: wantedList,
    rootRuntimes: roots.map((root) => root.runtime),
    appliedRuntimes: existingApplied.map((rec) => rec.runtime),
  });

  // 1. Remove Yuki-applied links/copies for runtimes no longer wanted (or now natively covered).
  for (const idx of plan.retractIndices) {
    const rec = existingApplied[idx];
    if (rec === undefined) {
      continue;
    }
    try {
      await takeAway(
        skill.id,
        skill.realPath,
        rec.targetPath,
        toBackups(`${rec.runtime}-${skill.name}`),
      );
      await applied.change(() => {
        applied.forget(rec.runtime, rec.targetPath);
      });
    } catch (error) {
      const detail = messageOf(error);
      errors[rec.runtime] = detail;
      warn(
        `[skills] could not remove synced link for ${skill.name} at ${rec.targetPath}: ${detail}`,
      );
    }
  }

  // 2. Place symlinks/copies for wanted runtimes that do not already own/share the skill.
  for (const runtime of plan.placeRuntimes) {
    const root = rootByRuntime.get(runtime);
    if (root === undefined) {
      continue;
    }
    const targetPath = join(root.directory, skill.name);
    const standing = await ensurePlaced({
      id: skill.id,
      library: skill.realPath,
      target: targetPath,
      symlink,
      aside: toBackups(`${runtime}-${skill.name}`),
    });
    if (standing.state === "linked" || standing.state === "copied") {
      await applied.change(() => {
        applied.record({
          sourcePath: skill.realPath,
          skillName: skill.name,
          runtime,
          targetPath,
          mode: standing.state === "copied" ? "copy" : "link",
        });
      });
    } else if (standing.state === "error") {
      errors[runtime] = standing.detail;
      warn(
        `[skills] could not share ${skill.name} to ${targetPath}: ${standing.detail}`,
      );
    }
  }

  return { errors };
}
