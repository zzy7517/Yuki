import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";

// The host shard has no generated nsh types. TypeScript can still resolve the
// client's own root files, including sibling .ts and .tsx name collisions.
test("the client typecheck includes every test, including platform-only cases", () => {
  const client = resolve("apps/client");
  const file = resolve(client, "tsconfig.json");
  const config = ts.parseJsonText(file, readFileSync(file, "utf8"));
  const program = ts.parseJsonSourceFileConfigFileContent(
    config,
    ts.sys,
    client,
  );
  const included = new Set(program.fileNames.map((name) => resolve(name)));
  // nsh test resolves this name independently of the explicit package and run commands.
  expect(readdirSync(client)).toContain("App.tsx");
  expect(included.has(resolve(client, "App.tsx"))).toBe(true);
  const missing = readdirSync(resolve(client, "test"), {
    recursive: true,
    encoding: "utf8",
  }).filter(
    (name) =>
      /\.tsx?$/u.test(name) && !included.has(resolve(client, "test", name)),
  );
  expect(missing).toEqual([]);
});
