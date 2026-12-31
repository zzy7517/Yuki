/*
 * Local Cursor workspace & user skills directory discovery without starting Cursor.
 * Reads only SKILL.md frontmatter metadata, never exposing body contents.
 */
import { isUtf8 } from "node:buffer";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { isList, isRecord } from "@yuki/json";
import { parse } from "yaml";
import { spawnBoundedProcess, type BoundedProcessOutcome } from "./process";
import type {
  AvailableInstallation,
  InventoryOptions,
  InventoryResult,
  SkillEntry,
} from "./contracts";

const SKILL_BRANDS = [
  ".cursor",
  ".claude",
  ".codex",
  ".grok",
  ".agents",
] as const;
const SKILL_BRANDS_SET = new Set<string>(SKILL_BRANDS);
const DIRECT_SKIP = new Set(["node_modules", "__pycache__", "dist", "build"]);
const CODEX_SKIP = new Set([
  "imagegen",
  "openai-docs",
  "opneai-docs",
  "plugin-creator",
  "skill-creator",
  "skill-installer",
]);

interface ScanState {
  partial: boolean;
  readonly signal: AbortSignal;
}

function within(root: string, target: string): boolean {
  const child = relative(root, target);
  return (
    child === "" ||
    (child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child))
  );
}

function ignoredSkill(filePath: string): boolean {
  const parts = filePath.replaceAll("\\", "/").split("/");
  const root = parts.findIndex(
    (part, index) =>
      SKILL_BRANDS_SET.has(part) &&
      (parts[index + 1] === "skills" || parts[index + 1] === "skills-cursor"),
  );
  if (
    root !== -1 &&
    parts.slice(root + 2).some((part) => part.startsWith("."))
  ) {
    return true;
  }
  const codex = parts.lastIndexOf(".codex");
  return (
    codex !== -1 &&
    parts[codex + 1] === "skills" &&
    CODEX_SKIP.has(parts.at(-2) ?? "")
  );
}

function isMissingError(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) {
    return false;
  }
  const code = error.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function canonical(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch (error) {
    if (!isMissingError(error)) {
      throw error;
    }
    return target;
  }
}

async function directSkillFiles(
  root: string,
  scan: ScanState,
): Promise<string[]> {
  const pending: { directory: string; depth: number }[] = [
    { directory: root, depth: 0 },
  ];
  const seen = new Set<string>();
  const files: string[] = [];
  while (pending.length > 0) {
    scan.signal.throwIfAborted();
    const entry = pending.pop();
    if (entry === undefined || entry.depth > 10) {
      continue;
    }
    try {
      const resolvedDir = await realpath(entry.directory);
      if (seen.has(resolvedDir)) {
        continue;
      }
      seen.add(resolvedDir);
      for (const child of await readdir(entry.directory, {
        withFileTypes: true,
      })) {
        scan.signal.throwIfAborted();
        const childPath = join(entry.directory, child.name);
        const info = child.isSymbolicLink()
          ? await stat(childPath).catch(() => {
              scan.partial = true;
              return null;
            })
          : child;
        if (info === null) {
          continue;
        }
        if (
          info.isDirectory() &&
          !child.name.startsWith(".") &&
          !DIRECT_SKIP.has(child.name)
        ) {
          pending.push({ directory: childPath, depth: entry.depth + 1 });
        }
        if (info.isFile() && child.name === "SKILL.md") {
          files.push(childPath);
        }
      }
    } catch (error) {
      if (!isMissingError(error)) {
        scan.partial = true;
      }
    }
  }
  return files.toSorted((left, right) => left.localeCompare(right));
}

const NESTED_SKIP = [
  ...DIRECT_SKIP,
  ".git",
  ".turbo",
  ".next",
  ".cache",
  ".pnpm",
  ".yarn",
  ".vscode",
  ".idea",
  "out",
  "target",
  "venv",
  "logs",
  "tmp",
  "temp",
];

