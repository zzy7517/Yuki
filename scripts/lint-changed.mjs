#!/usr/bin/env node
/**
 * Incremental oxlint gate ("block new violations, not legacy debt").
 *
 * Usage:
 *   node scripts/lint-changed.mjs [--base <git-ref>]
 *
 * Scope matches `package.json`'s `lint` script (`apps`, `packages`, `scripts`,
 * `test`, `tools`, `vitest.config.ts`). Newly added files must have 0
 * diagnostics; modified or renamed files must have 0 diagnostics on added or
 * modified lines.
 *
 * TypeScript files covered by a workspace `tsconfig.json` run with
 * `--type-aware`; plain JS files and scripts outside any `tsconfig.json` run
 * without `--type-aware` so untyped JS does not fail with synthetic `error`
 * types.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const LINT_ROOT_PREFIXES = [
  "apps/",
  "packages/",
  "scripts/",
  "test/",
  "tools/",
];
const LINT_EXACT_FILES = new Set(["vitest.config.ts"]);
const LINT_EXTENSIONS = /\.(?:[cm]?[jt]sx?)$/u;
const TS_EXTENSIONS = /\.(?:[cm]?tsx?)$/u;
const IGNORED_SEGMENTS = new Set(["node_modules", "dist", ".nsh"]);
const ZERO_SHA = /^0+$/u;
const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/u;
const WORKSPACE_MEMBER = /^(apps|packages)\/([^/]+)\/(.+)$/u;
const IGNORE_PATTERNS = [
  "**/node_modules/**",
  "**/dist/**",
  "**/.nsh/**",
  "**/*.gen.ts",
];

