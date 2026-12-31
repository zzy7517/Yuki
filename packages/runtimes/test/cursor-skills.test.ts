import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { cursorSkills } from "../src/cursor-skills";

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "cursor-skills-"));
  onTestFinished(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const cwd = join(root, "workspace");
  await mkdir(cwd);
  return cwd;
}

async function skill(
  project: string,
  name: string,
  fields: string,
): Promise<void> {
  const dir = join(project, ".cursor", "skills", name);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "SKILL.md"),
    `---
${fields}
---
private body`,
  );
}

async function discover(cwd: string): ReturnType<typeof cursorSkills> {
  return cursorSkills(
    { kind: "available", via: "executable", command: "missing" },
    { cwd, env: { HOME: join(cwd, "..", "home"), CURSOR_RIPGREP_PATH: null } },
  );
}

it("reads YAML comments, inline mappings and block scalars without the body", async () => {
  const cwd = await workspace();
  await skill(cwd, "rule", "description: Rule\nalwaysApply: true # rule");
  await skill(cwd, "cli", "description: Shell\nmetadata: {surfaces: [cli]}");
  await skill(
    cwd,
    "manual",
    "disable-model-invocation: true # manual\ndescription: >-\n  first\n  line\n\n  second",
  );
  await skill(cwd, "literal", "description: |2\n  first\n  line");
  const result = await discover(cwd);
  expect(result).toMatchObject({
    kind: "ok",
    partial: false,
    items: [
      { name: "literal", description: "first\nline\n" },
      {
        name: "manual",
        description: "first line\nsecond",
        disableModelInvocation: true,
      },
    ],
  });
});

it("includes Git subproject skills and respects ignored directories", async () => {
  const cwd = await workspace();
  execFileSync("git", ["init", "-q"], { cwd });
  await writeFile(join(cwd, ".gitignore"), "ignored/\n");
  for (const project of ["app", "ignored", "node_modules"]) {
    await skill(join(cwd, project), project, "description: Test");
  }
  expect(await discover(cwd)).toMatchObject({
    kind: "ok",
    partial: false,
    items: [{ name: "app", scope: "project" }],
  });
});

it.skipIf(process.platform === "win32")(
  "reports failed symlink reads without losing siblings",
  async () => {
    const cwd = await workspace();
    await skill(cwd, "working", "description: Ok");
    const loop = join(cwd, ".cursor", "skills", "loop");
    await symlink(loop, loop);
    expect(await discover(cwd)).toMatchObject({
      kind: "ok",
      partial: true,
      items: [{ name: "working" }],
    });
  },
);
