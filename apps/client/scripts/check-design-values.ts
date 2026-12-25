// The lint of the client's interface, by ast-grep (sgconfig.yml, lint/ast-grep/rules). The rules
// say what a value or a line of copy may be: design values come from the tokens (tokens.ts, the
// palette in theme.ts and the type scale), and copy follows docs/DESIGN.md. This script adds what
// ast-grep cannot say: a line may keep what it has when it says why, `// design-value: <reason>`
// on the line, or alone on the line above. A `design-value:` without a reason does not count.
// Every other match fails.
//
//   pnpm client:lint
//
// It runs under Node. First the cases of the rules themselves (lint/ast-grep/tests), then the
// scan of src and App.tsx.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

interface Match {
  ruleId: string;
  file: string;
  message: string;
  lines: string;
  range: { start: { line: number }; end: { line: number } };
}

/** The ast-grep binary itself, not its npm wrapper (which spawns it through Node). Its postinstall
 * is not run here (pnpm-workspace.yaml `allowBuilds`); the binary is the platform package's. */
function astGrep(): string {
  const require = createRequire(join(root, "package.json"));
  try {
    const { resolveBinaryPath } = require("@ast-grep/cli/postinstall") as {
      resolveBinaryPath: () => string;
    };
    return resolveBinaryPath();
  } catch {
    return join(root, "node_modules", ".bin", "ast-grep");
  }
}

function run(args: string[]): ReturnType<typeof spawnSync> {
  const result = spawnSync(astGrep(), args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return result;
}

/** The cases beside the rules (`ast-grep test`); the snapshots of a rewrite are not kept. */
function test() {
  const result = run(["test", "--skip-snapshot-tests"]);
  process.stdout.write(result.stdout);
  if (result.status !== 0) {
    process.stderr.write(result.stderr);
    process.exit(result.status ?? 1);
  }
}

function scan(): Match[] {
  const result = run(["scan", "--json=stream", "src", "App.tsx"]);
  if (result.status !== 0 && result.status !== 1) {
    process.stderr.write(result.stderr);
    throw new Error(`ast-grep exited with ${result.status}`);
  }
  return result.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Match);
}

const allowance = /(?:\/\/|\/\*|\{\/\*)\s*design-value:(.*)$/;

/** Only design-token / visual-value rules may be exempted by `// design-value: <reason>`.
 * Copy, accessible-label, layering, and primitive-usage rules (`copy-jsx`, `key-label`,
 * `button-label`, `shared-no-pages`, `no-raw-selectable-view`, `tone-no-legacy-imports`) are
 * never exemptible. */
const DESIGN_VALUE_RULES = new Set([
  "design-color",
  "design-grid",
  "design-number",
  "type-scale",
  "interaction-style",
  "tone-no-pastel-fill",
  "copy-em-dash",
  "copy-hint-length",
]);

/** Whether a line lets `match` keep its value, or why the allowance does not count. */
function allowed(
  match: Match,
  lines: string[],
): { ok: true } | { ok: false; reason?: string } {
  const first = match.range.start.line;
  const candidates = [lines[first] ?? ""];
  // A comment alone on the line above (dprint moves a long trailing comment nowhere, but a
  // multi-line value reads better with it above).
  const above = lines[first - 1] ?? "";
  if (/^\s*(?:\/\/|\/\*|\{\/\*)/.test(above)) candidates.push(above);
  for (const line of candidates) {
    const found = allowance.exec(line);
    if (!found) continue;
    const reason = found[1]!.replace(/\*\/\}?\s*$/, "").trim();
    if (!reason) {
      return {
        ok: false,
        reason: "`design-value:` needs a reason after it",
      };
    }
    if (!DESIGN_VALUE_RULES.has(match.ruleId)) {
      return {
        ok: false,
        reason: `\`design-value:\` cannot exempt rule \`${match.ruleId}\``,
      };
    }
    return { ok: true };
  }
  return { ok: false };
}

const files = new Map<string, string[]>();
const linesOf = (file: string) => {
  let lines = files.get(file);
  if (!lines) {
    lines = readFileSync(join(root, file), "utf8").split("\n");
    files.set(file, lines);
  }
  return lines;
};

test();
const found: Match[] = [];
const unreasoned: string[] = [];
for (const match of scan()) {
  const verdict = allowed(match, linesOf(match.file));
  if (verdict.ok) continue;
  if (verdict.reason) {
    unreasoned.push(
      `${match.file}:${match.range.start.line + 1}: ${verdict.reason}`,
    );
  }
  found.push(match);
}

if (unreasoned.length || found.length) {
  const shown = found.map(
    (m) =>
      `${m.file}:${m.range.start.line + 1}  ${m.ruleId}  ${m.lines.split("\n")[0]!.trim()}\n    ${m.message}`,
  );
  console.error(
    `Client UI checks failed. See docs/DESIGN.md §15 for the rules and how to handle an exception.\n\n${[...unreasoned, ...shown].join("\n")}`,
  );
  process.exit(1);
}
