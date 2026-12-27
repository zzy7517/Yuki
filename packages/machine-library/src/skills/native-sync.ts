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
  sameFolder,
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

/** Whether `path` sits directly inside or under `root`. */
function isWithin(path: string, root: string): boolean {
  const norm = (value: string): string => {
    const resolved = resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const a = norm(path);
  const b = norm(root);
  return a === b || a.startsWith(`${b}${sep}`);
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

  const byReal = new Map<
    string,
    {
      name: string;
      description: string;
      frontmatter: "ok" | "unreadable";
      places: SkillNativePlace[];
    }
  >();

  for (const scan of placesToScan) {
    let entries;
    try {
      entries = readdirSync(scan.directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const targetPath = join(scan.directory, entry.name);
      // Skip links/copies that Yuki itself created when sharing a native skill.
      const appliedRec = appliedByTarget.get(
        `${scan.where}\u0000${resolve(targetPath)}`,
      );
      if (appliedRec !== undefined) {
        const standing = standingAt(
          nativeSkillId(appliedRec.sourcePath),
          appliedRec.sourcePath,
          targetPath,
        );
        if (isOurs(standing)) {
          continue;
        }
      }
      if (catalogTaken(entry.name) || skillFile(targetPath) === undefined) {
        continue;
      }
      let real: string;
      try {
        real = realpathSync(targetPath);
      } catch {
        continue;
      }
      // Skip links into Yuki's own catalog directory.
      if (isWithin(real, libraryDir)) {
        continue;
      }
      // Skip marked copies that belong to a catalog skill.
      try {
        if (statSync(join(real, MARKER)).isFile()) {
          const parsed = JSON.parse(
            readFileSync(join(real, MARKER), "utf8"),
          ) as { id?: unknown };
          if (
            typeof parsed.id === "string" &&
            !parsed.id.startsWith(NATIVE_SKILL_PREFIX)
          ) {
            continue;
          }
        }
      } catch {
        // Not a marked copy.
      }
      const existing = byReal.get(real);
      if (existing !== undefined) {
        if (
          !existing.places.some(
            (p) => p.where === scan.where && sameFolder(p.path, targetPath),
          )
        ) {
          existing.places.push({ where: scan.where, path: targetPath });
        }
        continue;
      }
      let about;
      try {
        about = identityOf(
          readFileSync(skillFile(real) ?? "", "utf8"),
          entry.name,
        );
      } catch {
        about = undefined;
      }
      byReal.set(real, {
        name: about?.name ?? entry.name,
        description: about?.description ?? "",
        frontmatter: about?.frontmatter ?? "ok",
        places: [{ where: scan.where, path: targetPath }],
      });
    }
  }

  const result: NativeSkill[] = [];
  for (const [realPath, info] of byReal) {
    const inShared =
      info.places.some((place) => place.where === "agents") ||
      isWithin(realPath, sharedDir);
    const nativeRuntimes = [
      ...new Set(
        info.places
          .filter((place) => place.where !== "agents")
          .map((place) => place.where),
      ),
    ];
    const sharedRuntimes = inShared
      ? roots.filter((root) => root.readsShared).map((root) => root.runtime)
      : [];
    result.push({
      id: nativeSkillId(realPath),
      name: info.name,
      description: info.description,
      frontmatter: info.frontmatter,
      realPath,
      places: info.places,
      inShared,
      nativeRuntimes,
      sharedRuntimes,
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
  const covered = new Set<string>([
    ...skill.nativeRuntimes,
    ...skill.sharedRuntimes,
  ]);
  const rootByRuntime = new Map(roots.map((root) => [root.runtime, root]));

  // 1. Remove Yuki-applied links/copies for runtimes no longer wanted (or now natively covered).
  for (const rec of applied.forSource(skill.realPath)) {
    const stillNeeded =
      wantedRuntimes.has(rec.runtime) && !covered.has(rec.runtime);
    if (stillNeeded) {
      continue;
    }
    try {
      await takeAway(
        skill.id,
        skill.realPath,
        rec.targetPath,
        toBackups(`${rec.runtime}-${skill.name}`),
      );
      applied.forget(rec.runtime, rec.targetPath);
    } catch (error) {
      const detail = messageOf(error);
      errors[rec.runtime] = detail;
      warn(
        `[skills] could not remove synced link for ${skill.name} at ${rec.targetPath}: ${detail}`,
      );
    }
  }

  // 2. Place symlinks/copies for wanted runtimes that do not already own/share the skill.
  for (const runtime of wantedRuntimes) {
    if (covered.has(runtime)) {
      continue;
    }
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
      applied.record({
        sourcePath: skill.realPath,
        skillName: skill.name,
        runtime,
        targetPath,
        mode: standing.state === "copied" ? "copy" : "link",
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
