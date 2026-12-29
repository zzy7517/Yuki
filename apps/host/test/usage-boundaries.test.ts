import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const HOST_SRC = path.resolve("apps/host/src");
const USAGE_ROOT = path.join(HOST_SRC, "usage");
const SESSIONS_ROOT = path.join(HOST_SRC, "sessions");

const MOVED_COUNTER_EXPORTS = new Set([
  "ChargedBaseline",
  "UsageDelta",
  "isTokenTotals",
  "parseChargedBaseline",
  "chargedBaselineUnreadable",
  "emptyUsage",
  "isCounterReset",
  "usageBetween",
]);

function hasExportModifier(node: ts.Node): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts
      .getModifiers(node)
      ?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ??
      false)
  );
}

/** Extract every static/dynamic module specifier referenced by a TypeScript source string. */
function moduleSpecifiers(filename: string, contents: string): string[] {
  const source = ts.createSourceFile(
    filename,
    contents,
    ts.ScriptTarget.Latest,
    true,
  );
  const specs: string[] = [];
  const push = (node: ts.Expression | undefined): void => {
    if (node !== undefined && ts.isStringLiteralLike(node)) {
      specs.push(node.text);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      push(node.moduleSpecifier);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      push(node.moduleReference.expression);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === "require"))
    ) {
      push(node.arguments[0]);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument)
    ) {
      push(node.argument.literal);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return specs;
}

function resolveRelativeTarget(
  fromFile: string,
  specifier: string,
  fileExists: (candidate: string) => boolean,
): string | undefined {
  if (!specifier.startsWith(".")) {
    return undefined;
  }
  const stripped = specifier.replace(/\.[cm]?js$/u, "");
  const base = path.resolve(path.dirname(fromFile), stripped);
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.mts`,
    `${base}.js`,
    `${base}.mjs`,
    path.join(base, "index.ts"),
    path.join(base, "index.mts"),
  ]) {
    if (fileExists(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function isInside(file: string, dir: string): boolean {
  const rel = path.relative(dir, file);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Find every path from `roots` that reaches `forbiddenDir`, including transitive imports and
 * re-exports through intermediate barrels or helpers.
 */
function findDependencyChains(
  roots: readonly string[],
  forbiddenDir: string,
  readSource: (file: string) => string,
  fileExists: (file: string) => boolean,
): string[] {
  const chains: string[] = [];
  const visited = new Set<string>();

  const walk = (file: string, trail: readonly string[]): void => {
    if (visited.has(file)) {
      return;
    }
    visited.add(file);
    for (const specifier of moduleSpecifiers(file, readSource(file))) {
      const target = resolveRelativeTarget(file, specifier, fileExists);
      if (target === undefined) {
        continue;
      }
      const nextTrail = [...trail, target];
      if (isInside(target, forbiddenDir)) {
        chains.push(
          nextTrail.map((p) => path.relative(HOST_SRC, p)).join(" -> "),
        );
        continue;
      }
      if (isInside(target, HOST_SRC)) {
        walk(target, nextTrail);
      }
    }
  };

  for (const root of roots) {
    walk(root, [root]);
  }
  return chains;
}

/** Collect top-level exported symbol names (declarations and re-exports) from a TS file. */
function exportedSymbolNames(filename: string, contents: string): string[] {
  const source = ts.createSourceFile(
    filename,
    contents,
    ts.ScriptTarget.Latest,
    true,
  );
  const names: string[] = [];

  for (const stmt of source.statements) {
    if (ts.isExportDeclaration(stmt)) {
      if (
        stmt.exportClause !== undefined &&
        ts.isNamedExports(stmt.exportClause)
      ) {
        for (const el of stmt.exportClause.elements) {
          names.push(el.name.text);
        }
      }
      continue;
    }
    if (!hasExportModifier(stmt)) {
      continue;
    }
    if (
      (ts.isFunctionDeclaration(stmt) ||
        ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        ts.isClassDeclaration(stmt)) &&
      stmt.name !== undefined
    ) {
      names.push(stmt.name.text);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          names.push(decl.name.text);
        }
      }
    }
  }
  return names;
}

describe("usage <-> sessions dependency boundaries", () => {
  it("keeps apps/host/src/usage free of direct or transitive imports from sessions/", () => {
    const usageFiles = readdirSync(USAGE_ROOT, {
      recursive: true,
      encoding: "utf8",
    })
      .filter((name) => /\.[cm]?ts$/u.test(name))
      .map((name) => path.join(USAGE_ROOT, name))
      .toSorted();

    expect(usageFiles.length).toBeGreaterThan(0);
    const chains = findDependencyChains(
      usageFiles,
      SESSIONS_ROOT,
      (file) => readFileSync(file, "utf8"),
      existsSync,
    );
    expect(chains).toEqual([]);
  });

  it("detects indirect re-export bypasses from usage/ back into sessions/", () => {
    const virtualFiles = new Map<string, string>([
      [
        path.join(USAGE_ROOT, "entry.ts"),
        'import { helper } from "../shared-barrel";\nexport const x = helper;\n',
      ],
      [
        path.join(HOST_SRC, "shared-barrel.ts"),
        'export { spokeIn as helper } from "./sessions/spoke-in";\n',
      ],
      [
        path.join(SESSIONS_ROOT, "spoke-in.ts"),
        "export function spokeIn(): null { return null; }\n",
      ],
    ]);
    const chains = findDependencyChains(
      [path.join(USAGE_ROOT, "entry.ts")],
      SESSIONS_ROOT,
      (file) => virtualFiles.get(file) ?? "",
      (file) => virtualFiles.has(file),
    );
    expect(chains).toEqual([
      "usage/entry.ts -> shared-barrel.ts -> sessions/spoke-in.ts",
    ]);
  });

  it("leaves no legacy counter exports or re-exports in sessions/fold.ts", () => {
    const foldPath = path.join(SESSIONS_ROOT, "fold.ts");
    const exportsInFold = exportedSymbolNames(
      foldPath,
      readFileSync(foldPath, "utf8"),
    );
    const leaked = exportsInFold.filter((name) =>
      MOVED_COUNTER_EXPORTS.has(name),
    );
    expect(leaked).toEqual([]);
  });

  it("retains the unidirectional sessions/store.ts -> usage/ dependency", () => {
    const storePath = path.join(SESSIONS_ROOT, "store.ts");
    const specs = moduleSpecifiers(storePath, readFileSync(storePath, "utf8"));
    const usageImports = specs.filter((spec) => spec.includes("usage/"));
    expect(usageImports).toEqual(
      expect.arrayContaining([
        "../usage/requests",
        "../usage/aggregate",
        "../usage/counters",
      ]),
    );
  });
});