/** Normalize a repository-relative path to POSIX separators without leading `./`. */
export function normalizeRepoPath(rawPath) {
  let normalized = rawPath.replaceAll("\\", "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

/** Return whether `rawPath` falls inside `pnpm lint`'s scope. */
export function isLintablePath(rawPath) {
  const filePath = normalizeRepoPath(rawPath);
  if (filePath.endsWith(".gen.ts") || !LINT_EXTENSIONS.test(filePath)) {
    return false;
  }
  const segments = filePath.split("/");
  for (const segment of segments) {
    if (IGNORED_SEGMENTS.has(segment)) {
      return false;
    }
  }
  if (LINT_EXACT_FILES.has(filePath)) {
    return true;
  }
  return LINT_ROOT_PREFIXES.some((prefix) => filePath.startsWith(prefix));
}

/**
 * Return whether `rawPath` is a TypeScript file covered by a workspace
 * `tsconfig.json` (and therefore eligible for `oxlint --type-aware`).
 */
export function isTypeAwareTarget(repoRoot, rawPath) {
  const filePath = normalizeRepoPath(rawPath);
  if (!TS_EXTENSIONS.test(filePath)) {
    return false;
  }
  const match = WORKSPACE_MEMBER.exec(filePath);
  if (match === null) {
    return false;
  }
  const workspaceDir = `${match[1]}/${match[2]}`;
  const innerPath = match[3];
  const tsconfigPath = resolve(repoRoot, workspaceDir, "tsconfig.json");
  if (!existsSync(tsconfigPath)) {
    return false;
  }
  if (workspaceDir === "apps/client") {
    return !innerPath.startsWith("scripts/");
  }
  if (innerPath.startsWith("src/")) {
    return true;
  }
  if (innerPath.startsWith("test/")) {
    const rawConfig = readFileSync(tsconfigPath, "utf8");
    return rawConfig.includes('"test/');
  }
  return false;
}

/**
 * Parse `git diff --name-status -z -M --diff-filter=ACMR` and
 * `git ls-files --others --exclude-standard -z` into a map of
 * `repoPath -> "full" | "lines"`.
 */
export function parseChangedFiles(nameStatusZero, untrackedZero = "") {
  const targets = new Map();
  const tokens = nameStatusZero.split("\0");
  let index = 0;
  while (index < tokens.length) {
    const status = tokens[index];
    index += 1;
    if (status === undefined || status.length === 0) {
      continue;
    }
    const kind = status[0];
    if (kind === "R" || kind === "C") {
      const destination = tokens[index + 1];
      index += 2;
      if (destination !== undefined && isLintablePath(destination)) {
        targets.set(normalizeRepoPath(destination), "lines");
      }
      continue;
    }
    const filePath = tokens[index];
    index += 1;
    if (filePath === undefined || !isLintablePath(filePath)) {
      continue;
    }
    const normalized = normalizeRepoPath(filePath);
    targets.set(normalized, kind === "A" ? "full" : "lines");
  }

  for (const rawFile of untrackedZero.split("\0")) {
    if (rawFile.length === 0 || !isLintablePath(rawFile)) {
      continue;
    }
    targets.set(normalizeRepoPath(rawFile), "full");
  }
  return targets;
}

/**
 * Parse `git diff -U0 --no-color -M` output into a map of
 * `repoPath -> Set<1-based added/modified line number>`.
 */
export function parseAddedLinesByFile(unifiedDiff) {
  const addedByFile = new Map();
  let currentFile = null;
  for (const line of unifiedDiff.split(/\r?\n/u)) {
    if (line.startsWith("+++ b/")) {
      currentFile = normalizeRepoPath(line.slice(6));
      if (!addedByFile.has(currentFile)) {
        addedByFile.set(currentFile, new Set());
      }
      continue;
    }
    if (line.startsWith("+++ /dev/null")) {
      currentFile = null;
      continue;
    }
    if (currentFile === null || !line.startsWith("@@ ")) {
      continue;
    }
    const match = HUNK_HEADER.exec(line);
    if (match === null) {
      continue;
    }
    const startLine = Math.trunc(Number(match[1]));
    const lineCount = match[2] === undefined ? 1 : Math.trunc(Number(match[2]));
    const fileLines = addedByFile.get(currentFile);
    if (fileLines === undefined) {
      continue;
    }
    for (let offset = 0; offset < lineCount; offset += 1) {
      fileLines.add(startLine + offset);
    }
  }
  return addedByFile;
}

function diagnosticLines(diagnostic) {
  if (!Array.isArray(diagnostic.labels)) {
    return [];
  }
  const lines = [];
  for (const label of diagnostic.labels) {
    const line = label?.span?.line;
    if (typeof line === "number" && Number.isInteger(line) && line > 0) {
      lines.push(line);
    }
  }
  return lines;
}

/**
 * Filter oxlint JSON diagnostics to those introduced by the current change.
 * Config-level `typescript(tsconfig-error)` diagnostics are always preserved so
 * broken type-aware configs cannot silently pass.
 */
export function filterNewDiagnostics(
  diagnostics,
  targetModes,
  addedLinesByFile,
) {
  const newDiagnostics = [];
  let preExistingCount = 0;

  for (const diagnostic of diagnostics) {
    if (diagnostic.code === "typescript(tsconfig-error)") {
      newDiagnostics.push(diagnostic);
      continue;
    }
    const filePath = normalizeRepoPath(String(diagnostic.filename ?? ""));
    const mode = targetModes.get(filePath);
    if (mode === undefined) {
      continue;
    }
    if (mode === "full") {
      newDiagnostics.push(diagnostic);
      continue;
    }
    const addedLines = addedLinesByFile.get(filePath);
    const lines = diagnosticLines(diagnostic);
    const touchesAddedLine =
      addedLines !== undefined &&
      lines.some((lineNumber) => addedLines.has(lineNumber));
    if (touchesAddedLine) {
      newDiagnostics.push(diagnostic);
    } else {
      preExistingCount += 1;
    }
  }

  return {
    newDiagnostics,
    preExistingCount,
  };
}

function runGit(repoRoot, args, options = {}) {
  const result = spawnSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error !== undefined) {
    throw new Error(`git ${args.join(" ")} failed: ${result.error.message}`);
  }
  if (result.status !== 0 && options.allowFailure !== true) {
    const detail =
      result.stderr.trim() || `exit status ${String(result.status)}`;
    throw new Error(`git ${args.join(" ")} failed: ${detail}`);
  }
  return result;
}

function resolveBaseCommit(repoRoot, explicitBase) {
  const candidates = [];
  if (
    explicitBase !== undefined &&
    explicitBase.length > 0 &&
    !ZERO_SHA.test(explicitBase)
  ) {
    candidates.push({
      ref: explicitBase,
      useMergeBase: true,
      required: true,
    });
  }
  if (candidates.length === 0) {
    candidates.push(
      { ref: "origin/main", useMergeBase: true, required: false },
      { ref: "main", useMergeBase: true, required: false },
      { ref: "HEAD~1", useMergeBase: false, required: false },
    );
  }

  for (const candidate of candidates) {
    const verified = runGit(
      repoRoot,
      ["rev-parse", "--verify", "--quiet", `${candidate.ref}^{commit}`],
      { allowFailure: true },
    );
    if (verified.status !== 0) {
      if (candidate.required) {
        throw new Error(
          `Base ref "${candidate.ref}" does not exist in this repository.`,
        );
      }
      continue;
    }
    const commit = verified.stdout.trim();
    if (!candidate.useMergeBase) {
      return commit;
    }
    const merged = runGit(repoRoot, ["merge-base", commit, "HEAD"], {
      allowFailure: true,
    });
    return merged.status === 0 ? merged.stdout.trim() : commit;
  }

  throw new Error(
    "Unable to resolve a base commit (tried origin/main, main, HEAD~1). Pass --base <ref>.",
  );
}

function parseOxlintReport(stdout, stderr, status) {
  let report = null;
  try {
    report = JSON.parse(stdout);
  } catch (error) {
    const detail = stderr.trim() || stdout.trim().slice(0, 400);
    throw new Error(
      `oxlint returned invalid JSON (exit ${String(status)}): ${error.message}\n${detail}`,
      { cause: error },
    );
  }
  if (
    typeof report !== "object" ||
    report === null ||
    !Array.isArray(report.diagnostics) ||
    typeof report.number_of_files !== "number"
  ) {
    throw new Error(
      `oxlint JSON output is missing required fields (exit ${String(status)}).`,
    );
  }
  return report;
}

function runOxlintBatch(repoRoot, files, { typeAware }) {
  if (files.length === 0) {
    return { diagnostics: [], numberOfFiles: 0 };
  }
  const oxlintArgs = ["exec", "oxlint"];
  if (typeAware) {
    oxlintArgs.push("--type-aware");
  }
  oxlintArgs.push("--deny-warnings", "--format", "json");
  for (const pattern of IGNORE_PATTERNS) {
    oxlintArgs.push("--ignore-pattern", pattern);
  }
  oxlintArgs.push(...files);

  const result = spawnSync("pnpm", oxlintArgs, {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error !== undefined) {
    throw new Error(
      `Failed to spawn pnpm exec oxlint: ${result.error.message}`,
    );
  }
  const report = parseOxlintReport(result.stdout, result.stderr, result.status);
  if (report.number_of_files < files.length) {
    throw new Error(
      `oxlint scanned ${String(report.number_of_files)} file(s), expected at least ${String(files.length)}.`,
    );
  }
  return {
    diagnostics: report.diagnostics,
    numberOfFiles: report.number_of_files,
  };
}

function formatDiagnostic(diagnostic) {
  const firstLabel = Array.isArray(diagnostic.labels)
    ? diagnostic.labels[0]
    : undefined;
  const line = firstLabel?.span?.line;
  const column = firstLabel?.span?.column;
  const location =
    typeof line === "number" && typeof column === "number"
      ? `${diagnostic.filename}:${String(line)}:${String(column)}`
      : String(diagnostic.filename ?? "<unknown>");
  const code = String(diagnostic.code ?? "oxlint");
  const message = String(diagnostic.message ?? "");
  const help =
    typeof diagnostic.help === "string" && diagnostic.help.length > 0
      ? `\n    help: ${diagnostic.help}`
      : "";
  return `  ${location} [${code}] ${message}${help}`;
}

function parseCliArgs(argv) {
  let base = process.env.LINT_CHANGED_BASE;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--base") {
      const value = argv[index + 1];
      if (value === undefined || value.length === 0) {
        throw new Error("Missing value after --base.");
      }
      base = value;
      index += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return { base };
}

function main() {
  const { base } = parseCliArgs(process.argv.slice(2));
  const repoRoot = resolve(import.meta.dirname, "..");
  const baseCommit = resolveBaseCommit(repoRoot, base);

  const nameStatus = runGit(repoRoot, [
    "diff",
    "--name-status",
    "-z",
    "-M",
    "--diff-filter=ACMR",
    baseCommit,
  ]).stdout;
  const untracked = runGit(repoRoot, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ]).stdout;

  const targetModes = parseChangedFiles(nameStatus, untracked);
  const missingFiles = [];
  for (const filePath of targetModes.keys()) {
    if (!existsSync(resolve(repoRoot, filePath))) {
      missingFiles.push(filePath);
    }
  }
  for (const filePath of missingFiles) {
    targetModes.delete(filePath);
  }

  const targetFiles = [...targetModes.keys()].toSorted();
  if (targetFiles.length === 0) {
    console.log("[lint-changed] PASS: 0 lintable files changed.");
    return;
  }

  const typeAwareFiles = [];
  const syntaxFiles = [];
  for (const filePath of targetFiles) {
    if (isTypeAwareTarget(repoRoot, filePath)) {
      typeAwareFiles.push(filePath);
    } else {
      syntaxFiles.push(filePath);
    }
  }

  const hasTypeAwareClientFiles = typeAwareFiles.some((filePath) =>
    filePath.startsWith("apps/client/"),
  );
  if (
    hasTypeAwareClientFiles &&
    !existsSync(resolve(repoRoot, "apps/client/.nsh/tsconfig.json"))
  ) {
    throw new Error(
      'Changed files include apps/client/**, but apps/client/.nsh/tsconfig.json is missing. Run "pnpm typecheck:client" first.',
    );
  }

  const lineScopedFiles = targetFiles.filter(
    (filePath) => targetModes.get(filePath) === "lines",
  );
  const addedLinesByFile =
    lineScopedFiles.length === 0
      ? new Map()
      : parseAddedLinesByFile(
          runGit(repoRoot, [
            "diff",
            "-U0",
            "--no-color",
            "-M",
            baseCommit,
            "--",
            ...lineScopedFiles,
          ]).stdout,
        );

  const typeAwareResult = runOxlintBatch(repoRoot, typeAwareFiles, {
    typeAware: true,
  });
  const syntaxResult = runOxlintBatch(repoRoot, syntaxFiles, {
    typeAware: false,
  });
  const totalScanned =
    typeAwareResult.numberOfFiles + syntaxResult.numberOfFiles;
  const allDiagnostics = [
    ...typeAwareResult.diagnostics,
    ...syntaxResult.diagnostics,
  ];

  const { newDiagnostics, preExistingCount } = filterNewDiagnostics(
    allDiagnostics,
    targetModes,
    addedLinesByFile,
  );

  if (newDiagnostics.length > 0) {
    console.error(
      `[lint-changed] FAIL: ${String(newDiagnostics.length)} new oxlint diagnostic(s) across ${String(targetFiles.length)} changed file(s) (base ${baseCommit.slice(0, 8)}):`,
    );
    for (const diagnostic of newDiagnostics) {
      console.error(formatDiagnostic(diagnostic));
    }
    process.exit(1);
  }

  console.log(
    `[lint-changed] PASS: scanned ${String(totalScanned)} changed file(s) (${String(typeAwareResult.numberOfFiles)} type-aware, ${String(syntaxResult.numberOfFiles)} syntax), 0 new diagnostic(s) (${String(preExistingCount)} pre-existing outside diff, base ${baseCommit.slice(0, 8)}).`,
  );
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isEntrypoint) {
  try {
    main();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[lint-changed] ERROR: ${message}`);
    process.exit(1);
  }
}
