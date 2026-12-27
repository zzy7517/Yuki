import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const baselineFile = new URL("./readability-baseline.json", import.meta.url);
const printer = ts.createPrinter({
  removeComments: true,
  newLine: ts.NewLineKind.LineFeed,
});
const limits = {
  fileLines: 1000,
  functionLines: 300,
  branches: 40,
  depth: 6,
  parameters: 7,
};

function* sources() {
  for (const root of ["apps", "packages"]) {
    for (const project of readdirSync(root).sort()) {
      const dir = `${root}/${project}/src`;
      if (!existsSync(dir)) {
        continue;
      }
      for (const name of readdirSync(dir, { recursive: true }).sort()) {
        if (!/\.tsx?$/u.test(name) || /\.(?:d|gen)\.ts$/u.test(name)) {
          continue;
        }
        const path = `${dir}/${name.replaceAll("\\", "/")}`;
        yield [path, readFileSync(path, "utf8")];
      }
    }
  }
}

function isBranch(node) {
  return (
    ts.isIfStatement(node) ||
    ts.isConditionalExpression(node) ||
    ts.isIterationStatement(node, false) ||
    ts.isCatchClause(node) ||
    ts.isCaseClause(node)
  );
}

function functionName(node) {
  if (ts.isConstructorDeclaration(node)) {
    return "constructor";
  }
  const name = node.name ?? node.parent.name;
  if (name) {
    return name.getText();
  }
  const call = node.parent;
  if (ts.isCallExpression(call)) {
    const callee = call.expression;
    if (ts.isIdentifier(callee)) {
      return callee.text;
    }
    if (ts.isPropertyAccessExpression(callee)) {
      return callee.name.text;
    }
  }
  return "<anonymous>";
}

// Nested functions have their own control flow. Their source still contributes
// to the span readers see in the enclosing function.
function inspectFile(path, source, findings, bodies) {
  const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const line = (position) =>
    tree.getLineAndCharacterOfPosition(position).line + 1;
  function record(rule, value, symbol, start) {
    if (value >= limits[rule]) {
      findings.push({ rule, path, symbol, line: start, value });
    }
  }
  record("fileLines", line(Math.max(0, source.length - 1)), "", 1);
  function visit(node, owner, depth, scope) {
    if (ts.isClassLike(node)) {
      scope = [...scope, node.name?.text ?? "<class>"];
    }
    if (ts.isFunctionLike(node) && node.body) {
      const name = [...scope, functionName(node)];
      const symbol = name.join(".");
      const start = line(node.getStart());
      const stats = { branches: 0, depth: 0, statements: 0, nodes: 0 };
      ts.forEachChild(node, (child) => {
        visit(child, stats, 0, name);
      });
      record("functionLines", line(node.end) - start + 1, symbol, start);
      record("branches", stats.branches, symbol, start);
      record("depth", stats.depth, symbol, start);
      record("parameters", node.parameters.length, symbol, start);
      if (stats.statements >= 6 && stats.nodes >= 60) {
        const body = printer.printNode(
          ts.EmitHint.Unspecified,
          node.body,
          tree,
        );
        const group = bodies.get(body) ?? [];
        group.push({ path, symbol, line: start });
        bodies.set(body, group);
      }
      return;
    }
    if (owner) {
      owner.nodes++;
      if (ts.isStatement(node) && !ts.isBlock(node)) {
        owner.statements++;
      }
      if (isBranch(node)) {
        owner.branches++;
        if (
          !(ts.isIfStatement(node.parent) && node.parent.elseStatement === node)
        ) {
          depth++;
        }
        owner.depth = Math.max(owner.depth, depth);
      }
    }
    ts.forEachChild(node, (child) => {
      visit(child, owner, depth, scope);
    });
  }
  visit(tree, undefined, 0, []);
}

export function analyze(files) {
  const findings = [];
  const bodies = new Map();
  let fileCount = 0;
  for (const [path, source] of files) {
    inspectFile(path, source, findings, bodies);
    fileCount++;
  }
  let groups = 0;
  for (const group of bodies.values()) {
    if (group.length < 2) {
      continue;
    }
    groups++;
    for (const member of group) {
      findings.push({ ...member, rule: "duplicateBody", value: groups });
    }
  }
  return { fileCount, findings, groups };
}

// Match by symbol instead of line. Multiple anonymous callbacks can share a
// name, so each baseline entry can cover only one finding.
function key({ path, symbol, rule }) {
  return [rule, path, symbol].filter(Boolean).join(" ");
}

export function additions(findings, baseline) {
  const remaining = new Map();
  for (const id of baseline) {
    remaining.set(id, (remaining.get(id) ?? 0) + 1);
  }
  return findings.filter((finding) => {
    const id = key(finding);
    const count = remaining.get(id) ?? 0;
    if (count === 0) {
      return true;
    }
    remaining.set(id, count - 1);
    return false;
  });
}

function main(mode) {
  if (
    ![undefined, "--check", "--details", "--write-baseline"].includes(mode) ||
    process.argv.length > 3
  ) {
    throw new Error(
      "Usage: pnpm readability [--details | --check | --write-baseline]",
    );
  }
  const { fileCount, findings, groups } = analyze(sources());
  console.log(`Scanned ${fileCount} TypeScript files`);
  for (const [rule, min] of Object.entries(limits)) {
    console.log(
      `${rule} >= ${min}: ${findings.filter((f) => f.rule === rule).length}`,
    );
  }
  console.log(`Duplicate body groups: ${groups}`);
  if (mode === "--write-baseline") {
    writeFileSync(
      baselineFile,
      `${JSON.stringify(findings.map((finding) => key(finding)).toSorted(), null, 2)}\n`,
    );
    return;
  }
  if (!mode) {
    return;
  }
  const rows =
    mode === "--check"
      ? additions(findings, JSON.parse(readFileSync(baselineFile, "utf8")))
      : findings;
  for (const { rule, path, symbol, line, value } of rows) {
    console.log(`${path}:${line} ${symbol} ${rule}=${value}`);
  }
  if (mode === "--check") {
    console.log(`New findings: ${rows.length}`);
    if (rows.length > 0) {
      process.exitCode = 1;
    }
  }
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  main(process.argv[2]);
}
