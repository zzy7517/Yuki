/**
 * The client paints only what the host lists.
 *
 * `Wire` in `packages/client-transport/src/index.ts` only accepts the initial
 * operation list and subsequent replacements from the host. Before hello,
 * `initialWireState` holds an empty list. A page asks `createHost`'s `can`,
 * which is `state().ops.includes`. An array literal assigned to `ops` under
 * `apps/client/src` would be the client inventing a capability.
 *
 * Test fixtures may set `ops`. They live under `apps/client/test`, not here.
 *
 * Searches that did not find a single legal entry, and therefore have no
 * scan, are written in `docs/development.md`.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";

function isOpsName(name: ts.PropertyName, file: ts.SourceFile): boolean {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) {
    return name.text === "ops";
  }
  return name.getText(file) === "ops";
}

/** Sites that assign an ops array, which is the client authoring a capability list. */
export function fabricatedOps(source: string, filename: string): string[] {
  const file = ts.createSourceFile(
    filename,
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const failures: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAssignment(node) &&
      isOpsName(node.name, file) &&
      ts.isArrayLiteralExpression(node.initializer)
    ) {
      const line =
        file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
      failures.push(`${filename}:${String(line)}`);
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      node.left.name.text === "ops" &&
      ts.isArrayLiteralExpression(node.right)
    ) {
      const line =
        file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
      failures.push(`${filename}:${String(line)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return failures;
}

function clientSources(): string[] {
  const root = path.resolve("apps/client/src");
  return readdirSync(root, { recursive: true, encoding: "utf8" }).filter(
    (name) => /\.[cm]?tsx?$/u.test(name),
  );
}

test("apps/client/src does not invent hello.ops", () => {
  const root = path.resolve("apps/client/src");
  const sources = clientSources();
  expect(sources.length).toBeGreaterThan(0);
  const failures = sources.flatMap((name) =>
    fabricatedOps(readFileSync(path.join(root, name), "utf8"), name),
  );
  expect(failures).toEqual([]);
});

test("the guard rejects a client-authored ops list", () => {
  expect(
    fabricatedOps('const state = { ops: ["projects.add"] };', "example.tsx"),
  ).toEqual(["example.tsx:1"]);
  expect(fabricatedOps('state.ops = ["sshHosts.add"];', "assign.tsx")).toEqual([
    "assign.tsx:1",
  ]);
});

test("the guard accepts a read of the host list and a mapped hello", () => {
  expect(
    fabricatedOps('const ok = state.ops.includes("projects.add");', "ok.tsx"),
  ).toEqual([]);
  expect(
    fabricatedOps(
      "const hello = { ops: frame.ops.map((op) => op.name) };",
      "hello.tsx",
    ),
  ).toEqual([]);
});

/** Cross-app dependencies go through a published entry. Shared packages never import an app. */
function appImports(file: string, contents: string): string[] {
  const violations: string[] = [];
  const source = ts.createSourceFile(file, contents, ts.ScriptTarget.Latest);
  const app = /^apps\/([^/]+)\//u.exec(file)?.[1];
  const check = (spec: ts.Expression | undefined, types: boolean) => {
    if (!spec || !ts.isStringLiteralLike(spec)) {
      return;
    }
    const name = spec.text;
    const target = name.startsWith(".")
      ? path.posix.normalize(path.posix.join(path.posix.dirname(file), name))
      : name.replace(/^@yuki\//u, "apps/");
    const dest = /^apps\/([^/]+)/u.exec(target)?.[1];
    const privateApp =
      dest !== undefined &&
      dest !== app &&
      apps.has(dest) &&
      !(app === "host" && publicEntries.has(name));
    const navigationUsesPage =
      file.startsWith("apps/client/src/navigation/") &&
      target.startsWith("apps/client/src/pages/");
    if (!privateApp && !navigationUsesPage) {
      return;
    }
    const line =
      source.getLineAndCharacterOfPosition(spec.getStart(source)).line + 1;
    violations.push(`${file}:${line} ${types ? "type" : "value"} ${name}`);
  };
  function visit(n: ts.Node): void {
    if (ts.isImportDeclaration(n)) {
      const clause = n.importClause;
      const bindings = clause?.namedBindings;
      check(
        n.moduleSpecifier,
        clause?.isTypeOnly === true ||
          (!clause?.name &&
            bindings !== undefined &&
            ts.isNamedImports(bindings) &&
            bindings.elements.length > 0 &&
            bindings.elements.every((item) => item.isTypeOnly)),
      );
    } else if (ts.isExportDeclaration(n)) {
      const clause = n.exportClause;
      check(
        n.moduleSpecifier,
        n.isTypeOnly ||
          (clause !== undefined &&
            ts.isNamedExports(clause) &&
            clause.elements.length > 0 &&
            clause.elements.every((item) => item.isTypeOnly)),
      );
    } else if (
      ts.isImportEqualsDeclaration(n) &&
      ts.isExternalModuleReference(n.moduleReference)
    ) {
      check(n.moduleReference.expression, n.isTypeOnly);
    } else if (
      ts.isCallExpression(n) &&
      (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(n.expression) && n.expression.text === "require"))
    ) {
      check(n.arguments[0], false);
    } else if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument)) {
      check(n.argument.literal, true);
    }
    ts.forEachChild(n, visit);
  }
  visit(source);
  return violations;
}

const apps = new Set(readdirSync("apps"));
const publicEntries = new Set(
  ["remote", "relay"].flatMap((dir) => {
    const { name, exports }: { name: string; exports: Record<string, string> } =
      JSON.parse(readFileSync(`apps/${dir}/package.json`, "utf8"));
    return Object.keys(exports).map((key) => name + key.slice(1));
  }),
);

test("cross-app guard checks type imports, re-exports and lazy imports", () => {
  expect(
    appImports(
      "apps/remote/src/test.ts",
      `
    import type { X } from "../../host/src/product";
    export { x } from "../../host/src/store";
    const load = () => import("../../host/src/wire");
    type T = import("@yuki/host").Store;
    export {type T} from "../../host/src/wire";
    import legacy = require("@yuki/host/src/wire");`,
    ).map((x) => x.split(" ")[1]),
  ).toEqual(["type", "value", "value", "type", "type", "value"]);
  expect(
    appImports(
      "apps/host/src/test.ts",
      'import { runDaemon } from "@yuki/remote/daemon"',
    ),
  ).toEqual([]);
  expect(
    appImports(
      "apps/host/src/test.ts",
      'import "@yuki/remote/src/daemon/daemon"',
    ),
  ).toHaveLength(1);
  expect(
    appImports("packages/runtimes/src/test.ts", 'import "@yuki/remote/daemon"'),
  ).toHaveLength(1);
});

test("navigation can use shared code but cannot import page implementations", () => {
  const file = "apps/client/src/navigation/menu.ts";
  expect(
    appImports(
      file,
      `import "../components/icon";
    import type { Task } from "../pages/tasks/model";
    export * from "../pages/chat";
    const load = () => import("../pages/chat");
    type Page = import("../pages/chat").Page;`,
    ),
  ).toEqual([
    `${file}:2 type ../pages/tasks/model`,
    `${file}:3 value ../pages/chat`,
    `${file}:4 value ../pages/chat`,
    `${file}:5 type ../pages/chat`,
  ]);
});

test("applications respect private sources and navigation stays independent of pages", () => {
  let scanned = 0;
  const violations: string[] = [];
  for (const root of ["apps", "packages"]) {
    for (const one of readdirSync(root)) {
      const src = path.posix.join(root, one, "src");
      if (!existsSync(src)) {
        continue;
      }
      for (const name of readdirSync(src, {
        recursive: true,
        encoding: "utf8",
      })) {
        if (!/\.[cm]?[jt]sx?$/u.test(name)) {
          continue;
        }
        scanned += 1;
        const file = path.posix.join(src, name.replaceAll("\\", "/"));
        violations.push(...appImports(file, readFileSync(file, "utf8")));
      }
    }
  }
  expect(scanned).toBeGreaterThan(0);
  expect(violations).toEqual([]);
});

test.each([
  "main",
  "blood-host-launcher",
  "plugins/blood-plugin-host",
  "plugins/code-review/index",
  "plugins/generative-ui/index",
  "plugins/market-watch/index",
])("host modules below %s do not import it back, even for types", (entry) => {
  const root = path.resolve("apps/host/src", `${entry}.ts`);
  const visited = new Set<string>();
  function visit(file: string): void {
    if (visited.has(file)) {
      return;
    }
    visited.add(file);
    const imports = ts.preProcessFile(readFileSync(file, "utf8")).importedFiles;
    for (const { fileName } of imports) {
      if (!fileName.startsWith(".")) {
        continue;
      }
      const base = path.resolve(path.dirname(file), fileName);
      const target = [`${base}.ts`, path.join(base, "index.ts")].find(
        (candidate) => existsSync(candidate),
      );
      if (target === undefined) {
        continue;
      }
      expect(target, `${file} imports ${fileName}`).not.toBe(root);
      visit(target);
    }
  }
  visit(root);
});
