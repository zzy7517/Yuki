import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  filterNewDiagnostics,
  isLintablePath,
  isTypeAwareTarget,
  parseAddedLinesByFile,
  parseChangedFiles,
} from "./lint-changed.mjs";

test("isLintablePath mirrors pnpm lint scope and exclusions", () => {
  assert.equal(isLintablePath("apps/host/src/index.ts"), true);
  assert.equal(isLintablePath("apps/client/src/app.tsx"), true);
  assert.equal(isLintablePath("packages/host-core/src/git.ts"), true);
  assert.equal(isLintablePath("scripts/lint-changed.mjs"), true);
  assert.equal(isLintablePath("vitest.config.ts"), true);

  assert.equal(isLintablePath("apps/client/.nsh/generated.ts"), false);
  assert.equal(isLintablePath("apps/host/dist/index.js"), false);
  assert.equal(isLintablePath("packages/host-core/src/foo.gen.ts"), false);
  assert.equal(isLintablePath("docs/code-standards.md"), false);
  assert.equal(isLintablePath("package.json"), false);
});

test("isTypeAwareTarget matches workspace tsconfig coverage", () => {
  const repoRoot = resolve(import.meta.dirname, "..");
  assert.equal(isTypeAwareTarget(repoRoot, "apps/host/src/access.ts"), true);
  assert.equal(
    isTypeAwareTarget(
      repoRoot,
      "apps/host/test/architecture-boundaries.test.ts",
    ),
    true,
  );
  assert.equal(
    isTypeAwareTarget(repoRoot, "apps/client/src/navigation/sidebar.tsx"),
    true,
  );
  assert.equal(
    isTypeAwareTarget(repoRoot, "packages/host-core/src/git.ts"),
    true,
  );

  assert.equal(
    isTypeAwareTarget(repoRoot, "apps/client/scripts/check-design-values.ts"),
    false,
  );
  assert.equal(
    isTypeAwareTarget(repoRoot, "packages/host-core/test/sample.test.ts"),
    false,
  );
  assert.equal(isTypeAwareTarget(repoRoot, "scripts/lint-changed.mjs"), false);
  assert.equal(isTypeAwareTarget(repoRoot, "apps/host/supervisor.mjs"), false);
});

test("parseChangedFiles marks added and untracked files full and modified/renamed files lines", () => {
  const nameStatus = [
    "A",
    "apps/host/src/new-file.ts",
    "M",
    "apps/host/src/existing.ts",
    "R100",
    "apps/host/src/old-name.ts",
    "apps/host/src/new-name.ts",
    "M",
    "docs/code-standards.md",
    "",
  ].join("\0");
  const untracked = ["scripts/extra.mjs", "README.md", ""].join("\0");

  const targets = parseChangedFiles(nameStatus, untracked);
  assert.deepEqual(
    [...targets.entries()],
    [
      ["apps/host/src/new-file.ts", "full"],
      ["apps/host/src/existing.ts", "lines"],
      ["apps/host/src/new-name.ts", "lines"],
      ["scripts/extra.mjs", "full"],
    ],
  );
});

test("parseAddedLinesByFile extracts added and modified line ranges and ignores pure deletions", () => {
  const diff = [
    "diff --git a/apps/host/src/a.ts b/apps/host/src/a.ts",
    "--- a/apps/host/src/a.ts",
    "+++ b/apps/host/src/a.ts",
    "@@ -10,0 +11,3 @@",
    "+const a = 1;",
    "+const b = 2;",
    "+const c = 3;",
    "@@ -20,2 +23,0 @@",
    "-removed1",
    "-removed2",
    "@@ -30 +31 @@",
    "-old",
    "+new",
  ].join("\n");

  const byFile = parseAddedLinesByFile(diff);
  assert.deepEqual(
    [...(byFile.get("apps/host/src/a.ts") ?? [])],
    [11, 12, 13, 31],
  );
});

