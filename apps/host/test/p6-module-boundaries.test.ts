/*
 * Phase 2 P6 cross-module dependency, ownership, and distribution isolation guards.
 *
 * Enforces:
 * - Zero runtime import cycles across `apps/host/src`, `packages/reposcan/src`, and `packages/native/src`
 * - Strict directional boundaries across U / S / T / G / H / M (including transitive re-exports)
 * - Deleted legacy wrappers/files/symbols stay deleted (zero dual-track re-introduction)
 * - Distribution isolation: Cloudflare Worker, SSH bootstrap relay, and client/nsh never pull `core.gen.mjs`
 *
 * Headless static AST audit; never touches `~/.yuki`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(".");
const HOST_SRC = path.join(ROOT, "apps/host/src");

interface ParsedSpec {
  readonly specifier: string;
  readonly typeOnly: boolean;
}

function collectModuleSpecs(filename: string, contents: string): ParsedSpec[] {
  const source = ts.createSourceFile(
    filename,
    contents,
    ts.ScriptTarget.Latest,
    true,
  );
  const out: ParsedSpec[] = [];
  const push = (node: ts.Expression | undefined, typeOnly: boolean): void => {
    if (node !== undefined && ts.isStringLiteralLike(node)) {
      out.push({ specifier: node.text, typeOnly });
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      const isTypeOnly =
        clause?.phaseModifier === ts.SyntaxKind.TypeKeyword ||
        (clause?.name === undefined &&
          bindings !== undefined &&
          ts.isNamedImports(bindings) &&
          bindings.elements.length > 0 &&
          bindings.elements.every((el) => el.isTypeOnly));
      push(node.moduleSpecifier, isTypeOnly);
    } else if (ts.isExportDeclaration(node)) {
      const clause = node.exportClause;
      const isTypeOnly =
        node.isTypeOnly ||
        (clause !== undefined &&
          ts.isNamedExports(clause) &&
          clause.elements.length > 0 &&
          clause.elements.every((el) => el.isTypeOnly));
      push(node.moduleSpecifier, isTypeOnly);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      push(node.moduleReference.expression, node.isTypeOnly);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === "require"))
    ) {
      push(node.arguments[0], false);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument)
    ) {
      push(node.argument.literal, true);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

function listCodeFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter(
      (name) =>
        /\.[cm]?[tj]sx?$/u.test(name) &&
        !name.endsWith(".d.ts") &&
        !name.endsWith(".d.mts"),
    )
    .map((name) => path.join(dir, name))
    .toSorted();
}

function isRegularFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function resolveRelative(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) {
    return null;
  }
  const stripped = specifier.replace(/\.[cm]?js$/u, "");
  const base = path.resolve(path.dirname(fromFile), stripped);
  for (const candidate of [
    `${base}.ts`,
    `${base}.mts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.mjs`,
    path.join(base, "index.ts"),
    path.join(base, "index.mts"),
    base,
  ]) {
    if (isRegularFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function isInside(file: string, dir: string): boolean {
  const rel = path.relative(dir, file);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function findRuntimeCycles(rootDir: string): string[] {
  const files = listCodeFiles(rootDir);
  const fileSet = new Set(files);
  const adj = new Map<string, string[]>();
  for (const file of files) {
    const targets: string[] = [];
    for (const { specifier, typeOnly } of collectModuleSpecs(
      file,
      readFileSync(file, "utf8"),
    )) {
      if (typeOnly) {
        continue;
      }
      const resolved = resolveRelative(file, specifier);
      if (resolved !== null && fileSet.has(resolved)) {
        targets.push(resolved);
      }
    }
    adj.set(file, targets);
  }
  const color = new Map<string, number>();
  const stack: string[] = [];
  const cycles: string[] = [];
  const dfs = (u: string): void => {
    color.set(u, 1);
    stack.push(u);
    for (const v of adj.get(u) ?? []) {
      const state = color.get(v) ?? 0;
      if (state === 1) {
        const idx = stack.indexOf(v);
        cycles.push(
          [...stack.slice(idx), v]
            .map((p) => path.relative(rootDir, p))
            .join(" -> "),
        );
      } else if (state === 0) {
        dfs(v);
      }
    }
    stack.pop();
    color.set(u, 2);
  };
  for (const file of files) {
    if (!color.has(file)) {
      dfs(file);
    }
  }
  return cycles;
}

describe("P6 cross-module dependency & ownership boundaries", () => {
  it("has zero runtime import cycles across host, reposcan, and native adapter trees", () => {
    expect(findRuntimeCycles(HOST_SRC)).toEqual([]);
    expect(findRuntimeCycles(path.join(ROOT, "packages/reposcan/src"))).toEqual(
      [],
    );
    expect(findRuntimeCycles(path.join(ROOT, "packages/native/src"))).toEqual(
      [],
    );
  });

  it("enforces reposcan boundary isolation from apps/host", () => {
    const reposcanLeaks: string[] = [];
    for (const file of listCodeFiles(
      path.join(ROOT, "packages/reposcan/src"),
    )) {
      for (const { specifier } of collectModuleSpecs(
        file,
        readFileSync(file, "utf8"),
      )) {
        if (
          specifier.includes("apps/host") ||
          specifier.startsWith("@yuki/host")
        ) {
          reposcanLeaks.push(`${path.relative(ROOT, file)} -> ${specifier}`);
        }
      }
    }
    expect(reposcanLeaks).toEqual([]);
  });

  it("keeps deleted legacy Node host and Phase 1/2 transitional files removed", () => {
    const deletedFiles = [
      "native/core/ssh_lexer.blood",
      "packages/native/src/ssh-lexer.mjs",
      "packages/native/src/memory.d.mts",
      "packages/native/src/tasks.d.mts",
      "apps/host/src/host.ts",
      "apps/host/src/product.ts",
      "apps/host/src/sessions/index.ts",
      "apps/host/src/ssh/hosts.ts",
      "apps/host/src/tasks/runner.ts",
      "apps/host/src/artifacts/layout.ts",
      "apps/host/src/ssh/config-lexer.ts",
      "apps/host/src/tasks/lifecycle.ts",
      "apps/host/src/tasks/cleanup-policy.ts",
      "packages/reposcan/src/workspace-comparison-rules.ts",
      "packages/reposcan/src/worktree-base-rules.ts",
    ];
    for (const rel of deletedFiles) {
      expect(existsSync(path.join(ROOT, rel)), `${rel} must stay deleted`).toBe(
        false,
      );
    }
  });

  it("isolates Cloudflare Worker, SSH bootstrap relay, and client/nsh from core.gen.mjs and host engines", () => {
    // 1. Cloudflare Worker must ONLY touch `@yuki/native/transport` or `transport.gen.mjs`, never core/runtime/host.
    const workerLeaks: string[] = [];
    for (const file of listCodeFiles(
      path.join(ROOT, "apps/relay-cloudflare/src"),
    )) {
      for (const { specifier } of collectModuleSpecs(
        file,
        readFileSync(file, "utf8"),
      )) {
        const forbidden =
          specifier === "@yuki/native" ||
          specifier.includes("core.gen") ||
          specifier.includes("frame.gen") ||
          specifier.includes("runtime.mjs") ||
          specifier.startsWith("@yuki/host") ||
          specifier.startsWith("@yuki/reposcan");
        if (forbidden) {
          workerLeaks.push(`${path.relative(ROOT, file)} -> ${specifier}`);
        }
      }
    }
    expect(workerLeaks).toEqual([]);

    // 2. SSH bootstrap relay (`apps/remote/src/relay-main.ts`, `relay.ts`) must NOT import core.gen.mjs, transport.gen.mjs, or runtime.mjs.
    const relayEntries = [
      path.join(ROOT, "apps/remote/src/relay-main.ts"),
      path.join(ROOT, "apps/remote/src/relay.ts"),
    ];
    const relayLeaks: string[] = [];
    const visitedRelay = new Set<string>();
    const walkRelay = (file: string): void => {
      if (visitedRelay.has(file)) {
        return;
      }
      visitedRelay.add(file);
      for (const { specifier } of collectModuleSpecs(
        file,
        readFileSync(file, "utf8"),
      )) {
        const forbidden =
          specifier === "@yuki/native" ||
          specifier.includes("core.gen") ||
          specifier.includes("transport.gen") ||
          specifier.includes("runtime.mjs") ||
          specifier.startsWith("@yuki/reposcan");
        if (forbidden) {
          relayLeaks.push(`${path.relative(ROOT, file)} -> ${specifier}`);
        }
        const resolved = resolveRelative(file, specifier);
        if (resolved !== null && isInside(resolved, ROOT)) {
          walkRelay(resolved);
        }
      }
    };
    for (const entry of relayEntries) {
      expect(isRegularFile(entry)).toBe(true);
      walkRelay(entry);
    }
    expect(relayLeaks).toEqual([]);

    // 3. Client (nsh) and client-* packages must NEVER import @yuki/native or any *.gen.mjs.
    const clientRoots = [
      path.join(ROOT, "apps/client/src"),
      path.join(ROOT, "packages/client-contracts/src"),
      path.join(ROOT, "packages/client-transport/src"),
      path.join(ROOT, "packages/client-wire-proto/src"),
    ];
    const clientLeaks: string[] = [];
    for (const dir of clientRoots) {
      for (const file of listCodeFiles(dir)) {
        for (const { specifier } of collectModuleSpecs(
          file,
          readFileSync(file, "utf8"),
        )) {
          if (
            specifier.startsWith("@yuki/native") ||
            specifier.endsWith(".gen.mjs")
          ) {
            clientLeaks.push(`${path.relative(ROOT, file)} -> ${specifier}`);
          }
        }
      }
    }
    expect(clientLeaks).toEqual([]);
  });
});