function canScanNested(cwd: string, home: string): boolean {
  if (cwd === home) {
    return false;
  }
  if (process.platform !== "darwin") {
    return true;
  }
  // Avoid triggering macOS privacy prompts by recursively scanning an ancestor.
  const protectedRoots = [
    "Desktop",
    "Documents",
    "Downloads",
    "Music",
    "Movies",
    "Pictures",
    "Library",
    ".Trash",
  ].map((name) => join(home, name));
  return ![...protectedRoots, "/Volumes"].some(
    (root) => root !== cwd && within(cwd.toLowerCase(), root.toLowerCase()),
  );
}

async function nestedSkillFiles(
  cwd: string,
  home: string,
  env: NodeJS.ProcessEnv,
  scan: ScanState,
): Promise<string[]> {
  if (!canScanNested(cwd, home)) {
    return [];
  }
  const list = async (
    command: string,
    args: string[],
  ): Promise<BoundedProcessOutcome> => {
    scan.signal.throwIfAborted();
    const child = spawnBoundedProcess(command, args, {
      cwd,
      env,
      maxStdout: 2 * 1024 * 1024,
    });
    const stop = (): void => {
      child.kill();
    };
    scan.signal.addEventListener("abort", stop, { once: true });
    try {
      return await child.done;
    } finally {
      scan.signal.removeEventListener("abort", stop);
      scan.signal.throwIfAborted();
    }
  };
  const git = ["-c", "core.fsmonitor=false"];
  const repo = await list("git", [
    ...git,
    "rev-parse",
    "--is-inside-work-tree",
  ]);
  if (repo.stdout.trim() !== "true") {
    return [];
  }

  // The CLI runtime has no SDK-bundled ripgrep. Git can enumerate both
  // tracked and untracked skills when no companion binary was supplied.
  const rg = env.CURSOR_RIPGREP_PATH;
  const patterns = [
    ...SKILL_BRANDS.map((brand) => `*/**/${brand}/skills/**/SKILL.md`),
    "*/**/.cursor/skills-cursor/**/SKILL.md",
  ];
  const result =
    rg === undefined
      ? await list("git", [
          ...git,
          "ls-files",
          "-z",
          "--cached",
          "--others",
          "--exclude-standard",
          "--",
          ...patterns.map((pattern) => `:(glob,icase)${pattern}`),
          ...NESTED_SKIP.map((name) => `:(exclude,glob,icase)**/${name}/**`),
        ])
      : await list(rg, [
          "--files",
          "--null",
          "--hidden",
          "--no-config",
          "--follow",
          "--threads",
          "2",
          ...patterns.flatMap((pattern) => ["--iglob", pattern]),
          ...NESTED_SKIP.flatMap((name) => ["--iglob", `!**/${name}/**`]),
        ]);
  if (
    result.tooMuch ||
    (result.code !== 0 && !(rg !== undefined && result.code === 1))
  ) {
    scan.partial = true;
  }
  return result.stdout
    .split("\0")
    .slice(0, -1)
    .map((path) => resolve(cwd, path));
}

function parseFrontmatter(text: string): Record<string, unknown> {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)(?<=\n)---(?:\r?\n|$)/u.exec(text);
  if (match === null) {
    return {};
  }
  const data: unknown = parse(match[1] ?? "", { logLevel: "error" });
  return isRecord(data) ? data : {};
}

function descriptionText(value: string | undefined): string {
  if (value === undefined) {
    return "";
  }
  const boundary = value.codePointAt(1535) ?? 0;
  return value.slice(0, boundary > 65_535 ? 1535 : 1536);
}

