/**
 * The client paints only what the host lists.
 *
 * `Wire.hello` in `packages/client-contracts/src/wire.ts` is the production
 * writer: `ops` becomes `frame.ops.map((op) => op.name)`. Before hello,
 * `initialWireState` holds an empty list. A page asks `createHost`'s `can`,
 * which is `state().ops.includes`. An array literal assigned to `ops` under
 * `apps/client/src` would be the client inventing a capability.
 *
 * Test fixtures may set `ops`. They live under `apps/client/test`, not here.
 *
 * Searches that did not find a single legal entry, and therefore have no
 * scan, are written in `docs/development.md`.
 */
import { readdirSync, readFileSync } from "node:fs";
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
  const failures = clientSources().flatMap((name) =>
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