test("filterNewDiagnostics blocks all diagnostics in new files and only diff-line diagnostics in modified files", () => {
  const targetModes = new Map([
    ["apps/host/src/new.ts", "full"],
    ["apps/host/src/mod.ts", "lines"],
  ]);
  const addedLines = new Map([["apps/host/src/mod.ts", new Set([42])]]);
  const diagnostics = [
    {
      filename: "apps/host/src/new.ts",
      code: "typescript(no-explicit-any)",
      message: "Unexpected any",
      labels: [{ span: { line: 3, column: 10 } }],
    },
    {
      filename: "apps/host/src/mod.ts",
      code: "eslint(curly)",
      message: "Legacy line",
      labels: [{ span: { line: 10, column: 1 } }],
    },
    {
      filename: "apps/host/src/mod.ts",
      code: "typescript(no-non-null-assertion)",
      message: "New non-null assertion",
      labels: [{ span: { line: 42, column: 12 } }],
    },
    {
      filename: "apps/client/tsconfig.json",
      code: "typescript(tsconfig-error)",
      message: "Invalid tsconfig",
      labels: [],
    },
  ];

  const { newDiagnostics, preExistingCount } = filterNewDiagnostics(
    diagnostics,
    targetModes,
    addedLines,
  );
  assert.equal(preExistingCount, 1);
  assert.deepEqual(
    newDiagnostics.map((item) => `${item.filename}:${item.code}`),
    [
      "apps/host/src/new.ts:typescript(no-explicit-any)",
      "apps/host/src/mod.ts:typescript(no-non-null-assertion)",
      "apps/client/tsconfig.json:typescript(tsconfig-error)",
    ],
  );
});

test("real oxlint catches a violating script and accepts a clean script", () => {
  const repoRoot = resolve(import.meta.dirname, "..");
  const tempDir = mkdtempSync(join(repoRoot, "scripts", ".lint-changed-test-"));
  const badFile = join(tempDir, "bad.mjs");
  const cleanFile = join(tempDir, "clean.mjs");
  try {
    writeFileSync(
      badFile,
      "export function bad(flag) { if (flag) return 1; return 2; }\n",
    );
    writeFileSync(
      cleanFile,
      "export function clean(flag) {\n  if (flag) {\n    return 1;\n  }\n  return 2;\n}\n",
    );

    const badRun = spawnSync(
      "pnpm",
      ["exec", "oxlint", "--deny-warnings", "--format", "json", badFile],
      { cwd: repoRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );
    assert.equal(badRun.error, undefined);
    const badReport = JSON.parse(badRun.stdout);
    assert.equal(badReport.number_of_files, 1);
    assert.ok(badReport.diagnostics.length > 0);

    const cleanRun = spawnSync(
      "pnpm",
      ["exec", "oxlint", "--deny-warnings", "--format", "json", cleanFile],
      { cwd: repoRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );
    assert.equal(cleanRun.error, undefined);
    const cleanReport = JSON.parse(cleanRun.stdout);
    assert.equal(cleanReport.number_of_files, 1);
    assert.equal(cleanReport.diagnostics.length, 0);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("real type-aware oxlint catches unsafe TypeScript and accepts clean TypeScript", () => {
  const repoRoot = resolve(import.meta.dirname, "..");
  const tempDir = mkdtempSync(
    join(repoRoot, "apps", "host", "test", ".lint-changed-ts-"),
  );
  const badTs = join(tempDir, "bad.ts");
  const cleanTs = join(tempDir, "clean.ts");
  try {
    writeFileSync(
      badTs,
      "export function bad(value: string | undefined): number {\n  return value!.length;\n}\n",
    );
    writeFileSync(
      cleanTs,
      "export function clean(value: string | undefined): number {\n  if (value === undefined) {\n    return 0;\n  }\n  return value.length;\n}\n",
    );

    const badRun = spawnSync(
      "pnpm",
      [
        "exec",
        "oxlint",
        "--type-aware",
        "--deny-warnings",
        "--format",
        "json",
        badTs,
      ],
      { cwd: repoRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );
    assert.equal(badRun.error, undefined);
    const badReport = JSON.parse(badRun.stdout);
    assert.equal(badReport.number_of_files, 1);
    assert.ok(
      badReport.diagnostics.some(
        (item) => item.code === "typescript(no-non-null-assertion)",
      ),
    );

    const cleanRun = spawnSync(
      "pnpm",
      [
        "exec",
        "oxlint",
        "--type-aware",
        "--deny-warnings",
        "--format",
        "json",
        cleanTs,
      ],
      { cwd: repoRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );
    assert.equal(cleanRun.error, undefined);
    const cleanReport = JSON.parse(cleanRun.stdout);
    assert.equal(cleanReport.number_of_files, 1);
    assert.equal(cleanReport.diagnostics.length, 0);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