async function skillMetadata(
  filePath: string,
  scan: ScanState,
): Promise<Omit<SkillEntry, "source" | "scope"> | null | undefined> {
  scan.signal.throwIfAborted();
  try {
    const bytes = await readFile(filePath, { signal: scan.signal });
    if (!isUtf8(bytes) || bytes.includes(0)) {
      scan.partial = true;
      return null;
    }
    const data = parseFrontmatter(bytes.toString("utf8"));
    const raw = isRecord(data.metadata) ? data.metadata.surfaces : undefined;
    const surfaces =
      typeof raw === "string"
        ? raw
            .split(",")
            .map((part) => part.trim())
            .filter(Boolean)
        : raw;
    if (
      (isList(surfaces) && surfaces.length > 0 && !surfaces.includes("sdk")) ||
      data.alwaysApply === true
    ) {
      return undefined;
    }
    const description = descriptionText(
      typeof data.description === "string" ? data.description : undefined,
    );
    const disableModelInvocation = data["disable-model-invocation"] === true;
    if (description.length === 0 && !disableModelInvocation) {
      scan.partial = true;
      return null;
    }
    return {
      name: basename(dirname(filePath)),
      path: filePath,
      description,
      disableModelInvocation,
    };
  } catch {
    scan.partial = true;
    return null;
  }
}

function skillIdentity(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/");
  for (const brand of SKILL_BRANDS) {
    const offset = normalized.toLowerCase().indexOf(`/${brand}/`);
    if (offset !== -1) {
      return `${normalized.slice(0, offset)}::${normalized.slice(offset + brand.length + 2)}`;
    }
  }
  return filePath;
}

function applyOverlay(overlay: InventoryOptions["env"]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(overlay ?? {})) {
    if (value === null) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

/** Discover workspace and user Cursor skills from SKILL.md frontmatter only. */
export async function cursorSkills(
  _installation: AvailableInstallation,
  options: InventoryOptions = {},
): Promise<InventoryResult<SkillEntry>> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const env = applyOverlay(options.env);
  const home =
    (env.HOME !== undefined && env.HOME !== "" ? env.HOME : undefined) ??
    (env.USERPROFILE !== undefined && env.USERPROFILE !== ""
      ? env.USERPROFILE
      : undefined) ??
    homedir();
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 15_000;
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          controller.abort();
        }, timeoutMs)
      : undefined;
  timer?.unref();

  try {
    const scan: ScanState = { partial: false, signal: controller.signal };
    const roots = [
      join(cwd, ".cursor", "rules"),
      ...SKILL_BRANDS.map((brand) => join(cwd, brand, "skills")),
      ...SKILL_BRANDS.map((brand) => join(home, brand, "skills")),
    ];
    const files: string[] = [];
    for (const root of roots) {
      files.push(...(await directSkillFiles(root, scan)));
    }
    const realCwd = await canonical(cwd);
    const realHome = await canonical(home);
    files.push(...(await nestedSkillFiles(realCwd, realHome, env, scan)));
    const managed = await canonical(join(home, ".cursor", "skills-cursor"));
    const seenPaths = new Set<string>();
    const seenKeys = new Set<string>();
    const items: SkillEntry[] = [];

    for (const filePath of files) {
      scan.signal.throwIfAborted();
      if (ignoredSkill(filePath)) {
        continue;
      }
      const real = await canonical(filePath);
      if (seenPaths.has(real)) {
        continue;
      }
      seenPaths.add(real);
      if (
        (!within(realCwd, real) && !within(realHome, real)) ||
        within(managed, real)
      ) {
        continue;
      }
      const key = skillIdentity(filePath);
      if (seenKeys.has(key)) {
        continue;
      }
      const item = await skillMetadata(filePath, scan);
      if (item === undefined) {
        continue;
      }
      seenKeys.add(key);
      if (item === null) {
        continue;
      }
      const user = SKILL_BRANDS.some((brand) =>
        within(join(home, brand, "skills"), filePath),
      );
      items.push({
        ...item,
        source: user ? "user" : "workspace",
        scope: user ? "user" : "project",
      });
    }

    return {
      kind: "ok",
      scope: { kind: "workspace", cwd },
      observedAt: new Date().toISOString(),
      view: "discovered",
      items: items.toSorted(
        (left, right) =>
          Number(left.scope === "project") - Number(right.scope === "project"),
      ),
      partial: scan.partial,
    };
  } catch (error) {
    if (controller.signal.aborted) {
      return {
        kind: "unavailable",
        code: "timeout",
        reason: "Skill discovery timed out",
      };
    }
    return {
      kind: "unavailable",
      code: "query_failed",
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
